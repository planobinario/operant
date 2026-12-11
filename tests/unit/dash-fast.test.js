// tests/unit/dash-fast.test.js — Motor DASH: blob, sink ordenado, selección
// de calidad, audio separado y abort.
//
// OJO con la red simulada: `downloadDash` pide el .mpd con el `fetchImpl`
// inyectado, pero `OperantMedia.parseManifest` (media-core.js) SIEMPRE vuelve
// a pedir el manifiesto con el `fetch` GLOBAL. Por eso el fake se instala
// también como globalThis.fetch mientras dura cada test (mismo patrón que
// tests/unit/media-core.test.js) y se restaura en afterEach. Sin eso, el
// parseo saldría a la red real y devolvería null.
//
// Uso:  node --test tests/unit/dash-fast.test.js

import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { OperantMedia } from "../../src/shared/media-core.js";
import { OperantDash } from "../../src/shared/dash-fast.js";

const { downloadDash } = OperantDash;

// --- Red simulada -----------------------------------------------------------
// Piezas que el motor y media-core usan: `ok`, `status`, `headers.get()`,
// `arrayBuffer()` y `text()`. Una ruta puede ser string/Uint8Array o una
// función (async permitida: delays de segmento, estados) que recibe las opts.
const realFetch = globalThis.fetch;
function restoreFetch() {
  globalThis.fetch = realFetch;
}
afterEach(restoreFetch);

function makeNet(routes) {
  const calls = [];
  const fetchImpl = async (u, opts = {}) => {
    calls.push({ url: String(u), opts });
    let route = routes[String(u)];
    if (typeof route === "function") route = await route(opts, calls.length - 1);
    if (route === undefined) {
      return {
        ok: false, status: 404,
        headers: { get: () => null },
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => "",
      };
    }
    if (route && route.__status) {
      return {
        ok: false, status: route.__status,
        headers: { get: () => null },
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => "",
      };
    }
    const bytes = route instanceof Uint8Array ? route : new TextEncoder().encode(String(route));
    const copy = bytes.slice();
    return {
      ok: true,
      status: 200,
      headers: { get: (n) => (String(n).toLowerCase() === "content-type" ? "application/dash+xml" : null) },
      arrayBuffer: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength),
      text: async () => new TextDecoder().decode(copy),
    };
  };
  // parseManifest (media-core) usa el fetch global, no el inyectado (ver cabecera).
  globalThis.fetch = fetchImpl;
  return { fetchImpl, calls };
}

