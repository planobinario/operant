// background.js — Service worker de Operant.
// Responsabilidades:
//   1. Abrir el side panel al hacer clic en el icono (chrome.sidePanel).
//   2. Capturar streams de red con webRequest (m3u8, mpd, mp4… que no están en el DOM).
//   3. Centralizar el estado por pestaña y enriquecer items con tamaño (HEAD).
//   4. Comunicarse con el host nativo (yt-dlp/ffmpeg) vía Native Messaging.

// ÚNICA FUENTE DE VERDAD de detección/descarga (compartida con el panel).
import { OperantMedia } from "./shared/media-core.js";
// Construcción de filtros DNR (host sin escapar / URL exacta anclada):
// lógica pura testeada en tests/unit/dnr-filter.test.js.
import { buildDnrAuthTarget } from "./shared/dnr-filter.js";
// Localización del item creado por el <a download> del documento offscreen.
import { waitForNewDownload } from "./shared/download-match.js";
// Ruta rápida HLS 100% en navegador (mismo motor que ejecuta el panel):
// parseo m3u8 + fetch paralelo + AES-128 (WebCrypto) + concat fMP4/TS.
import { HLSFast } from "./shared/hls-fast.js";
// ÚNICA FUENTE DE VERDAD de nombres de archivo (compartida con el panel).
// Todo lo que va a chrome.downloads.download({filename}) pasa por aquí.
import {
  sanitizeFileName,
  basenameFromUrl,
  filenameFromResponse,
  mimeToExt,
  ensureExtension,
} from "./shared/filename.js";
// Punto de entrada del panel lateral. La build de Firefox sustituye este
// import por ./panel-entry-gecko.js (ver scripts/build-firefox.mjs).
import { setupPanelOnInstalled, openPanelForWindow } from "./panel-entry-chromium.js";
import { OperantContextMenu } from "./shared/context-menu.js";
import {
  buildRequest,
  negotiate,
  nextRequestId,
  parseResponse,
} from "./shared/native-protocol.js";

const NATIVE_HOST = "com.operant.native_host";
const MAX_ITEMS_PER_TAB = 4000;

// --- Anti-hotlink genérico (no hardcodeado por sitio) ---
// El fetch DESDE la página a un CDN cross-origin que NO manda
// Access-Control-Allow-Origin muere por CORS, y el fetch del SW sin Referer da
// 403/410. Solución de raíz: el SW hace el fetch (sin CORS con <all_urls>) y
// declarativeNetRequest le inyecta el Referer REAL de la página, en una regla
// por descarga (se elimina al terminar). Así funciona con cualquier CDN con
// anti-hotlink sin lista de sitios.
//
// TRES CORRECCIONES IMPORTANTES sobre la implementación anterior:
//
// 1. `updateSessionRules` en lugar de `updateDynamicRules`. Las reglas
//    dinámicas SOBREVIVEN a reinicios del navegador y a actualizaciones de la
//    extensión, pero la intención documentada era "regla EFÍMERA". Con
//    updateDynamicRules, cualquier fuga (un service worker terminado a mitad de
//    una descarga no ejecuta su `finally`) dejaba un Referer obsoleto inyectado
//    en peticiones de la extensión de forma indefinida. Las de sesión se
//    limpian al cerrar el navegador y al instalar una versión nueva.
//
// 2. `urlFilter` con la URL ESCAPADA. `urlFilter` es un lenguaje de patrón
//    (caracteres especiales: * | ^ : ? - \), no un literal. Con la URL cruda un
//    `?` —presente en toda URL firmada— era comodín, y un `|` legal en un
//    query partía el filtro en un OR de dos patrones, con lo que el Referer de
//    la página acababa en URLs no pretendidas.
//
// 3. IDs de un contador con anillo, no un hash de la URL. El hash colapsaba en
//    999 ranuras (≈3 % de colisión con 8 descargas en vuelo) y una colisión
//    hacía que una descarga BORRARA la regla Referer de otra: 403 en un
//    archivo diferente, con el `finally` de una borrando la de la otra.

// Espacio de IDs. Las session rules de Chrome admiten 5000; se deja margen
// para no agotar la cuota en versiones antiguas, donde se comparte con las
// dinámicas.
const DNR_RULE_BASE = 7000;
const DNR_RULE_SPACE = 4000;

// Clave -> id de regla vivo. Una sola autoridad para los dos tipos de regla
// (por URL y por host), con lo que no pueden colisionar entre sí.
const dnrAuthRules = new Map();
let dnrNextRuleId = DNR_RULE_BASE + 1;

// Barrido al despertar: las reglas de sesión sobreviven al SW (viven en el
// proceso del navegador) pero nuestro Map de ids no. Sin barrido, una
// descarga interrumpida por la muerte del SW dejaría su Referer/Cookie vivo
// hasta cerrar el navegador. Se retiran solo las nuestras (initiatorDomains
// = nuestro id), nunca reglas de otras extensiones.
try {
  chrome.declarativeNetRequest?.getSessionRules?.().then(async (rules) => {
    const mine = (rules || [])
      .filter((r) => (r.condition?.initiatorDomains || []).includes(chrome.runtime.id))
      .map((r) => r.id)
      .filter((id) => typeof id === "number" && id > DNR_RULE_BASE && id <= DNR_RULE_BASE + DNR_RULE_SPACE);
    if (mine.length) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: mine });
    }
  }).catch(() => {});
} catch {
  /* sin DNR en este navegador */
}

// Barrido OPFS del SW al despertar: los temporales de descargas del SW
// (operant-hls-sw) de una encarnacion muerta quedan huerfanos para siempre
// si el job murio con el SW (kill por inactividad). Al despertar no hay
// ningun job en curso en ESTA encarnacion: seguro borrarlos todos.
try {
  if (navigator.storage?.getDirectory) {
    const sweepStart = Date.now();
    navigator.storage.getDirectory().then(async (root) => {
      const dir = await root.getDirectoryHandle("operant-hls-sw", { create: false }).catch(() => null);
      if (!dir) return;
      for await (const [name] of dir.entries()) {
        // Solo huerfanos de encarnaciones anteriores: un job que haya
        // despertado a este SW y creado su temporal a mitad del barrido
        // tiene timestamp >= sweepStart y no debe borrarse en plena descarga.
        const m = /^job-(\d+)-/.exec(name);
        if (m && Number(m[1]) >= sweepStart) continue;
        await dir.removeEntry(name).catch(() => {});
      }
    }).catch(() => {});
  }
} catch {
  /* sin OPFS en este navegador */
}

function allocDnrRuleId() {
  if (dnrNextRuleId >= DNR_RULE_BASE + DNR_RULE_SPACE) {
    // Anillo agotado (no ocurre en uso real: ~20 reglas vivas). Se reinicia el
    // contador; los IDs reutilizados sustituyen a las reglas anteriores, y
    // todas son de sesión, así que no queda estado persistente que corromper.
    dnrNextRuleId = DNR_RULE_BASE + 1;
  }
  return dnrNextRuleId++;
}

// dnrEscapeFilter/buildDnrAuthTarget viven en shared/dnr-filter.js (puros y
// testeados): la regla por host NO se escapa (||host es sintaxis DNR) y la
// exacta va escapada y anclada |url| — ver ese módulo para el porqué.

// Cabecera Cookie para una URL, si el usuario ha concedido el permiso
// `cookies`. Es la ÚNICA vía bajo MV3 para reenviar cookies HttpOnly en un
// fetch del service worker: el content script no puede leerlas y el service
// worker no las ve sin ese permiso. Sin permiso devuelve "" y el
// comportamiento es el de siempre (credentials:"include" + Referer).
const COOKIE_HEADER_MAX = 3800; // límite típico de servidor para una cabecera

async function cookieHeaderFor(url) {
  if (typeof chrome === "undefined" || !chrome.cookies) return "";
  try {
    const cookies = await chrome.cookies.getAll({ url });
    if (!cookies || !cookies.length) return "";
    const parts = [];
    let len = 0;
    for (const c of cookies) {
      const piece = `${c.name}=${c.value}`;
      if (len + piece.length + 2 > COOKIE_HEADER_MAX) break;
      parts.push(piece);
      len += piece.length + 2;
    }
    return parts.join("; ");
  } catch {
    return "";
  }
}

// Estado del permiso opcional `cookies`. Se cachea para no consultarlo en cada
// descarga; chrome.cookies ya es undefined sin el permiso, así que este valor
// solo se usa para decidir si merece la pena construir la cabecera Cookie.
let cookiesPermGranted = false;
async function hasCookiesPermission() {
  try {
    cookiesPermGranted = await chrome.permissions.contains({ permissions: ["cookies"] });
  } catch {
    cookiesPermGranted = false;
  }
  return cookiesPermGranted;
}

// Inyecta Referer (y Cookie si hay permiso) en las peticiones de la extensión
// hacia una URL o un host. `key` identifica la regla viva para poder retirarla.
// Lock por clave: dos installs concurrentes de la misma URL/host se leian
// el mapa antes de escribirlo (ambos veian "no existe") y acababan con dos
// reglas vivas y conteos cruzados (403 intermitente al retirar el primero).
const dnrLocks = new Map();
async function withDnrKeyLock(key, fn) {
  const prev = dnrLocks.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  const chain = prev.then(() => mine);
  dnrLocks.set(key, chain);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (dnrLocks.get(key) === chain) dnrLocks.delete(key);
  }
}

function dnrInstallAuthRule(key, target, referer) {
  return withDnrKeyLock(key, () => dnrInstallAuthRuleLocked(key, target, referer));
}

async function dnrInstallAuthRuleLocked(key, target, referer) {
  if (!chrome.declarativeNetRequest) return false;
  // Refcount por clave: dos operaciones concurrentes sobre la misma URL/host
  // compartian regla, y el finally de la primera la retiraba bajo la segunda
  // (fetch sin referer a mitad de vuelo -> 403 intermitente medido). Mismo
  // referer: se comparte; distinto referer: se sustituye la regla viva.
  const wanted = referer || "";
  const existing = dnrAuthRules.get(key);
  if (existing) {
    if (existing.referer === wanted) {
      existing.refs++;
      return true;
    }
    dnrAuthRules.delete(key);
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [existing.id] });
    } catch { /* se instala la nueva igualmente */ }
  }
  const headers = [];
  if (referer) headers.push({ header: "Referer", operation: "set", value: referer });
  if (await hasCookiesPermission()) {
    // Las cookies se piden con una URL REAL: para reglas por host el filtro
    // es `||host` (no es una URL: chrome.cookies.getAll lo rechazaría siempre).
    const cookie = await cookieHeaderFor(target.cookieUrl);
    if (cookie) headers.push({ header: "Cookie", operation: "set", value: cookie });
  }
  if (!headers.length) return false;

  const id = allocDnrRuleId();
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [
        {
          id,
          priority: 1,
          action: { type: "modifyHeaders", requestHeaders: headers },
          condition: {
            initiatorDomains: [chrome.runtime.id], // solo peticiones de la extensión
            resourceTypes: ["xmlhttprequest", "media", "other"],
            isUrlFilterCaseSensitive: true,
            urlFilter: target.filter,
          },
        },
      ],
    });
    dnrAuthRules.set(key, { id, referer: wanted, refs: 1 });
    return true;
  } catch (e) {
    console.log(`[operant-sw] DNR rule failed (${String(key).slice(0, 80)}): ${String(e?.message || e)}`);
    return false;
  }
}

function dnrRemoveAuthRule(key) {
  return withDnrKeyLock(key, () => dnrRemoveAuthRuleLocked(key));
}

async function dnrRemoveAuthRuleLocked(key) {
  if (!chrome.declarativeNetRequest) return;
  const entry = dnrAuthRules.get(key);
  if (!entry) return;
  entry.refs--;
  if (entry.refs > 0) return; // otra operacion concurrente aun la necesita
  dnrAuthRules.delete(key);
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [entry.id] });
  } catch {
    /* la regla desaparece igualmente al cerrar el navegador */
  }
}

// Regla por URL exacta (filtro escapado y anclado, vía shared/dnr-filter.js).
function dnrSetAuthRule(url, referer) {
  const target = buildDnrAuthTarget({ type: "url", url });
  if (!target) return Promise.resolve(false);
  return dnrInstallAuthRule(target.key, target, referer);
}
function dnrClearAuthRule(url) {
  return dnrRemoveAuthRule(`url:${url}`);
}

// Regla por HOST: cubre los cientos de segmentos de un m3u8 sin crear una
// regla por segmento, que agotaría la cuota y sería O(n) mensajes.
function dnrSetRefererHostRule(hostname, referer) {
  const target = buildDnrAuthTarget({ type: "host", hostname });
  if (!target) return Promise.resolve(false);
  return dnrInstallAuthRule(target.key, target, referer);
}
function dnrClearRefererHostRule(hostname) {
  return dnrRemoveAuthRule(`host:${hostname}`);
}

// Mantiene viva una regla de auth durante toda la operación `fn` y la retira al
// terminar (éxito, error o cancelación). Esto es lo que permite que la descarga
// DIRECTA con chrome.downloads.download funcione contra CDN con anti-hotlink:
// esa petición la hace el gestor de descargas del navegador —que sí lleva las
// cookies del perfil— pero sin Referer, que es justo lo que muchos CDNs
// comprueban. La regla cubre `initiatorDomains: [extensión]`, que incluye las
// peticiones iniciadas por el gestor de descargas de la extensión.
async function withDnrAuth(url, pageUrl, fn) {
  if (!pageUrl || !/^https?:/i.test(url || "")) return fn();
  const installed = await dnrSetAuthRule(url, pageUrl);
  try {
    return await fn();
  } finally {
    if (installed) await dnrClearAuthRule(url);
  }
}


// Construye la lista de URLs a descargar para un track DASH: init segment
// (si existe) + todos los media segments del .mpd. Si el parser no generó
// segmentos (manifiesto sin SegmentTemplate), usa la URL única del track.
function buildSegList(q) {
  if (q && Array.isArray(q.segments) && q.segments.length) {
    const list = [];
    if (q.initUrl) list.push(q.initUrl);
    for (const s of q.segments) list.push(s);
    return list;
  }
  return q && q.url ? [q.url] : [];
}

// --- Estado por pestaña ---
const tabs = new Map(); // tabId -> { items: [], seenNetwork: Set<string> }
const sizeCache = new Map(); // url -> sizeKB

// Secuencia global de detección (ORDEN ESTABLE DE RAÍZ): cada item recibe un
// seq MONOTONO una sola vez, en el momento en que entra al estado central.
// El panel ordena por este seq: es inmutable ante re-escaneos, mezclas y
// actualizaciones de tamaño — el orden de aparición nunca "salta" al volver
// de una pestaña a otra (los _idx reasignados por mensaje eran la causa raíz).
let seqCounter = 1;
function nextSeq() {
  return seqCounter++;
}
function withSeq(item) {
  if (item && item.seq === undefined) item.seq = nextSeq();
  return item;
}

// Fusiona el item entrante con el ya conocido SIN degradarlo.
//
// El orden de llegada importa: el mismo recurso puede llegar por `webRequest`
// (source "network") y luego por el escaneo del DOM (source "dom"), porque
// hls.js pide el .m3u8 por XHR y su URL también aparece referenciada en la
// página. Antes la fusión era un `set` incondicional por URL, así que el
// segundo arrival BORRABA al primero: el item se quedaba sin `method`,
// sin tamaño, y con `source: "dom"`. Para un manifiesto HLS eso es peor que
// perder información: `method: "manifest"` es lo que hace que el panel ofrezca
// parseo nativo en vez de caer a yt-dlp.
//
// Regla: `network` es más rico que `dom` (demuestra que la descarga ocurrió de
// verdad y trae tamaño y método). Gana el más rico; el otro solo rellena campos
// que faltan.
function mergeItem(existing, incoming) {
  const a = existing || null;
  const b = incoming || null;
  if (!a) return withSeq(b);
  if (!b) return a;
  const netFirst = a.source === "network" && b.source !== "network";
  const netSecond = b.source === "network" && a.source !== "network";
  if (!netFirst && !netSecond) return withSeq(b);
  const winner = netFirst ? a : b;
  const loser = netFirst ? b : a;
  // Se conservan los campos que el ganador tiene vacíos y el otro conoce.
  const out = { ...loser, ...winner };
  for (const k of ["sizeKB", "sizeUnknown", "ext", "domain", "method"]) {
    if (out[k] === undefined || out[k] === null || out[k] === "") {
      if (loser[k] !== undefined && loser[k] !== null && loser[k] !== "") out[k] = loser[k];
    }
  }
  if (out.sizeKB === null && loser.sizeKB !== undefined) out.sizeKB = loser.sizeKB;
  return withSeq(out);
}

