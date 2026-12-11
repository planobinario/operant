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

  // ctx: { tab, q, minKb, minW, minH, ext, domain, hideSmall, nameOf }
  //   q: texto ya en minúsculas y recortado ("" sin filtro)
  //   nameOf(item): nombre visible para el termino de búsqueda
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
    if (sizeKnown && ctx.hideSmall && item.sizeKB > 0 && item.sizeKB < 10) return false;
    if (ctx.minW > 0 && item.w && item.w < ctx.minW) return false;
    if (ctx.minH > 0 && item.h && item.h < ctx.minH) return false;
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
