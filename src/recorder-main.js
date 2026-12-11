// recorder-main.js — Modo grabación: hook de MediaSource en el mundo MAIN.
// Se inyecta en document_start (antes de cualquier script de la página) y
// envuelve addSourceBuffer para capturar una copia de cada appendBuffer.
//
// Diseño:
//   - Los init segments (ftyp/styp/moov, o el primer buffer de cada
//     SourceBuffer) se capturan SIEMPRE: son pequeños y permiten empezar a
//     grabar con el vídeo ya en marcha sin perder el init.
//   - Los media segments solo se capturan mientras capturing === true.
//   - Las pistas se agrupan por MediaSource (un reproductor típico crea uno
//     con vídeo + audio): el host nativo las unirá con ffmpeg.
//   - Al parar, cada pista se entrega en trozos base64 de 600 KB (bajo el
//     límite de 1 MB por mensaje del host nativo) vía window.postMessage,
//     que cruza los mundos MAIN ↔ ISOLATED.
//
// Limitación documentada: EME/DRM no es capturable (los buffers llegan
// cifrados desde el CDM). Solo MSE de contenido claro.
//
// EPOCH: el mundo MAIN es COMPARTIDO entre generaciones de content script
// (tras recargar la extensión y reinyectar, window persiste). El epoch
// garantiza que solo la ÚLTIMA generación activa el hook y procesa comandos:
// las envolturas viejas quedan encadenadas por debajo (inofensivas) y sus
// entregas se descartan por falta de epoch.

const REC_EPOCH = "r3";