function ensureTab(tabId) {
  if (!tabs.has(tabId)) {
    tabs.set(tabId, { items: [], seenNetwork: new Set() });
  }
  return tabs.get(tabId);
}

function keyFor(tabId) {
  return `tab_${tabId}`;
}

async function persistTab(tabId) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  try {
    await chrome.storage.session.set({ [keyFor(tabId)]: tab.items.slice(0, MAX_ITEMS_PER_TAB) });
  } catch {
    /* cuota excedida o SW durmiendo: ignorar */
  }
}

// --- Fase 1: Side Panel API ---
// --- Punto de entrada del panel lateral ---
//
// La implementación NO está aquí sino en `panel-entry-chromium.js`, y la build de
// Firefox la sustituye por `panel-entry-gecko.js`. Motivo: `chrome.sidePanel`
// es una API exclusiva de Chromium, y cualquier referencia a ella en el paquete
// de Firefox la marca addons-linter como UNSUPPORTED_API. Aislarlo por target
// deja el código correcto en ambos navegadores SIN tener que ocultar la
// referencia para silenciar al linter.
//
// Lo que sí había era un bug real: la versión anterior llamaba a
// `chrome.sidePanel.setPanelBehavior(...)` dentro de un `.catch(() => {})` que
// se tragaba el `TypeError`, de modo que en Firefox la extensión se instalaba y
// el icono de la barra no abría nada, sin un solo error visible.
chrome.runtime.onInstalled.addListener(() => {
  setupPanelOnInstalled();
  OperantContextMenu.createMenus(chrome.contextMenus);
  chrome.storage.local.get(["autoDetect"]).then((data) => {
    if (data.autoDetect === undefined) chrome.storage.local.set({ autoDetect: true });
  }).catch(() => {});
});

// Menú contextual: descarga directa si el medio es un fichero descargable
// tal cual (con Referer de la página vía DNR y final monitorizado); en
// cualquier otro caso (streams, blob:, página) abre el panel, donde el
// escaneo de la pestaña ya contiene el contenido listo para descargar.
try {
  chrome.contextMenus?.onClicked.addListener(async (info, tab) => {
    const cmd = OperantContextMenu.menuCommandFromClick(info);
    if (!cmd) return;
    if (cmd.action === "download" && OperantContextMenu.isDirectDownloadUrl(cmd.url)) {
      const pageUrl = tab?.url || "";
      const name = safeDownloadName("", cmd.url, urlExt(cmd.url).replace(/^\./, ""));
      await withDnrAuth(cmd.url, pageUrl, async () => {
        const id = await chrome.downloads.download({ url: cmd.url, filename: name, conflictAction: "uniquify" });
        const r = await monitorDownloadId(id);
        if (!r.ok) throw new Error(r.error);
        return r;
      }).catch(() => {});
      return;
    }
    if (cmd.action === "screenrec") {
      // El clic en el menú cuenta como invocación en la pestaña (activeTab
      // temporal). Se abre el panel y se le avisa; si el panel aún no
      // existía, queda la bandera de sesión para su init.
      await openPanelForWindow(tab?.windowId);
      try {
        await chrome.storage.session.set({ operantPendingScreenRec: tab?.id ?? null });
      } catch {}
      try {
        await chrome.runtime.sendMessage({ type: "screenrec-start" });
      } catch {
        /* panel recién abierto: lo recoge la bandera al iniciar */
      }
      return;
    }
    await openPanelForWindow(tab?.windowId);
  });
} catch {
  /* sin menú contextual en este navegador */
}

// Badge con el nº de medios de la pestaña activa (acento de marca).
chrome.action.setBadgeBackgroundColor({ color: "#f2554d" }).catch(() => {});
chrome.action.setBadgeTextColor({ color: "#ffffff" }).catch(() => {});

function updateBadge(tabId) {
  const tab = tabs.get(tabId);
  const n = tab ? tab.items.length : 0;
  chrome.action.setBadgeText({ tabId, text: n > 0 ? String(n) : "" }).catch(() => {});
}

// Limpieza al cerrar pestañas.
chrome.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  chrome.storage.session.remove(keyFor(tabId)).catch(() => {});
});

// --- Aislamiento por navegación (Bug 1): al navegar a otra URL se borra el
// estado anterior del tabId ANTES de que llegue el nuevo escaneo. frameId 0
// = navegación del documento principal (no de iframes). Se cubre también la
// navegación SPA (onHistoryStateUpdated: pushState sin recarga de documento),
// donde el content script sigue vivo y su store local debe reiniciarse.
chrome.webNavigation?.onCommitted.addListener(
  (details) => {
    if (details.frameId !== 0) return;
    const tabId = details.tabId;
    const oldCount = tabs.get(tabId)?.items.length ?? 0;
    tabs.delete(tabId); // reinicia items + seenNetwork
    console.log(
      `[operant-sw] NAVIGATION tabId=${tabId} oldItems=${oldCount} url=${details.url.slice(0, 90)} (onCommitted)`
    );
    chrome.storage.session.remove(keyFor(tabId)).catch(() => {});
    updateBadge(tabId); // el badge no debe quedar rancio tras navegar
    // Avisa al panel para que no muestre la caché vieja mientras escanea.
    chrome.runtime
      .sendMessage({ type: "tab-navigated", tabId, url: details.url })
      .catch(() => {});
  },
  { url: [{ schemes: ["http", "https"] }] }
);

chrome.webNavigation?.onHistoryStateUpdated.addListener(
  (details) => {
    if (details.frameId !== 0) return;
    const tabId = details.tabId;
    console.log(
      `[operant-sw] SPA-NAV tabId=${tabId} url=${details.url.slice(0, 90)} (onHistoryStateUpdated)`
    );
    // SPA: el content script sigue vivo. Se le pide reiniciar su store para
    // no arrastrar items de la vista anterior. Y se limpia TAMBIÉN el estado
    // del SW: antes solo se limpiaba el content, y el siguiente media-updated
    // fusionaba sobre los items viejos → el panel mostraba la unión de todas
    // las rutas visitadas.
    const tab = tabs.get(tabId);
    if (tab) {
      tab.items = [];
      tab.seenNetwork.clear();
      persistTab(tabId);
    }
    chrome.tabs.sendMessage(tabId, { type: "reset-state" }).catch(() => {});
    updateBadge(tabId);
  },
  { url: [{ schemes: ["http", "https"] }] }
);

// --- Fase 2: captura de red con webRequest (observación, sin bloquear) ---
const MEDIA_REQUEST_TYPES = new Set(["media", "xmlhttprequest", "other", "image"]);

