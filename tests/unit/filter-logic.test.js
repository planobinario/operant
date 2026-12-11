// tests/unit/filter-logic.test.js — Predicado puro de filtrado del panel.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { itemPassesFilters } from "../../src/shared/filter-logic.js";

const baseCtx = {
  tab: "image",
  q: "",
  minKb: 0,
  minW: 0,
  minH: 0,
  ext: "",
  domain: "",
  hideSmall: false,
  nameOf: (it) => it.name || it.url,
};
const img = (over = {}) => ({
  url: "https://cdn.example.com/a.png",
  type: "image",
  ext: "png",
  domain: "cdn.example.com",
  sizeKB: 500,
  w: 800,
  h: 600,
  ...over,
});

describe("itemPassesFilters", () => {
  test("pasa un item normal sin filtros", () => {
    assert.equal(itemPassesFilters(img(), baseCtx), true);
  });

  test("tipo distinto e init/component excluidos siempre", () => {
    assert.equal(itemPassesFilters(img({ type: "video" }), baseCtx), false);
    assert.equal(itemPassesFilters(img({ method: "init" }), baseCtx), false);
    assert.equal(itemPassesFilters(img({ component: true }), baseCtx), false);
  });

  test("tamaño: desconocido nunca excluye; conocido menor sí", () => {
    assert.equal(itemPassesFilters(img({ sizeKB: null }), { ...baseCtx, minKb: 1000 }), true);
    assert.equal(itemPassesFilters(img({ sizeKB: 50 }), { ...baseCtx, minKb: 100 }), false);
    assert.equal(itemPassesFilters(img({ sizeKB: 150 }), { ...baseCtx, minKb: 100 }), true);
  });

  test("hideSmall: <10KB conocidos fuera; 0/desconocidos se quedan", () => {
    assert.equal(itemPassesFilters(img({ sizeKB: 5 }), { ...baseCtx, hideSmall: true }), false);
    assert.equal(itemPassesFilters(img({ sizeKB: 0 }), { ...baseCtx, hideSmall: true }), true);
    assert.equal(itemPassesFilters(img({ sizeKB: null, sizeUnknown: true }), { ...baseCtx, hideSmall: true }), true);
    assert.equal(itemPassesFilters(img({ sizeKB: 50 }), { ...baseCtx, hideSmall: true }), true);
  });

  test("dimensiones: desconocidas nunca excluyen", () => {
    assert.equal(itemPassesFilters(img({ w: 32, h: 32 }), { ...baseCtx, minW: 100 }), false);
    assert.equal(itemPassesFilters(img({ w: undefined, h: undefined }), { ...baseCtx, minW: 100, minH: 100 }), true);
    assert.equal(itemPassesFilters(img({ w: 800, h: 20 }), { ...baseCtx, minH: 100 }), false);
  });

  test("extensión y dominio son coincidencia exacta/substring", () => {
    assert.equal(itemPassesFilters(img(), { ...baseCtx, ext: "jpg" }), false);
    assert.equal(itemPassesFilters(img(), { ...baseCtx, ext: "png" }), true);
    assert.equal(itemPassesFilters(img(), { ...baseCtx, domain: "example" }), true);
    assert.equal(itemPassesFilters(img(), { ...baseCtx, domain: "other.com" }), false);
  });

  test("búsqueda casa por nombre (nameOf) o por URL, case-insensitive vía ctx.q", () => {
    const ctx = { ...baseCtx, q: "foto" };
    assert.equal(itemPassesFilters(img({ name: "Mi Foto" }), ctx), true);
    assert.equal(itemPassesFilters(img({ url: "https://x.com/foto-1.png" }), ctx), true);
    assert.equal(itemPassesFilters(img({ name: "otra" }), ctx), false);
  });

  test("entradas basura no rompen", () => {
    assert.equal(itemPassesFilters(null, baseCtx), false);
    assert.equal(itemPassesFilters(img(), null), false);
    assert.equal(itemPassesFilters({}, baseCtx), false);
  });
});
