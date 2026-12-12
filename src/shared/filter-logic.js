// filter-logic.js — Predicado puro de filtrado de items del panel.
/* global module, exports */
//
// Extraído de sortedItems() (panel.js) para que la lógica de visibilidad
// —qué se oculta y qué nunca— sea testeable sin DOM: el panel solo lee los
// valores de los inputs y construye el contexto; la decisión vive aquí.
//
// Filosofía (la misma que el tamaño desconocido): lo DESCONOCIDO nunca
// excluye. Un item sin tamaño/dimensiones no se oculta por filtros de
// tamaño/dimensiones, porque "no sé cuánto mide" no es "mide poco".

(function (global) {
  "use strict";

  // ctx: { tab, q, minKb, maxKb, minW, maxW, minH, maxH, ext, domain,
  //        hideSmall, orient, source, durMin, durMax, color, colorOf, nameOf }
  //   q: texto ya en minúsculas y recortado ("" sin filtro)
  //   nameOf(item): nombre visible para el termino de búsqueda
  //   orient: "" | "landscape" | "portrait" | "square" (tolerancia ±5%)
  //   source: "" | "network" | "dom" (derivado como methodBadge: source
  //     "network" explicito o "dom" en cualquier otro caso)
  //   color: [r,g,b] objetivo o null; colorOf(item) -> [r,g,b] | null
  //     (null = aun sin muestra: NO excluye; el panel analiza en segundo
  //     plano y el item se refiltra cuando la muestra existe)
  //   colorTolAbs: distancia media absoluta maxima admitida (0-255)
  function itemPassesFilters(item, ctx) {
    if (!item || !ctx) return false;
    if (item.type !== ctx.tab) return false;
    // Init segments de fMP4: metadata sin vídeo — no son descargables.
    if (item.method === "init") return false;
    // Componentes ya relacionados con su master: el panel muestra UNA
    // entrada por vídeo (el master).
    if (item.component) return false;

    const sizeKnown = item.sizeKB !== null && item.sizeKB !== undefined;
    if (sizeKnown && ctx.minKb > 0 && item.sizeKB < ctx.minKb) return false;
    if (sizeKnown && ctx.maxKb > 0 && item.sizeKB > ctx.maxKb) return false;
    if (sizeKnown && ctx.hideSmall && item.sizeKB > 0 && item.sizeKB < 10) return false;
    if (ctx.minW > 0 && item.w && item.w < ctx.minW) return false;
    if (ctx.maxW > 0 && item.w && item.w > ctx.maxW) return false;
    if (ctx.minH > 0 && item.h && item.h < ctx.minH) return false;
    if (ctx.maxH > 0 && item.h && item.h > ctx.maxH) return false;
    if (ctx.orient && item.w && item.h) {
      const ratio = item.w / item.h;
      if (ctx.orient === "landscape" && ratio <= 1.05) return false;
      if (ctx.orient === "portrait" && ratio >= 0.95) return false;
      if (ctx.orient === "square" && (ratio < 0.95 || ratio > 1.05)) return false;
    }
    if (ctx.source) {
      const src = item.source === "network" ? "network" : "dom";
      if (src !== ctx.source) return false;
    }
    if (ctx.durMin > 0 && item.durationSec && item.durationSec < ctx.durMin) return false;
    if (ctx.durMax > 0 && item.durationSec && item.durationSec > ctx.durMax) return false;
    if (ctx.color) {
      const avg = ctx.colorOf ? ctx.colorOf(item) : null;
      if (avg) {
        const dist = (Math.abs(avg[0] - ctx.color[0]) + Math.abs(avg[1] - ctx.color[1]) + Math.abs(avg[2] - ctx.color[2])) / 3;
        if (dist > (ctx.colorTolAbs ?? 77)) return false;
      }
    }
    if (ctx.ext && item.ext !== ctx.ext) return false;
    if (ctx.domain && !(item.domain || "").includes(ctx.domain)) return false;
    if (ctx.q) {
      const name = ctx.nameOf ? String(ctx.nameOf(item) || "") : "";
      const inName = name.toLowerCase().includes(ctx.q);
      const inUrl = String(item.url || "").toLowerCase().includes(ctx.q);
      if (!inName && !inUrl) return false;
    }
    return true;
  }

  global.OperantFilterLogic = { itemPassesFilters };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = global.OperantFilterLogic;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);

export const OperantFilterLogic = globalThis.OperantFilterLogic;
export const itemPassesFilters = globalThis.OperantFilterLogic.itemPassesFilters;
export default globalThis.OperantFilterLogic;
