// dash-fast.js — Ruta rápida DASH 100% en navegador (sin host nativo).
/* global module, exports */
// Pipeline: manifiesto vía OperantMedia.parseManifest (media-core.js, que
// expande SegmentTemplate/SegmentTimeline/BaseURL) → fetch paralelo de init +
// segmentos (concurrencia acotada + reintentos) → concatenación binaria fMP4 o
// streaming ordenado al sink. Sin chrome.*: lógica pura con fetch inyectable,
// así el panel puede usarla tal cual y es testeable en Node.
//
// Por qué funciona sin ffmpeg: el DASH moderno es fMP4/CMAF y la concatenación
// binaria de init+segmentos produce un MP4 fragmentado válido. Lo que NO se
// puede hacer byte a byte es mezclar pistas separadas de audio y vídeo: eso
// requiere remux (companion/ffmpeg), y aquí se falla con un mensaje explícito
// en vez de entregar un vídeo mudo "exitoso" (misma honestidad que hls-fast).
//
// Límites asumidos (documentados, NO silenciados):
//   · Audio/vídeo separados (hasSeparateAudio) → error explícito.
//   · Segmentos cifrados (ContentProtection/DRM): el parser de media-core no
//     expone claves ni métodos; este motor concatena lo que recibe. Un stream
//     cifrado produciría un fMP4 ilegible, igual que cualquier concatenador
//     sin descifrado — no se finge lo contrario.