(function () {
  "use strict";

  // Si chrome.runtime.id existe somos el mundo ISOLATED (fallback en Gecko
  // < 128, que ignora "world"): no hacer nada en ese caso.
  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id) return;
  if (window.__operantRecEpoch === REC_EPOCH) return; // misma generación ya instalada
  window.__operantRecEpoch = REC_EPOCH;

  // Token por carga: secreto en esta clausura (NUNCA en window). Se anuncia
  // una sola vez en el "hello" de arranque —document_start, antes de que la
  // página tenga listeners— y a partir de ahí content.js solo retransmite
  // mensajes que lo porten, y este hook solo acepta comandos que lo porten.
  // Sustituye a la constante pública "r2" que cualquier script falsificaba.
  const REC_TOKEN = (() => {
    try {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    } catch {
      return "tok" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
  })();

  const CHUNK_RAW = 600 * 1024; // bytes por chunk base64 (< 1 MB del host)

  const MAX_TRACK_BYTES = 2 * 1024 * 1024 * 1024; // cota por pista: captura acotada
  const state = {
    capturing: false,
    delivering: false,
    nextId: 1,
    sources: new Map(), // msId -> { id, tracks: Map<track, {init, segments, bytes, mimeType}> }
    sourcesByMs: new WeakMap(), // MediaSource -> src (lookup O(1) y recolectable)
    statsTimer: null,
  };

  // --- Detección proactiva de DRM (EME) ---
  // Con EME/Widevine, appendBuffer recibe los segmentos TODAVÍA CIFRADOS (el
  // CDM descifra dentro del pipeline, no en el SourceBuffer): grabarlos
  // produciría un archivo inútil. Se engancha requestMediaKeySystemAccess
  // (este script corre en document_start, antes que la página) para avisar
  // AL INICIO en lugar de fallar al ensamblar.
  let drmDetected = false;
  try {
    if (navigator.requestMediaKeySystemAccess) {
      const origReq = navigator.requestMediaKeySystemAccess.bind(navigator);
      navigator.requestMediaKeySystemAccess = function (...args) {
        drmDetected = true;
        return origReq(...args);
      };
    }
  } catch {
    /* el hook de detección nunca debe romper la página */
  }

  function trackKind(mimeType) {
    return /^audio\//i.test(mimeType || "") ? "audio" : "video";
  }

  // fMP4: ftyp/styp/moov en los bytes 4-7 del box inicial.
  function isInitSegment(u8) {
    if (u8.length < 8) return false;
    const brand = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
    return brand === "ftyp" || brand === "styp" || brand === "moov";
  }

  function getOrCreateSource(ms) {
    const existing = state.sourcesByMs.get(ms);
    if (existing) return existing;
    const src = { id: state.nextId++, ms, tracks: new Map(), bytes: 0 };
    state.sources.set(src.id, src);
    state.sourcesByMs.set(ms, src);
    return src;
  }

  function mimeFamily(mimeType) {
    return String(mimeType || "").split(";")[0].trim().toLowerCase();
  }

  // Devuelve null si ya hay una pista de ese kind con OTRA familia de MIME:
  // dos SourceBuffer de vídeo incompatibles compartían track y se
  // intercalaban en el mismo fichero (corrupción). El primer buffer manda.
  function getOrCreateTrack(src, mimeType) {
    const kind = trackKind(mimeType);
    const existing = src.tracks.get(kind);
    if (existing) {
      if (existing.mimeType && mimeFamily(existing.mimeType) !== mimeFamily(mimeType)) return null;
      return existing;
    }
    const track = { kind, mimeType: mimeType || "", init: null, segments: [], bytes: 0 };
    src.tracks.set(kind, track);
    return track;
  }

  function captureBuffer(track, u8) {
    if (!track) return;
    const isInit = isInitSegment(u8) || (track.init === null && track.segments.length === 0);
    if (isInit) {
      track.init = u8; // el init más reciente es el vigente
      return;
    }
    if (!state.capturing) return;
    if (track.bytes + u8.byteLength > MAX_TRACK_BYTES) return; // cota: no seguir acumulando
    track.segments.push(u8);
    track.bytes += u8.byteLength;
  }

  // --- Hook de MediaSource.addSourceBuffer (idempotente) ---

  if (typeof MediaSource === "undefined" || !MediaSource.prototype.addSourceBuffer) return;
  // La bandera "installed" SOLO tras confirmar soporte: antes se fijaba
  // siempre y las páginas sin MSE anunciaban grabación disponible en verde.
  window.__operantRecorderInstalled = true;
  const origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
  MediaSource.prototype.addSourceBuffer = function (mimeType) {
    const sb = origAddSourceBuffer.call(this, mimeType);
    try {
      const src = getOrCreateSource(this);
      const track = getOrCreateTrack(src, mimeType);
      if (!track) return sb; // familia incompatible con la pista ya capturada
      const origAppend = sb.appendBuffer;
      sb.appendBuffer = function (data) {
        try {
          if (data && data.byteLength) {
            const copy = new Uint8Array(data.byteLength);
            copy.set(new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength));
            captureBuffer(track, copy);
          }
        } catch {
          /* la captura nunca debe romper al reproductor */
        }
        return origAppend.call(this, data);
      };
    } catch {
      /* idem */
    }
    return sb;
  };

  // --- Hook de URL.createObjectURL: correlación blob: ↔ tipo/MSE ---
  // Sin esto, un <video src="blob:…"> es opaco: el content solo puede adivinar
  // su stream de red. Registrar qué blob creó qué MediaSource (y su MIME)
  // permite al resolutor descartar candidatos del tipo equivocado.
  try {
    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function (obj) {
      const url = origCreateObjectURL(obj);
      try {
        const isMSE = typeof MediaSource !== "undefined" && obj instanceof MediaSource;
        send({ type: "blob-map", url, mime: (obj && obj.type) || "", isMSE });
      } catch {
        /* el hook nunca debe romper la página */
      }
      return url;
    };
  } catch {
    /* sin hook: la resolución por heurística sigue como hasta ahora */
  }

  // --- Protocolo de mensajes con el content script (mismo window) ---

  function send(msg) {
    msg.__operantRec = true;
    msg.epoch = REC_EPOCH;
    msg.token = REC_TOKEN;
    window.postMessage(msg, window.location.origin);
  }

  // Anuncio único del token (ver REC_TOKEN). Los comandos exigen este token:
  // un script de página que no haya espiado este hello no puede falsificarlos.
  send({ type: "hello" });

  function stats() {
    let bytes = 0;
    let segments = 0;
    let sources = 0;
    for (const src of state.sources.values()) {
      let srcBytes = 0;
      for (const t of src.tracks.values()) {
        srcBytes += t.init ? t.init.byteLength : 0;
        srcBytes += t.bytes;
        segments += t.segments.length;
      }
      if (srcBytes > 0) sources++;
      bytes += srcBytes;
    }
    return { bytes, segments, sources };
  }

  function largestSource() {
    let best = null;
    let bestBytes = 0;
    for (const src of state.sources.values()) {
      let total = 0;
      let nonEmpty = 0;
      for (const t of src.tracks.values()) {
        total += t.bytes;
        if (t.segments.length > 0) nonEmpty++;
      }
      if (total > bestBytes && nonEmpty > 0) {
        bestBytes = total;
        best = src;
      }
    }
    return best;
  }

  function u8ToB64(u8) {
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < u8.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  async function stopAndDeliver() {
    if (state.delivering) return; // doble stop: la segunda entrega reenviaría todo
    state.delivering = true;
    state.capturing = false;
    if (state.statsTimer) {
      clearInterval(state.statsTimer);
      state.statsTimer = null;
    }
    const src = largestSource();
    if (!src) {
      send({ type: "stopped", error: "No se ha capturado ningún buffer MSE." });
      state.delivering = false;
      return;
    }
    const deliveredBytes = [...src.tracks.values()].reduce((n, t) => n + t.bytes, 0);
    // Entrega pista a pista: init primero, luego segmentos troceados.
    const tracks = [...src.tracks.values()].filter((t) => t.segments.length > 0 || (t.init && t.init.byteLength));
    for (const t of tracks) {
      const pieces = [];
      if (t.init && t.init.byteLength) pieces.push(t.init);
      pieces.push(...t.segments);
      const totalChunks = Math.ceil(
        pieces.reduce((n, p) => n + p.byteLength, 0) / CHUNK_RAW
      );
      send({ type: "track-begin", track: t.kind, mimeType: t.mimeType, chunks: totalChunks, bytes: t.bytes });
      let i = 0;
      for (const piece of pieces) {
        for (let off = 0; off < piece.byteLength; off += CHUNK_RAW) {
          const slice = piece.subarray(off, Math.min(piece.byteLength, off + CHUNK_RAW));
          // Índice 0-based y contiguo por pista: el SW valida la secuencia y
          // aborta si falta uno (antes el índice se calculaba y se descartaba).
          send({ type: "track-chunk", track: t.kind, index: i, of: totalChunks, data: u8ToB64(slice) });
          i++;
          // Ceder el bucle entre chunks para no bloquear el hilo del reproductor.
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      send({ type: "track-end", track: t.kind, chunks: i });
      // Tras entregar: vaciar los segmentos de esta pista. Antes quedaban
      // retenidos y la SIGUIENTE grabación re-entregaba la anterior entera.
      t.segments = [];
      t.bytes = 0;
    }
    send({
      type: "stopped",
      bytes: deliveredBytes,
      tracks: tracks.length,
    });
    state.delivering = false;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (window.__operantRecEpoch !== REC_EPOCH) return; // solo la última generación
    const msg = event.data;
    if (!msg || !msg.__operantRecCmd || msg.epoch !== REC_EPOCH || msg.token !== REC_TOKEN) return;
    try {
      if (msg.cmd === "start") {
        if (drmDetected) {
          // Honestidad inmediata: EME detectado → la grabación interna no
          // puede producir contenido descifrado. No se inicia sesión.
          send({
            type: "started",
            drm: true,
            error: "Esta página usa DRM (EME): la grabación interna no puede capturar contenido cifrado.",
          });
          return;
        }
        if (state.capturing) {
          send({ type: "started", already: true });
          return;
        }
        state.capturing = true;
        // El init de cada SourceBuffer ya se captura siempre (es pequeño), así
        // que empezar a grabar con el vídeo en marcha no lo pierde.
        state.statsTimer = setInterval(() => send({ type: "stats", ...stats() }), 2000);
        send({ type: "started", sources: stats().sources });
      } else if (msg.cmd === "stop") {
        stopAndDeliver();
      } else if (msg.cmd === "cancel") {
        state.capturing = false;
        if (state.statsTimer) {
          clearInterval(state.statsTimer);
          state.statsTimer = null;
        }
        for (const src of state.sources.values()) {
          for (const t of src.tracks.values()) {
            t.segments = [];
            t.bytes = 0;
          }
        }
        send({ type: "cancelled" });
      } else if (msg.cmd === "ping") {
        send({ type: "pong", capturing: state.capturing, ...stats() });
      }
    } catch (e) {
      send({ type: "stopped", error: String(e?.message || e) });
    }
  });
})();