const text = (s) => new TextEncoder().encode(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
const decode = (b) => new TextDecoder().decode(b);

// --- Fixtures MPD (verificadas contra el parser real de media-core) --------
// mediaPresentationDuration PT12S con duración de segmento 4 s (timescale 1)
// => 3 segmentos. El SegmentTemplate va en el AdaptationSet; $RepresentationID$
// se expande con el id de la Representation y el número desde startNumber=1.
const MPD_ONE = [
  '<?xml version="1.0"?>',
  '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT12S">',
  "<Period>",
  '<AdaptationSet mimeType="video/mp4">',
  '<SegmentTemplate media="seg-$RepresentationID$-$Number$.m4s" initialization="init-$RepresentationID$.mp4" duration="4" timescale="1" startNumber="1" />',
  '<Representation id="v720" bandwidth="2400000" width="1280" height="720"></Representation>',
  "</AdaptationSet>",
  "</Period>",
  "</MPD>",
].join("\n");
const ONE_BASE = "https://cdn.tld/dash/one";

// Dos representaciones en el MISMO AdaptationSet (template heredado, URLs
// separadas por $RepresentationID$): 800000 bps ("0.8 Mbps") y 2500000 bps
// ("2.5 Mbps"). PT8S / 4 s => 2 segmentos por representación.
const MPD_TWO = [
  '<?xml version="1.0"?>',
  '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT8S">',
  "<Period>",
  '<AdaptationSet mimeType="video/mp4">',
  '<SegmentTemplate media="seg-$RepresentationID$-$Number$.m4s" initialization="init-$RepresentationID$.mp4" duration="4" timescale="1" startNumber="1" />',
  '<Representation id="v800" bandwidth="800000"></Representation>',
  '<Representation id="v2500" bandwidth="2500000"></Representation>',
  "</AdaptationSet>",
  "</Period>",
  "</MPD>",
].join("\n");
const TWO_BASE = "https://cdn.tld/dash/two";

// Audio separado: AdaptationSets de vídeo y audio => hasSeparateAudio y
// segments = { video: [...], audio: [...] } en media-core.
const MPD_SEP = [
  '<?xml version="1.0"?>',
  '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT8S">',
  "<Period>",
  '<AdaptationSet mimeType="video/mp4">',
  '<SegmentTemplate media="v-$Number$.m4s" initialization="v-init.mp4" duration="4" timescale="1" startNumber="1" />',
  '<Representation id="v0" bandwidth="800000"></Representation>',
  "</AdaptationSet>",
  '<AdaptationSet mimeType="audio/mp4">',
  '<SegmentTemplate media="a-$Number$.m4s" initialization="a-init.mp4" duration="4" timescale="1" startNumber="1" />',
  '<Representation id="a0" bandwidth="128000"></Representation>',
  "</AdaptationSet>",
  "</Period>",
  "</MPD>",
].join("\n");
const SEP_BASE = "https://cdn.tld/dash/sep";

// Sanidad previa (sin red de descarga): las fixtures expanden como se espera en
// el parser real. Si media-core cambia de forma, esto falla aquí y no como un
// "segmento 404" críptico en el resto de tests.
describe("fixtures MPD — el parser de media-core las expande", () => {
  test("MPD_ONE: init + 3 segmentos con $RepresentationID$/$Number$ expandidos", async () => {
    makeNet({ [`${ONE_BASE}/manifest.mpd`]: MPD_ONE });
    const m = await OperantMedia.parseManifest(`${ONE_BASE}/manifest.mpd`, "application/dash+xml");
    assert.ok(m, "debe parsear");
    assert.equal(m.type, "dash");
    assert.equal(m.hasSeparateAudio, false);
    assert.equal(m.segments.length, 1);
    assert.equal(m.segments[0].label, "2.4 Mbps");
    assert.equal(m.segments[0].initUrl, `${ONE_BASE}/init-v720.mp4`);
    assert.deepEqual(m.segments[0].segments, [
      `${ONE_BASE}/seg-v720-1.m4s`,
      `${ONE_BASE}/seg-v720-2.m4s`,
      `${ONE_BASE}/seg-v720-3.m4s`,
    ]);
  });

  test("MPD_SEP: hasSeparateAudio con segments {video, audio}", async () => {
    makeNet({ [`${SEP_BASE}/manifest.mpd`]: MPD_SEP });
    const m = await OperantMedia.parseManifest(`${SEP_BASE}/manifest.mpd`, "application/dash+xml");
    assert.equal(m.hasSeparateAudio, true);
    assert.equal(m.segments.video.length, 1);
    assert.equal(m.segments.audio.length, 1);
  });
});

describe("downloadDash — modo Blob", () => {
  test("init + 3 segmentos en orden exacto de bytes", async () => {
    const { fetchImpl } = makeNet({
      [`${ONE_BASE}/manifest.mpd`]: MPD_ONE,
      [`${ONE_BASE}/init-v720.mp4`]: text("INIT;"),
      [`${ONE_BASE}/seg-v720-1.m4s`]: text("S0;"),
      [`${ONE_BASE}/seg-v720-2.m4s`]: text("S1;"),
      [`${ONE_BASE}/seg-v720-3.m4s`]: text("S2;"),
    });
    const progress = [];
    const r = await downloadDash({
      url: `${ONE_BASE}/manifest.mpd`,
      fetchImpl,
      onProgress: (done, total, bytes) => progress.push([done, total, bytes]),
    });
    assert.equal(r.kind, "fmp4");
    assert.equal(r.streamed, false);
    assert.equal(r.live, false);
    assert.equal(r.segments, 3, "segments es el conteo de segmentos de medios");
    assert.equal(r.representation.label, "2.4 Mbps", "la representación elegida (única)");
    assert.equal(decode(await bytesOf(r.blob)), "INIT;S0;S1;S2;");
    assert.equal(r.bytes, "INIT;S0;S1;S2;".length, "bytes = init + segmentos");
    assert.deepEqual(progress[progress.length - 1], [3, 3, r.bytes], "onProgress(done,total,bytes) al cerrar");
    assert.equal(r.blob.type, "video/mp4");
  });
});

describe("downloadDash — streamSink ordenado", () => {
  test("seg0 lento: los writes llegan INIT,S0,S1,S2 aunque S1 termine primero", async () => {
    const { fetchImpl } = makeNet({
      [`${ONE_BASE}/manifest.mpd`]: MPD_ONE,
      [`${ONE_BASE}/init-v720.mp4`]: text("INIT;"),
      [`${ONE_BASE}/seg-v720-1.m4s`]: async () => { await sleep(60); return text("S0;"); },
      [`${ONE_BASE}/seg-v720-2.m4s`]: text("S1;"),
      [`${ONE_BASE}/seg-v720-3.m4s`]: text("S2;"),
    });
    const writes = [];
    const r = await downloadDash({
      url: `${ONE_BASE}/manifest.mpd`,
      fetchImpl,
      streamSink: { write: async (p) => { writes.push(decode(new Uint8Array(p))); } },
    });
    assert.equal(r.streamed, true);
    assert.equal(r.blob, null, "en modo streaming no se construye el Blob en RAM");
    assert.equal(r.kind, "fmp4");
    assert.equal(r.segments, 3);
    assert.deepEqual(writes, ["INIT;", "S0;", "S1;", "S2;"], "orden de reproducción, no de llegada");
    assert.equal(r.bytes, "INIT;S0;S1;S2;".length);
  });
});

describe("downloadDash — audio separado, calidad y abort", () => {
  test("hasSeparateAudio rechaza con el mensaje del companion (sin mux en navegador)", async () => {
    const { fetchImpl } = makeNet({
      [`${SEP_BASE}/manifest.mpd`]: MPD_SEP,
    });
    await assert.rejects(
      downloadDash({ url: `${SEP_BASE}/manifest.mpd`, fetchImpl }),
      (err) => {
        assert.equal(
          err.message,
          "DASH con audio separado: se necesita el companion para muxear audio y vídeo."
        );
        return true;
      }
    );
  });

  test('quality "best" elige la representación de 2500k (2.5 Mbps) sobre la de 800k', async () => {
    const { fetchImpl } = makeNet({
      [`${TWO_BASE}/manifest.mpd`]: MPD_TWO,
      [`${TWO_BASE}/init-v800.mp4`]: text("INIT800;"),
      [`${TWO_BASE}/seg-v800-1.m4s`]: text("800-1;"),
      [`${TWO_BASE}/seg-v800-2.m4s`]: text("800-2;"),
      [`${TWO_BASE}/init-v2500.mp4`]: text("INIT2500;"),
      [`${TWO_BASE}/seg-v2500-1.m4s`]: text("2500-1;"),
      [`${TWO_BASE}/seg-v2500-2.m4s`]: text("2500-2;"),
    });
    const r = await downloadDash({ url: `${TWO_BASE}/manifest.mpd`, fetchImpl, quality: "best" });
    assert.equal(r.representation.label, "2.5 Mbps");
    assert.equal(r.segments, 2);
    assert.equal(decode(await bytesOf(r.blob)), "INIT2500;2500-1;2500-2;");
  });

  test("señal pre-abortada rechaza /cancelada/ sin descargar", async () => {
    const { fetchImpl, calls } = makeNet({
      [`${ONE_BASE}/manifest.mpd`]: MPD_ONE,
    });
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(
      downloadDash({ url: `${ONE_BASE}/manifest.mpd`, fetchImpl, signal: ctrl.signal }),
      /cancelada/
    );
    assert.equal(calls.length, 0, "con la señal ya abortada no se hace ninguna petición");
  });
});
