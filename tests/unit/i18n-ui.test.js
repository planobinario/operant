// tests/unit/i18n-ui.test.js — Paridad es/en y cobertura de claves en el HTML.
// Reglas: (1) es y en tienen exactamente las mismas claves; (2) toda clave
// data-i18n* del HTML existe en ambos diccionarios; (3) toda clave del
// diccionario se usa en algún sitio (HTML, t() en JS, o es interna de
// apply/resolve). Una clave muerta o sin traducir es regresión silenciosa.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(resolve(ROOT, rel), "utf8");

function loadI18n(navigatorLanguage) {
  const sandbox = {
    console,
    navigator: { language: navigatorLanguage },
    document: {
      documentElement: {},
      title: "",
      querySelectorAll: () => [],
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("src/shared/i18n.js"), sandbox, { filename: "i18n.js" });
  return sandbox.OperantI18n;
}

describe("i18n UI — diccionario y cobertura", () => {
  const I18n = loadI18n("en-US");
  const { STRINGS } = I18n;

  test("paridad exacta de claves es/en, sin huecos", () => {
    assert.deepEqual(Object.keys(STRINGS.en).sort(), Object.keys(STRINGS.es).sort());
    for (const [lang, dict] of Object.entries(STRINGS)) {
      for (const [k, v] of Object.entries(dict)) {
        assert.ok(typeof v === "string" && v.trim(), `${lang}.${k} vacío`);
      }
    }
  });

  test("toda clave data-i18n del HTML existe en ambos", () => {
    const html = read("src/panel/panel.html") + read("src/panel/player.html");
    const keys = new Set([...html.matchAll(/data-i18n(?:-title|-aria|-ph)?="([a-z0-9_]+)"/g)].map((m) => m[1]));
    assert.ok(keys.size >= 80, `se esperaban muchas claves estáticas, hay ${keys.size}`);
    for (const k of keys) {
      assert.ok(STRINGS.es[k], `falta ${k} en es`);
      assert.ok(STRINGS.en[k], `falta ${k} en en`);
    }
  });

  test("toda clave del diccionario se usa (HTML, t() o interna)", () => {
    const html = read("src/panel/panel.html") + read("src/panel/player.html");
    const js = read("src/panel/panel.js") + read("src/panel/player.js") + read("src/content.js");
    const used = new Set([...html.matchAll(/data-i18n(?:-title|-aria|-ph)?="([a-z0-9_]+)"/g)].map((m) => m[1]));
    for (const m of js.matchAll(/\bt\("([a-z_]+)"/g)) used.add(m[1]);
    // Claves construidas por plantilla (counter_<tab>_<one|other>) y la
    // interna de apply() para document.title:
    for (const k of Object.keys(STRINGS.es)) {
      if (k.startsWith("counter_") && js.includes("counter_")) continue;
      if (k === "doc_title") continue;
      // Uso directo vía t("k") o como literal en un ternario/switch:
      assert.ok(used.has(k) || js.includes(`"${k}"`), `clave muerta en el diccionario: ${k}`);
    }
  });

  test("resolveLang: explícito manda; auto sigue al navegador (en -> en, resto -> es)", () => {
    assert.equal(I18n.resolveLang("en"), "en");
    assert.equal(I18n.resolveLang("es"), "es");
    assert.equal(loadI18n("en-US").resolveLang("auto"), "en");
    assert.equal(loadI18n("en-GB").resolveLang(undefined), "en");
    assert.equal(loadI18n("es-ES").resolveLang("auto"), "es");
    assert.equal(loadI18n("fr-FR").resolveLang("auto"), "es");
  });

  test("t(): sustituye vars, cae a es y luego a la clave", () => {
    assert.equal(I18n.t("en", "st_downloading", { name: "x.mp4" }), "Downloading x.mp4…");
    assert.equal(I18n.t("es", "st_downloading", { name: "x.mp4" }), "Descargando x.mp4…");
    assert.equal(I18n.t("en", "no_existe_esta_clave"), "no_existe_esta_clave");
  });
});
