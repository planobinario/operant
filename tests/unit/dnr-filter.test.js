// tests/unit/dnr-filter.test.js — Construcción de filtros DNR (host vs exacta).
// Regresión cubierta: escapar el `||host` lo volvía literal e inútil, y sin
// anclas una URL objetivo escapada casaba como substring en cualquier query.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { dnrEscapeFilter, buildDnrAuthTarget } from "../../src/shared/dnr-filter.js";

describe("dnrEscapeFilter", () => {
  test("escapa SOLO los metacaracteres reales de urlFilter (* | ^ \\)", () => {
    // `:` y `?` NO son especiales en urlFilter: escaparlos rompe el matching
    // (medido en Chrome real: la regla exacta con \: jamás aplicaba).
    assert.equal(dnrEscapeFilter("https://cdn.example.com/a.m3u8?x=1|y"), "https://cdn.example.com/a.m3u8?x=1\\|y");
    assert.equal(dnrEscapeFilter("a*b^c:d\\e"), "a\\*b\\^c:d\\\\e");
    assert.equal(dnrEscapeFilter("http://127.0.0.1:9999/v.mp4?t=1"), "http://127.0.0.1:9999/v.mp4?t=1");
  });

  test("texto plano queda intacto", () => {
    assert.equal(dnrEscapeFilter("cdn.example.com/path/file.mp4"), "cdn.example.com/path/file.mp4");
  });
});

describe("buildDnrAuthTarget", () => {
  test("host: filtro || sin escapar y cookieUrl real https", () => {
    const t = buildDnrAuthTarget({ type: "host", hostname: "CDN.Example.com" });
    assert.equal(t.filter, "||cdn.example.com");
    assert.equal(t.cookieUrl, "https://cdn.example.com/");
    assert.equal(t.hostRule, true);
    assert.equal(t.key, "host:cdn.example.com");
  });

  test("url exacta: escapada y anclada |url|", () => {
    const url = "https://cdn.example.com/a/b.m3u8?token=x|y";
    const t = buildDnrAuthTarget({ type: "url", url });
    assert.ok(t.filter.startsWith("|") && t.filter.endsWith("|"), t.filter);
    assert.ok(t.filter.includes("\\|"), "la | de la query debe ir escapada");
    assert.equal(t.cookieUrl, url);
    assert.equal(t.hostRule, false);
    assert.equal(t.key, `url:${url}`);
  });

  test("specs inválidas devuelven null (sin instalar reglas rotas)", () => {
    assert.equal(buildDnrAuthTarget(null), null);
    assert.equal(buildDnrAuthTarget({}), null);
    assert.equal(buildDnrAuthTarget({ type: "host", hostname: "" }), null);
    assert.equal(buildDnrAuthTarget({ type: "url", url: "" }), null);
    assert.equal(buildDnrAuthTarget({ type: "otro", url: "https://x/y" }), null);
  });
});
