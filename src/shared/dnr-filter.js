// dnr-filter.js — Construcción de filtros urlFilter para declarativeNetRequest.
/* global module, exports */
//
// Pura y testeada: aquí vive la distinción que causó una regresión real
// (escapar también el `||host` convertía la regla por host en un substring
// literal que jamás casaba, y sin anclas una URL que solo contuviera la
// objetivo en su query recibía igualmente Referer/Cookie).
//
//   - Regla por HOST: `||hostname` es sintaxis DNR (ancla de dominio) y va
//     SIN escapar; las cookies se piden con una URL real (https://host/).
//   - Regla por URL exacta: URL escapada (los metacaracteres del lenguaje
//     urlFilter son literales) y anclada `|url|` para que no case un
//     contenedor.

(function (global) {
  "use strict";

  // Escapa los metacaracteres del lenguaje urlFilter de declarativeNetRequest
  // para que la URL se trate como literal. SOLO `*`, `|`, `^` y `\` son
  // especiales en urlFilter (docs de Chrome). Escapar `:` o `?` — como
  // hacía la versión anterior — convierte el patrón en literal-con-barra y
  // la regla NO casa nunca contra URLs con puerto o query (medido en Chrome
  // real: exacta escapada jamás aplicaba el Referer; sin escapar, sí). Las
  // reglas exactas con tokens firmados (?token=...) eran justo las rotas.
  function dnrEscapeFilter(value) {
    return String(value).replace(/[*|^\\]/g, (ch) => `\\${ch}`);
  }

  // Devuelve {key, filter, cookieUrl, hostRule} listo para instalar:
  //  - {type:"url", url}     -> filtro exacto anclado, cookieUrl = url
  //  - {type:"host", hostname} -> filtro ||host sin escapar, cookieUrl https://host/
  function buildDnrAuthTarget(spec) {
    if (!spec || typeof spec !== "object") return null;
    if (spec.type === "host") {
      const hostname = String(spec.hostname || "").trim().toLowerCase();
      if (!hostname) return null;
      return {
        key: `host:${hostname}`,
        filter: `||${hostname}`,
        cookieUrl: `https://${hostname}/`,
        hostRule: true,
      };
    }
    if (spec.type === "url") {
      const url = String(spec.url || "");
      if (!url) return null;
      return {
        key: `url:${url}`,
        filter: `|${dnrEscapeFilter(url)}|`,
        cookieUrl: url,
        hostRule: false,
      };
    }
    return null;
  }

  global.OperantDnrFilter = { dnrEscapeFilter, buildDnrAuthTarget };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = global.OperantDnrFilter;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);

export const OperantDnrFilter = globalThis.OperantDnrFilter;
export const dnrEscapeFilter = globalThis.OperantDnrFilter.dnrEscapeFilter;
export const buildDnrAuthTarget = globalThis.OperantDnrFilter.buildDnrAuthTarget;
export default globalThis.OperantDnrFilter;
