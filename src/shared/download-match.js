// download-match.js — Localización del item de descarga recién creado.
//
// Por qué existe: la entrega por <a download> (panel) y por documento
// offscreen (SW) no devuelve un id — hay que encontrar el item que Chrome
// acaba de crear comparando contra la foto de ids previa y el nombre
// esperado (con la uniquificación de Chrome: "nombre (1).ext"). Puro y
// testeado: el polling inyecta searchFn.

/* global module, exports */
(function (global) {
  "use strict";

  function basenameOfPath(p) {
    return String(p || "").split(/[\\/]/).pop() || "";
  }

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // ¿El basename coincide con el esperado o con su variante uniquificada
  // de Chrome ("nombre (1).ext", "nombre (2).ext", ...)?
  function matchesExpectedName(actualBasename, expectedName) {
    if (!actualBasename || !expectedName) return false;
    if (actualBasename === expectedName) return true;
    const dot = expectedName.lastIndexOf(".");
    const stem = dot > 0 ? expectedName.slice(0, dot) : expectedName;
    const ext = dot > 0 ? expectedName.slice(dot) : "";
    return new RegExp(`^${escapeRegExp(stem)} \\(\\d+\\)${escapeRegExp(ext)}$`).test(actualBasename);
  }

  // Elige el candidato entre los items nuevos: primero los que casan por
  // nombre (desempate por tamaño esperado, luego el id más antiguo — el
  // primero en crearse); sin match por nombre, candidato único por tamaño;
  // en último término, el más antiguo (el llamador monitoriza y reporta).
  function pickNewDownloadItem(items, beforeIds, expectedName, expectedSize) {
    const fresh = (items || []).filter((d) => d && !beforeIds.has(d.id));
    if (!fresh.length) return null;
    const named = fresh.filter((d) => matchesExpectedName(basenameOfPath(d.filename), expectedName));
    const byAge = (a, b) => a.id - b.id;
    if (named.length) {
      if (expectedSize > 0) {
        const sized = named.filter((d) => d.totalBytes === expectedSize || d.fileSize === expectedSize);
        if (sized.length) return sized.sort(byAge)[0];
      }
      return named.sort(byAge)[0];
    }
    if (expectedSize > 0) {
      const sized = fresh.filter((d) => d.totalBytes === expectedSize || d.fileSize === expectedSize);
      if (sized.length === 1) return sized[0];
    }
    if (fresh.length === 1) return fresh[0];
    return fresh.sort(byAge)[0];
  }

  // Sondea hasta encontrar el item (con nombre esperado) o agotar el timeout.
  // Acepta antes un candidato único por tamaño aunque el nombre aún no sea
  // el definitivo (Chrome puede estar materializando el destino).
  async function waitForNewDownload({ searchFn, beforeIds, filename, size = 0, timeoutMs = 15000, intervalMs = 250 }) {
    const t0 = Date.now();
    for (;;) {
      const items = await searchFn().catch(() => []);
      const fresh = (items || []).filter((d) => d && !beforeIds.has(d.id));
      const named = fresh.filter((d) => matchesExpectedName(basenameOfPath(d.filename), filename));
      if (named.length) {
        if (size > 0) {
          const sized = named.filter((d) => d.totalBytes === size || d.fileSize === size);
          if (sized.length) return sized.sort((a, b) => a.id - b.id)[0];
        }
        return named.sort((a, b) => a.id - b.id)[0];
      }
      if (size > 0) {
        const sized = fresh.filter((d) => d.totalBytes === size || d.fileSize === size);
        if (sized.length === 1) return sized[0];
      }
      if (Date.now() - t0 >= timeoutMs) {
        return fresh.length ? pickNewDownloadItem(items, beforeIds, filename, size) : null;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  global.OperantDownloadMatch = {
    basenameOfPath,
    matchesExpectedName,
    pickNewDownloadItem,
    waitForNewDownload,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = global.OperantDownloadMatch;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);

export const OperantDownloadMatch = globalThis.OperantDownloadMatch;
export const basenameOfPath = globalThis.OperantDownloadMatch.basenameOfPath;
export const matchesExpectedName = globalThis.OperantDownloadMatch.matchesExpectedName;
export const pickNewDownloadItem = globalThis.OperantDownloadMatch.pickNewDownloadItem;
export const waitForNewDownload = globalThis.OperantDownloadMatch.waitForNewDownload;
export default globalThis.OperantDownloadMatch;