(function (global) {
  "use strict";

  const MANIFEST_CAP = 4 * 1024 * 1024; // tope de lectura del .mpd (como media-core)
  const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
  const DEFAULT_CONCURRENCY = 6;

  // --- Lectura ACOTADA del manifiesto como texto ---
  // Igual que `readCapped` de media-core: si el cuerpo es un stream se lee por
  // chunks hasta el tope y se cancela el resto; si no, se cae a res.text()
  // (no hay forma de acotar sin consumirlo en ese camino).
  // Cuerpo completo con timeout de ESTANCAMIENTO por chunk (30s): un cuerpo
  // colgado a mitad no puede bloquear el job para siempre.
  async function readBodyStallCapped(res, stallMs = 30000) {
    if (!res.body?.getReader) return new Uint8Array(await res.arrayBuffer());
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        let timer = null;
        const part = await Promise.race([
          reader.read(),
          new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout cuerpo 30s")), stallMs); }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
        if (part.done) break;
        chunks.push(part.value);
        total += part.value.length;
      }
    } catch (e) {
      try { await reader.cancel(); } catch { /* ya cortado */ }
      throw e;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }

  async function readCappedText(res, cap) {
    if (res?.body?.getReader) {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (total < cap) {
        let timer = null;
        const part = await Promise.race([
          reader.read(),
          new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout cuerpo 30s")), 30000); }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
        const { done, value } = part;
        if (done) break;
        if (!value || !value.byteLength) continue;
        const take = Math.min(value.byteLength, cap - total);
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        total += take;
        if (take < value.byteLength) break;
      }
      try { await reader.cancel(); } catch { /* ya terminado */ }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { out.set(c, off); off += c.byteLength; }
      return new TextDecoder().decode(out);
    }
    if (typeof res?.text === "function") {
      const text = await res.text();
      const s = String(text || "");
      return s.length > cap ? s.slice(0, cap) : s;
    }
    if (typeof res?.arrayBuffer === "function") {
      const buf = new Uint8Array(await res.arrayBuffer());
      const sliced = buf.length > cap ? buf.slice(0, cap) : buf;
      return new TextDecoder().decode(sliced);
    }
    return "";
  }

  // --- Selección de representación ---
  // media-core deja `label` como "<bw/1e6> Mbps" (p.ej. "2.5 Mbps") y `id`
  // como el bandwidth numérico ("2500000") cuando lo hay. Se puntúa en bps
  // para que ambas fuentes sean comparables entre sí.
  function bandwidthScore(q) {
    const label = String(q?.label || "");
    const lm = label.match(/(\d+(?:[.,]\d+)?)\s*([a-zA-Z]+)?/);
    if (lm) {
      const n = Number(lm[1].replace(",", "."));
      if (Number.isFinite(n)) {
        const unit = (lm[2] || "").toLowerCase();
        if (unit.startsWith("g")) return n * 1e9;
        if (unit.startsWith("m")) return n * 1e6;
        if (unit.startsWith("k")) return n * 1e3;
        return n;
      }
    }
    const id = String(q?.id || "").trim();
    if (/^\d+(\.\d+)?$/.test(id)) return Number(id);
    return 0;
  }

  function pickRepresentation(qualities, quality) {
    const pool = Array.isArray(qualities) ? qualities : [];
    if (!pool.length) return null;
    if (quality === "best" || quality === null || quality === undefined || quality === "") {
      let best = pool[0];
      let bestScore = bandwidthScore(best);
      for (let i = 1; i < pool.length; i++) {
        const s = bandwidthScore(pool[i]);
        if (s > bestScore) { best = pool[i]; bestScore = s; }
      }
      return best;
    }
    const wanted = String(quality);
    return (
      pool.find((q) => String(q?.id) === wanted) ||
      pool.find((q) => String(q?.label) === wanted) ||
      pool.find((q) => String(q?.label || "").includes(wanted)) ||
      pool.find((q) => String(q?.id || "").includes(wanted)) ||
      pool[0]
    );
  }

  // --- Descarga orquestada (VOD) ---
  //
  // opts: { url, quality="best", fetchImpl=(u,o)=>fetch(u,o), concurrency=6,
  //         retries=2, onProgress(done,total,bytes), signal,
  //         maxBytes=2GB, streamSink=null, beforeFetch(url) }
  // Devuelve { blob, streamed, kind:"fmp4", segments, bytes, representation,
  //            live:false }.
  // Con streamSink ({ write(part) }): los segmentos se entregan EN ORDEN por
  // write() según completan contiguamente (el init va antes del primer segmento)
  // y se liberan de RAM; el resultado trae streamed:true y blob:null.
  async function downloadDash(opts) {
    const {
      url,
      quality = "best",
      fetchImpl = (u, o) => fetch(u, o),
      concurrency = DEFAULT_CONCURRENCY,
      retries = 2,
      onProgress = null,
      signal = null,
      maxBytes = DEFAULT_MAX_BYTES,
      streamSink = null,
      beforeFetch = null,
    } = opts || {};

    const maxRetries = Number.isFinite(Number(retries)) ? Math.max(0, Math.floor(Number(retries))) : 0;

    // Escalera referer/credenciales + timeout por intento, igual que en
    // hls-fast (medido: 403 con Referer chrome-extension://, 206 sin
    // referer; otros CDN exigen el de la pagina via DNR). Solo se escala
    // ante 401/403 o error de red; el resto se devuelve tal cual.
    const fetchModes = [
      { credentials: "include", cache: "force-cache", referrerPolicy: "no-referrer" },
      { credentials: "include", cache: "force-cache" },
      { credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" },
      { credentials: "omit", cache: "no-store" },
    ];
    const doFetch = async (u, o = {}) => {
      // El AbortSignal del llamador se propaga a fetch: cancelar ahora sí
      // cancela los fetch en vuelo (antes solo se comprobaba entre intentos).
      const callerSignal = o.signal || signal;
      let lastRes = null;
      let lastErr = null;
      for (let mi = 0; mi < fetchModes.length; mi++) {
        const mode = fetchModes[mi];
        // La regla DNR de referer se instala SOLO desde el modo por defecto:
        // hacerlo antes reescribiria el Referer tambien en el modo
        // sin-referer, devolviendo el 403 que ese modo precisamente evita.
        if (mi === 1 && beforeFetch) await beforeFetch(u);
        const opts = { ...mode, ...o, credentials: mode.credentials };
        if (o.cache === undefined) opts.cache = mode.cache;
        if (mode.referrerPolicy && o.referrerPolicy === undefined) opts.referrerPolicy = mode.referrerPolicy;
        // AbortController real por intento (no Promise.race): el timeout y
        // la cancelacion del llamador ABORTAN el fetch perdedor de verdad
        // (sin zombies compitiendo por conexiones) y acotan las cabeceras;
        // el cuerpo lo acota readBodyStallCapped.
        const ctl = new AbortController();
        const onCallerAbort = () => { try { ctl.abort(); } catch {} };
        if (callerSignal) {
          if (callerSignal.aborted) ctl.abort();
          else callerSignal.addEventListener?.("abort", onCallerAbort, { once: true });
        }
        const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, 30000);
        opts.signal = ctl.signal;
        try {
          const res = await fetchImpl(u, opts);
          lastRes = res;
          if (res.ok || ![401, 403].includes(res.status)) return res;
        } catch (e) {
          if (callerSignal?.aborted) throw new Error("Descarga cancelada.");
          lastErr = e;
        } finally {
          clearTimeout(timer);
          if (callerSignal) callerSignal.removeEventListener?.("abort", onCallerAbort);
        }
      }
      if (lastRes) return lastRes;
      throw lastErr || new Error("fetch fallido");
    };

    const aborted = () => !!(signal && signal.aborted);
    const throwIfAborted = () => {
      if (aborted()) throw new Error("Descarga cancelada.");
    };

    const sleepBackoff = async (ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (aborted()) return;
        await new Promise((r) => setTimeout(r, Math.min(50, Math.max(1, end - Date.now()))));
      }
    };
    const backoffMs = (attempt, retryAfterSec) => {
      if (retryAfterSec && Number.isFinite(retryAfterSec)) return Math.min(retryAfterSec * 1000, 30000);
      return 400 * (attempt + 1) + Math.floor(Math.random() * 250); // jitter anti-sincronía
    };

    // Fetch binario (init/segmento) con reintentos, backoff y abort cooperativo.
    const fetchBinary = async (resourceUrl, noun = "Segmento") => {
      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        throwIfAborted();
        let retryAfterSec = null;
        try {
          const res = await doFetch(resourceUrl);
          if (!res.ok) {
            const ra = Number(res.headers?.get?.("retry-after"));
            if (Number.isFinite(ra) && ra > 0) retryAfterSec = ra;
            throw new Error(`HTTP ${res.status}`);
          }
          return await readBodyStallCapped(res);
        } catch (e) {
          lastErr = e;
          if (aborted()) throw new Error("Descarga cancelada.");
          if (attempt < maxRetries) await sleepBackoff(backoffMs(attempt, retryAfterSec));
        }
      }
      throw new Error(`${noun} fallido tras ${maxRetries + 1} intentos: ${resourceUrl} (${String(lastErr?.message || lastErr)})`);
    };

    // 1) Manifiesto: fetch propio (ok + content-type + tope de lectura). El
    //    texto ya descargado se pasa a media-core (opts.text) para no pedir
    //    el .mpd dos veces ni sortear el beforeFetch/DNR del primero.
    throwIfAborted();
    if (!url) throw new Error("downloadDash: falta opts.url.");
    const manifestRes = await doFetch(url, { cache: "no-store" });
    if (!manifestRes.ok) {
      throw new Error(`No se pudo leer el manifiesto (HTTP ${manifestRes.status}): ${url}`);
    }
    let contentType = "";
    try { contentType = manifestRes.headers?.get?.("content-type") || ""; } catch { contentType = ""; }
    const manifestText = await readCappedText(manifestRes, MANIFEST_CAP);
    throwIfAborted();
    if (!contentType && manifestText.includes("<MPD")) contentType = "application/dash+xml";

    const parseManifest = global.OperantMedia?.parseManifest;
    if (typeof parseManifest !== "function") {
      throw new Error("OperantMedia.parseManifest no está disponible: carga media-core.js antes que dash-fast.js.");
    }
    const parsed = await parseManifest(url, contentType, null, { text: manifestText });
    throwIfAborted();
    if (!parsed || parsed.type !== "dash") throw new Error("not a DASH manifest");

    // 3) Audio separado: concatenar vídeo+audio como un solo fMP4 produce un
    //    archivo corrupto (dos moov incompatibles). Requiere remux.
    if (parsed.hasSeparateAudio) {
      throw new Error("DASH con audio separado: se necesita el companion para muxear audio y vídeo.");
    }

    // 4) Representación elegida.
    const qualities = Array.isArray(parsed.segments) ? parsed.segments : (parsed.segments?.video || []);
    if (!qualities.length) {
      throw new Error("El manifiesto no contiene representaciones descargables.");
    }
    const representation = pickRepresentation(qualities, quality);

    // 5) Segmentos descargables (initUrl puede ser "").
    const segmentUrls = Array.isArray(representation?.segments) ? representation.segments : [];
    if (!segmentUrls.length) throw new Error("sin lista de segmentos descargable");

    const total = segmentUrls.length;
    const maxBytesLimit = Number.isFinite(Number(maxBytes)) ? Number(maxBytes) : DEFAULT_MAX_BYTES;
    const throwIfOverMax = (n) => {
      if (n > maxBytesLimit) {
        throw new Error(`La descarga supera el límite de ${maxBytesLimit} bytes — abortada.`);
      }
    };

    // 6) Init primero (una sola vez: hay UN init por representación) y luego
    //    los segmentos con workers acotados a buffers indexados por
    //    posición de lista — el orden de llegada no decide el orden de bytes.
    let bytes = 0;
    let initBuf = null;
    if (representation.initUrl) {
      initBuf = await fetchBinary(representation.initUrl, "Segmento de inicialización");
      bytes += initBuf.byteLength;
      throwIfOverMax(bytes);
    }
    throwIfAborted();

    const buffers = new Array(total);
    let done = 0;

    // --- Flush ordenado al sink (modo streaming) ---
    // Los workers completan fuera de orden; el sink recibe los bytes en orden
    // de reproducción en cuanto hay un prefijo contiguo listo (init antes que
    // el segmento 0), y cada buffer se libera tras escribirse.
    let flushCursor = 0;
    let initWritten = false;
    let flushChain = Promise.resolve();
    let sinkError = null;
    const flushReady = async () => {
      if (sinkError) return;
      while (flushCursor < total && buffers[flushCursor] !== undefined) {
        const i = flushCursor;
        try {
          if (!initWritten && initBuf) {
            await streamSink.write(initBuf);
            initWritten = true;
          }
          await streamSink.write(buffers[i]);
        } catch (e) {
          sinkError = e;
          return;
        }
        buffers[i] = null;
        flushCursor++;
      }
    };

    const runSegment = async (index) => {
      const buf = await fetchBinary(segmentUrls[index], "Segmento");
      buffers[index] = buf;
      bytes += buf.byteLength;
      throwIfOverMax(bytes);
      done++;
      if (onProgress) {
        try {
          onProgress(done, total, bytes);
        } catch {
          /* el callback de progreso no debe tumbar la descarga */
        }
      }
      if (streamSink) {
        flushChain = flushChain.then(flushReady);
      }
    };

    // Cola de workers acotada: exactamente `concurrency` en vuelo, con fallo
    // rápido (el primer error cancela el resto sin descargas huérfanas).
    let nextIndex = 0;
    let fatal = null;
    const workerCount = Math.max(1, Math.min(Math.floor(Number(concurrency)) || DEFAULT_CONCURRENCY, total));
    const worker = async () => {
      while (true) {
        if (fatal) return;
        const i = nextIndex++;
        if (i >= total) return;
        try {
          await runSegment(i);
        } catch (e) {
          if (!fatal) fatal = e;
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, worker));
    throwIfAborted();

    if (streamSink) {
      await flushChain;
      if (sinkError) throw sinkError;
      if (fatal) throw fatal;
      if (flushCursor < total) {
        throw new Error(`Streaming incompleto (${flushCursor}/${total} segmentos escritos al destino)`);
      }
      return {
        blob: null,
        streamed: true,
        kind: "fmp4",
        segments: total,
        bytes,
        representation,
        live: false,
      };
    }

    if (fatal) throw fatal;

    // 7) Ensamblado en orden de lista: [init?, ...segmentos].
    const parts = [];
    if (initBuf) parts.push(initBuf);
    for (const b of buffers) parts.push(b);
    const blob = new Blob(parts, { type: "video/mp4" });

    return {
      blob,
      streamed: false,
      kind: "fmp4",
      segments: total,
      bytes,
      representation,
      live: false,
    };
  }

  // --- API pública ---
  const OperantDash = { downloadDash };
  global.OperantDash = OperantDash;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = OperantDash;
  }
  if (typeof exports !== "undefined" && typeof exports !== "function") {
    exports.OperantDash = OperantDash;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);

// Export explícito para import ES module (panel / service worker).
export const OperantDash = globalThis.OperantDash;
export default globalThis.OperantDash;
