// tests/unit/i18n.test.js — Locales del manifiesto: paridad es/en y referencias vivas.
// Un __MSG_x__ sin clave en default_locale deja el nombre de la extensión
// como literal "__MSG_app_name__" en la tienda: este test lo hace imposible.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const readJson = (rel) => JSON.parse(readFileSync(resolve(ROOT, rel), "utf8"));

describe("i18n del manifiesto", () => {
  const manifest = readJson("src/manifest.json");
  const es = readJson("src/_locales/es/messages.json");
  const en = readJson("src/_locales/en/messages.json");

  test("default_locale existe y su messages.json es válido", () => {
    assert.equal(manifest.default_locale, "es");
    assert.ok(existsSync(resolve(ROOT, "src/_locales/es/messages.json")));
    assert.ok(existsSync(resolve(ROOT, "src/_locales/en/messages.json")));
  });

  test("es y en tienen exactamente las mismas claves, con message no vacío", () => {
    assert.deepEqual(Object.keys(en).sort(), Object.keys(es).sort());
    for (const [locale, table] of [["es", es], ["en", en]]) {
      for (const [key, entry] of Object.entries(table)) {
        assert.ok(entry && typeof entry.message === "string" && entry.message.trim(), `${locale}.${key} sin message`);
        assert.ok(!entry.message.includes("__MSG_"), `${locale}.${key} no debe anidar referencias`);
      }
    }
  });

  test("toda referencia __MSG__ del manifest resuelve en ambos locales", () => {
    const refs = new Set();
    const walk = (v) => {
      if (typeof v === "string") for (const m of v.matchAll(/__MSG_([A-Za-z0-9_]+)__/g)) refs.add(m[1]);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(manifest);
    assert.ok(refs.size >= 3, "se esperaban al menos name/description/action");
    for (const key of refs) {
      assert.ok(es[key], `falta ${key} en es`);
      assert.ok(en[key], `falta ${key} en en`);
    }
  });

  test("los títulos del menú contextual son claves i18n conocidas", () => {
    for (const key of ["menu_download", "menu_panel", "menu_screenrec"]) {
      assert.ok(es[key] && en[key], `falta clave de menú ${key}`);
    }
  });
});
