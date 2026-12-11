// context-menu.js — Menú contextual de Operant (clic derecho en la página).
/* global module, exports */
//
// La otra puerta de entrada que todo competidor (FetchV, ImageEye) tiene y
// el panel no cubre: "descargar ESTO" sin abrir el panel y cazar la tarjeta
// entre cientos. La decisión de qué hacer con un clic es lógica pura y
// testeable; el SW solo la cablea a las APIs del navegador.

(function (global) {
  "use strict";

  const MENU_DOWNLOAD = "operant-download";
  const MENU_PANEL = "operant-open-panel";
  const MENU_SCREENREC = "operant-screenrec";

  // Títulos localizados (chrome.i18n en el SW/panel; en Node/tests, el
  // fallback en español, que es el default_locale del manifest).
  function menuTitle(key, fallback) {
    try {
      const msg = global.chrome?.i18n?.getMessage?.(key);
      return msg || fallback;
    } catch {
      return fallback;
    }
  }

  function buildMenuSpecs() {
    return [
      {
        id: MENU_DOWNLOAD,
        title: menuTitle("menu_download", "Descargar con Operant"),
        contexts: ["image", "video", "audio", "link"],
      },
      {
        id: MENU_PANEL,
        title: menuTitle("menu_panel", "Abrir panel de Operant"),
        contexts: ["page", "image", "video", "audio", "link"],
      },
      {
        id: MENU_SCREENREC,
        title: menuTitle("menu_screenrec", "Grabar pantalla de la pestaña con Operant"),
        contexts: ["page", "video"],
      },
    ];
  }

  // Alta idempotente: removeAll antes de crear evita duplicados en updates.
  function createMenus(contextMenusApi) {
    if (!contextMenusApi?.create) return false;
    try {
      const create = () => {
        for (const spec of buildMenuSpecs()) {
          try {
            contextMenusApi.create(spec);
          } catch {
            /* id ya existente en esta sesión: se ignora */
          }
        }
      };
      if (typeof contextMenusApi.removeAll === "function") {
        const done = contextMenusApi.removeAll();
        if (done && typeof done.then === "function") return done.then(create).then(() => true);
        create();
      } else {
        create();
      }
      return true;
    } catch {
      return false;
    }
  }

  // Decisión pura desde el info del clic. Devuelve:
  //   { action: "download", url } | { action: "panel" } | null
  // "download" solo con URL descargable real (src del medio o del enlace);
  // cualquier otro caso degrada a abrir el panel (el contenido está en el
  // escaneo de la pestaña) en vez de fallar en silencio.
  function menuCommandFromClick(info) {
    if (!info || typeof info !== "object") return null;
    if (info.menuItemId === MENU_DOWNLOAD) {
      const url = info.srcUrl || info.linkUrl || "";
      if (typeof url === "string" && /^(https?:|blob:|data:)/i.test(url)) {
        return { action: "download", url };
      }
      return { action: "panel" };
    }
    if (info.menuItemId === MENU_PANEL) return { action: "panel" };
    if (info.menuItemId === MENU_SCREENREC) return { action: "screenrec" };
    return null;
  }

  // ¿Es un fichero directo descargable tal cual (sin yt-dlp ni mux)?
  // Manifests y streams NO: esos van al panel, donde se parsean/muxean con
  // la maquinaria completa. Data/blob tampoco por esta vía (no hay contexto
  // de página que los resuelva desde el SW).
  const DIRECT_EXT = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico|tiff?|heic|jxl|mp4|webm|mov|mkv|m4v|ogv|3gp|mp3|m4a|aac|wav|ogg|oga|flac|opus|pdf|zip|rar|7z|tar|gz|bz2|xz|docx?|xlsx?|pptx?|epub|apk|dmg|iso|txt|md|json|csv)(?:[?#]|$)/i;
  function isDirectDownloadUrl(url) {
    if (!/^https?:/i.test(url || "")) return false;
    let pathname = "";
    try {
      pathname = new URL(url).pathname;
    } catch {
      return false;
    }
    return DIRECT_EXT.test(pathname);
  }

  const OperantContextMenu = {
    MENU_DOWNLOAD,
    MENU_PANEL,
    MENU_SCREENREC,
    buildMenuSpecs,
    createMenus,
    menuCommandFromClick,
    isDirectDownloadUrl,
  };
  global.OperantContextMenu = OperantContextMenu;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = OperantContextMenu;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);

export const OperantContextMenu = globalThis.OperantContextMenu;
export default globalThis.OperantContextMenu;
