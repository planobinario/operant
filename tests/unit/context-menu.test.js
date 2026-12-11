// tests/unit/context-menu.test.js — Decisión del menú contextual (lógica pura).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { OperantContextMenu } from "../../src/shared/context-menu.js";

const { buildMenuSpecs, menuCommandFromClick, isDirectDownloadUrl } = OperantContextMenu;

describe("specs del menú", () => {
  test("descargar en medios/enlaces y panel en todo contexto útil", () => {
    const specs = buildMenuSpecs();
    const byId = Object.fromEntries(specs.map((s) => [s.id, s]));
    assert.ok(byId["operant-download"], "falta la entrada de descarga");
    assert.ok(byId["operant-open-panel"], "falta la entrada de panel");
    for (const c of ["image", "video", "audio", "link"]) {
      assert.ok(byId["operant-download"].contexts.includes(c), `download debe cubrir ${c}`);
    }
    assert.ok(byId["operant-open-panel"].contexts.includes("page"));
    assert.ok(byId["operant-screenrec"], "falta la entrada de grabación de pantalla");
    assert.ok(byId["operant-screenrec"].contexts.includes("page"));
  });
});

describe("menuCommandFromClick", () => {
  test("descarga con srcUrl de un medio", () => {
    assert.deepEqual(
      menuCommandFromClick({ menuItemId: "operant-download", srcUrl: "https://cdn.example.com/a.mp4" }),
      { action: "download", url: "https://cdn.example.com/a.mp4" }
    );
  });

  test("descarga con linkUrl cuando no hay srcUrl", () => {
    assert.deepEqual(
      menuCommandFromClick({ menuItemId: "operant-download", linkUrl: "https://example.com/f.zip" }),
      { action: "download", url: "https://example.com/f.zip" }
    );
  });

  test("sin URL utilizable degrada a abrir el panel, no a silencio", () => {
    assert.deepEqual(menuCommandFromClick({ menuItemId: "operant-download" }), { action: "panel" });
    assert.deepEqual(
      menuCommandFromClick({ menuItemId: "operant-download", srcUrl: "javascript:void(0)" }),
      { action: "panel" }
    );
  });

  test("la entrada de panel siempre abre el panel", () => {
    assert.deepEqual(
      menuCommandFromClick({ menuItemId: "operant-open-panel", srcUrl: "https://x/y.png" }),
      { action: "panel" }
    );
  });

  test("grabar pantalla es su propia acción (no descarga directa)", () => {
    assert.deepEqual(menuCommandFromClick({ menuItemId: "operant-screenrec" }), { action: "screenrec" });
  });

  test("items ajenos y basura devuelven null", () => {
    assert.equal(menuCommandFromClick({ menuItemId: "otra-extension" }), null);
    assert.equal(menuCommandFromClick(null), null);
    assert.equal(menuCommandFromClick("operant-download"), null);
    assert.equal(menuCommandFromClick({}), null);
  });
});

describe("isDirectDownloadUrl", () => {
  test("ficheros directos sí", () => {
    for (const u of [
      "https://cdn.example.com/a/foto.JPG?x=1",
      "http://example.com/video.mp4#t=3",
      "https://example.com/song.mp3",
      "https://example.com/doc.pdf",
      "https://example.com/archive.tar.gz",
    ]) {
      assert.equal(isDirectDownloadUrl(u), true, u);
    }
  });

  test("manifiestos y streams no (van al panel a parsear/muxear)", () => {
    for (const u of [
      "https://cdn.example.com/master.m3u8",
      "https://cdn.example.com/manifest.mpd?token=abc",
      "https://cdn.example.com/seg/master.m3u8?hd=1",
    ]) {
      assert.equal(isDirectDownloadUrl(u), false, u);
    }
  });

  test("esquemas no descargables por esta vía y basura", () => {
    for (const u of ["blob:https://x/123", "data:image/png;base64,AAA", "chrome://extensions", "", "no url", null, undefined]) {
      assert.equal(isDirectDownloadUrl(u), false, String(u));
    }
  });

  test("extensión solo en la query no cuenta como directo", () => {
    // El pathname manda: ?file=video.mp4 no convierte una página en fichero.
    assert.equal(isDirectDownloadUrl("https://example.com/watch?file=video.mp4"), false);
  });
});