const EXT_GROUPS = {
  image: /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico|tiff?|heic|jxl)(?:[?#].*)?$/i,
  video: /\.(mp4|webm|mkv|avi|mov|m4v|ts|m3u8|mpd|ogv|3gp|flv|wmv)(?:[?#].*)?$/i,
  audio: /\.(mp3|m4a|aac|wav|ogg|oga|flac|opus|wma|aiff?)(?:[?#].*)?$/i,
  file: /\.(pdf|zip|rar|7z|tar|gz|bz2|xz|docx?|xlsx?|pptx?|epub|apk|exe|msi|dmg|iso|txt|md|json|csv)(?:[?#].*)?$/i,
};

function classify(url) {
  // Única fuente de verdad: media-core clasifica por PATHNAME (no por la URL
  // completa: `?poster=…jpg` no convierte un vídeo en imagen) y trata `.ts`
  // con criterio. EXT_GROUPS queda como respaldo.
  if (typeof OperantMedia?.classifyExt === "function") {
    const k = OperantMedia.classifyExt(url);
    if (k) return k;
  }
  for (const [kind, re] of Object.entries(EXT_GROUPS)) {
    if (re.test(url)) return kind;
  }
  return null;
}

function extOf(url) {
  if (typeof OperantMedia?.extOf === "function") return OperantMedia.extOf(url);
  try {
    const m = new URL(url).pathname.match(/\.([a-z0-9]+)(?:$|[?#])/i);
    return m ? m[1].toLowerCase() : "";
  } catch {
    return "";
  }
}

function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function urlExt(url) {
  try {
    const m = new URL(url).pathname.match(/\.([a-z0-9]+)(?:$|[?#])/i);
    return m ? `.${m[1].toLowerCase()}` : "";
  } catch {
    return "";
  }
}

// ¿Host privado/local? Un item de red puede ser disparado por CUALQUIER página
// que visite el usuario sin clic alguno: enriquecerlo significaría emitir
// peticiones HEAD/GET desde el contexto privilegiado de la extensión contra
// 127.0.0.1, la LAN doméstica o 169.254.169.254 (metadatos cloud). Las rutas
// iniciadas por clic del usuario (panel/overlay) NO usan este filtro: ahí la
// intención del usuario es explícita y localhost puede ser su servidor local.
function isPrivateOrLocalUrl(rawUrl) {
  let host = "";
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "::1" || host === "[::1]") return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true; // fc00::/7, fe80::/10
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 127 || // loopback 127/8
    a === 10 || // RFC1918
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) || // link-local (incl. metadata 169.254.169.254)
    a === 0
  );
}

// Cachés acotadas (LRU por orden de inserción): un Map sin tope en un SW que
// vive días enteros crece con cada URL vista. Al superar el tope se expulsa
// la entrada más antigua.
const CACHE_MAX = 2000;
function cacheSetBounded(map, key, value, max = CACHE_MAX) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

// Recorte del estado por pestaña al llenarse: primero lo más prescindible
// (imágenes de red, las más numerosas), nunca manifiestos ni vídeos; en
// último término, lo más antiguo. Antes SW y content aplicaban políticas
// opuestas (shift vs drop-newest) y el slice(0,MAX) del merge descartaba
// siempre lo MÁS NUEVO (el escaneo que acababa de llegar).
function trimTabItems(items) {
  let arr = items;
  if (arr.length <= MAX_ITEMS_PER_TAB) return arr;
  arr = arr.slice();
  const drop = (pred) => {
    for (let i = 0; i < arr.length && arr.length > MAX_ITEMS_PER_TAB; i++) {
      if (pred(arr[i])) arr.splice(i, 1), i--;
    }
  };
  drop((it) => it.type === "image" && it.source === "network");
  drop((it) => it.type === "image");
  drop((it) => it.method === "init");
  while (arr.length > MAX_ITEMS_PER_TAB) arr.shift();
  return arr;
}

// Manifiestos vistos sin pestaña (tabId<0: Service Worker de la página,
// peticiones de la propia extensión). No se atribuyen a ninguna pestaña: se
// entregan al primer content script que haga handshake (content-ready) y se
// descartan. Acotado y con TTL para que no se acumulen.
const orphanStreams = []; // {url, at}
function rememberOrphanStream(url) {
  const now = Date.now();
  while (orphanStreams.length && now - orphanStreams[0].at > 120000) orphanStreams.shift();
  if (orphanStreams.length >= 20) orphanStreams.shift();
  orphanStreams.push({ url, at: now });
}
function drainOrphanStreams() {
  const now = Date.now();
  const fresh = orphanStreams.filter((o) => now - o.at <= 120000).map((o) => o.url);
  orphanStreams.length = 0;
  return fresh;
}

// Nombre de archivo SEGURO derivado de la URL. Delega en shared/filename.js,
// que decodifica el último segmento ANTES de sanearlo: así un %2F que ocultaba
// un separador vuelve a ser "_" en lugar de recuperar su significado de ruta.
// Antes se hacía split("/") y luego decodeURIComponent, con lo que
// `a%2F..%2F..%2Fevil.png` producía un nombre con separadores de ruta.
function urlBasename(url) {
  return basenameFromUrl(url);
}

// Punto único de entrada para TODO nombre que se entrega a
// chrome.downloads.download. Garantiza que el nombre es plano (sin separadores
// ni ".."), sin caracteres de control ni invisibles, sin nombres reservados de
// Windows, en NFC y acotado en bytes.
//
// `preferred` es lo que el panel o el overlay proponen (suele venir del alt o
// del title de la página: no es de fiar). `url` es la fuente de respaldo.
// `ext` y `mime` son opcionales y sirven para no dejar el archivo sin extensión
// cuando la URL es opaca (/download?token=…).
function safeDownloadName(preferred, url, ext, mime) {
  const fromPreferred = preferred ? sanitizeFileName(preferred, { fallback: "" }) : "";
  const base = fromPreferred || urlBasename(url) || "descarga";
  const resolvedExt = (ext && String(ext).replace(/^\./, "")) || mimeToExt(mime) || "";
  return ensureExtension(base, resolvedExt);
}

// --- Bytes: utilidades sin asignaciones masivas ---
// String.fromCharCode(...) con un array grande revienta por stack overflow
// (límite de argumentos de la llamada). Estas dos funciones lo evitan sin
// construir nunca una cadena gigante a mano, y son O(n) con memoria acotada.

// ¿Aparece la subcadena ASCII `needle` en los primeros `window` bytes?
// Se comparan BYTES, no caracteres: no materializa nada.
function bytesContainAscii(bytes, needle, window) {
  if (!bytes || !needle) return false;
  const n = needle.length;
  const limit = Math.min(bytes.length, window === undefined ? bytes.length : window);
  if (n === 0 || limit < n) return false;
  const first = needle.charCodeAt(0);
  for (let i = 0; i <= limit - n; i++) {
    if (bytes[i] !== first) continue;
    let j = 1;
    while (j < n && bytes[i + j] === needle.charCodeAt(j)) j++;
    if (j === n) return true;
  }
  return false;
}

// Texto ASCII/latin1 de los primeros `window` bytes, sin stack overflow.
function asciiHead(bytes, window) {
  const limit = Math.min(bytes.length, window);
  const CHUNK = 0x8000;
  let s = "";
  for (let i = 0; i < limit; i += CHUNK) {
    const end = Math.min(i + CHUNK, limit);
    let piece = "";
    for (let j = i; j < end; j++) piece += String.fromCharCode(bytes[j]);
    s += piece;
  }
  return s;
}

function formatBytesKB(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) {
      // Sin pestaña (SW de la página / peticiones propias): solo se rescatan
      // manifiestos, entregados en el handshake content-ready. Atribuirlos a
      // una pestaña adivinada contaminaría su estado.
      if (/\.(m3u8|mpd)(?:[?#].*)?$/i.test(details.url)) rememberOrphanStream(details.url);
      return;
    }
    if (!MEDIA_REQUEST_TYPES.has(details.type)) return;
    // El favicon es cromo del navegador (pestana), no una imagen de la
    // pagina: contarlo inflaba el conteo con ruido ajeno al contenido.
    if (/(?:^|\/)favicon\.ico(?:[?#]|$)/i.test(details.url)) return;
    // Sin extension clasificable, el TIPO de recurso decide: una peticion
    // "image" es una imagen aunque la URL sea un token firmado sin sufijo
    // (/media/12345/abc) — descartarla solo por la extension perdia esas
    // imagenes de red (medido: fetch() y new Image() extensioless invisibles).
    let kind = classify(details.url);
    if (!kind && details.type === "image") kind = "image";
    if (!kind && details.type === "media") kind = "video";
    if (!kind) return;

    const tab = ensureTab(details.tabId);
    const key = details.url.split("#")[0];
    if (tab.seenNetwork.has(key)) return;
    tab.seenNetwork.add(key);

    // Init segments de fMP4 (DASH de X/Instagram): metadata vacía (moov/trak
    // sin mdat) — NO son vídeos descargables. Se marcan para que la UI y la
    // descarga los ignoren (evita el bug del "vídeo de 786B/903B").
    const looksLikeInitUrl =
      /(?:^|[\/._-])(?:init|header)(?:[\/._-]|$)/i.test(details.url) ||
      /\/init[^/]*\.(mp4|m4s|m4v)(?:[?#]|$)/i.test(details.url);

    const item = withSeq({
      url: details.url,
      type: kind,
      ext: extOf(details.url),
      domain: domainOf(details.url),
      sizeKB: null,
      sizeUnknown: false,
      source: "network",
      // Método de detección: el sniffing de red es el "nivel 2" de la
      // jerarquía (después del DOM directo); los manifiestos se etiquetan
      // para que la UI ofrezca parseo propio en vez de caer a yt-dlp.
      method:
        looksLikeInitUrl && kind === "video"
          ? "init" // NO descargable: init segment (metadata sin vídeo)
          : kind === "video" && /\.(m3u8|mpd)(?:[?#].*)?$/i.test(details.url)
            ? "manifest"
            : "network",
    });
    tab.items.push(item);
    if (tab.items.length > MAX_ITEMS_PER_TAB) tab.items = trimTabItems(tab.items);

    // Enviar al content script para que lo añada a su propio store.
    chrome.tabs.sendMessage(details.tabId, { type: "network-media", items: [item] }).catch(() => {});
    enrichSize(item);
    updateBadge(details.tabId);
    persistTab(details.tabId);
  },
  { urls: ["<all_urls>"] },
  []
);

// Verdad pasiva de cabeceras: si la respuesta REAL ya trae Content-Length,
// se siembra la caché de tamaños sin emitir petición alguna. Es la señal que
// faltaba para que la UI no dependa de conjeturas de URL ni de HEAD propios.
try {
  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.tabId < 0 || !/^https?:/i.test(details.url)) return;
      let len = 0;
      let ctype = "";
      for (const h of details.responseHeaders || []) {
        const name = h.name.toLowerCase();
        if (name === "content-length") len = Number(h.value) || 0;
        else if (name === "content-type") ctype = String(h.value || "").toLowerCase();
      }
      if (len > 0 && MEDIA_REQUEST_TYPES.has(details.type)) {
        cacheSetBounded(sizeCache, details.url.split("#")[0], Math.max(1, Math.round(len / 1024)));
      }
      // Clasificacion por Content-Type: rescata medios sin extension en la
      // URL (CDN firmadas, fetch()/XHR de imagenes, preloads) que ni la
      // extension ni (a veces) el tipo de recurso identifican. Solo si la
      // URL no clasifica sola y no existe ya en la pestaña.
      if (!ctype || !MEDIA_REQUEST_TYPES.has(details.type) || classify(details.url)) return;
      let kind = null;
      if (ctype.startsWith("image/")) kind = "image";
      else if (ctype.startsWith("video/") || ctype.includes("mpegurl") || ctype.includes("dash+xml")) kind = "video";
      else if (ctype.startsWith("audio/")) kind = "audio";
      if (!kind) return;
      const tab = ensureTab(details.tabId);
      const key = details.url.split("#")[0];
      if (tab.seenNetwork.has(key)) return;
      tab.seenNetwork.add(key);
      if (tab.items.some((it) => it.url.split("#")[0] === key)) return;
      const item = withSeq({
        url: details.url,
        type: kind,
        ext: extOf(details.url),
        domain: domainOf(details.url),
        sizeKB: len > 0 ? Math.max(1, Math.round(len / 1024)) : null,
        sizeUnknown: !(len > 0),
        source: "network",
        method: kind === "video" && (ctype.includes("mpegurl") || ctype.includes("dash+xml")) ? "manifest" : "network",
      });
      tab.items.push(item);
      if (tab.items.length > MAX_ITEMS_PER_TAB) tab.items = trimTabItems(tab.items);
      chrome.tabs.sendMessage(details.tabId, { type: "network-media", items: [item] }).catch(() => {});
      if (!item.sizeKB) enrichSize(item);
      updateBadge(details.tabId);
      persistTab(details.tabId);
    },
    { urls: ["<all_urls>"] }
  );
} catch {
  /* onHeadersReceived no disponible en este navegador: la escalera HEAD sigue */
}

// --- Enriquecimiento: tamaño real del recurso ---
//
// ORDEN DE LA ESCALERA (de más barata a más cara). El orden importa mucho: la
// versión anterior empezaba por un GET COMPLETO del archivo (nivel 1) y solo
// después probaba HEAD (nivel 2), contra su propio comentario. En una página
// con un vídeo de 2 GB eso significaba descargar 2 GB a RAM del service worker
// para poder pintar "2.0 GB" en el grid.
//
//   0. Performance Resource Timing (sizeBytes del content script): el navegador
//      ya cargó el recurso y registró encodedBodySize — cero peticiones.
//   1. HEAD + Content-Length: una cabecera, sin cuerpo. Cubre la mayoría.
//   2. Range GET de 1 byte + Content-Range: cubre los servidores que responden
//      405/501 a HEAD pero sí aceptan Range. Cuesta 1 byte, no el archivo.
//   3. HEAD/GET con Referer vía DNR: muchos CDN con anti-hotlink rechazan
//      cualquier petición sin el Referer de la página.
//   4. GET con Referer vía DNR, LEYENDO COMO MÁXIMO `FULL_GET_MAX` bytes: solo
//      para recursos cuyo Content-Length es desconocido o miente, y nunca más
//      allá del tope. Antes este nivel era un GET sin límite en el camino
//      caliente de webRequest, sin concurrencia acotada.
//
// Semáforo global: el camino de `webRequest.onBeforeRequest` llama a enrichSize
// por cada request de media detectado, sin ningún tope. Con 500 recursos en una
// página eso son 500 peticiones de tamaño simultáneas. Ahora comparte el mismo
// semáforo que enrichMissing.

const ENRICH_TIMEOUT_MS = 8000;
// Tope absoluto de bytes que se leen en el nivel 4 (GET completo). Por encima
// de esto el recurso se marca como desconocido en lugar de descargarse entero:
// es preferible mostrar "?" que agotar la memoria del service worker.
const FULL_GET_MAX = 8 * 1024 * 1024;

let enrichInFlight = 0;
const enrichWaiters = [];
const ENRICH_MAX_CONCURRENT = 8;

async function enrichAcquire() {
  if (enrichInFlight < ENRICH_MAX_CONCURRENT) {
    enrichInFlight++;
    return;
  }
  await new Promise((resolve) => enrichWaiters.push(resolve));
  enrichInFlight++;
}

function enrichRelease() {
  enrichInFlight--;
  const next = enrichWaiters.shift();
  if (next) next();
}

// fetch con timeout cuyo temporizador SIEMPRE se limpia. Antes, cuando el
// fetch fallaba por una causa distinta del abort (DNS, offline, respuesta
// opaca), el temporizador de 5-8 s se quedaba vivo para siempre: hasta tres
// temporizadores fugados por item fallido, en un service worker que no
// reinicia nunca.
async function fetchWithTimeout(url, init, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Total en bytes según Content-Range ("bytes 0-0/12345" → 12345) o
// Content-Length. 0 si no se puede saber.
function declaredTotalBytes(res) {
  const range = res.headers.get("content-range");
  if (range) {
    const total = Number(range.split("/")[1]);
    if (Number.isFinite(total) && total > 0) return total;
  }
  const len = Number(res.headers.get("content-length") || 0);
  return Number.isFinite(len) && len > 0 ? len : 0;
}

// Referer de la página, solo si el recurso es de otro dominio (si es del mismo,
// el fetch ya lo lleva y la regla DNR es ruido).
function refererNeeded(itemUrl, pageUrl) {
  if (!pageUrl || !/^https?:/i.test(itemUrl)) return "";
  try {
    return new URL(itemUrl).hostname === new URL(pageUrl).hostname ? "" : pageUrl;
  } catch {
    return "";
  }
}

async function enrichSize(item, pageUrl = "") {
  // Bloqueo de redes privadas SOLO en el camino automático (sin clic): ver
  // isPrivateOrLocalUrl. El panel/overlay sí pueden sondear localhost cuando
  // el usuario lo pide explícitamente.
  if (isPrivateOrLocalUrl(item.url)) {
    item.sizeKB = 0;
    item.sizeUnknown = true;
    return;
  }
  if (sizeCache.has(item.url)) {
    item.sizeKB = sizeCache.get(item.url);
    item.sizeUnknown = item.sizeKB === 0;
    return;
  }
  if (/^blob:|^data:/.test(item.url)) {
    item.sizeKB = 0;
    item.sizeUnknown = true;
    return;
  }
  if (!/^https?:/i.test(item.url)) {
    item.sizeKB = 0;
    item.sizeUnknown = true;
    return;
  }

  let len = 0;

  // Nivel 0: el navegador ya lo cargó y lo sabe.
  if (item.sizeBytes && item.sizeBytes > 0) {
    len = item.sizeBytes;
  }

  await enrichAcquire();
  try {
    const ref = refererNeeded(item.url, pageUrl);

    // Nivel 1: HEAD. Una cabecera, sin cuerpo.
    if (len <= 0) {
      try {
        const res = await fetchWithTimeout(item.url, { method: "HEAD", cache: "no-store" }, ENRICH_TIMEOUT_MS);
        len = declaredTotalBytes(res);
      } catch {
        len = 0;
      }
    }

    // Nivel 2: Range de 1 byte. Cubre HEAD → 405/501, que es lo que hacen
    // muchos CDN. El total viene en Content-Range.
    if (len <= 0) {
      try {
        const res = await fetchWithTimeout(
          item.url,
          { headers: { Range: "bytes=0-0" }, cache: "no-store" },
          ENRICH_TIMEOUT_MS
        );
        len = declaredTotalBytes(res);
      } catch {
        len = 0;
      }
    }

    // Nivel 3: HEAD con Referer real (anti-hotlink por cabecera).
    if (len <= 0 && ref) {
      try {
        const res = await withDnrAuth(item.url, ref, () =>
          fetchWithTimeout(
            item.url,
            { method: "HEAD", referrer: ref, referrerPolicy: "unsafe-url", cache: "no-store" },
            ENRICH_TIMEOUT_MS
          )
        );
        len = declaredTotalBytes(res);
      } catch {
        len = 0;
      }
    }

    // Nivel 4: GET con Referer, LEYENDO COMO MÁXIMO FULL_GET_MAX. Es el único
    // nivel que transfiere cuerpo, y está acotado: si al terminar no se conoce
    // el total, el item se marca desconocido en vez de descargarse entero.
    if (len <= 0) {
      try {
        const res = await withDnrAuth(item.url, ref, () =>
          fetchWithTimeout(
            item.url,
            { headers: { Range: `bytes=0-${FULL_GET_MAX - 1}` }, referrer: ref, referrerPolicy: "unsafe-url", cache: "no-store" },
            ENRICH_TIMEOUT_MS
          )
        );
        const declared = declaredTotalBytes(res);
        if (declared > 0) {
          len = declared; // el servidor sí declara el total: no hace falta el cuerpo
        } else {
          // Content-Range ausente y 200: el cuerpo es el archivo entero. Se
          // lee hasta el tope y se cuenta.
          const reader = res.body?.getReader?.();
          if (reader) {
            let read = 0;
            while (read < FULL_GET_MAX) {
              const { done, value } = await reader.read();
              if (done) {
                len = read; // EOF antes del tope: este ES el tamaño total
                break;
              }
              read += value.byteLength;
            }
            try {
              await reader.cancel();
            } catch {
              /* el stream ya está cerrado */
            }
            if (len === 0 && read >= FULL_GET_MAX) len = 0; // troncado: desconocido
          }
        }
      } catch {
        len = 0;
      }
    }
  } finally {
    enrichRelease();
  }

  const sizeKB = len > 0 ? Math.max(1, Math.round(len / 1024)) : 0;
  item.sizeKB = sizeKB;
  item.sizeUnknown = len <= 0;
  item.sizeBytes = len > 0 ? len : null;
  // Los FALLOS no se cachean: un 403 transitorio (CDN protegiendo, sesión a
  // punto de cargar) no debe dejar el item en "?" para toda la sesión del SW.
  // get-missing-sizes reintenta los desconocidos.
  if (len > 0) cacheSetBounded(sizeCache, item.url, sizeKB);
}


// Enriquecer tamaños de los items que aún no tienen (fetch HEAD con caché).
// Concurrencia limitada (8); broadcast de progreso THROTTLED (máx. 1/800ms)
// — antes enviaba un state-updated POR ITEM resuelto y el panel re-renderizaba
// el grid entero cientos de veces (tormenta de renders). Re-entrada
// protegida por pestaña: los media-updated en ráfaga no acumulan workers.
const enriching = new Set();
const enrichRerun = new Set();

async function enrichMissing(tabId) {
  if (enriching.has(tabId)) {
    enrichRerun.add(tabId); // items nuevos durante la pasada: re-ejecutar al final
    return;
  }
  const tab = tabs.get(tabId);
  if (!tab) return;
  const pendientes = tab.items.filter((i) => i.sizeKB === null && !i.sizeUnknown);
  if (!pendientes.length) return;
  console.log(`[operant-sw] enrichMissing tabId=${tabId}: ${pendientes.length} pendientes`);
  enriching.add(tabId);
  // URL de la pestaña: necesaria para la técnica 1.5 (Referer vía DNR).
  let pageUrl = "";
  try {
    const t = await chrome.tabs.get(tabId);
    pageUrl = t?.url || "";
  } catch {
    pageUrl = "";
  }
  let idx = 0;
  let processed = 0;
  let lastBroadcastAt = 0;
  const broadcast = (force = false) => {
    if (!autoDetect) return;
    const now = Date.now();
    if (!force && now - lastBroadcastAt < 800) return;
    lastBroadcastAt = now;
    chrome.runtime.sendMessage({ type: "state-updated", tabId, items: tab.items }).catch(() => {});
  };
  const worker = async () => {
    while (idx < pendientes.length) {
      const item = pendientes[idx++];
      await enrichSize(item, pageUrl); // usa sizeCache: no repite HEAD ya hecho
      processed++;
      persistTab(tabId);
      broadcast();
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, pendientes.length) }, worker));
  enriching.delete(tabId);
  broadcast(true); // estado final del lote
  const stillNull = tab.items.filter((i) => i.sizeKB === null).length;
  console.log(`[operant-sw] enrichMissing fin tabId=${tabId}: procesados=${processed}, quedanNull=${stillNull}`);
  if (enrichRerun.delete(tabId)) enrichMissing(tabId);
  // Con tamaños conocidos: clasificar relaciones de stream (variantes/audio)
  // y reflejar los cambios (una sola vez por pasada, no por item).
  classifyStreamRelations(tabId)
    .then((changed) => {
      if (!changed) return;
      persistTab(tabId);
      updateBadge(tabId);
      if (autoDetect) {
        chrome.runtime.sendMessage({ type: "state-updated", tabId, items: tab.items }).catch(() => {});
      }
    })
    .catch(() => {});
}

// La cadena de detección/descarga (HEAD → Range → magic bytes → parseo de
// manifiesto) vive en src/shared/media-core.js (OperantMedia) — ÚNICA fuente de
// verdad, compartida con el panel. Aquí solo se ejecuta la estrategia.

// --- Mensajería con el panel ---
let autoDetect = true;
let mediaBlastAt = 0; // último broadcast media-updated (throttle 300ms)
// Rehidratación tras despertar el SW: el valor en memoria nace en `true`
// siempre; la preferencia guardada se lee al arrancar y se mantiene sincronizada.
chrome.storage.local.get(["autoDetect"]).then((data) => {
  autoDetect = data?.autoDetect !== false;
}).catch(() => {});
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.autoDetect) autoDetect = !!changes.autoDetect.newValue;
  });
} catch {
  /* sin onChanged: el mensaje del panel sigue aplicando el cambio en vivo */
}

// --- Clasificación de RELACIONES de stream (X/Twitter, YouTube Live…) ---
// Los reproductores MSE capturan múltiples piezas del MISMO vídeo: master
// m3u8, variantes solo-vídeo, pistas de audio (m3u8 y mp4). Sin relaciones,
// el panel muestra el mismo vídeo 3 veces (vídeo, vídeo mudo, solo audio).
// Esta pasada (cacheada por URL, throttled) etiqueta:
//   · pistas de audio  → type "audio" (pestaña Audio)
//   · variantes/componentes → component: true (ocultos en la UI)
//   · el master queda como la ÚNICA entrada de ese vídeo (mux con companion).
const streamProbeCache = new Map(); // url de playlist → { kind, videoUrls, audioUrls }

async function probePlaylist(url) {
  if (streamProbeCache.has(url)) return streamProbeCache.get(url);
  // Automático (lo dispara la detección de red, sin clic): nada de redes
  // privadas, y lectura de manifiesto acotada (un .m3u8 no necesita MBs).
  if (isPrivateOrLocalUrl(url)) return null;
  let info = null;
  try {
    const res = await fetch(url, { credentials: "omit", cache: "no-store" });
    if (res.ok) {
      const text = await res.text().then((s) => s.slice(0, 2 * 1024 * 1024));
      if (text.includes("#EXT-X-STREAM-INF")) {
        const m = await OperantMedia.parseManifest(url, "application/vnd.apple.mpegurl");
        if (m?.type === "hls-master") {
          info = {
            kind: "master",
            videoUrls: (m.segments || []).filter((s) => !s.audioOnly).map((s) => s.url),
            audioUrls: (m.segments || []).map((s) => s.audioUrl).filter(Boolean),
          };
        }
      } else if (text.includes("#EXTM3U")) {
        info = { kind: "media" };
      }
    }
  } catch {
    info = null;
  }
  cacheSetBounded(streamProbeCache, url, info, 200);
  return info;
}

// ¿La URL capturada coincide con esta URL candidata? (exacta o por basename,
// los CDNs añaden/tocan query strings entre peticiones).
function streamUrlMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const na = a.split("?")[0];
  const nb = b.split("?")[0];
  return na === nb || na.endsWith("/" + nb.split("/").pop()) || nb.endsWith("/" + na.split("/").pop());
}

function findItemByUrl(tab, url) {
  for (const it of tab.items) {
    if (streamUrlMatch(it.url, url)) return it;
  }
  return null;
}

async function classifyStreamRelations(tabId) {
  const tab = tabs.get(tabId);
  if (!tab) return false;
  let changed = false;

  // 1. Masters m3u8: sus variantes son componentes y sus pistas de audio
  //    van a la pestaña de audio.
  const masters = tab.items.filter((i) => i.type === "video" && /\.m3u8/i.test(i.url) && !i._probed);
  for (const it of masters) {
    it._probed = true;
    const info = await probePlaylist(it.url);
    if (info?.kind !== "master") continue;
    changed = true;
    it._isMaster = true;
    for (const vu of info.videoUrls) {
      const comp = findItemByUrl(tab, vu);
      if (comp && comp !== it) {
        comp.component = true;
        changed = true;
      }
    }
    for (const au of info.audioUrls) {
      const track = findItemByUrl(tab, au);
      if (track && track.type !== "audio") {
        track.type = "audio";
        if (track.ext === "m3u8") track.ext = "m4a";
        changed = true;
      }
    }
  }

  // 2. m3u8 media-playlist que ya sabemos variantes/audio por un master
  //    sonado (sin master propio capturado): match por basename contra las
  //    relaciones ya cacheadas.
  const media = tab.items.filter((i) => i.type === "video" && /\.m3u8/i.test(i.url) && !i._probed);
  for (const it of media) {
    it._probed = true;
    const base = it.url.split("?")[0].split("/").pop();
    let matched = false;
    for (const info of streamProbeCache.values()) {
      if (info?.kind !== "master") continue;
      if (info.videoUrls.some((vu) => streamUrlMatch(vu, it.url))) {
        it.component = true;
        matched = true;
        break;
      }
      if (info.audioUrls.some((au) => streamUrlMatch(au, it.url))) {
        it.type = "audio";
        it.ext = "m4a";
        matched = true;
        break;
      }
    }
    if (!matched && base) {
      for (const info of streamProbeCache.values()) {
        if (info?.kind !== "master") continue;
        if (info.videoUrls.some((vu) => vu.split("?")[0].endsWith("/" + base))) {
          it.component = true;
          break;
        }
      }
    }
    changed = true;
  }

  // 3. mp4/m4s pequeños sin clasificar: posibles init/segmentos de pistas.
  //    Parseo real de cajas (genérico): solo-audio → pestaña Audio;
  //    solo-vídeo o muxed diminuto → componente oculto.
  const mp4s = tab.items.filter(
    (i) =>
      i.type === "video" &&
      /\.(mp4|m4s)(?:[?#].*)?$/i.test(i.url) &&
      !i._probedTracks &&
      (i.sizeKB === null || (i.sizeKB > 0 && i.sizeKB < 200))
  );
  for (const it of mp4s.slice(0, 8)) {
    it._probedTracks = true;
    const t = await OperantMedia.trackTypesOf(it.url);
    if (!t) continue;
    if (t.audio && !t.video) {
      it.type = "audio";
      if (!it.ext || it.ext === "mp4") it.ext = "m4a";
      changed = true;
    } else if (t.video && !t.audio) {
      it.component = true;
      changed = true;
    } else if (t.video && t.audio && it.sizeKB !== null && it.sizeKB < 50) {
      it.component = true;
      changed = true;
    }
  }
  return changed;
}

// --- Captura verificada del SW con Referer de la página (anti-hotlink) ---
// Fetch en memoria con Referer inyectado (regla DNR efímera), devuelto como
// bytes + MIME. ÚNICA implementación de fetch con Referer: la usa la descarga
// honesta (swFetchAndDownload) y la captura para fotogramas/portapapeles
// (fetch-blob-data). Lanza el error REAL; nunca silencia fallos.
//
// NOTA SOBRE COOKIES: un fetch del service worker NO puede leer cookies
// HttpOnly (haría falta el permiso `cookies`). Se hace lo que se puede sin
// pedir ese permiso: `credentials: "include"` para que el navegador adjunte
// las cookies que SÍ son adjuntables (mismo origen, o cross-origin con
// SameSite=None; Secure). Cuando el permiso `cookies` ha sido concedido por el
// usuario, dnrAuthHeaders() añade además una cabecera Cookie explícita.
async function swFetchAsDataUrl(url, pageUrl, maxBytes) {
  const ruleId = pageUrl ? await dnrSetAuthRule(url, pageUrl) : null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  try {
    const res = await fetch(url, {
      ...(pageUrl ? { referrer: pageUrl, referrerPolicy: "unsafe-url" } : {}),
      credentials: "include",
      cache: "no-store",
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    // El límite se comprueba ANTES de materializar el cuerpo. Antes se hacía
    // `arrayBuffer()` primero y se comparaba después, con lo que un "fallo"
    // de 4 GB ya había consumido 4 GB de RAM del service worker.
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > maxBytes) {
      throw new Error(
        `El medio (${(declared / 1048576).toFixed(0)} MB) supera el límite de captura (${(maxBytes / 1048576).toFixed(0)} MB).`
      );
    }

    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new Error(
        `El medio (${(buf.byteLength / 1048576).toFixed(0)} MB) supera el límite de captura (${(maxBytes / 1048576).toFixed(0)} MB).`
      );
    }
    // `new Uint8Array(arrayBuffer)` NO copia: es una vista sobre el mismo
    // búfer. Antes se envolvía dos veces y el pico de memoria era 2x.
    const mime = res.headers.get("content-type") || "application/octet-stream";
    return {
      bytes: new Uint8Array(buf),
      mime,
      fileName: filenameFromResponse(res, url),
    };
  } finally {
    // clearTimeout SIEMPRE, también si el fetch falla por una causa que no sea
    // el abort: antes el temporizador de 120 s se quedaba vivo para siempre en
    // cada fallo de red.
    clearTimeout(timer);
    if (ruleId) dnrClearAuthRule(url);
  }
}

// Uint8Array → data URL por chunks de 32KB (String.fromCharCode.apply con el
// buffer completo revienta por stack overflow — verificado en el proyecto).
function bytesToDataUrl(bytes, mime) {
  const CHUNK = 0x8000;
  let b64 = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    b64 += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  }
  return `data:${mime};base64,${btoa(b64)}`;
}

// Descarga VERIFICADA vía el SW: fetch con Referer → verificación de bytes
// (rechazar init segments de fMP4) → data URL → chrome.downloads → estado
// final del gestor. Devuelve { ok: true } o lanza el error real.
async function swFetchAndDownload(url, filename, pageUrl) {
  const { bytes, mime, fileName } = await swFetchAsDataUrl(url, pageUrl, 128 * 1024 * 1024);
  // Defensa ANTI-INIT (CRITERIO SEGURO): solo se rechaza si el archivo TOTAL
  // es diminuto (<50KB) y es un MP4 sin datos (ftyp/moov sin mdat/moof). Un
  // vídeo real pesa MB — su primer fragmento puede tener moov sin mdat
  // todavía; bloquear por los primeros KB daría falsos positivos. Un init
  // segment pesa <1KB.
  //
  // La búsqueda de marcas se hace sobre BYTES (bytesContainAscii). Antes se
  // hacía `String.fromCharCode(...bytes)`, que con un array grande lanza
  // RangeError por límite de argumentos: el "fallo" se producía en el camino
  // que precisamente debía evitarlo.
  if (bytes.byteLength < 50 * 1024) {
    const isInitOnly =
      (bytesContainAscii(bytes, "ftyp") || bytesContainAscii(bytes, "moov")) &&
      !bytesContainAscii(bytes, "mdat") &&
      !bytesContainAscii(bytes, "moof");
    if (isInitOnly) {
      throw new Error("El recurso es metadata de stream (init segment), no un vídeo. Descarga el stream completo (manifiesto) o usa yt-dlp.");
    }
  }
  // Prioridad de nombre: lo que propose el llamador (panel/overlay), después
  // lo que dice Content-Disposition, después el basename de la URL. Todos
  // pasan por el saneador.
  const name = safeDownloadName(filename || fileName, url, "", mime);
  const viaOff = await deliverBytesViaOffscreen(bytes, mime, name);
  if (viaOff) return viaOff;
  const dataUrl = bytesToDataUrl(bytes, mime);
  const downloadId = await chrome.downloads.download({ url: dataUrl, filename: name, conflictAction: "uniquify" });
  return monitorDownloadId(downloadId);
}

// Entrega con nombre honrado vía documento offscreen: en Chrome actual,
// chrome.downloads.download() ignora `filename` para blob:/data: (genera
// UUID + extensión del MIME; verificado). El SW no tiene DOM para un
// <a download>, así que los bytes viajan al documento offscreen, que hace
// el click con el nombre correcto; aquí se localiza el item creado (por
// exclusión de ids + nombre/tamaño) y se monitoriza como siempre. Sin
// offscreen (Firefox), los llamadores caen a la ruta data: clásica.
let offscreenCreating = null;
async function ensureOffscreenDocument() {
  if (!chrome.offscreen?.createDocument) return false;
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }).catch(() => []);
    if (contexts && contexts.length) return true;
  } catch {}
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen
      .createDocument({
        url: "offscreen.html",
        reasons: ["BLOBS"],
        justification: "Entregar descargas blob con su nombre correcto: downloads.download ignora filename para blob:/data: en Chrome actual y un <a download> en un documento si lo honra.",
      })
      .finally(() => {
        offscreenCreating = null;
      });
  }
  try {
    await offscreenCreating;
    return true;
  } catch {
    return false;
  }
}

async function deliverViaOffscreen(message, filename, size) {
  if (!(await ensureOffscreenDocument())) return null;
  const beforeIds = new Set((await chrome.downloads.search({ limit: 500 }).catch(() => [])).map((d) => d.id));
  let res = null;
  try {
    res = await chrome.runtime.sendMessage(message);
  } catch {
    return null;
  }
  if (!res?.ok) return null;
  const item = await waitForNewDownload({
    searchFn: () => chrome.downloads.search({ limit: 500 }),
    beforeIds,
    filename,
    size: size || 0,
    timeoutMs: 20000,
  });
  if (!item) return null;
  return monitorDownloadId(item.id);
}

async function deliverBytesViaOffscreen(bytes, mime, filename) {
  // Puerto (structured clone) y no sendMessage: el messaging clásico
  // serializa a JSON y un Uint8Array llega como {} ("[object Object]",
  // 15 bytes — medido en Chrome real). Por el puerto el ArrayBuffer
  // llega intacto.
  if (!(await ensureOffscreenDocument())) return null;
  const beforeIds = new Set((await chrome.downloads.search({ limit: 500 }).catch(() => [])).map((d) => d.id));
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const b64 = bytesToDataUrl(u8, mime || "application/octet-stream").split(",", 2)[1] || "";
  const res = await new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    let port;
    try {
      port = chrome.runtime.connect({ name: "operant-deliver" });
    } catch {
      done(null);
      return;
    }
    const timer = setTimeout(() => done(null), 30000);
    port.onMessage.addListener((m) => {
      clearTimeout(timer);
      done(m);
    });
    port.onDisconnect.addListener(() => {
      clearTimeout(timer);
      done(null);
    });
    try {
      port.postMessage({ b64, mime, filename });
    } catch {
      clearTimeout(timer);
      done(null);
    }
  });
  if (!res?.ok) return null;
  const item = await waitForNewDownload({
    searchFn: () => chrome.downloads.search({ limit: 500 }),
    beforeIds,
    filename,
    size: bytes?.byteLength || 0,
    timeoutMs: 20000,
  });
  if (!item) return null;
  return monitorDownloadId(item.id);
}

function deliverUrlViaOffscreen(url, filename) {
  return deliverViaOffscreen({ type: "operant-deliver-url", url, filename }, filename, 0);
}

// Revoca un blob URL cuando la descarga que lo consume ha TERMINADO, no cuando
// un temporizador de reloj de pared dice que ya han pasado N segundos. Con
// archivos grandes la escritura sigue en curso cuando ese temporizador dispara
// y Chrome falla con ERR_FILE_NOT_FOUND. Si el estado nunca llega a un final
// terminal, hay un temporizador de seguridad con margen holgado.
function revokeBlobUrlWhenDone(objUrl, downloadId) {
  let settled = false;
  const revoke = () => {
    if (settled) return;
    settled = true;
    try { chrome.downloads.onChanged.removeListener(listener); } catch { /* ya removido */ }
    URL.revokeObjectURL(objUrl);
  };
  const listener = (delta) => {
    if (delta.id !== downloadId || !delta.state) return;
    if (delta.state.current === "complete" || delta.state.current === "interrupted") revoke();
  };
  chrome.downloads.onChanged.addListener(listener);
  setTimeout(revoke, 30 * 60 * 1000);
}

// Observa el estado final REAL de una descarga del gestor de Chrome.
// Resuelve { ok, bytes } o { ok: false, error } — nunca antes de que la
// descarga haya terminado (complete) o se haya interrumpido.
function monitorDownloadId(id) {
  return new Promise((resolve) => {
    let settled = false;
    // Watchdog de estancamiento: una descarga en "paused" eterno (o un blob
    // revocado sin estado terminal) no debe dejar el job colgado para
    // siempre. Solo cuenta progreso real (bytesReceived creciente).
    let lastProgressAt = Date.now();
    let lastBytes = -1;
    const watchdog = setInterval(() => {
      if (Date.now() - lastProgressAt > 10 * 60 * 1000) {
        finish({ ok: false, error: "descarga estancada (sin progreso en 10 min)" });
      }
    }, 60000);
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      try { chrome.downloads.onChanged.removeListener(listener); } catch { /* ya removido */ }
      resolve(r);
    };
    const listener = async (delta) => {
      if (delta.id !== id || !delta.state) return;
      if (typeof delta.bytesReceived === "number" && delta.bytesReceived !== lastBytes) {
        lastBytes = delta.bytesReceived;
        lastProgressAt = Date.now();
      }
      if (delta.state.current === "complete") {
        const r = await chrome.downloads.search({ id }).catch(() => null);
        const d = r && r[0];
        finish({ ok: true, bytes: (d && d.fileSize) || 0 });
      } else if (delta.state.current === "interrupted") {
        const r = await chrome.downloads.search({ id }).catch(() => null);
        const d = r && r[0];
        finish({ ok: false, error: `descarga interrumpida (${(d && d.error) || "desconocido"})` });
      }
    };
    chrome.downloads.onChanged.addListener(listener);
    // Carrera: el evento pudo dispararse antes de registrar el listener.
    (async () => {
      const r = await chrome.downloads.search({ id }).catch(() => null);
      const d = r && r[0];
      if (!d) return finish({ ok: false, error: "la descarga no se pudo iniciar" });
      if (typeof d.bytesReceived === "number") lastBytes = d.bytesReceived;
      if (d.state === "complete") finish({ ok: true, bytes: d.fileSize || 0 });
      else if (d.state === "interrupted") finish({ ok: false, error: `descarga interrumpida (${d.error || "desconocido"})` });
    })();
  });
}

// Última línea de defensa de nombres: toda descarga iniciada por la extensión
// pasa por aquí antes de tocar disco. El nombre que Chrome propone (de la URL
// o de Content-Disposition) se sanea como cualquier otro nombre de página:
// sin subdirectorios, sin separadores disfrazados, sin reservados de Windows.
try {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    try {
      suggest({
        filename: sanitizeFileName(item.filename || "descarga", { fallback: "descarga" }),
        conflictAction: "uniquify",
      });
    } catch {
      try {
        suggest();
      } catch {
        /* sin sugerencia: Chrome usa su nombre */
      }
    }
  });
} catch {
  /* API no disponible */
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "get-state") {
    handleGetState(msg.tabId).then(sendResponse);
    return true; // respuesta asíncrona
  }
  if (msg?.type === "request-scan") {
    requestScan(msg.tabId).then(sendResponse);
    return true;
  }
  if (msg?.type === "get-missing-sizes") {
    // El panel pide re-resolver tamaños pendientes (items con sizeKB null).
    // Responde con los items enriquecidos; el panel re-renderiza al recibirlos.
    (async () => {
      const tab = tabs.get(msg.tabId);
      if (tab) {
        // Limpiar el sizeCache de fallos previos para reintentar de verdad.
        // Incluye los marcados desconocidos (antes solo los null: un fallo
        // transitorio quedaba permanente en "?").
        for (const item of tab.items) {
          if (item.sizeKB === null || item.sizeUnknown) {
            sizeCache.delete(item.url);
            item.sizeKB = null;
            item.sizeUnknown = false;
          }
        }
        await enrichMissing(msg.tabId);
      }
      const t2 = tabs.get(msg.tabId);
      sendResponse({ items: t2 ? t2.items : [] });
    })();
    return true; // respuesta asíncrona
  }
  if (msg?.type === "media-updated") {
    // Viene del content script: actualiza estado central y reenvía al panel.
    // Broadcast THROTTLED (300ms): el content script ya agrupa, pero una
    // ráfaga de mensajes no debe serializar el estado completo N veces.
    // El tabId autoritativo es el del REMITENTE (chrome lo garantiza); el de
    // msg solo se usa si el remitente no trae tab (panel). Un content script
    // no puede inyectar items en la pestaña de otro.
    const tabId = sender.tab?.id ?? msg.tabId ?? 0;
    if (!Array.isArray(msg.items)) {
      sendResponse({ ok: false, error: "items no válidos" });
      return;
    }
    const tab = ensureTab(tabId);
    const byUrl = new Map(tab.items.map((it) => [it.url.split("#")[0], it]));
    for (const item of msg.items) {
      const k = item.url.split("#")[0];
      byUrl.set(k, mergeItem(byUrl.get(k), item));
    }
    tab.items = trimTabItems([...byUrl.values()]);
    updateBadge(tabId);
    persistTab(tabId);
    enrichMissing(tabId); // tamaños de items del DOM (antes quedaban en "?")
    if (autoDetect) {
      const now = Date.now();
      if (!mediaBlastAt || now - mediaBlastAt >= 300) {
        mediaBlastAt = now;
        chrome.runtime
          .sendMessage({ type: "state-updated", tabId, items: tab.items })
          .catch(() => {});
      }
    }
    sendResponse({ ok: true });
    return;
  }
  if (msg?.type === "overlay-download") {
    // La decisión de estrategia la toma OperantMedia.classifyDownload (media-core.js),
    // la ÚNICA fuente de verdad — misma lógica que usa el panel. Aquí solo se
    // ejecuta la estrategia resultante (directo / manifiesto→mp4 / yt-dlp).
    let url = msg.url || "";
    // Vídeo blob: (MSE, X/Instagram) sin URL de red en el DOM: el content
    // script no pudo resolver. Buscar en los items capturados por webRequest
    // de esa pestaña una URL de red real (la mejor: directa o manifiesto).
    if (msg.blobOnly || url.startsWith("blob:")) {
      const tabId = sender.tab?.id ?? msg.tabId ?? 0;
      const tab = tabs.get(tabId);
      const candidates = (tab?.items || []).filter((i) => i.source === "network" && i.type === "video" && i.url.startsWith("http"));
      // Descartar INIT SEGMENTS de fMP4 (DASH de X/Twitter, Instagram…):
      // suelen llamarse *init*.mp4 (o .m4s) y pesar < ~50KB — son metadata
      // vacía (solo moov/trak, sin mdat). Elegirlos producía el bug del
      // "vídeo de 786B". Los MANIFIESTOS (m3u8/mpd) siempre son pequeños pero
      // NO son init: el filtro de tamaño solo aplica a URLs de media.
      const isManifest = (u) => /\.(m3u8|mpd)(?:[?#].*)?$/i.test(u);
      const looksLikeInit = (u, sizeKB) =>
        // Sin `/init/i` a secas: marcaba `initial-setup.mp4` o `product-init.mp4`
        // como segmentos init y descartaba vídeos reales. Token delimitado.
        /(?:^|[\/._-])(?:init|header)(?:[\/._-]|$)/i.test(u) ||
        (!isManifest(u) && Number.isFinite(sizeKB) && sizeKB > 0 && sizeKB < 50);
      const real = candidates.filter((i) => !looksLikeInit(i.url, i.sizeKB));
      // Preferir M3U8 sobre MPD: el motor HLS del navegador descarga m3u8
      // muxed (vídeo+audio) de forma íntegra y verificada, sin host; el MPD
      // de X/Reddit trae audio separado y exige remux externo.
      const isM3u8 = (u) => /\.m3u8(?:[?#].*)?$/i.test(u);
      const isMpd = (u) => /\.mpd(?:[?#].*)?$/i.test(u);
      const manifest = real.find((i) => isM3u8(i.url)) || real.find((i) => isMpd(i.url));
      const direct = real.find((i) => /\.(mp4|webm|mov|mkv)(?:[?#].*)?$/i.test(i.url));
      url = (manifest || direct || real[0] || candidates[0] || { url: "" }).url;
      if (!url) {
        sendResponse({ ok: false, error: "El vídeo no se ha cargado aún (blob: sin stream capturado). Reproduce el vídeo en la página y vuelve a intentarlo." });
        return;
      }
    }
    if (!url) {
      sendResponse({ ok: false, error: "Sin URL" });
      return;
    }
    const kind = msg.kind || ""; // "video" si viene del botón de vídeo del overlay
    // Nombre SEGURO: lo propone el overlay (a menudo el `alt`/`title` de la
    // página), y pasa por el saneador antes de tocar el sistema de ficheros.
    const pageUrlOfSender = sender.tab?.url || msg.pageUrl || "";
    const filename = safeDownloadName(msg.filename, url, urlExt(url).replace(/^\./, ""));

    // ¿La URL es un MP4 que solo contiene metadata (init segment fMP4)?
    // CRITERIO SEGURO: solo se considera init si el archivo TOTAL es diminuto
    // (<50KB). Un vídeo real pesa MB — su primer fragmento puede tener moov
    // sin mdat todavía, y bloquearlo por los primeros KB daría falsos positivos
    // (el bug "ya no se descarga"). Un init segment de X pesa <1KB.
    async function detectInitOnlyMp4(u) {
      try {
        const res = await fetchWithTimeout(
          u,
          { headers: { Range: "bytes=0-65535" }, cache: "no-store" },
          ENRICH_TIMEOUT_MS
        );
        if (!res.ok && res.status !== 206 && res.status !== 200) return false;
        // Tamaño total conocido: si es >= 50KB, es un archivo real (no init).
        const total = declaredTotalBytes(res);
        if (total >= 50 * 1024) return false;
        const buf = new Uint8Array(await res.arrayBuffer());
        // Búsqueda por BYTES: `String.fromCharCode(...buf)` con 65536
        // argumentos está en el límite y lanza RangeError de forma
        // intermitente según el motor.
        if (!bytesContainAscii(buf, "ftyp") && !bytesContainAscii(buf, "moov")) return false; // no es MP4
        // init segment: tiene moov pero no mdat ni moof (sin datos de media).
        return !bytesContainAscii(buf, "mdat") && !bytesContainAscii(buf, "moof");
      } catch {
        return false; // no se pudo verificar: no bloquear
      }
    }

    // --- Descarga VERIFICADA y honesta ---
    // Nada se responde { ok: true } sin (1) sondear los bytes reales antes de
    // descargar (rechazar páginas HTML de error) y (2) esperar el estado final
    // del gestor de descargas (complete / interrupted). Si el navegador no
    // puede (anti-hotlink, 403), se encadenan los fallbacks ANTES de rendirse,
    // y cada error se reporta con su causa real.
    const attemptBrowserDownload = () =>
      OperantMedia.probeMedia(url).then(async (probe) => {
        if (probe.ok) {
          const verdict = OperantMedia.mediaVerdict(probe);
          if (verdict === "html") {
            throw new Error("El servidor devolvió una página HTML en lugar del medio (protección anti-hotlink o URL expirada).");
          }
          if (verdict === "manifest") {
            // El "directo" era en realidad un manifiesto: procesarlo como tal
            // (el resultado lleva enqueued si acabó en el companion).
            const m = await OperantMedia.parseManifest(url, probe.contentType, probe.bytes);
            if (m) return doManifest(m);
          }
        }
        return detectInitOnlyMp4(url).then((isInit) => {
          if (isInit) throw new Error("init-segment");
          // La descarga directa la hace el gestor de descargas de Chrome, que
          // ya envía las cookies del perfil — pero NO el Referer, que es lo
          // que comprueban la mayoría de los CDN con anti-hotlink. Se mantiene
          // una regla DNR viva durante toda la descarga para cubrir ese hueco,
          // y se retira al terminar. Antes solo se cubría el fetch del SW, que
          // es el camino de reserva: la ruta principal quedaba sin Referer.
          return withDnrAuth(url, pageUrlOfSender, () =>
            chrome.downloads
              .download({ url, filename: filename || undefined, conflictAction: "uniquify" })
              .then((id) => monitorDownloadId(id))
              .then((r) => {
                if (!r.ok) throw new Error(r.error);
                return r;
              })
          );
        });
      });

    const doManifest = async (manifest) => {
      // Manifiesto MEDIA (la URL capturada es la VARIANTE): buscar su master
      // entre los m3u8 capturados de la pestaña — el audio separado vive en
      // el master (#EXT-X-MEDIA). Con mux disponible → companion; sin él,
      // se entrega la variante (la nota de audio honesta la acompaña).
      if (manifest?.type === "hls") {
        const tab = tabs.get(sender.tab?.id ?? 0);
        const candidates = (tab?.items || [])
          .filter((i) => i.type === "video" && /\.m3u8/i.test(i.url) && i.url !== url)
          .map((i) => i.url);
        const found = await OperantMedia.findHlsMaster(url, candidates);
        if (found?.variant?.audioUrl) {
          const port = connectNative();
          if (!port) {
            return { ok: false, error: "Este stream lleva el audio en una pista separada (HLS): para unir vídeo+audio hace falta el companion (operant-host.exe)." };
          }
          nativeSend("ffmpeg-op", {
            url: found.variant.url,
            op: "hls-dash",
            options: { audioUrl: found.variant.audioUrl, filename },
          });
          return { ok: true, enqueued: true, note: "Descargando vídeo + audio (HLS) y uniéndolos con el companion… El resultado se confirma en el panel." };
        }
        return await swFastHls(url, filename, sender.tab?.id ?? null);
      }
      // DASH con vídeo y audio SEPARADOS (X/Reddit/Instagram en mpd): el
      // navegador no puede muxear pistas → host (dash-merge). {ok, enqueued}
      // significa "encolado": el resultado real se reporta al panel.
      if (manifest?.hasSeparateAudio && manifest.segments?.video?.length && manifest.segments?.audio?.length) {
        const bestVideo = manifest.segments.video.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
        const bestAudio = manifest.segments.audio.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
        const port = connectNative();
        if (!port) {
          return { ok: false, error: "Este stream tiene vídeo y audio separados (DASH): para unirlos en un solo archivo hace falta el companion (operant-host.exe)." };
        }
        try {
          // Si el parser DASH generó init + media segments (fMP4 de X), pasar
          // las listas completas al host para que las descargue y concatene.
          nativeSend("ffmpeg-op", {
            url: bestVideo.url,
            op: "dash-merge",
            options: {
              videoUrl: bestVideo.url,
              audioUrl: bestAudio.url,
              filename,
              videoSegments: buildSegList(bestVideo),
              audioSegments: buildSegList(bestAudio),
            },
          });
          return { ok: true, enqueued: true, note: "Descargando vídeo+audio por separado y uniéndolos con el companion… El resultado se confirma en el panel." };
        } catch (e) {
          return { ok: false, error: String(e) };
        }
      }
      // HLS (m3u8, muxed): la vía PRINCIPAL es el motor del navegador
      // (swFastHls): parseo + fetch paralelo + entrega VERIFICADA. No depende
      // del companion y su resultado es comprobable — el check del overlay
      // solo aparece cuando el archivo existe de verdad. El host queda como
      // último recurso (p. ej. motores sin soporte).
      if (/\.m3u8(?:[?#].*)?$/i.test(url)) {
        // Masters con audio SEPARADO (X/Twitter, YouTube Live): todas las
        // variantes vídeo llevan su audio en grupo #EXT-X-MEDIA → sin mux no
        // hay archivo completo; el navegador no puede muxear → companion.
        const videoSegs = (manifest?.segments || []).filter((s) => !s.audioOnly && s.url);
        const needsMux = videoSegs.length > 0 && videoSegs.every((s) => s.audioUrl);
        if (needsMux) {
          const port = connectNative();
          if (!port) {
            return { ok: false, error: "Este stream lleva el audio en una pista separada (HLS): para unir vídeo+audio hace falta el companion (operant-host.exe)." };
          }
          const best = videoSegs.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
          try {
            nativeSend("ffmpeg-op", {
              url: best.url,
              op: "hls-dash",
              options: { audioUrl: best.audioUrl, filename },
            });
            return { ok: true, enqueued: true, note: "Descargando vídeo + audio (HLS) y uniéndolos con el companion… El resultado se confirma en el panel." };
          } catch (e) {
            return { ok: false, error: String(e) };
          }
        }
        try {
          return await swFastHls(url, filename, sender.tab?.id ?? null);
        } catch (eHls) {
          const port = connectNative();
          if (port) {
            try {
              nativeSend("ffmpeg-op", { url, op: "hls-dash", options: { filename } });
              return { ok: true, enqueued: true, note: `La ruta rápida falló (${String(eHls?.message || eHls)}). Encolado en el companion; el resultado se confirma en el panel.` };
            } catch { /* cae al fetch directo */ }
          }
          throw eHls;
        }
      }
      // Otros manifiestos (mpd sin audio separado…): host si hay; si no, fetch directo.
      const port = connectNative();
      if (port) {
        try {
          nativeSend("ffmpeg-op", { url, op: "hls-dash", options: { filename } });
          return { ok: true, enqueued: true, note: "Encolado en el companion (ffmpeg); el resultado se confirma en el panel." };
        } catch { /* cae al fetch directo */ }
      }
      return doFetchBlob().then(() => ({ ok: true, note: "Descarga completada y verificada." }));
    };
    const doYtdl = () =>
      handleYtdl({ url, filename, format: null }).then((r) =>
        r?.ok ? { ok: true, enqueued: true, note: "Enviado a yt-dlp… El resultado se confirma en el panel (requiere acceso a la página; en X suele necesitar las cookies del navegador)." } : r
      );

    OperantMedia.classifyDownload(url, kind).then(async (c) => {
      try {
        if (c.strategy === "manifest") {
          sendResponse(await doManifest(c.manifest));
          return;
        }
        if (c.strategy === "ytdl") {
          sendResponse(await doYtdl());
          return;
        }
        // direct | unknown: descarga verificada con cadena de fallback honesta.
        try {
          const r = await attemptBrowserDownload();
          sendResponse(
            r && r.enqueued
              ? r
              : { ok: true, note: `Descarga completada y verificada (${formatBytesKB(r.bytes)}).` }
          );
        } catch (e1) {
          const m1 = String(e1?.message || e1);
          if (/init-segment/i.test(m1)) {
            sendResponse(await doYtdl());
            return;
          }
          // El navegador no pudo (403 / anti-hotlink / URL con cookie de sesión):
          // capturar con el Referer real de la página antes de rendirse.
          try {
            await swFetchAndDownload(url, filename, sender.tab?.url || "");
            sendResponse({ ok: true, note: "Descarga completada vía el navegador (con Referer de la página)." });
          } catch (e2) {
            const m2 = String(e2?.message || e2);
            if (/init segment|metadata de stream/i.test(m2)) {
              sendResponse(await doYtdl());
              return;
            }
            // Último recurso para vídeo y recursos sin firma: yt-dlp.
            if (kind === "video" || c.strategy === "unknown") {
              sendResponse(await doYtdl());
              return;
            }
            sendResponse({ ok: false, error: m2 || m1 });
          }
        }
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    });
    return true;

    // Fetch+blob del manifiesto (fallback sin host nativo).
    async function doFetchBlob() {
      // Se reutiliza swFetchAsDataUrl: mismo|Referer/credenciales, mismo
      // límite de bytes comprobado ANTES de materializar, y nombre saneado a
      // partir de Content-Disposition cuando el servidor lo propone.
      const { bytes, mime, fileName } = await swFetchAsDataUrl(url, pageUrlOfSender, 128 * 1024 * 1024);
      if (bytes.byteLength === 0) throw new Error("El servidor no devolvió datos");
      const name = safeDownloadName(filename || fileName, url, "", mime);
      const viaOff = await deliverBytesViaOffscreen(bytes, mime, name);
      if (viaOff) {
        if (!viaOff.ok) throw new Error(viaOff.error);
        return viaOff;
      }
      const objUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
      const id = await chrome.downloads.download({ url: objUrl, filename: name, conflictAction: "uniquify" });
      const r = await monitorDownloadId(id);
      // El blob URL se revoca DESPUÉS de que la escritura termine, no con un
      // temporizador de reloj de pared iniciado antes: con archivos grandes la
      // escritura sigue viva cuando el temporizador dispara y Chrome falla con
      // ERR_FILE_NOT_FOUND. Un listener de descargas es el que dice "ya está".
      revokeBlobUrlWhenDone(objUrl, id);
      if (!r.ok) throw new Error(r.error);
      return r;
    }
  }
  if (msg?.type === "overlay-download-blob") {
    // Blob capturado DESDE EL CONTEXTO DE LA PÁGINA: el content script hizo
    // `fetch(url, {credentials:"include"})` con la sesión real del sitio
    // (cookies HttpOnly incluidas, porque las adjunta el navegador para el
    // origen de la página) y reenvía los bytes. El SW de MV3 NO tiene
    // URL.createObjectURL, así que se entrega por data URL desde aquí.
    // Atajo honesto: un data URL listo (p.ej. fotograma capturado) se
    // descarga directamente — sin reconstrucción ambigua de bytes.
    if (typeof msg.dataUrl === "string" && msg.dataUrl.startsWith("data:")) {
      // Cota previa: ~128MB de bytes ≈ 171M caracteres base64. Sin esto, un
      // data: arbitrario entra directo a chrome.downloads sin límite.
      if (msg.dataUrl.length > 175 * 1024 * 1024) {
        sendResponse({ ok: false, error: "El data URL supera el límite de entrega (128 MB)." });
        return;
      }
      const name = safeDownloadName(msg.filename, "", "png");
      (async () => {
        try {
          const viaOff = await deliverUrlViaOffscreen(msg.dataUrl, name);
          if (viaOff) {
            sendResponse(viaOff);
            return;
          }
          const id = await chrome.downloads.download({ url: msg.dataUrl, filename: name, conflictAction: "uniquify" });
          sendResponse(await monitorDownloadId(id));
        } catch (e) {
          sendResponse({ ok: false, error: String(e) });
        }
      })();
      return true;
    }
    let data = msg.data;
    if (!data) {
      sendResponse({ ok: false, error: "Sin datos" });
      return;
    }
    // El content script envía un array de números plano (determinista).
    // Se descarga AQUÍ (el SW), con data URL chunked — NO se reenvía al panel:
    // chrome.runtime.sendMessage no serializa binarios grandes (verificado:
    // ArrayBuffer llega {}, array plano revienta, Uint8Array >64MB no
    // serializa). El SW de MV3 no tiene URL.createObjectURL, así que el data
    // URL chunked es la única vía.
    // Cota ANTES de materializar: para arrays la longitud se conoce sin
    // copiar; el chequeo anterior llegaba tras Uint8Array.from (pico ya pagado).
    const declaredLen = Array.isArray(data)
      ? data.length
      : data instanceof ArrayBuffer
        ? data.byteLength
        : ArrayBuffer.isView(data)
          ? data.byteLength
          : null;
    if (declaredLen !== null && declaredLen > 128 * 1024 * 1024) {
      sendResponse({ ok: false, error: `El blob (${(declaredLen / 1048576).toFixed(0)} MB) supera el límite de entrega (128 MB). Descárgalo desde el panel (cola por chunks).` });
      return;
    }
    let bytes;
    if (Array.isArray(data)) {
      bytes = Uint8Array.from(data);
    } else if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
      try {
        const values = Object.values(data);
        if (values.length > 128 * 1024 * 1024) throw new Error("oversize");
        bytes = Uint8Array.from(values);
      } catch {
        sendResponse({ ok: false, error: "Datos no válidos" });
        return;
      }
    }
    const mime = msg.mime || "video/mp4";
    const name = safeDownloadName(msg.filename, "", "", mime);
    if (bytes.length > 128 * 1024 * 1024) {
      sendResponse({ ok: false, error: `El blob (${(bytes.length / 1048576).toFixed(0)} MB) supera el límite de entrega (128 MB). Descárgalo desde el panel (cola por chunks).` });
      return;
    }
    (async () => {
      try {
        const viaOff = await deliverBytesViaOffscreen(bytes, mime, name);
        if (viaOff) {
          sendResponse({ ok: !!viaOff.ok, error: viaOff.ok ? undefined : viaOff.error });
          return;
        }
        const dataUrl = bytesToDataUrl(bytes, mime);
        await chrome.downloads.download({ url: dataUrl, filename: name, conflictAction: "uniquify" });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }
  if (msg?.type === "sw-fetch-blob") {
    // Nivel A del fallback anti-hotlink (GENÉRICO): el SW hace el fetch (sin
    // CORS con <all_urls>) con el Referer REAL de la página inyectado por una
    // regla DNR EFÍMERA por descarga. Resuelve servidores cross-origin que
    // responden sin cabeceras permisivas donde el content script muere por CORS.
    // La implementación es swFetchAndDownload (verificación de bytes y estado
    // final incluidos) — la misma que usa la descarga honesta del overlay.
    const { url, filename } = msg;
    const pageUrl = sender.tab?.url || msg.pageUrl || "";
    if (!url) {
      sendResponse({ ok: false, error: "Sin URL" });
      return;
    }
    swFetchAndDownload(url, filename, pageUrl).then(
      (r) => sendResponse(r),
      (e) => sendResponse({ ok: false, error: String(e?.message || e) })
    );
    return true; // respuesta asíncrona
  }
  if (msg?.type === "fetch-blob-data") {
    // Devuelve el recurso como data URL al llamador (overlay/panel) para
    // operaciones LOCALES: captura de fotogramas y copiar al portapapeles en
    // CDNs cross-origin cuyo canvas queda contaminado (CORS). Límite 64MB:
    // es captura de medios puntuales, no descargas grandes.
    const url = msg.url || "";
    const pageUrl = msg.pageUrl || sender.tab?.url || "";
    if (!/^https?:/.test(url)) {
      sendResponse({ ok: false, error: "URL no válida para captura" });
      return;
    }
    swFetchAsDataUrl(url, pageUrl, 64 * 1024 * 1024).then(
      ({ bytes, mime }) => sendResponse({ ok: true, dataUrl: bytesToDataUrl(bytes, mime), size: bytes.byteLength }),
      (e) => sendResponse({ ok: false, error: String(e?.message || e) })
    );
    return true; // respuesta asíncrona
  }
  if (msg?.type === "fetch-range-data") {
    // Rango acotado con Referer de la pagina (regla DNR exacta): ultimo
    // peldaño de la escalera anti-403 para previews (cabecera/cola/segmento).
    // Medido: hay CDN que dan 403 al Referer chrome-extension:// y exigen
    // el de la pagina; este fetch es el unico camino que puede fijarlo.
    const url = msg.url || "";
    const pageUrl = msg.pageUrl || sender.tab?.url || "";
    const start = Math.max(0, Math.floor(Number(msg.start) || 0));
    const end = Math.floor(Number(msg.end));
    if (!/^https?:/.test(url)) {
      sendResponse({ ok: false, error: "URL no válida" });
      return;
    }
    (async () => {
      const ruleId = pageUrl ? await dnrSetAuthRule(url, pageUrl) : null;
      try {
        const ranged = Number.isFinite(end) && end >= start;
        const headers = ranged ? { Range: `bytes=${start}-${end}` } : {};
        const cap = ranged ? end - start + 1 + 1024 * 1024 : 32 * 1024 * 1024;
        const res = await fetch(url, {
          headers,
          credentials: "include",
          cache: "no-store",
          ...(pageUrl ? { referrer: pageUrl, referrerPolicy: "unsafe-url" } : { referrerPolicy: "no-referrer" }),
          signal: AbortSignal.timeout(30000),
        });
        if (!res.ok && res.status !== 206) {
          sendResponse({ ok: false, status: res.status });
          return;
        }
        let total = null;
        const cr = res.headers.get("content-range");
        const m = cr && /bytes \d+-\d+\/(\d+)/.exec(cr);
        if (m) total = Number(m[1]);
        const declared = Number(res.headers.get("content-length") || 0);
        if (res.status === 200 && declared > cap) {
          try { await res.body?.cancel(); } catch { /* cortado */ }
          sendResponse({ ok: false, status: 200, error: "range-ignored" });
          return;
        }
        let bytes;
        const reader = res.body?.getReader();
        if (reader) {
          const chunks = [];
          let got = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            got += value.length;
            if (got > cap) {
              try { await reader.cancel(); } catch { /* cortado */ }
              sendResponse({ ok: false, status: res.status, error: "cap" });
              return;
            }
            chunks.push(value);
          }
          bytes = new Uint8Array(got);
          let off = 0;
          for (const c of chunks) { bytes.set(c, off); off += c.length; }
        } else {
          bytes = new Uint8Array(await res.arrayBuffer());
        }
        const mime = res.headers.get("content-type") || "application/octet-stream";
        sendResponse({ ok: true, status: res.status, total, dataUrl: bytesToDataUrl(bytes, mime) });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      } finally {
        if (ruleId) await dnrClearAuthRule(url);
      }
    })();
    return true; // respuesta asíncrona
  }
  if (msg?.type === "capture-in-page") {
    // Fallback anti-hotlink: el panel pide capturar el recurso DESDE la página
    // (con cookies + Referer de sesión). Se reenvía al content script del tab
    // (frame 0 o, si no responde, cualquier frame vivo). La respuesta llega
    // cuando el blob ya se entregó al panel vía overlay-download-blob.
    const { url, filename, tabId } = msg;
    if (!url || !tabId) {
      sendResponse({ ok: false, error: "Faltan url/tabId" });
      return;
    }
    (async () => {
      try {
        let target = { frameId: 0 };
        try {
          await chrome.tabs.sendMessage(tabId, { type: "ping" });
        } catch {
          // Frame principal sin content script (o navegó): probar los frames.
          const frames = await chrome.webNavigation.getAllFrames(tabId);
          const alive = frames?.find((f) => f.frameId !== 0);
          if (!alive) throw new Error("No hay content script en esta pestaña");
          target = { frameId: alive.frameId };
          await chrome.tabs.sendMessage(tabId, { type: "ping" }, target);
        }
        const res = await chrome.tabs.sendMessage(tabId, { type: "capture-in-page", url, filename }, target);
        sendResponse(res || { ok: false, error: "Sin respuesta del content script" });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    })();
    return true;
  }
  if (msg?.type === "overlay-download-audio") {
    // Extraer SOLO el audio, con VERIFICACIÓN PREVIA y honestidad:
    //   - blob: sin URL de red → error honesto (el host no puede leer blobs).
    //   - Vídeo directo: se comprueba la pista de audio REAL (cajas MP4 hdlr
    //     "soun" / CodecID WebM). Los GIF de X son MP4 mudos: no se encola
    //     una extracción que solo puede producir un archivo sin sentido.
    //   - Manifiesto/plataforma: yt-dlp -x (bestaudio) decide el audio real.
    // {ok:true} significa "encolado en el procesador local", NUNCA "terminado".
    const url = msg.url || "";
    if (!url) {
      sendResponse({ ok: false, error: "Sin URL" });
      return;
    }
    if (url.startsWith("blob:")) {
      sendResponse({ ok: false, error: "El vídeo está en memoria (blob:). Reprodúcelo para que se capture el stream y vuelve a intentarlo." });
      return;
    }
    const port = connectNative();
    if (!port) {
      sendResponse({ ok: false, error: "El host nativo no está instalado (necesario para extraer audio)." });
      return;
    }
    const isDirectVideo = /\.(mp4|webm|mov|mkv|m4v|ogv|3gp)(?:[?#].*)?$/i.test(url);
    if (isDirectVideo) {
      // IIFE async: el listener es síncrono; la verificación de pista de
      // audio es asíncrona → respuesta diferida (return true más abajo).
      (async () => {
        try {
          const audio = await OperantMedia.hasAudioTrack(url);
          if (audio === false) {
            sendResponse({ ok: false, error: "Este medio NO tiene pista de audio (es un GIF o un vídeo mudo). No hay audio que extraer." });
            return;
          }
          nativeSend("ffmpeg-op", { url, op: "extract-mp3", options: {} });
          sendResponse({
            ok: true,
            note: audio === true
              ? "Extrayendo audio con ffmpeg del host…"
              : "Extrayendo audio con ffmpeg (no se pudo verificar la pista de audio; si el vídeo es mudo, el host lo reportará).",
          });
        } catch (e) {
          sendResponse({ ok: false, error: String(e) });
        }
      })();
      return true; // respuesta asíncrona
    }
    try {
      nativeSend("ytdl", { url, filename: msg.filename || "", format: "bestaudio/best" });
      sendResponse({ ok: true, note: "Extrayendo audio con yt-dlp (bestaudio)…" });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return;
  }
  if (msg?.type === "overlay-download-gif-video") {
    // GIF como vídeo (webm): lo convierte el host nativo con ffmpeg.
    // Guard honesto: un blob: de la página no es accesible para el host.
    const url = msg.url || "";
    if (!url) {
      sendResponse({ ok: false, error: "Sin URL" });
      return;
    }
    if (url.startsWith("blob:")) {
      sendResponse({ ok: false, error: "El GIF está en memoria (blob:). Reprodúcelo para que se capture el stream y vuelve a intentarlo." });
      return;
    }
    const port = connectNative();
    if (!port) {
      sendResponse({ ok: false, error: "El host nativo no está instalado (necesario para convertir GIF a vídeo)." });
      return;
    }
    try {
      nativeSend("ffmpeg-op", { url, op: "convert-webm", options: {} });
      sendResponse({ ok: true, note: "Convirtiendo GIF a vídeo con ffmpeg del host…" });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return;
  }
  if (msg?.type === "set-auto") {
    autoDetect = !!msg.value;
    chrome.storage.local.set({ autoDetect });
    sendResponse({ ok: true });
    return;
  }
  if (msg?.type === "scan-progress") {
    // Progreso real del content script -> panel (barra "Analizando X de Y").
    chrome.runtime
      .sendMessage({
        type: "scan-progress",
        tabId: sender.tab?.id,
        done: msg.done,
        total: msg.total,
        phase: msg.phase,
        found: msg.found,
      })
      .catch(() => {});
    sendResponse({ ok: true });
    return;
  }
  if (msg?.type === "content-ready") {
    // El content script se acaba de inyectar: reenviarle los streams capturados
    // por webRequest antes de su inyección (evita perder m3u8/mpd tempranos).
    const tabId = sender.tab?.id;
    if (tabId != null) {
      const net = (tabs.get(tabId)?.items || []).filter((i) => i.source === "network");
      if (net.length) {
        chrome.tabs.sendMessage(tabId, { type: "network-media", items: net }).catch(() => {});
      }
      // Manifiestos vistos sin pestaña (SW de la página): se entregan ahora.
      const orphans = drainOrphanStreams();
      if (orphans.length) {
        const items = orphans.map((url) =>
          withSeq({
            url,
            type: "video",
            ext: extOf(url),
            domain: domainOf(url),
            sizeKB: null,
            sizeUnknown: false,
            source: "network",
            method: "manifest",
          })
        );
        for (const it of items) {
          const tab = ensureTab(tabId);
          if (!tab.items.some((x) => x.url === it.url)) tab.items.push(it);
        }
        chrome.tabs.sendMessage(tabId, { type: "network-media", items }).catch(() => {});
      }
    }
    sendResponse({ ok: true });
    return;
  }
  if (msg?.type === "set-dnr-referer") {
    // El panel pide crear la regla DNR efímera que inyecta el Referer de la
    // página para las peticiones del propio SW (y de las páginas de extensión,
    // mismo origin). La usa la cola por chunks del panel para descargar
    // archivos grandes con protección de cabecera Referer.
    const { url, pageUrl } = msg;
    if (!url) {
      sendResponse({ ok: false, error: "Sin URL" });
      return;
    }
    dnrSetAuthRule(url, pageUrl || "")
      .then((ok) => sendResponse({ ok }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true; // respuesta asíncrona
  }
  if (msg?.type === "clear-dnr-referer") {
    if (msg.url) dnrClearAuthRule(msg.url);
    sendResponse({ ok: true });
    return;
  }
  if (msg?.type === "set-dnr-referer-host") {
    // El panel crea una regla DNR por HOST antes de descargar los segmentos de
    // un m3u8 (ruta rápida): una sola regla cubre todos los segmentos del CDN.
    const { host, pageUrl } = msg;
    if (!host || !pageUrl) {
      sendResponse({ ok: false, error: "Faltan host/pageUrl" });
      return;
    }
    dnrSetRefererHostRule(host, pageUrl).then((ruleId) => sendResponse({ ok: !!ruleId, ruleId }));
    return true; // respuesta asíncrona
  }
  if (msg?.type === "clear-dnr-referer-host") {
    if (msg.host) dnrClearRefererHostRule(msg.host);
    sendResponse({ ok: true });
    return;
  }
  if (msg?.type === "open-tab") {
    // Abre una URL en una pestaña nueva (usado por la búsqueda inversa).
    if (msg.url && /^https?:/.test(msg.url)) {
      chrome.tabs.create({ url: msg.url }).catch(() => {});
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, error: "URL no válida" });
    }
    return;
  }
  if (msg?.type === "auth-permission-changed") {
    // El panel acaba de conceder (o revocar) el permiso opcional `cookies`.
    // Se invalida el estado cacheado para que la siguiente regla DNR incluya
    // la cabecera Cookie, y se retiran las reglas vivas que se instalaron sin
    // ella: si no, el Referer se iría solo y la descarga de un recurso
    // autenticado seguiría fallando.
    (async () => {
      cookiesPermGranted = await hasCookiesPermission();
      const stale = [...dnrAuthRules.keys()];
      for (const key of stale) await dnrRemoveAuthRule(key);
      sendResponse({ ok: true, cookies: cookiesPermGranted });
    })();
    return true;
  }
  if (msg?.type === "upload-tmp") {
    // Sube un blob (frame capturado / imagen local) a LITTERBOX (catbox
    // temporal, expira en 1h) para la búsqueda inversa. Se hace AQUÍ (SW), no
    // en el content script: el fetch desde la página muere por CORS/CSP
    // ("failed to fetch"), mientras que el SW con <all_urls> no tiene CORS.
    // El content script envía el PNG como base64 (lo único que serializa de
    // forma fiable content->SW en MV3).
    (async () => {
      try {
        if (typeof msg.data !== "string" || !msg.data) throw new Error("Sin datos de imagen");
        const b64 = msg.data.replace(/^data:[^,]+,/, "");
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        if (!bytes.byteLength) throw new Error("Sin datos de imagen");
        const mime = msg.mime || "image/png";
        const name = msg.filename || "frame.png";
        // Tope de 32MB: Litterbox acepta hasta 1GB, pero un frame es ~1MB y
        // no tiene sentido subir más (la API de subida es para frames).
        if (bytes.byteLength > 32 * 1024 * 1024) {
          throw new Error(`La imagen (${(bytes.byteLength / 1048576).toFixed(1)} MB) es demasiado grande para subirla (máx. 32 MB).`);
        }
        const blob = new Blob([bytes], { type: mime });
        const form = new FormData();
        form.append("reqtype", "fileupload");
        form.append("time", "1h"); // TTL mínimo de Litterbox (1h); el frame se consume en segundos
        form.append("fileToUpload", blob, name);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 60000);
        const res = await fetch("https://litterbox.catbox.moe/resources/internals/api.php", {
          method: "POST",
          body: form,
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        const text = await res.text();
        if (!res.ok) throw new Error(`Litterbox respondió HTTP ${res.status}`);
        const url = text.trim();
        if (!/^https?:\/\//.test(url)) throw new Error("Litterbox no devolvió una URL válida");
        sendResponse({ ok: true, url });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    })();
    return true; // respuesta asíncrona
  }
  if (msg?.type === "native-healthcheck") {
    nativeHealthcheck().then(sendResponse);
    return true;
  }
  if (msg?.type === "native-tools-status") {
    // Pide al host refrescar la cache de versiones; el estado llega por broadcast.
    const port = connectNative();
    if (port) {
      try {
        nativeSend("check-updates", {});
      } catch {
        /* host caido: se reporta con el estado cacheado */
      }
    }
    sendResponse({ status: nativeStatus });
    return;
  }
  if (msg?.type === "native-tool-action") {
    sendResponse(sendNativeToolAction(msg.action, msg.tool));
    return;
  }
  if (msg?.type === "ytdl-download") {
    handleYtdl(msg).then(sendResponse);
    return true;
  }
  if (msg?.type === "record-start") {
    const port = connectNative();
    if (!port) {
      sendResponse({ ok: false, error: "El host nativo no está instalado. Abre Herramientas e instálalo." });
      return;
    }
    recSession = { tabId: msg.tabId, session: null, filename: null };
    nativeSend("rec-begin", {}, "rec");
    chrome.tabs.sendMessage(
      msg.tabId,
      { type: "rec-start" },
      { frameId: 0 },
      (r) => {
        const err = chrome.runtime.lastError;
        if (err || !r?.ok || r?.installed === false) {
          recFail(
            r?.installed === false
              ? "La grabación no está disponible en este navegador o página (hook MSE no activo)."
              : "No se pudo iniciar la grabación en la pestaña activa."
          );
        }
      }
    );
    recBroadcast({ state: "starting" });
    sendResponse({ ok: true });
    return;
  }
  if (msg?.type === "record-stop") {
    if (!recSession) {
      sendResponse({ ok: false, error: "No hay grabación en curso." });
      return;
    }
    chrome.tabs
      .get(recSession.tabId)
      .then((tab) => {
        if (recSession) recSession.filename = (tab?.title || "grabacion").slice(0, 120);
      })
      .catch(() => {})
      .finally(() => {
        if (recSession) chrome.tabs.sendMessage(recSession.tabId, { type: "rec-stop" }).catch(() => {});
      });
    sendResponse({ ok: true });
    return;
  }
  if (msg?.type === "rec-relay") {
    // Datos y eventos del recorder (MAIN world) llegados vía content script.
    const p = msg.payload || {};
    if (p.type === "started" && p.drm) {
      // Honestidad inmediata: la página usa EME/DRM — la grabación interna
      // no puede capturar contenido cifrado. Fallar la sesión ya.
      recFail(p.error || "Esta página usa DRM (EME): la grabación interna no puede capturar contenido cifrado.");
      return;
    }
    if (!recSession || p.type === "started") return;
    // El relay solo puede venir del content script de la pestaña que graba.
    if (sender.tab?.id != null && sender.tab.id !== recSession.tabId) return;
    if (p.type === "stats") {
      recBroadcast({ state: "recording", bytes: p.bytes, segments: p.segments, sources: p.sources });
    } else if (p.type === "track-chunk") {
      // Validación antes del host nativo: pista conocida, payload acotado
      // (el recorder trocea a ≤1MB binario ≈ 1,4M chars base64) y secuencia
      // contigua por pista. Un hueco/duplicado aborta la grabación en voz
      // alta en vez de entregar un fichero con agujeros en silencio.
      if (p.track !== "audio" && p.track !== "video") return;
      if (typeof p.data !== "string" || p.data.length === 0 || p.data.length > 1500000) {
        recFail("Chunk de grabación inválido (tamaño).");
        return;
      }
      const expected = recSession.nextIndex?.[p.track] ?? 0;
      if (Number.isInteger(p.index) && p.index !== expected) {
        recFail(`Chunk de grabación fuera de secuencia (${p.track} #${p.index}, esperado #${expected}). Grabación abortada para no entregar un archivo corrupto.`);
        return;
      }
      recSession.nextIndex = recSession.nextIndex || {};
      recSession.nextIndex[p.track] = expected + 1;
      const port = connectNative();
      if (port && recSession.session) {
        nativeSend("rec-append", { session: recSession.session, track: p.track, data: p.data, index: p.index }, "rec");
      }
    } else if (p.type === "stopped") {
      const session = recSession;
      const port = connectNative();
      const finishStopped = (tab) => {
        const filename = (tab?.title || "grabacion").slice(0, 120);
        if (port && session.session) {
          const jobId = nativeSend("rec-end", { session: session.session, filename }, "rec");
          // El ensamblado lo lanza el host desde ESTA petición, así que hereda su
          // id. El panel lo necesita para distinguir el progreso del ensamblado
          // del progreso de una descarga normal: `ffmpeg-progress` significa
          // cosas distintas y antes se escribían en los mismos widgets.
          recSession.assembleJobId = jobId;
          recBroadcast({ state: "assembling", jobId });
        } else {
          recFail(p.error || "La grabación terminó sin sesión del host nativo.");
        }
      };
      chrome.tabs.get(session.tabId).then(finishStopped).catch(() => finishStopped(null));
    } else if (p.type === "cancelled") {
      const port = connectNative();
      if (port && recSession.session) nativeSend("rec-cancel", { session: recSession.session }, "rec");
      recSession = null;
      recBroadcast({ state: "idle" });
    }
    return;
  }
});

async function handleYtdl(msg) {
  const port = connectNative();
  if (!port) {
    return { ok: false, error: "El host nativo no está instalado. Descarga operant-host.exe desde la página de Releases del repositorio y ejecútalo con doble clic." };
  }
  try {
    nativeSend("ytdl", { url: msg.url, filename: msg.filename, format: msg.format || null });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// --- Modo grabación: captura de buffers MSE del reproductor ---
// El recorder-main.js (mundo MAIN, document_start) captura appendBuffer; los
// datos llegan al SW vía content script y se pasan al host tal cual
// (passthrough sin acumular: el host los escribe a disco en su bucle
// principal, que preserva el orden). El ffmpeg final corre en el host.
let recSession = null; // { tabId, session, filename } | null

function recBroadcast(patch) {
  chrome.runtime.sendMessage({ type: "rec", ...patch }).catch(() => {});
}

function recFail(message) {
  const session = recSession?.session || null;
  if (session) {
    nativeSend("rec-cancel", { session }, "rec");
  }
  recSession = null;
  recBroadcast({ state: "error", message });
}

// Sink OPFS en el SW (mismo patrón que el panel): el motor escribe los
// segmentos en orden a un temporal en disco; la RAM queda acotada por la
// ventana de concurrencia y NO hay tope de 128MB (el fichero jamás pasa
// entero por memoria del SW ni por mensajería: lo entrega el offscreen
// leyendo OPFS del mismo origen).
const SW_OPFS_DIR = "operant-hls-sw";
async function swMakeOpfsSink() {
  try {
    if (!navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(SW_OPFS_DIR, { create: true });
    const tmpName = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
    const handle = await dir.getFileHandle(tmpName, { create: true });
    // Escritura duradera por segmento (espejo del sink del panel): un
    // writable abierto sin close() no commitea; si el SW muere a mitad, lo
    // escrito en buffer se perderia. Reabrir+seek+write+close por chunk.
    let offset = 0;
    let chain = Promise.resolve();
    return {
      tmpName,
      sink: {
        write: (part) => {
          chain = chain.then(async () => {
            const w = await handle.createWritable({ keepExistingData: true });
            try {
              await w.seek(offset);
              await w.write(part);
              await w.close();
            } catch (e) {
              try { await w.abort(); } catch { /* ya cerrado */ }
              throw e;
            }
            offset += part.byteLength ?? part.size ?? 0;
          });
          return chain;
        },
      },
      async finishFile() {
        await chain;
        return await handle.getFile();
      },
      async cleanup() {
        try { await chain; } catch { /* escritura en curso fallida: se borra igual */ }
        try { await dir.removeEntry(tmpName); } catch { /* ya borrado */ }
      },
    };
  } catch {
    return null;
  }
}

// Entrega un fichero OPFS ya escrito vía offscreen (ver offscreen.js, tipo
// operant-deliver-opfs): localiza y monitoriza la descarga como siempre.
async function deliverFileViaOffscreen(dirName, tmpName, mime, filename, size) {
  if (!(await ensureOffscreenDocument())) return null;
  const beforeIds = new Set((await chrome.downloads.search({ limit: 500 }).catch(() => [])).map((d) => d.id));
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ type: "operant-deliver-opfs", dir: dirName, name: tmpName, mime, filename });
  } catch {
    return null;
  }
  if (!res?.ok) return null;
  const item = await waitForNewDownload({
    searchFn: () => chrome.downloads.search({ limit: 500 }),
    beforeIds,
    filename,
    size: size || 0,
    timeoutMs: 20000,
  });
  if (!item) return null;
  return monitorDownloadId(item.id);
}

// --- Ruta rápida HLS en el SW (fallback del overlay sin host nativo) ---
// Ejecuta el MISMO motor hls-fast.js que el panel, con sink OPFS: sin tope
// de tamaño (el tope de 128MB queda solo para el fallback en memoria si
// OPFS no existiera). El progreso se difunde al panel si está abierto.
async function swFastHls(url, filename, tabId) {
  let pageUrl = "";
  try {
    if (tabId != null) pageUrl = (await chrome.tabs.get(tabId))?.url || "";
  } catch {
    pageUrl = ""; // pestaña cerrada mientras se descargaba
  }
  const hostRules = new Set();
  let opfsSink = null;
  try {
    opfsSink = await swMakeOpfsSink();
    const result = await HLSFast.downloadHls({
      url,
      concurrency: 6,
      streamSink: opfsSink?.sink || null,
      allowLive: false, // sin botón de parada en el SW: un live no debe colgarse aquí
      requireAudio: true, // variante muda (audio separado) → error honesto, no vídeo sin sonido
      beforeFetch: async (segUrl) => {
        try {
          const host = new URL(segUrl).hostname;
          if (pageUrl && /^https?:/.test(segUrl) && !hostRules.has(host)) {
            hostRules.add(host);
            await dnrSetRefererHostRule(host, pageUrl);
          }
        } catch {
          /* sin regla por host: el fetch del SW con <all_urls> suele bastar */
        }
      },
      onProgress: (done, total) => {
        if (total > 0) {
          chrome.runtime.sendMessage({ type: "fast-progress", done, total, name: filename }).catch(() => {});
        }
      },
    });
    const mime = result.kind === "ts" ? "video/mp2t" : "video/mp4";
    // Nombre de archivo: los manifiestos suelen llamarse playlist/master/
    // dynamic — con nombre genérico se usa el TÍTULO de la pestaña (genérico
    // para cualquier web, sin listas de sitios). El título lo controla la
    // página, así que pasa por el saneador como cualquier otro nombre.
    let baseName = filename || urlBasename(url) || "video";
    if (/^(playlist|master|index|manifest|dynamic)$/i.test(baseName.replace(/\.(m3u8|mpd)$/i, ""))) {
      try {
        if (tabId != null) {
          const t = await chrome.tabs.get(tabId);
          if (t?.title) baseName = String(t.title).slice(0, 120);
        }
      } catch {
        /* pestaña cerrada mientras se descargaba */
      }
    }
    const name = safeDownloadName(
      baseName.replace(/\.(m3u8|mpd)$/i, ""),
      url,
      result.kind === "ts" ? "ts" : "mp4"
    );
    // Entrega: OPFS (sin tope) preferente; memoria solo como fallback sin
    // OPFS (con su tope honesto de 128MB, porque el blob entero pasaria por
    // RAM del SW y por data URL).
    let delivered = null;
    let headBytesForAudio = null;
    if (result.streamed && opfsSink) {
      const file = await opfsSink.finishFile();
      delivered = await deliverFileViaOffscreen(SW_OPFS_DIR, opfsSink.tmpName, mime, name, file.size);
      if (delivered && !delivered.ok) delivered = null;
      if (!delivered && file.size <= 128 * 1024 * 1024) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        delivered = await deliverBytesViaOffscreen(bytes, mime, name);
        if (!delivered) {
          const dataUrl = bytesToDataUrl(bytes, mime);
          const downloadId = await chrome.downloads.download({ url: dataUrl, filename: name, conflictAction: "uniquify" });
          delivered = await monitorDownloadId(downloadId);
        }
        headBytesForAudio = bytes.subarray(0, Math.min(bytes.length, 3 * 1024 * 1024));
      }
      if (delivered && !headBytesForAudio) {
        try {
          headBytesForAudio = new Uint8Array(await file.slice(0, 3 * 1024 * 1024).arrayBuffer());
        } catch { /* sin verificacion de audio: no avisar en falso */ }
      }
      if (!delivered && file.size > 128 * 1024 * 1024) {
        throw new Error("Sin entrega OPFS disponible para un fichero tan grande: abre el panel y usa la ruta rapida alli (cola en streaming).");
      }
    } else {
      const bytes = new Uint8Array(await result.blob.arrayBuffer());
      if (bytes.length > 128 * 1024 * 1024) {
        throw new Error(
          `El vídeo (${(bytes.length / 1048576).toFixed(0)} MB) supera el límite de entrega en memoria (128 MB) y OPFS no está disponible aquí. Abre el panel y usa la ruta rápida allí (cola sin ese límite).`
        );
      }
      delivered = await deliverBytesViaOffscreen(bytes, mime, name);
      if (delivered && !delivered.ok) delivered = null;
      if (!delivered) {
        const dataUrl = bytesToDataUrl(bytes, mime);
        const downloadId = await chrome.downloads.download({ url: dataUrl, filename: name, conflictAction: "uniquify" });
        delivered = await monitorDownloadId(downloadId); // honesto hasta el final
      }
      headBytesForAudio = bytes.subarray(0, Math.min(bytes.length, 3 * 1024 * 1024));
    }
    if (!delivered?.ok) throw new Error(delivered?.error || "entrega no confirmada");
    const mb = (result.bytes / 1048576).toFixed(1);
    // Verificación honesta de pista de audio (las cajas moov/trak van al
    // principio, así que basta con mirar la cabeza).
    //
    // Solo tiene sentido en fMP4: en MPEG-TS no existe la caja `hdlr`, luego el
    // test era siempre falso y además sería imposible. Antes la comprobaba para
    // los dos formatos, así que TODA descarga TS avisaba de "sin pista de
    // audio" aunque fuera un stream normal con sonido. Y el `...bytes.subarray`
    // de 3 MB lanzaba RangeError por límite de argumentos, es decir, después
    // de que la descarga ya se hubiera entregado: el usuario veía "falló" en
    // una descarga completada.
    const noAudio =
      result.kind !== "ts" &&
      (headBytesForAudio
        ? !bytesContainAscii(headBytesForAudio, "soun", headBytesForAudio.length)
        : result.hasAudio === false);
    return {
      ok: true,
      note: `Descarga completada y verificada: ${result.segments} segmentos, ${mb} MB.` +
        (noAudio ? " ATENCIÓN: sin pista de audio (variante con audio separado — se necesita el companion para unirlo)." : "") +
        (result.hasDiscontinuity ? " ATENCIÓN: stream con discontinuidades (varios periodos): algunos reproductores pueden reproducir mal el MP4 concatenado; para garantía total usa el companion/yt-dlp." : ""),
    };
  } finally {
    // Reglas DNR efímeras: limpiar SIEMPRE (éxito, fallo o cancelación).
    for (const host of hostRules) dnrClearRefererHostRule(host);
    // Los tokens AES expiran: no arrastrar claves entre descargas.
    HLSFast.clearKeyCache();
    // Temporal OPFS: borrar SIEMPRE (entregado o no).
    if (opfsSink) {
      try { await opfsSink.cleanup(); } catch { /* ya borrado */ }
    }
  }
}

// Nota: la cola de descargas por chunks vive en el PANEL (panel.js), no en el SW:
// los service workers de MV3 no tienen URL.createObjectURL, necesario para
// entregar el blob ensamblado a chrome.downloads.

const NATIVE_FFMPEG_OPS = new Set([
  "extract-mp3", "remux-mp4", "compress", "resize-50", "convert-webm", "hls-dash", "dash-merge", "img-webp",
]);
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "ffmpeg-op") {
    // Allowlist de operaciones: este listener reenvía al host nativo; sin
    // filtro, cualquier contexto de la extensión podría pedir operaciones
    // arbitrarias futuras del host. Defensa en profundidad (no hay
    // externally_connectable: solo contextos propios pueden enviar).
    if (!NATIVE_FFMPEG_OPS.has(msg.op) || typeof msg.url !== "string" || !/^https?:/i.test(msg.url)) {
      sendResponse({ ok: false, error: "Operación o URL no permitida." });
      return;
    }
    const port = connectNative();
    if (!port) {
      sendResponse({ ok: false, error: "El host nativo no está instalado." });
      return;
    }
    try {
      nativeSend("ffmpeg-op", { url: msg.url, op: msg.op, options: msg.options || {} });
      sendResponse({ ok: true });
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
    return;
  }
  if (msg?.type === "ytdl-list-formats") {
    if (typeof msg.url !== "string" || !/^https?:/i.test(msg.url)) {
      sendResponse({ ok: false, error: "URL no permitida." });
      return;
    }
    const port = connectNative();
    if (!port) {
      sendResponse({ ok: false, error: "El host nativo no está instalado." });
      return;
    }
    try {
      nativeSend("ytdl-list-formats", { url: msg.url });
      sendResponse({ ok: true });
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
    return;
  }
});

// --- Auto-reparación de content scripts huérfanos ---
// Tras recargar la extensión, las pestañas abiertas conservan content scripts
// de la generación anterior (canal chrome.runtime muerto → "Extension
// context invalidated" en cada interacción). Cuando el SW toca una pestaña
// (panel, escaneo) y esta no responde, re-inyecta los content scripts de la
// generación actual: la pestaña se auto-repara sin recargar la página.
async function tabAlive(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "ping" });
    return true;
  } catch {
    return false;
  }
}

async function reinjectContentScripts(tabId) {
  if (!chrome.scripting?.executeScript) return false;
  try {
    // Expulsar la generación anterior por el canal chrome.runtime: solo la
    // extensión puede enviar ese mensaje (una página no puede falsificarlo,
    // a diferencia del CustomEvent anterior que cualquier script disparaba).
    try {
      await chrome.tabs.sendMessage(tabId, { type: "operant-kill-generation" });
    } catch {
      /* generación anterior ya muerta o sin listener: se inyecta igual */
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["shared/icons.js", "shared/classify.js", "shared/i18n.js", "shared/dl-indicator.js", "content.js"],
    });
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        files: ["recorder-main.js"],
      });
    } catch {
      /* MAIN world no inyectable en algunas páginas: la parte aislada ya está */
    }
    return true;
  } catch {
    return false; // páginas no inyectables (chrome://, webstore, PDF viewer…)
  }
}

async function handleGetState(tabId) {
  const tab = ensureTab(tabId);
  try {
    const stored = await chrome.storage.session.get(keyFor(tabId));
    if (stored[keyFor(tabId)] && tab.items.length === 0) {
      tab.items = stored[keyFor(tabId)];
      // El contador de seq es de proceso: tras un reinicio del SW debe
      // continuar por encima del máximo restaurado (sin colisiones).
      for (const it of tab.items) {
        if (typeof it.seq === "number" && it.seq >= seqCounter) seqCounter = it.seq + 1;
      }
    }
  } catch {
    /* sin persistencia */
  }
  // Pide un escaneo fresco al content script (si existe) y mezcla.
  // RESPUESTA INMEDIATA: el estado actual ya es fiel. Esperar aquí a la
  // enriqueción de tamaños (GET por item; cientos en páginas grandes) era la
  // causa del ciclo de carga infinito del panel. La enriqueción continúa en
  // background y su progreso llega por broadcasts state-updated (throttled).
  // Antes de escanear: si la pestaña tiene un content script huérfano
  // (extensión recargada), se re-inyecta — auto-reparación transparente.
  try {
    if (!(await tabAlive(tabId))) await reinjectContentScripts(tabId);
    const res = await chrome.tabs.sendMessage(tabId, { type: "scan" });
    if (res?.items) {
      const byUrl = new Map(tab.items.map((it) => [it.url.split("#")[0], it]));
      for (const item of res.items) {
        const k = item.url.split("#")[0];
        byUrl.set(k, mergeItem(byUrl.get(k), item));
      }
      tab.items = trimTabItems([...byUrl.values()]);
    }
    updateBadge(tabId);
    persistTab(tabId);
    enrichMissing(tabId); // sin await: tamaños en vivo vía broadcast
    return { items: tab.items, reachable: true };
  } catch {
    return { items: tab.items, reachable: false };
  }
}

async function requestScan(tabId) {
  try {
    if (!(await tabAlive(tabId))) await reinjectContentScripts(tabId);
    // force-rescan (no "scan"): re-ejecuta fullScan para que el progreso real
    // del barrido de estilos fluya al panel con el botón «Actualizar».
    const res = await chrome.tabs.sendMessage(tabId, { type: "force-rescan" });
    const tab = ensureTab(tabId);
    if (res?.items) {
      const byUrl = new Map(tab.items.map((it) => [it.url.split("#")[0], it]));
      for (const item of res.items) {
        const k = item.url.split("#")[0];
        byUrl.set(k, mergeItem(byUrl.get(k), item));
      }
      tab.items = trimTabItems([...byUrl.values()]);
    }
    updateBadge(tabId);
    persistTab(tabId);
    enrichMissing(tabId); // sin await: progreso en vivo, respuesta inmediata
    return { items: tab.items };
  } catch {
    return { items: ensureTab(tabId).items };
  }
}

// --- Fase 4: Native Messaging (yt-dlp / ffmpeg auto-gestionados por el host) ---
let nativePort = null;
let nativeStatus = { installed: false, checkedAt: 0, tools: null };

// --- Cliente del protocolo nativo (v1 plano / v2 envelope) --------------------
//
// `nativeProtocol` es la versión negociada. Empieza en null (solo v1) y sube a 2
// cuando un `pong` declara `protocols: [1,2]`. Nada de esto rompe a un host
// viejo: si no declara capacidades, se sigue hablando v1 indefinidamente.
//
// El handshake es ADITIVO y va siempre en v1 plano, precisamente para que un
// cliente nuevo pueda hablar con un host viejo. Ver src/shared/native-protocol.js.
let nativeProtocol = null;

function connectNative() {
  if (nativePort) return nativePort;
  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST);
    nativePort.onMessage.addListener((raw) => {
      // Se desenvuelve aquí, una sola vez, para que ni el service worker ni el
      // panel tengan que conocer las dos formas. Tras esto, `type` y los campos
      // están donde siempre se buscaron.
      const res = parseResponse(raw);
      const msg = { ...res.fields, type: res.type };
      const reqId = res.id;

      if (res.type === "pong" || res.type === "tools-status" || res.type === "tool-uninstalled") {
        // Solo el `pong` negocia: `tools-status` puede llegar de un hilo en
        // segundo plano y no debe reescribir el protocolo en mitad de un job.
        if (res.type === "pong") {
          const negotiated = negotiate(res.fields);
          if (negotiated !== nativeProtocol) nativeProtocol = negotiated;
        }
        nativeStatus = {
          installed: true,
          checkedAt: Date.now(),
          tools: msg.tools || null,
          protocol: nativeProtocol,
          host: res.fields.host || nativeStatus.host || null,
        };
        chrome.storage.local.set({ nativeStatus });
      }
      if (msg?.type === "rec-beginned" && recSession) {
        recSession.session = msg.session; // ya se pueden enviar chunks
      }
      if (msg?.type === "rec-error" && recSession) {
        recFail(msg.message || "Error del host nativo durante la grabación.");
      }
      // El mensaje se envuelve (no se hace spread): el spread machacaba el
      // tipo con el del host y los progresos/formatos nunca llegaban al panel.
      // `id` viaja para que el panel pueda atribuir el mensaje a su job; sin él
      // dos descargas concurrentes se pisan el estado.
      chrome.runtime.sendMessage({ type: "native", msg, id: reqId }).catch(() => {});
    });
    nativePort.onDisconnect.addListener(() => {
      // Leer lastError es obligatorio: si no, Chrome escupe "Unchecked
      // runtime.lastError: Specified native messaging host not found." en
      // consola cada vez que el host no está instalado — que es un estado
      // normal y esperado (el panel muestra installed:false), no un error.
      const err = chrome.runtime.lastError;
      if (err) console.debug("[operant-sw] host nativo no disponible:", err.message);
      nativePort = null;
      // El protocolo se olvida: el host puede haber cambiado (por ejemplo tras
      // instalar una versión nueva) y hay que volver a negociar.
      nativeProtocol = null;
    });
  } catch {
    nativePort = null;
  }
  return nativePort;
}

/**
 * Envía una petición al host y devuelve el `id` de correlación.
 *
 * Se usa en lugar de `port.postMessage({type, …})` porque el id lo genera aquí,
 * que es el único sitio que sabe qué petición es cuál. Un `postMessage` directo
 * seguiría funcionando, pero su id sería `null` y sus mensajes no se podrían
 * atribuir.
 *
 * @returns {string|null} el id, o null si no hay host o no se puede enviar.
 */
function nativeSend(type, args, prefix) {
  const port = connectNative();
  if (!port) return null;
  const id = nextRequestId(prefix || type.replace(/[^a-z0-9]+/gi, "").slice(0, 8) || "j");
  try {
    port.postMessage(buildRequest(type, args, nativeProtocol, id));
    return id;
  } catch {
    return null;
  }
}

async function nativeHealthcheck() {
  // Cache de 30 s para no abrir/cerrar el proceso nativo a cada rato.
  if (Date.now() - nativeStatus.checkedAt < 30000) {
    return { status: nativeStatus };
  }
  const port = connectNative();
  if (!port) {
    nativeStatus = { installed: false, checkedAt: Date.now(), tools: null };
    return { status: nativeStatus };
  }
  try {
    // El ping SIEMPRE en v1 plano: es la única petición que no necesita
    // envelope para detectar si el host soporta v2.
    nativeSend("ping", {});
  } catch {
    nativeStatus = { installed: false, checkedAt: Date.now(), tools: null };
    return { status: nativeStatus };
  }
  return { status: nativeStatus };
}

// Seam de test para el health check nativo.
//
// `nativeHealthcheck` es una función de módulo, así que no es alcanzable desde
// una sesión de CDP, y `chrome.runtime.sendMessage` NO se entrega al propio
// service worker: solo a otros contextos de la extensión. Es decir, que el
// harness no puede pedirle su propio ping al SW por mensaje, que es
// precisamente lo que hace el panel al abrirse.
//
// Exponer la función en `globalThis` cuesta una línea y hace comprobable la
// negociación de protocolo en un navegador real: el harness la llama, y luego
// lee `chrome.storage.local.nativeStatus.protocol` para ver con qué versión
// se quedó. No cambia el comportamiento: si nadie la llama, no pasa nada.
globalThis.__operantNativeHealthcheck = nativeHealthcheck;

function sendNativeToolAction(action, tool) {
  const port = connectNative();
  if (!port) {
    return { ok: false, error: "El host nativo no está instalado. Descarga operant-host.exe desde la página de Releases del repositorio y ejecútalo con doble clic." };
  }
  try {
    nativeSend(action, { tool });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}
