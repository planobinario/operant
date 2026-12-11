// classify.js — Clasificador/extractor de extensión para el CONTENT SCRIPT.
//
// Por qué existe este fichero si media-core.js ya clasifica: media-core.js es
// un ES module (termina en `export ...`) y un content script clásico no puede
// cargarlo sin SyntaxError. La lógica de aquí es la MISMA que la de
// media-core (pathname-only, criterio para `.ts`, parámetros de formato
// conocidos) y la sincronía se verifica por test de corpus
// (tests/unit/media-core.test.js: "classify.js y media-core clasifican igual"):
// si divergen, la CI se pone roja en vez de degradar en silencio.
//
// Se carga como script clásico ANTES de content.js (ver manifest.json) y
// expone globalThis.OperantClassify. Sin chrome.* ni DOM: lógica pura.

(function (global) {
  "use strict";

  const EXT_PATH = {
    image: /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico|tiff?|heic|heif|jxl)$/i,
    video: /\.(mp4|webm|mkv|avi|mov|m4v|m3u8|mpd|ogv|3gp|flv|wmv)$/i,
    audio: /\.(mp3|m4a|aac|wav|ogg|oga|flac|opus|wma|aiff?)$/i,
    file: /\.(pdf|zip|rar|7z|tar|gz|bz2|xz|docx?|xlsx?|pptx?|epub|apk|exe|msi|dmg|iso|txt|md|json|csv)$/i,
  };

  const TS_SOURCE_HINT = /(?:^|[?&])(?:type|kind)=?(?:typescript|source|script)\b/i;
  const FORMAT_PARAMS = ["format", "fm", "output", "f", "ext", "type"];

  function decodeURIComponentSafe(s) {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  }

  function classifyExt(url) {
    let pathname = "";
    let search = "";
    try {
      const u = new URL(url);
      pathname = decodeURIComponentSafe(u.pathname);
      search = u.search;
    } catch {
      pathname = String(url || "").split(/[?#]/)[0];
    }

    for (const [kind, re] of Object.entries(EXT_PATH)) {
      if (re.test(pathname)) return kind;
    }

    if (/\.ts$/i.test(pathname) && !TS_SOURCE_HINT.test(search)) {
      if (/(?:^|\/)(?:src|lib|types|typings|node_modules|dist|build)\//i.test(pathname)) return "file";
      return "video";
    }
    if (/\.ts$/i.test(pathname) && TS_SOURCE_HINT.test(search)) return "file";

    if (search) {
      for (const key of FORMAT_PARAMS) {
        const m = new RegExp(`[?&]${key}=([^&#]+)`, "i").exec(search);
        if (!m) continue;
        const value = decodeURIComponentSafe(m[1]).replace(/^\./, "").toLowerCase();
        for (const [kind, re] of Object.entries(EXT_PATH)) {
          if (re.test(`.${value}`)) return kind;
        }
      }
    }

    return null;
  }

  function extOf(url) {
    try {
      const m = new URL(url).pathname.match(/\.([a-z0-9]+)(?:$|[?#])/i);
      return m ? m[1].toLowerCase() : "";
    } catch {
      return "";
    }
  }

  global.OperantClassify = { classifyExt, extOf };
})(typeof globalThis !== "undefined" ? globalThis : this);
