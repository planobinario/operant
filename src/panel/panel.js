// panel.js — Lógica del side panel de Operant.
// Lee el estado del service worker, filtra, renderiza con lazy-rendering,
// gestiona descargas individuales / en zip / con yt-dlp, y ofrece previews
// reales (lightbox con zoom, reproductor de vídeo con HLS, audio).
//
// Correcciones de la v0.4:
//   - El estado vacío y los skeletons son mutuamente excluyentes: el vacío
//     solo se muestra cuando hay items y el filtrado real da 0.
//   - `requestState()` no puede dejar `loading` colgado (try/catch + timeout),
//     y un `state-updated` en vivo desbloquea los skeletons.
//   - "Ocultar <10 KB" está DESACTIVADO por defecto (causaba "Nada coincide
//     con los filtros" con contador lleno en páginas con iconos pequeños).

// ÚNICA FUENTE DE VERDAD de detección/descarga (compartida con el SW).
import { OperantMedia } from "../shared/media-core.js";
// Ruta rápida HLS 100% en navegador (sin host nativo): parseo + fetch paralelo
// + AES-128 (WebCrypto) + concat binaria fMP4/TS. Mismo motor que el SW.
import { HLSFast } from "../shared/hls-fast.js";
// DASH en navegador (sin companion) cuando el manifiesto es de una sola
// pista: el mismo streaming a OPFS que HLS, vía OperantDash.
import { OperantDash } from "../shared/dash-fast.js";
// Predicado puro de filtrado (testeado sin DOM): sortedItems solo lee inputs.
import { itemPassesFilters } from "../shared/filter-logic.js";
// Destino FS Access (carpeta elegida): es un módulo ESM, NO un script
// clásico — sus `export` lo invalidarían como <script> (el global nunca
// llegaba a existir y la rama FS de dlDeliver era código muerto).
import { OperantFsTarget } from "../shared/fs-target.js";
// Localización del item creado por <a download> (ver dlAnchorDownload).
import { OperantDownloadMatch } from "../shared/download-match.js";
// ÚNICA FUENTE DE VERDAD de nombres de archivo (compartida con el SW).
import { sanitizeFileName, ensureExtension, zipEntryName, expandNamePattern } from "../shared/filename.js";

// CSS del indicador de descarga (componente compartido con el overlay).
const dlCss = window.OperantDLIndicatorCSS || window.NTDLIndicatorCSS;
if (dlCss && !document.getElementById("operant-dl-style")) {
  const st = document.createElement("style");
  st.id = "operant-dl-style";
  st.textContent = dlCss();
  document.head.appendChild(st);
}

// Iconos de botones ESTÁTICOS: inyectados desde el set compartido
// (shared/icons.js) para que todo el panel use la misma geometría que el
// overlay. Los ids mapean a nombres del set; los cierres genéricos de
// diálogo (.mini-btn) se normalizan a la X.
const STATIC_ICON_BUTTONS = {
  btnRefresh: "refresh",
  btnClearSel: "x",
  btnStopScan: "x",
  lbZoomOut: "zoomOut",
  lbZoomIn: "zoomIn",
  lbReset: "reset",
  lbDownload: "download",
  lbOpen: "external",
  lbClose: "x",
  lbPrev: "chevL",
  lbNext: "chevR",
  vdPrev: "chevL",
  vdNext: "chevR",
  vdPopout: "expand",
  vdDownload: "download",
  vdOpen: "external",
  vdClose: "x",
  adDownload: "download",
  adOpen: "external",
  adClose: "x",
  pdfDownload: "download",
  pdfOpen: "external",
  pdfClose: "x",
};
if (window.OperantIcons || window.NTIcons) {
  for (const [id, name] of Object.entries(STATIC_ICON_BUTTONS)) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = iconSvg(name);
  }
  document.querySelectorAll("dialog .mini-btn").forEach((b) => {
    b.innerHTML = iconSvg("x", 11);
  });
}

const grid = document.getElementById("grid");
const sentinel = document.getElementById("sentinel");
const empty = document.getElementById("empty");
const emptyTitle = document.getElementById("emptyTitle");
const emptyHint = document.getElementById("emptyHint");
const btnEmptyReset = document.getElementById("btnEmptyReset");
const statusText = document.getElementById("statusText");
const statusBar = document.getElementById("statusBar");
if (statusText && statusBar) {
  const syncStatusVisibility = () => {
    const txt = (statusText.textContent || "").trim();
    statusBar.hidden = !txt;
  };
  syncStatusVisibility();
  try {
    new MutationObserver(syncStatusVisibility).observe(statusText, { childList: true, characterData: true, subtree: true });
  } catch {}
}
const nativeChip = document.getElementById("nativeChip");
const btnAuto = document.getElementById("btnAuto");
const btnRecord = document.getElementById("btnRecord");
const btnScreenRec = document.getElementById("btnScreenRec");
const btnRefresh = document.getElementById("btnRefresh");
const btnFilter = document.getElementById("btnFilter");
const filterPop = document.getElementById("filterPop");
const btnClearFilters = document.getElementById("btnClearFilters");
const btnZip = document.getElementById("btnZip");
const btnProcess = document.getElementById("btnProcess");
const btnDl = document.getElementById("btnDl");
const btnYtdl = document.getElementById("btnYtdl");
const btnClearSel = document.getElementById("btnClearSel");
const chkSelectAll = document.getElementById("chkSelectAll");
const selInfo = document.getElementById("selInfo");
const procDialog = document.getElementById("procDialog");
const procSource = document.getElementById("procSource");
const procOp = document.getElementById("procOp");
const procQualityField = document.getElementById("procQualityField");
const procQuality = document.getElementById("procQuality");
const procBar = document.getElementById("procBar");
const procStatus = document.getElementById("procStatus");
const procRun = document.getElementById("procRun");
const dlDialog = document.getElementById("dlDialog");
const dlJobsEl = document.getElementById("dlJobs");
const dlTotalBar = document.getElementById("dlTotalBar");
const dlTotalText = document.getElementById("dlTotalText");
const dlConcurrency = document.getElementById("dlConcurrency");
const sortBy = document.getElementById("sortBy");
const thumbSize = document.getElementById("thumbSize");
const thumbVal = document.getElementById("thumbVal");
const dlMode = document.getElementById("dlMode");
const chkHideSmall = document.getElementById("chkHideSmall");
const chkDupes = document.getElementById("chkDupes");
const chkOverlay = document.getElementById("chkOverlay");
const btnExport = document.getElementById("btnExport");
const btnHistory = document.getElementById("btnHistory");
const historyDialog = document.getElementById("historyDialog");
const historySearch = document.getElementById("historySearch");
const historyList = document.getElementById("historyList");
const btnHistoryExport = document.getElementById("btnHistoryExport");
const search = document.getElementById("search");
const fMinSize = document.getElementById("fMinSize");
const fExt = document.getElementById("fExt");
const fDomain = document.getElementById("fDomain");
const fMinW = document.getElementById("fMinW");
const fMinH = document.getElementById("fMinH");
const fNamePattern = document.getElementById("fNamePattern");
const fMaxSize = document.getElementById("fMaxSize");
const fOrient = document.getElementById("fOrient");
const fMaxW = document.getElementById("fMaxW");
const fMaxH = document.getElementById("fMaxH");
const fDurMin = document.getElementById("fDurMin");
const fDurMax = document.getElementById("fDurMax");
const fSource = document.getElementById("fSource");
const chkColor = document.getElementById("chkColor");
const fColor = document.getElementById("fColor");
const fColorTol = document.getElementById("fColorTol");
const colorTolVal = document.getElementById("colorTolVal");
const colorStatus = document.getElementById("colorStatus");
const fLang = document.getElementById("fLang");
const btnPickDir = document.getElementById("btnPickDir");
const btnClearFsDir = document.getElementById("btnClearFsDir");
const fsDirName = document.getElementById("fsDirName");
let fsDirHandle = null;
const domainList = document.getElementById("domainList");
const layoutSel = document.getElementById("layoutSel");
const counterText = document.getElementById("counterText");
const scanBar = document.getElementById("scanBar");
const scanFill = document.getElementById("scanFill");
const scanText = document.getElementById("scanText");
const btnStopScan = document.getElementById("btnStopScan");
const lightboxDialog = document.getElementById("lightboxDialog");
const lbTitle = document.getElementById("lbTitle");
const lbMeta = document.getElementById("lbMeta");
const lbStage = document.getElementById("lbStage");
const lbImg = document.getElementById("lbImg");
const lbErr = document.getElementById("lbErr");
const lbPrev = document.getElementById("lbPrev");
const lbNext = document.getElementById("lbNext");
const lbZoomIn = document.getElementById("lbZoomIn");
const lbZoomOut = document.getElementById("lbZoomOut");
const lbZoomVal = document.getElementById("lbZoomVal");
const lbReset = document.getElementById("lbReset");
const lbFit = document.getElementById("lbFit");
const lbDownload = document.getElementById("lbDownload");
const lbOpen = document.getElementById("lbOpen");
const lbClose = document.getElementById("lbClose");
const videoDialog = document.getElementById("videoDialog");
const vdPrev = document.getElementById("vdPrev");
const vdNext = document.getElementById("vdNext");
const vdPopout = document.getElementById("vdPopout");
const vdTitle = document.getElementById("vdTitle");
const vdMeta = document.getElementById("vdMeta");
const vdEl = document.getElementById("vdEl");
const vdErr = document.getElementById("vdErr");
const vdEmbed = document.getElementById("vdEmbed");
const vdDownload = document.getElementById("vdDownload");
const vdOpen = document.getElementById("vdOpen");
const vdClose = document.getElementById("vdClose");
const audioDialog = document.getElementById("audioDialog");
const adTitle = document.getElementById("adTitle");
const adMeta = document.getElementById("adMeta");
const adEl = document.getElementById("adEl");
const adErr = document.getElementById("adErr");
const adDownload = document.getElementById("adDownload");
const adOpen = document.getElementById("adOpen");
const adClose = document.getElementById("adClose");

const RENDER_CHUNK = 60;
const TABS = ["image", "video", "audio", "file"];
const TAB_LABELS = { image: "Imágenes", video: "Vídeos", audio: "Audio", file: "Archivos" };

const state = {
  tabId: null,
  pageUrl: "", // URL REAL de la pestaña objetivo (para Referer DNR, capturas…)
  items: [],
  tab: "image", // image | video | audio | file
  selected: new Set(), // urls seleccionadas
  rendered: 0,
  masonryCols: null, // columnas flex activas en vista masonry
  activeSentinel: null, // sentinel observado para el lazy-render
  visibleList: null, // snapshot de la lista del ciclo de render en curso
  cardEls: new Map(), // url -> card del DOM (actualización in-place de metadatos)
  selHydrated: false,
  native: { installed: false, checkedAt: 0, tools: null },
};

const viewPrefs = {
  view: "full", // full = ancho completo (POR DEFECTO, estilo ImageEye) | masonry
  sort: "smart", // POR DEFECTO: imágenes grandes/pesadas según orden de aparición en la web
  thumb: 120,
  hideSmall: false,
  dupes: true,
  tab: "image",
  fMinSize: "0",
  fExt: "",
  fDomain: "",
  fMinW: "0",
  fMinH: "0",
  fMaxSize: "0",
  fOrient: "",
  fMaxW: "0",
  fMaxH: "0",
  fDurMin: "0",
  fDurMax: "0",
  fSource: "",
  colorEnabled: false,
  colorHex: "#ff0000",
  colorTol: 30,
  namePattern: "",
  lang: "auto",
  // Interacción de descarga en las cards: "click" (hover revela, click ejecuta,
  // por defecto — patrón estándar) | "hold" (hover sostenido ~700ms dispara).
  hoverDl: "click",
};

let currentLang = "es";
function t(key, vars) {
  return window.OperantI18n?.t(currentLang, key, vars) || key;
}
function applyLang(pref) {
  currentLang = window.OperantI18n ? window.OperantI18n.resolveLang(pref) : "es";
  window.OperantI18n?.apply(currentLang);
}
applyLang(viewPrefs.lang);

const COUNTER_LABELS = {
  image: { s: "imagen", p: "imágenes", v: "a" },
  video: { s: "vídeo", p: "vídeos", v: "o" },
  audio: { s: "audio", p: "audios", v: "o" },
  file: { s: "archivo", p: "archivos", v: "o" },
};

let lastFiltered = [];
let lastClickIndex = -1;
let loading = true;
let dupMap = new Map();

// --- Utilidades ---
function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => {
      t = setTimeout(() => rej(new Error("timeout")), ms);
    }),
  ]);
}

function toolInfo(toolName) {
  const tools = state.native?.tools;
  if (!tools) {
    const isYt = toolName === "yt-dlp" || toolName === "ytDlp";
    const installed = isYt ? !!state.native?.ytDlp : !!state.native?.ffmpeg;
    return { installed, unknown: true };
  }
  const t = tools[toolName] ?? (toolName === "yt-dlp" ? tools["ytDlp"] : toolName === "ytDlp" ? tools["yt-dlp"] : undefined);
  if (t === undefined) return { installed: false, unknown: false };
  if (typeof t === "boolean") return { installed: t, legacy: true };
  return t;
}

function formatSize(kb, sizeUnknown = false) {
  if (kb === null || kb === undefined) return sizeUnknown ? "?" : "…";
  if (sizeUnknown) return "?"; // no se pudo obtener el tamaño real
  if (kb === 0) return "<1 KB";
  if (kb < 1024) return `${kb} KB`;
  if (kb < 1024 * 1024) return `${(kb / 1024).toFixed(1)} MB`;
  return `${(kb / (1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(sec) {
  if (!sec) return "";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Sistema de iconos compartido (shared/icons.js): geometría Lucide 24×24,
// trazo 1.75 — el MISMO set que usa el overlay. Fallback silencioso: sin el
// módulo se conservan los glifos tipográficos existentes.
function iconSvg(name, size = 13) {
  const I = window.OperantIcons || window.NTIcons;
  return I ? I.svg(name, size) : "";
}

// Estado visual normalizado de un botón de selección (+ / ✓).
function paintSelBtn(btn, selected) {
  btn.innerHTML = selected ? iconSvg("check") : iconSvg("plus");
  btn.classList.toggle("sel-on", selected);
}

// Nombre legible de un item. Devuelve SIEMPRE un nombre de archivo SEGURO.
//
// `item.name` / `item.title` vienen del `alt` de una imagen o del `<title>` de
// la página: los controla el sitio, así que no son de fiar. Antes de este
// cambio el nombre iba tal cual a chrome.downloads.download y a las
// entradas del ZIP, donde un "../" es un zip-slip y un nombre reservado de
// Windows es un dispositivo. Ahora todo pasa por el saneador compartido.
const itemNameCache = new Map();
function itemName(item) {
  const key = `${item.url || ""}|${item.name || item.title || ""}|${item.ext || ""}|${item.w || ""}x${item.h || ""}`;
  const hit = itemNameCache.get(key);
  if (hit) return hit;
  const value = computeItemName(item);
  if (itemNameCache.size > 5000) itemNameCache.clear();
  itemNameCache.set(key, value);
  return value;
}

function computeItemName(item) {
  if (item.name || item.title) {
    const cleaned = sanitizeFileName(item.name || item.title, { fallback: "" });
    if (cleaned) return ensureExtension(cleaned, item.ext);
  }
  if (item.url && item.url.startsWith("data:")) {
    const ext = item.ext || "jpg";
    return `image_${(item.w && item.h) ? `${item.w}x${item.h}_` : ""}${Math.abs(item.url.length)}.${ext}`;
  }
  try {
    const u = new URL(item.url);
    const last = sanitizeFileName(decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || ""), {
      fallback: "",
    });
    if (last) return ensureExtension(last, item.ext);
    // Sin basename utilizable: el host sigue siendo mejor que la URL entera.
    return sanitizeFileName(u.hostname, { fallback: "descarga" });
  } catch {
    return sanitizeFileName(item.url, { fallback: "descarga", maxBytes: 120 });
  }
}

function visibleIndexOf(item) {
  const i = lastFiltered.findIndex((it) => it.url === item.url);
  return i >= 0 ? i : 0;
}

// Nombre de fichero SEGÚN EL PATRÓN del usuario (o el automático si vacío).
// Solo se aplica al descargar/empaquetar: la UI sigue mostrando itemName.
// Tokens: {name} (stem) {ext} {n} (posición 01..) {domain} {title} (alt/título
// de la página) {date} (AAAAMMDD) {w} {h}. Lo que no se resuelve se limpia y
// el resultado pasa por el mismo saneador que cualquier nombre de página.
function downloadName(item, index = 0) {
  const base = itemName(item);
  const pattern = (viewPrefs.namePattern || "").trim();
  if (!pattern) return base;
  const ext = (base.match(/\.([a-z0-9]+)$/i) || [])[1] || item.ext || "";
  const stem = ext && base.toLowerCase().endsWith("." + ext.toLowerCase())
    ? base.slice(0, base.length - ext.length - 1)
    : base;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const tokens = {
    name: stem,
    ext,
    n: String(index + 1).padStart(2, "0"),
    domain: item.domain || "descarga",
    title: sanitizeFileName(item.name || item.title || stem, { fallback: stem }),
    date: `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    w: item.w ? String(item.w) : "",
    h: item.h ? String(item.h) : "",
  };
  return expandNamePattern(pattern, tokens, base);
}

function metaString(item) {
  const bits = [];
  bits.push(formatSize(item.sizeKB, item.sizeUnknown));
  if (item.w && item.h) bits.push(`${item.w}×${item.h}`);
  if (item.durationSec) bits.push(formatDuration(item.durationSec));
  bits.push(item.domain);
  return bits.filter(Boolean).join(" · ");
}

// --- Contadores por tipo (totales de la pestaña, sin filtros) ---
function counts() {
  const c = { image: 0, video: 0, audio: 0, file: 0 };
  for (const it of state.items) {
    if (c[it.type] !== undefined) c[it.type]++;
  }
  return c;
}

function isSmallMedia(it) {
  if (it.type !== "image") return false;
  // Dimensiones conocidas pequeñas (< 100px y área < 12000 px²)
  if (it.w > 0 && it.h > 0 && (it.w < 100 || it.h < 100) && (it.w * it.h < 12000)) {
    return true;
  }
  // Peso conocido minúsculo (< 3 KB) sin dimensiones grandes
  if (it.sizeKB !== null && it.sizeKB < 3 && (!it.w || it.w < 100) && (!it.h || it.h < 100)) {
    return true;
  }
  return false;
}

// --- Filtrado + ordenación ---

// Previews rotos (URLs cuya imagen falló al cargar en el panel): no se
// reintentan (no se crea <img>) y se muestran al FINAL de la lista. Es un
// registro de sesión: si un recurso vuelve a funcionar (p.ej. tras re-escanear
// con la página viva), desaparece del conjunto al cargar correctamente.
const badPreviews = new Set();
let previewErrTimer = null;

function markPreviewError(url) {
  if (!url || !/^https?:/.test(url)) return;
  if (badPreviews.has(url)) return;
  badPreviews.add(url);
  const it = state.items.find((i) => i.url === url);
  if (it) it._previewError = true;
  // Re-render aplazado: el orden se estabiliza (los rotos bajan al final)
  // sin reshuffle en cada fallo individual durante el lazy-render. Va por el
  // flujo atómico: solo re-render si el orden de la lista cambia de verdad.
  clearTimeout(previewErrTimer);
  previewErrTimer = setTimeout(() => {
    if (!loading) applyStateUpdate();
  }, 1200);
}

// Limpia la marca de roto (un preview posterior sí funcionó: thumb/poster
// capturado). Sin esto, un fallo transitorio hundía el item para siempre.
function clearPreviewError(url) {
  if (!url) return;
  badPreviews.delete(url);
  const it = state.items.find((i) => i.url === url);
  if (it) delete it._previewError;
}

// Nivel de calidad de preview para la ordenación (en TODOS los ordenes):
//   0 = OK · 1 = pequeña (solo en el orden "smart") · 2 = preview roto, o
//   video cuyo preview fallo DEFINITIVAMENTE (frame directo sin fotograma
//   tras la escalera completa, o poster de stream con intentos agotados).
// Lo aun sin intentar/cargando NO se hunde: solo lo definitivamente fallido.
function previewTier(it, includeSmall = true) {
  if (badPreviews.has(it.url) || it._previewError) return 2;
  if (includeSmall && isSmallMedia(it)) return 1;
  return 0;
}

// --- Filtro por color dominante ---
// Muestra = color MEDIO del item (poster ya capturado o captura robusta de
// captureItemFrame). Se analiza en segundo plano con concurrencia acotada y
// caché en memoria (null = intentado sin muestra: el predicado nunca excluye
// lo desconocido, igual que tamaño/dimensiones). Al completarse cada muestra
// se re-renderiza (coalescido por frame): la lista se refina progresivamente.
const colorCache = new Map();
const colorInflight = new Set();
const colorQueue = [];
let colorActive = 0;
const COLOR_MAX_CONCURRENT = 3;
const COLOR_CACHE_MAX = 600;
let colorRenderPending = false;

function parseHexColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function avgFromDrawable(el) {
  const c = document.createElement("canvas");
  c.width = 16;
  c.height = 16;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(el, 0, 0, 16, 16);
  const d = ctx.getImageData(0, 0, 16, 16).data;
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 128) continue;
    r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
  }
  if (!n) return null;
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

async function sampleItemAvgColor(item) {
  // Vía 1: el póster ya capturado (dataUrl limpio, sin red).
  if (item.thumb) {
    try {
      const img = new Image();
      img.src = item.thumb;
      await img.decode();
      const r = avgFromDrawable(img);
      if (r) return r;
    } catch { /* siguiente vía */ }
  }
  // Vía 2: cadena robusta existente (elemento en card / URL directa / bytes vía SW).
  try {
    const { blob } = await captureItemFrame(item, state.cardEls.get(item.url) || null, "image/jpeg");
    const bmp = await createImageBitmap(blob);
    try {
      return avgFromDrawable(bmp);
    } finally {
      try { bmp.close?.(); } catch { /* ya cerrado */ }
    }
  } catch {
    return null;
  }
}

function scheduleColorAnalysis(items) {
  let added = false;
  for (const it of items) {
    if (it.type !== "image" && it.type !== "video") continue;
    if (colorCache.has(it.url) || colorInflight.has(it.url)) continue;
    colorInflight.add(it.url);
    colorQueue.push(it);
    added = true;
  }
  if (added || colorQueue.length || colorActive) pumpColorQueue();
}

function pumpColorQueue() {
  while (colorActive < COLOR_MAX_CONCURRENT && colorQueue.length) {
    const it = colorQueue.shift();
    colorActive++;
    sampleItemAvgColor(it)
      .then((avg) => {
        colorCache.set(it.url, avg);
        while (colorCache.size > COLOR_CACHE_MAX) colorCache.delete(colorCache.keys().next().value);
      })
      .catch(() => { colorCache.set(it.url, null); })
      .finally(() => {
        colorActive--;
        colorInflight.delete(it.url);
        updateColorStatus();
        pumpColorQueue();
        if (!colorRenderPending) {
          colorRenderPending = true;
          requestAnimationFrame(() => {
            colorRenderPending = false;
            if (chkColor.checked) render();
          });
        }
      });
  }
  updateColorStatus();
}

function updateColorStatus() {
  if (!colorStatus) return;
  const pending = colorQueue.length + colorActive;
  if (pending > 0 && chkColor.checked) {
    colorStatus.hidden = false;
    colorStatus.textContent = t("color_analyzing", { n: pending });
  } else {
    colorStatus.hidden = true;
  }
}

function sortedItems() {
  const q = search.value.trim().toLowerCase();
  const minKb = Number(fMinSize.value || 0) || 0;
  const minW = Number(fMinW.value || 0) || 0;
  const minH = Number(fMinH.value || 0) || 0;
  const ext = fExt.value;
  const domain = fDomain.value.trim().toLowerCase();

  const filterCtx = {
    tab: state.tab,
    q,
    minKb,
    maxKb: Number(fMaxSize.value || 0) || 0,
    minW,
    maxW: Number(fMaxW.value || 0) || 0,
    minH,
    maxH: Number(fMaxH.value || 0) || 0,
    ext,
    domain,
    hideSmall: viewPrefs.hideSmall,
    orient: fOrient.value || "",
    source: fSource.value || "",
    durMin: Number(fDurMin.value || 0) || 0,
    durMax: Number(fDurMax.value || 0) || 0,
    color: chkColor.checked ? parseHexColor(fColor.value) : null,
    colorTolAbs: Math.round(((Number(fColorTol.value) || 30) / 100) * 255),
    colorOf: (it) => colorCache.get(it.url) || null,
    nameOf: itemName,
  };
  const list = state.items.filter((it) => itemPassesFilters(it, filterCtx));

  const s = viewPrefs.sort || "smart";
  if (s === "smart") {
    // Orden de la web: imágenes grandes/pesadas primero en su orden de
    // aparición real (seq estable del SW), iconos pequeños después y los
    // previews rotos SIEMPRE al final — en primera línea solo alta calidad.
    list.sort((a, b) => {
      const t = previewTier(a) - previewTier(b);
      if (t) return t;
      return seqOf(a) - seqOf(b);
    });
  } else if (s === "size") {
    list.sort((a, b) => {
      const t = previewTier(a, false) - previewTier(b, false);
      if (t) return t;
      const sizeA = a.sizeKB ?? -1;
      const sizeB = b.sizeKB ?? -1;
      if (sizeA !== sizeB && sizeA >= 0 && sizeB >= 0) {
        return sizeB - sizeA;
      }
      if (sizeA >= 0 && sizeB < 0) return -1;
      if (sizeB >= 0 && sizeA < 0) return 1;
      // Desempate por dimensiones (mayor área en píxeles w*h arriba)
      const dimsA = (a.w && a.h) ? a.w * a.h : -1;
      const dimsB = (b.w && b.h) ? b.w * b.h : -1;
      if (dimsA !== dimsB) return dimsB - dimsA;
      return seqOf(a) - seqOf(b);
    });
  } else if (s === "dims") {
    const d = (it) => (it.w && it.h ? it.w * it.h : -1);
    list.sort((a, b) => {
      const t = previewTier(a, false) - previewTier(b, false);
      if (t) return t;
      const dimsA = d(a);
      const dimsB = d(b);
      if (dimsA !== dimsB) return dimsB - dimsA;
      return (b.sizeKB ?? -1) - (a.sizeKB ?? -1);
    });
  } else if (s === "detect") {
    list.sort((a, b) => {
      const t = previewTier(a, false) - previewTier(b, false);
      if (t) return t;
      return seqOf(a) - seqOf(b);
    });
  } else if (s === "domain") {
    list.sort((a, b) => {
      const t = previewTier(a, false) - previewTier(b, false);
      if (t) return t;
      const dc = (a.domain || "").localeCompare(b.domain || "");
      if (dc) return dc;
      return seqOf(a) - seqOf(b);
    });
  }
  return list;
}

function hasActiveFilters() {
  return Boolean(
    search.value.trim() ||
      fDomain.value.trim() ||
      fExt.value !== "" ||
      (Number(fMinSize.value || 0) || 0) > 0 ||
      (Number(fMinW.value || 0) || 0) > 0 ||
      (Number(fMinH.value || 0) || 0) > 0 ||
      (Number(fMaxSize.value || 0) || 0) > 0 ||
      (Number(fMaxW.value || 0) || 0) > 0 ||
      (Number(fMaxH.value || 0) || 0) > 0 ||
      fOrient.value !== "" ||
      fSource.value !== "" ||
      (Number(fDurMin.value || 0) || 0) > 0 ||
      (Number(fDurMax.value || 0) || 0) > 0 ||
      chkColor.checked ||
      viewPrefs.hideSmall
  );
}

// --- Posibles duplicados (mismo recurso, distinto CDN/host) ---
function dupKeysOf(items) {
  const seen = new Map();
  const out = new Map();
  for (const it of items) {
    if (it.type !== "image") continue;
    try {
      const u = new URL(it.url);
      const key = `${u.pathname}${u.search}`;
      const n = (seen.get(key) || 0) + 1;
      seen.set(key, n);
      if (n > 1) out.set(it.url, true);
    } catch {
      /* URL invalida */
    }
  }
  return out;
}

// --- Estado de items (única vía de entrada, evita arrays rotos) ---
// El ORDEN ESTABLE lo fija el SW con `seq` (secuencia monotónica asignada
// UNA vez, al primer avistamiento del item). El panel NO reasigna posición
// por índice de mensaje: los _idx reasignados en cada state-updated eran la
// causa raíz de que el orden "saltara" al cambiar de pestaña y volver.
function setItems(items) {
  state.items = (Array.isArray(items) ? items : []).map((it, idx) => {
    if (it.seq === undefined && it._idx === undefined) it._idx = idx; // último recurso (tests)
    return it;
  });
  const valid = new Set(state.items.map((it) => it.url));
  for (const u of [...state.selected]) {
    if (!valid.has(u)) state.selected.delete(u);
  }
  populateExtOptions();
}

// Clave de orden inmutable: seq del SW, con _idx/index como fallback.
function seqOf(it) {
  if (it.seq !== undefined) return it.seq;
  if (it._idx !== undefined) return it._idx;
  return Number.MAX_SAFE_INTEGER;
}

// Etiqueta del método de detección para la transparencia de la jerarquía
// de vídeo (Parte B): directo / stream (sniffing) / manifest / embed / yt-dlp.
function methodLabel(item) {
  const m = item.method || (item.embed ? "embed" : item.source === "network" ? "network" : "dom");
  switch (m) {
    case "dom": return t("method_direct");
    case "network": return t("method_stream");
    case "manifest": return t("method_manifest");
    case "embed": return t("method_embed");
    default: return m;
  }
}

function methodBadge(item) {
  const b = document.createElement("span");
  const m = item.method || (item.embed ? "embed" : item.source === "network" ? "network" : "dom");
  b.className = "badge method method-" + (m === "manifest" ? "manifest" : m);
  b.textContent = methodLabel(item);
  b.title = m === "dom" ? t("method_dom_title")
    : m === "network" ? t("method_network_title")
    : m === "manifest" ? t("method_manifest_title")
    : m === "embed" ? t("method_embed_title")
    : "Origen desconocido";
  return b;
}

// Badge de numeración de tarjeta (índice 1-based, para ordenar los archivos).
// Se coloca en una esquina libre de cada card según la vista.
function cardNumberBadge(n) {
  const b = document.createElement("span");
  b.className = "card-number";
  b.textContent = String(n + 1);
  b.title = t("card_number_title", { n: n + 1 });
  return b;
}

// --- Acciones rápidas por tipo de contenido ---

// Intenta obtener la URL de MAYOR resolución real para una imagen: si la URL
// tiene parámetros de resize de CDN (w=, width=, resize=, s=...), los quita
// para pedir la original. En srcset el item con más píxeles ya existe como
// candidato separado en state.items (cada variante es un item distinto).
const RESIZE_PARAM_RE = /(?:[?&](?:w|width|h|height|resize|s|size|maxwidth|maxheight)=[^&]*)/gi;

function bestImageUrl(item) {
  let url = item.url;
  if (item.type === "image") {
    try {
      const u = new URL(url);
      u.search = u.search.replace(RESIZE_PARAM_RE, "");
      if (u.search !== new URL(item.url).search) url = u.href;
    } catch {
      /* URL no parseable: se usa tal cual */
    }
  }
  return url;
}

// Espera a que un <video> tenga un fotograma REAL decodificado
// (requestVideoFrameCallback cuando existe; fallback loadeddata/readyState).
function waitForVideoFrame(el, timeoutMs = 8000) {
  return new Promise((resolve) => {
    if (el.readyState >= 2 && el.videoWidth > 0) return resolve(true);
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve(!!v);
    };
    const t = setTimeout(() => finish(el.readyState >= 2 && el.videoWidth > 0), timeoutMs);
    try {
      if (typeof el.requestVideoFrameCallback === "function") el.requestVideoFrameCallback(() => finish(true));
    } catch { /* sin rVFC */ }
    el.addEventListener("loadeddata", () => {
      try {
        if (typeof el.requestVideoFrameCallback === "function") el.requestVideoFrameCallback(() => finish(true));
        else finish(true);
      } catch { finish(true); }
    }, { once: true });
    el.addEventListener("error", () => finish(false), { once: true });
  });
}

// Captura de fotograma ROBUSTA para las cards del panel (GIF y vídeo).
// Cadena funcional completa — cada vía se intenta de verdad y los fallos
// pasan a la siguiente; el error final es el real:
//   1. Elemento en la card (img del GIF / <video> del hover-preview).
//   2. Offscreen desde la URL directa (elemento oculto en el panel).
//   3. Bytes vía el SW (fetch sin CORS + Referer de la página) → blob local
//      (mismo origen, canvas limpio) → decode → canvas. Cubre CDNs
//      cross-origin cuyo canvas está contaminado (CORS) — tope 64MB.
// Devuelve { blob } o lanza el error real (sin capturas mudas).
async function captureItemFrame(item, card, mime) {
  const isVideo = item.type === "video";
  const drawEl = async (el) => {
    const w = el.videoWidth || el.naturalWidth || el.width;
    const h = el.videoHeight || el.naturalHeight || el.height;
    if (!w || !h) throw new Error("noframe");
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D no disponible");
    ctx.drawImage(el, 0, 0, w, h);
    return await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("taint"))), mime, 0.92));
  };
  const decodeAndDraw = async (localUrl) => {
    if (isVideo) {
      const v = document.createElement("video");
      v.muted = true;
      v.playsInline = true;
      v.preload = "auto";
      v.src = localUrl;
      const ok = await waitForVideoFrame(v, 10000);
      if (!ok || !v.videoWidth) throw new Error(t("frame_video_decode_err"));
      return { blob: await drawEl(v) };
    }
    const img = new Image();
    img.src = localUrl;
    await img.decode().catch(() => { throw new Error(t("frame_image_decode_err")); });
    return { blob: await drawEl(img) };
  };

  // 1) Elemento ya presente en la card (si el usuario hizo hover).
  if (card) {
    const el = isVideo ? card.querySelector("video") : card.querySelector("img");
    if (el) {
      try {
        if (isVideo) {
          const ok = await waitForVideoFrame(el, 4000);
          if (!ok) throw new Error("noframe");
        }
        return { blob: await drawEl(el) };
      } catch { /* siguiente vía */ }
    }
  }

  // 2) Offscreen desde la URL directa.
  if (/^https?:/.test(item.url)) {
    try {
      if (isVideo) {
        const v = document.createElement("video");
        v.muted = true;
        v.playsInline = true;
        v.preload = "auto";
        v.src = item.url;
        const ok = await waitForVideoFrame(v, 8000);
        if (ok && v.videoWidth) return { blob: await drawEl(v) };
        throw new Error("noframe");
      }
      const img = new Image();
      img.referrerPolicy = "no-referrer";
      img.src = item.url;
      await img.decode();
      return { blob: await drawEl(img) };
    } catch { /* taint o fallo: vía SW */ }

    // 3) Bytes vía el SW → blob local → canvas limpio.
    const r = await chrome.runtime
      .sendMessage({ type: "fetch-blob-data", url: item.url, pageUrl: state.pageUrl || "" })
      .catch(() => null);
    if (!r?.ok) throw new Error(r?.error || t("frame_capture_network_err"));
    const localBlob = await fetch(r.dataUrl).then((x) => x.blob());
    const localUrl = URL.createObjectURL(localBlob);
    try {
      return await decodeAndDraw(localUrl);
    } finally {
      setTimeout(() => URL.revokeObjectURL(localUrl), 30000);
    }
  }

  // blob:/data: de la página: el blob vive en la página y no es accesible.
  throw new Error(
    isVideo
      ? t("thumb_blob_video_hint")
      : t("thumb_embedded_hint")
  );
}

// Descarga el frame capturado (blob -> chrome.downloads).
async function downloadFrame(blob, filename) {
  try {
    await dlAnchorDownload(blob, filename);
    statusText.textContent = t("frame_saved", { name: filename });
  } catch {
    statusText.textContent = t("frame_save_failed");
  }
}

// Toast/feedback breve de confirmación (coherente con el diseño sobrio).
let toastTimer = null;
function toast(msg) {
  let el = document.getElementById("operantToast");
  if (!el) {
    el = document.createElement("div");
    el.id = "operantToast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 1600);
}

// --- Botón de acción rápida con soporte de hover sostenido ---
// Modo "click" (por defecto): hover revela, click ejecuta.
// Modo "hold": hover sostenido ~700ms sobre el botón dispara, con un anillo
// de progreso que permite al usuario retirar el ratón antes de completarse.
const HOLD_MS = 700;

function quickBtn(glyph, label, opts = {}) {
  const b = document.createElement("button");
  b.className = "icon-btn quick-btn";
  if (opts.cls) b.classList.add(opts.cls);
  b.title = label;
  b.setAttribute("aria-label", label);
  // Los botones de descarga (act-dl) usan el indicador de motion design
  // compartido (anillo de progreso real/indeterminado, check, error) en vez
  // del glyph de texto. El resto acepta SVG del set normalizado (innerHTML)
  // o glifo tipográfico si el sistema de iconos no está disponible.
  let indicator = null;
  const DLInd = window.OperantDLIndicator || window.NTDLIndicator;
  if (opts.cls === "act-dl" && DLInd) {
    indicator = new DLInd(b);
    b.classList.add("operant-dl-host");
  } else if (glyph && glyph.startsWith("<svg")) {
    b.innerHTML = glyph;
  } else {
    b.textContent = glyph;
  }
  const onActivate = opts.onActivate || (() => {});
  // Reporte de progreso: el llamador puede pasar onStart/onDone/onError
  // (promesas) para manejar los estados del indicador.
  const reportStart = opts.onStart;
  const reportDone = opts.onDone;
  const reportError = opts.onError;

  const activate = () => {
    if (indicator && indicator.state !== "idle") return; // no re-disparar en curso
    if (indicator && reportStart) indicator.setProgress(reportStart());
    try {
      const r = onActivate(indicator);
      if (indicator && r && typeof r.then === "function") {
        r.then(
          () => { if (indicator) { if (reportDone) reportDone(); else indicator.success(); } },
          (e) => { if (indicator) { if (reportError) reportError(e); else indicator.error(); } }
        );
      } else if (indicator && !reportStart) {
        // Sin promesa ni progreso: indeterminado breve y vuelta a idle.
        indicator.setProgress(undefined);
        setTimeout(() => indicator.success(), 600);
      }
    } catch (e) {
      if (indicator) { if (reportError) reportError(e); else indicator.error(); }
    }
  };

  if (viewPrefs.hoverDl === "hold" && opts.holdable) {
    let holdTimer = null;
    let cancelled = false;
    const ring = document.createElement("span");
    ring.className = "hold-ring";
    b.appendChild(ring);
    b.addEventListener("mouseenter", () => {
      cancelled = false;
      ring.style.animation = "none";
      // reflow para reiniciar la animación
      void ring.offsetWidth;
      ring.style.animation = `hold-fill ${HOLD_MS}ms linear forwards`;
      holdTimer = setTimeout(() => {
        if (!cancelled) activate();
      }, HOLD_MS);
    });
    b.addEventListener("mouseleave", () => {
      cancelled = true;
      clearTimeout(holdTimer);
      ring.style.animation = "none";
    });
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!cancelled) activate();
    });
  } else {
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      activate();
    });
  }
  return b;
}

// Construye el conjunto de botones de acción según el tipo de contenido.
// Devuelve un array de botones listos para insertar.
function typeActionButtons(item, index, card) {
  const btns = [];
  const isGif = item.type === "image" && /\.gif($|[?#])/i.test(item.url);

  if (item.type === "image") {
    // Imagen: "alta calidad" (y captura de frame si es GIF animado).
    btns.push(
      quickBtn(iconSvg("download") || "⬇", t("act_download_hq"), {
        cls: "act-dl",
        holdable: true,
        onActivate: (ind) => {
          const best = bestImageUrl(item);
          if (best !== item.url) toast(t("act_using_max_res"));
          const dlItem = best !== item.url ? { ...item, url: best } : item;
          downloadOne(dlItem, ind);
        },
      })
    );
    if (isGif) {
      btns.push(
        quickBtn(iconSvg("camera") || "◉", t("act_download_frame_gif"), {
          cls: "act-frame",
          holdable: true,
          onActivate: async () => {
            const { blob } = await captureItemFrame(item, card, "image/png");
            await downloadFrame(blob, `${itemName(item).replace(/\.[^.]+$/, "")}-frame.png`);
            toast("Frame guardado");
          },
        })
      );
    }
  } else if (item.type === "video") {
    // Vídeo: descargar (jerarquía) + capturar frame actual.
    btns.push(
      quickBtn(iconSvg("download") || "⬇", t("act_download_video"), {
        cls: "act-dl",
        holdable: true,
        onActivate: (ind) => downloadOne(item, ind),
      })
    );
    btns.push(
      quickBtn(iconSvg("camera") || "◉", t("act_download_frame_video"), {
        cls: "act-frame",
        holdable: true,
        onActivate: async () => {
          const { blob } = await captureItemFrame(item, card, "image/jpeg");
          await downloadFrame(blob, `${itemName(item).replace(/\.[^.]+$/, "")}-frame.jpg`);
          toast("Frame guardado");
        },
      })
    );
  } else if (item.type === "audio") {
    btns.push(
      quickBtn(iconSvg("download") || "⬇", "Descargar audio", {
        cls: "act-dl",
        holdable: true,
        onActivate: (ind) => downloadOne(item, ind),
      })
    );
  } else {
    btns.push(
      quickBtn(iconSvg("download") || "⬇", "Descargar archivo", {
        cls: "act-dl",
        holdable: true,
        onActivate: (ind) => downloadOne(item, ind),
      })
    );
  }
  return btns;
}

// --- Render ---
function showSkeletons() {
  grid.textContent = "";
  const hosts = state.masonryCols || [grid];
  for (let i = 0; i < 12; i++) {
    const s = document.createElement("div");
    s.className = "card skeleton";
    const t = document.createElement("div");
    t.className = "card-thumb";
    const b = document.createElement("div");
    b.className = "card-body";
    s.append(t, b);
    hosts[i % hosts.length].appendChild(s);
  }
  empty.hidden = true;
}

function emptyReason() {
  const total = state.items.length;
  if (total === 0) {
    if (state.reachable === false) {
      return {
        title: t("empty_unreachable_title"),
        hint: t("empty_unreachable_hint"),
      };
    }
    return {
      title: t("empty_title_init"),
      hint: t("empty_hint_init"),
    };
  }
  const tabTotal = counts()[state.tab];
  if (tabTotal === 0) {
    const others = TABS.filter((t) => t !== state.tab && counts()[t] > 0);
    return {
      title: t("empty_tab_title", { label: t({ image: "tab_images", video: "tab_videos", audio: "tab_audio", file: "tab_files" }[state.tab]).toLowerCase() }),
      hint:
        others.length > 0
          ? t("empty_tab_others_hint", {
              list: others
                .map((tt) => t("empty_tab_others_item", { n: counts()[tt], label: t({ image: "tab_images", video: "tab_videos", audio: "tab_audio", file: "tab_files" }[tt]) }))
                .join(currentLang === "en" ? " and " : " y "),
            })
          : t("empty_tab_hint"),
    };
  }
  if (hasActiveFilters()) {
    return {
      title: t("empty_filters_title"),
      hint: t("empty_filters_hint"),
    };
  }
  if (viewPrefs.hideSmall) {
    return {
      title: t("empty_hide_small_title"),
      hint: t("empty_hide_small_hint", { n: tabTotal }),
    };
  }
  return { title: t("empty_filters_title"), hint: t("empty_generic_hint") };
}

function render(opts = {}) {
  const preserveScroll = opts.preserveScroll !== false;
  const c = counts();
  document.getElementById("countImage").textContent = c.image;
  document.getElementById("countVideo").textContent = c.video;
  document.getElementById("countAudio").textContent = c.audio;
  document.getElementById("countFile").textContent = c.file;

  // Contador dinámico de la pestaña activa (si existe en el DOM)
  if (counterText) {
    if (loading) {
      counterText.textContent = t("scanning");
    } else {
      const n = c[state.tab];
      counterText.textContent = t(`counter_${state.tab}_${n === 1 ? "one" : "other"}`, { n });
    }
  }

  // Nunca se muestra el vacío mientras se renderizan skeletons.
  if (loading) {
    showSkeletons();
    return;
  }

  const visible = sortedItems();
  lastFiltered = visible;
  // Filtro de color: analizar en segundo plano los items aun sin muestra
  // (los ya analizados se refiltran solos al completar — ver pumpColorQueue).
  if (chkColor.checked) scheduleColorAnalysis(visible);
  // Snapshot ÚNICO para todo el ciclo de render (chunks incluidos): el
  // observer de scroll re-renderizaba contra un sortedItems() recién calculado
  // — si state.items cambió entre chunks, mezclaba dos listas distintas
  // (duplicados/saltos y aparente "reordenación" al volver de otra pestaña).
  state.visibleList = visible;
  dupMap = dupKeysOf(visible);
  state.rendered = 0;
  grid.className = "grid" + (viewPrefs.view === "masonry" ? " masonry-view" : " list-view");
  grid.style.setProperty("--thumb", `${viewPrefs.thumb}px`);
  // Preservar la posición de scroll a través del repaint (p.ej. items nuevos
  // durante un auto-scroll): sin esto, el salto de scroll hace parecer que la
  // lista "vuelve atrás".
  const prevScroll = preserveScroll ? grid.scrollTop : 0;
  grid.textContent = "";
  state.cardEls = new Map(); // el mapa se reconstruye junto al grid
  // En masonry las cards viven en columnas flex (masonry real estilo Pinterest,
  // scroll vertical). En list-view el sentinel va directo como último hijo.
  const masonry = viewPrefs.view === "masonry";
  state.masonryCols = masonry ? buildMasonryCols() : null;
  const hosts = masonry ? state.masonryCols : [grid];
  state.activeSentinel = null;
  hosts.forEach((host) => {
    const s = sentinel.cloneNode(true);
    host.appendChild(s);
    state.activeSentinel = s; // el último (fondo de la última columna) gobierna el lazy-render
  });
  updateSelectionUI();

  if (visible.length === 0) {
    empty.hidden = false;
    const r = emptyReason();
    emptyTitle.textContent = r.title;
    emptyHint.textContent = r.hint;
    btnEmptyReset.hidden = !hasActiveFilters();
    observer.disconnect();
    // Diagnóstico permanente: grid vacío con items presentes = estado anómalo.
    // Loguea el snapshot exacto de datos crudos, filtros y pestaña activa.
    if (state.items.length > 0) {
      console.warn("[operant] grid vacío con items presentes", {
        total: state.items.length,
        tab: state.tab,
        tabTotal: c[state.tab],
        filtros: {
          q: search.value,
          minKb: Number(fMinSize.value || 0) || 0,
          ext: fExt.value,
          domain: fDomain.value,
          hideSmall: viewPrefs.hideSmall,
        },
      });
    }
    return;
  }

  empty.hidden = true;
  renderChunk(visible);
  if (state.activeSentinel) observer.observe(state.activeSentinel);
  // Restaurar el scroll tras el repaint (el contenido nuevo es prefijo del
  // anterior en el caso append-only, así que la posición sigue siendo válida).
  if (prevScroll) grid.scrollTop = prevScroll;

  // Si hay items visibles sin tamaño, pedir los tamaños al SW (resuelve los
  // "…" que entraron tarde por cualquier vía).
  if (visible.some((i) => i.sizeKB === null && !i.sizeUnknown)) requestMissingSizes();
}

// ============================================================================
// RENDERIZADO ATÓMICO: actualización incremental de la lista visible.
//   1. Lista idéntica (urls, orden y estado de preview iguales) → CERO cambios
//      estructurales: solo metadatos in-place (tamaños, dimensiones).
//   2. Solo se AÑADEN items al final (prefijo idéntico) → append incremental
//      de las cards nuevas, sin tocar las existentes ni el scroll.
//   3. Cualquier otro cambio (reorden, borrado, filtros, pestaña) → render
//      completo con preservación de scroll.
// Esto elimina la carrera grid-vs-actualizaciones: el "453 detectadas pero
// veo 90, ahora 120, ahora 90" era el reset completo del grid compitiendo con
// el lazy-render en cada state-updated.
// ============================================================================

const brokenPreview = (it) => badPreviews.has(it.url);

function sameVisibleList(a, b) {
  return (
    a.length === b.length &&
    a.every((it, i) => it.url === b[i].url && brokenPreview(it) === brokenPreview(b[i]) && seqOf(it) === seqOf(b[i]))
  );
}

function isAppendOnly(prev, next) {
  return (
    prev.length > 0 &&
    next.length > prev.length &&
    prev.every((it, i) => it.url === next[i].url && brokenPreview(it) === brokenPreview(next[i]) && seqOf(it) === seqOf(next[i]))
  );
}

// Actualiza SOLO los metadatos visibles de las cards existentes (tamaños que
// llegaron tarde, dimensiones) sin reconstruir el grid.
function updateCardsInPlace(list) {
  for (const it of list) {
    const card = state.cardEls.get(it.url);
    if (!card) continue;
    const meta = card.querySelector(".card-meta");
    if (meta) {
      meta.textContent = metaString(it); // vista card: tamaño · dims · dominio
      continue;
    }
    const lcMeta = card.querySelector(".lc-meta");
    if (lcMeta) {
      const dim = lcMeta.querySelector(".lc-badge.dim");
      if (dim && it.w && it.h) {
        dim.hidden = false;
        dim.textContent = `${it.w}×${it.h}`;
      }
      const size = lcMeta.querySelector(".lc-badge.size");
      if (size) size.textContent = formatSize(it.sizeKB, it.sizeUnknown);
    }
  }
}

// Punto único de entrada para actualizaciones de estado sobre el grid.
function applyStateUpdate() {
  const next = sortedItems();
  const prev = state.visibleList;
  if (prev && sameVisibleList(prev, next)) {
    updateCardsInPlace(next);
    state.visibleList = next;
    lastFiltered = next;
    return;
  }
  if (prev && isAppendOnly(prev, next)) {
    // Prefijo idéntico: lo ya renderizado sigue siendo válido. Si TODO el
    // prefijo estaba en el DOM, se añaden solo las cards nuevas; si quedaba
    // tramo sin renderizar (lazy), el snapshot nuevo gobierna y el observer
    // sigue rellenando — sin reconstruir nada.
    state.visibleList = next;
    lastFiltered = next;
    dupMap = dupKeysOf(next);
    const masonry = viewPrefs.view === "masonry";
    if (state.rendered >= prev.length) {
      for (let i = prev.length; i < next.length; i++) {
        if (masonry) masonryHostFor().appendChild(renderCard(next[i], i));
        else grid.appendChild(renderListCard(next[i], i));
        state.rendered++;
      }
      if (state.rendered >= next.length) observer.disconnect();
    } else if (state.rendered < next.length) {
      renderChunk(next); // un empujón; el resto llega con el scroll
    }
    if (next.some((i) => i.sizeKB === null && !i.sizeUnknown)) requestMissingSizes();
    return;
  }
  render();
}

// Crea las columnas del masonry según el ancho del grid (estilo Pinterest).
// El número de columnas se deriva de --thumb para que encaje con el slider.
function buildMasonryCols() {
  const cols = Math.max(2, Math.floor((grid.clientWidth - 8) / (viewPrefs.thumb + 8)));
  const hosts = [];
  for (let i = 0; i < cols; i++) {
    const col = document.createElement("div");
    col.className = "masonry-col";
    grid.appendChild(col);
    hosts.push(col);
  }
  return hosts;
}

// Reparte el próximo lote entre columnas: la card va siempre a la columna
// visualmente más corta para mantener el aspecto escalonado del masonry.
function masonryHostFor() {
  let best = state.masonryCols[0];
  let bestH = Infinity;
  for (const col of state.masonryCols) {
    const h = col.offsetHeight;
    if (h < bestH) {
      bestH = h;
      best = col;
    }
  }
  return best;
}

function renderChunk(items) {
  const end = Math.min(state.rendered + RENDER_CHUNK, items.length);
  const fullView = viewPrefs.view !== "masonry";
  for (let i = state.rendered; i < end; i++) {
    if (fullView) {
      grid.appendChild(renderListCard(items[i], i));
    } else {
      masonryHostFor().appendChild(renderCard(items[i], i));
    }
  }
  state.rendered = end;
  if (state.rendered >= items.length) observer.disconnect();
}

function placeholderEl(label, sub) {
  const ph = document.createElement("div");
  ph.className = "placeholder";
  const line = document.createElement("div");
  line.textContent = label;
  ph.appendChild(line);
  if (sub) {
    const s = document.createElement("div");
    s.textContent = sub;
    ph.appendChild(s);
  }
  return ph;
}

function previewErrEl(title, reason) {
  const box = document.createElement("div");
  box.className = "preview-err";
  const t = document.createElement("b");
  t.textContent = title;
  const r = document.createElement("span");
  r.textContent = reason;
  box.append(t, r);
  return box;
}

function renderCard(item, index) {
  const card = document.createElement("article");
  card.className = "card";
  card.tabIndex = -1;
  card.dataset.operantUrl = item.url; // actualización in-place de metadatos
  state.cardEls.set(item.url, card);
  if (state.selected.has(item.url)) card.classList.add("selected");
  if (viewPrefs.dupes && item.type === "image" && dupMap.has(item.url)) card.classList.add("dup");

  const thumb = document.createElement("div");
  thumb.className = "card-thumb";
  if (viewPrefs.view === "masonry") {
    thumb.style.height = ""; // masonry: altura natural según el contenido
  }

  const blobUrl = item.url.startsWith("blob:");

  if (item.type === "image") {
    if (blobUrl) {
      thumb.appendChild(placeholderEl("IMG", "blob:"));
    } else if (badPreviews.has(item.url)) {
      // Preview roto conocido: NO reintentar la carga (petición muerta) —
      // placeholder directo; el item ya ordena al final de la lista.
      thumb.appendChild(placeholderEl("IMG", "preview no disponible"));
    } else {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.alt = "";
      img.src = item.url;
      img.addEventListener("error", () => {
        markPreviewError(item.url);
        if (item.thumb && img.src !== item.thumb) {
          img.src = item.thumb;
        } else if (img.parentNode) {
          img.replaceWith(placeholderEl("IMG", "preview no disponible"));
        }
      });
      img.addEventListener("load", () => {
        // Carga correcta: la URL sale del registro de previews rotos.
        badPreviews.delete(item.url);
        delete item._previewError;
        // Ratio medido en vivo (masonry/render): sin esto el thumb salta de
        // tamaño al cargar y la altura de la card es impredecible.
        if (img.naturalWidth && img.naturalHeight && !item.w) {
          img.style.aspectRatio = `${img.naturalWidth} / ${img.naturalHeight}`;
        }
      });
      if (item.w && item.h) {
        img.style.aspectRatio = `${item.w} / ${item.h}`;
        img.style.objectFit = "contain";
      }
      thumb.appendChild(img);
    }
  } else if (item.type === "video") {
    // Respetar el aspect ratio real del vídeo si se conocen dimensiones.
    if (item.w && item.h) {
      thumb.classList.add("has-ratio");
      thumb.style.setProperty("--video-ratio", `${item.w} / ${item.h}`);
    }
    if (item.thumb && !blobUrl) {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.alt = "";
      img.src = item.thumb;
      img.addEventListener("error", () => {
        markPreviewError(item.url); // thumb roto: sin preview usable → al final
        if (img.parentNode) img.replaceWith(placeholderEl("▶", item.embed || "VIDEO"));
      });
      thumb.appendChild(img);
    } else if (!item.embed && !blobUrl && !/\.(m3u8|mpd)(?:[?#].*)?$/i.test(item.url)) {
      // Vídeo directo sin thumbnail: mostrar el primer fotograma real.
      const placeholder = placeholderEl("▶", item.ext || "VIDEO");
      thumb.appendChild(placeholder);
      videoFirstFrame(item.url).then((dataUrl) => {
        if (dataUrl) {
          item.thumb = dataUrl; // re-renders usan la rama poster sin recapturar
          clearPreviewError(item.url);
          if (placeholder.isConnected) placeholder.replaceWith(Object.assign(document.createElement("img"), { src: dataUrl, alt: "", className: "vid-frame", loading: "lazy" }));
          return;
        }
        // Sin fotograma tras la escalera completa: preview fallido → al final.
        markPreviewError(item.url);
      }).catch(() => markPreviewError(item.url));
    } else {
      thumb.appendChild(placeholderEl("▶", item.embed || item.ext || "VIDEO"));
      // Streams (m3u8/mpd): generar POSTER real decodificando el primer frame.
      // Fallback de geometría 16:9 mientras llega el poster (y su ratio real).
      if (!item.embed && /\.(m3u8|mpd)(?:[?#].*)?$/i.test(item.url)) {
        if (!item.w || !item.h) {
          thumb.classList.add("has-ratio");
          thumb.style.setProperty("--video-ratio", "16 / 9");
        }
        enqueueHlsThumb(item, thumb);
      }
    }
    if (!item.embed && !blobUrl && !/\.mpd($|[?#])/i.test(item.url)) {
      setupVideoHover(card, thumb, item);
    }
    const play = document.createElement("span");
    play.className = "badge media-play";
    play.innerHTML = iconSvg("play", 11) || "▶";
    thumb.appendChild(play);
  } else if (item.type === "audio") {
    thumb.appendChild(placeholderEl("♪", item.ext || "AUDIO"));
    const play = document.createElement("span");
    play.className = "badge media-play";
    play.innerHTML = iconSvg("music", 11) || "♪";
    thumb.appendChild(play);
  } else {
    thumb.appendChild(placeholderEl("FILE", item.ext || ""));
  }

  const badge = document.createElement("span");
  badge.className = "badge" + (item.source === "network" ? " network" : "");
  badge.textContent = item.ext || item.type;
  thumb.appendChild(badge);
  // Badge de método (transparencia de la jerarquía de vídeo): solo para media.
  if (item.type === "video" || item.type === "audio") {
    thumb.appendChild(methodBadge(item));
  }
  if (viewPrefs.dupes && dupMap.has(item.url)) {
    const dupBadge = document.createElement("span");
    dupBadge.className = "badge dup";
    dupBadge.textContent = "duplicado";
    thumb.appendChild(dupBadge);
  }

  // Hover: preview ampliado (imágenes) — bajo demanda con filtro estricto de tamaño.
  if (item.type === "image" && !blobUrl) {
    setupImageHover(card, thumb, item);
  }

  // Número de tarjeta en la esquina inferior derecha del thumbnail (libre).
  thumb.appendChild(cardNumberBadge(index));

  card.appendChild(thumb);

  const body = document.createElement("div");
  body.className = "card-body";

  const name = document.createElement("div");
  name.className = "card-name";
  name.textContent = itemName(item);
  name.title = item.url;
  body.appendChild(name);

  const meta = document.createElement("div");
  meta.className = "card-meta";
  meta.textContent = metaString(item);
  body.appendChild(meta);

  // Acciones por card (grid/masonry): overlay en la esquina superior, hover.
  // La vista lista usa su propia toolbar (renderListCard).
  const actions = document.createElement("div");
  actions.className = "card-actions-overlay";

  const preview = document.createElement("button");
  preview.className = "icon-btn";
  preview.innerHTML = iconSvg("expand") || "⤢";
  preview.title = "Abrir preview";
  preview.setAttribute("aria-label", "Preview");
  preview.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openPreview(item);
  });

  const sel = document.createElement("button");
  sel.className = "icon-btn";
  paintSelBtn(sel, state.selected.has(item.url));
  sel.title = "Seleccionar (Shift+clic = rango, Ctrl+clic = alternar)";
  sel.setAttribute("aria-label", "Seleccionar");
  sel.addEventListener("click", (ev) => {
    ev.stopPropagation();
    handleSelectClick(item.url, index, ev);
    paintSelBtn(sel, state.selected.has(item.url));
    card.classList.toggle("selected", state.selected.has(item.url));
    updateSelectionUI();
  });

  // Botones de acción por tipo (descarga / frame), con hover-para-revelar.
  actions.append(preview, ...typeActionButtons(item, index, card), sel);
  thumb.appendChild(actions);

  card.appendChild(body);

  // Clic en la tarjeta: preview (lightbox/reproductor). Ctrl/Shift = selección.
  card.addEventListener("click", (ev) => {
    if (ev.target.closest("button")) return;
    if (ev.ctrlKey || ev.metaKey || ev.shiftKey) {
      handleSelectClick(item.url, index, ev);
      paintSelBtn(sel, state.selected.has(item.url));
      card.classList.toggle("selected", state.selected.has(item.url));
      updateSelectionUI();
      return;
    }
    openPreview(item);
  });

  return card;
}

// --- Vista lista (POR DEFECTO, estilo ImageEye) ---
// Una fila por item, ancho completo: metadata arriba (formato · dimensiones ·
// peso, a la derecha), imagen a su aspect ratio real (max-height 420px),
// URL de origen debajo (truncada, tooltip completo), toolbar flotante al hover.

function lcBadge(text, cls) {
  const b = document.createElement("span");
  b.className = `lc-badge ${cls || ""}`;
  b.textContent = text;
  return b;
}

function lcToolBtn(glyph, label, fn) {
  const b = document.createElement("button");
  b.className = "icon-btn";
  if (glyph && glyph.startsWith("<svg")) b.innerHTML = glyph;
  else b.textContent = glyph;
  b.title = label;
  b.setAttribute("aria-label", label);
  b.addEventListener("click", (ev) => {
    ev.stopPropagation();
    fn();
  });
  return b;
}

function renderListCard(item, index) {
  const card = document.createElement("article");
  card.className = "card list-card";
  card.tabIndex = -1;
  card.dataset.operantUrl = item.url; // actualización in-place de metadatos
  state.cardEls.set(item.url, card);
  if (state.selected.has(item.url)) card.classList.add("selected");
  if (viewPrefs.dupes && item.type === "image" && dupMap.has(item.url)) card.classList.add("dup");

  // Metadata arriba, alineada a la derecha: formato · dimensiones · peso · duración
  const meta = document.createElement("div");
  meta.className = "lc-meta";
  meta.appendChild(cardNumberBadge(index));
  meta.appendChild(lcBadge(item.ext ? item.ext.toUpperCase() : item.type, "fmt"));
  const dimBadge = lcBadge(item.w && item.h ? `${item.w}×${item.h}` : "", "dim");
  dimBadge.hidden = !(item.w && item.h);
  meta.appendChild(dimBadge);
  meta.appendChild(lcBadge(formatSize(item.sizeKB, item.sizeUnknown), "size"));
  if (item.durationSec) meta.appendChild(lcBadge(formatDuration(item.durationSec), "dur"));
  if (item.type === "video" || item.type === "audio") {
    meta.appendChild(lcBadge(methodLabel(item), "method"));
  }
  card.appendChild(meta);

  // Escenario: imagen a su ratio real / placeholder de tipo
  const stage = document.createElement("div");
  stage.className = "lc-stage";

  const blobUrl = item.url.startsWith("blob:");

  if (item.type === "image") {
    if (item.w && item.h) {
      stage.classList.add("has-ratio");
      stage.style.setProperty("--video-ratio", `${item.w} / ${item.h}`);
    }
    if (blobUrl) {
      stage.appendChild(placeholderEl("IMG", "blob:"));
    } else if (badPreviews.has(item.url)) {
      // Preview roto conocido: NO reintentar la carga — placeholder directo.
      stage.appendChild(placeholderEl("IMG", "preview no disponible"));
    } else {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.alt = "";
      img.src = item.url;
      img.addEventListener("error", () => {
        markPreviewError(item.url);
        if (item.thumb && img.src !== item.thumb) {
          img.src = item.thumb;
        } else if (img.parentNode) {
          img.replaceWith(placeholderEl("IMG", "preview no disponible"));
        }
      });
      // Medición real al cargar: rellena el badge de dimensiones si faltaba.
      img.addEventListener("load", () => {
        // Carga correcta: la URL sale del registro de previews rotos.
        badPreviews.delete(item.url);
        delete item._previewError;
        const nw = img.naturalWidth;
        const nh = img.naturalHeight;
        if (!nw || !nh) return;
        // Solo adoptar las medidas si lo cargado es la URL PRIMARIA (o no se
        // conocian): si el <img> cayo al thumb de fallback, su tamaño es el
        // del thumb (reescalado) y pisaria las dimensiones reales del item,
        // corrompiendo filtros dimensionales y el badge.
        let esPrimaria = false;
        try { esPrimaria = new URL(img.src).href === new URL(item.url, location.href).href; } catch {}
        if (!esPrimaria && item.w) return;
        // Fijar el ratio REAL en el stage: sin has-ratio, una imagen pequeña
        // se renderiza a su tamaño intrínseco (1×1 → 1px) en vez de al ancho
        // del panel. Es el mismo trato que la rama de vídeo ya daba.
        stage.classList.add("has-ratio");
        stage.style.setProperty("--video-ratio", `${nw} / ${nh}`);
        if (item.w !== nw || item.h !== nh) {
          item.w = nw;
          item.h = nh;
          if (dimBadge.hidden) {
            dimBadge.hidden = false;
            dimBadge.textContent = `${nw}×${nh}`;
          }
        }
      });
      stage.appendChild(img);
    }
  } else if (item.type === "video") {
    // Respetar el aspect ratio real del vídeo si se conocen dimensiones.
    if (item.w && item.h) {
      stage.classList.add("has-ratio");
      stage.style.setProperty("--video-ratio", `${item.w} / ${item.h}`);
    }
    if (item.thumb && !blobUrl) {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.alt = "";
      img.src = item.thumb;
      img.addEventListener("error", () => {
        markPreviewError(item.url); // thumb roto: sin preview usable → al final
        if (img.parentNode) img.replaceWith(placeholderEl("▶", item.embed || "VIDEO"));
      });
      stage.appendChild(img);
    } else if (!item.embed && !blobUrl && !/\.(m3u8|mpd)(?:[?#].*)?$/i.test(item.url)) {
      // Vídeo directo (mp4/webm) sin thumbnail: mostrar el PRIMER FOTOGRAMA
      // real capturándolo con un <video> oculto + canvas.
      const placeholder = placeholderEl("▶", item.ext || "VIDEO");
      stage.appendChild(placeholder);
      videoFirstFrame(item.url).then((dataUrl) => {
        if (dataUrl) {
          item.thumb = dataUrl; // re-renders usan la rama poster sin recapturar
          clearPreviewError(item.url);
          if (placeholder.isConnected) placeholder.replaceWith(Object.assign(document.createElement("img"), { src: dataUrl, alt: "", className: "vid-frame", loading: "lazy" }));
          return;
        }
        // Sin fotograma tras la escalera completa: preview fallido → al final.
        markPreviewError(item.url);
      }).catch(() => markPreviewError(item.url));
    } else {
      stage.appendChild(placeholderEl("▶", item.embed || item.ext || "VIDEO"));
      // Streams (m3u8/mpd): generar POSTER real decodificando el primer frame.
      // Fallback de geometría 16:9 mientras llega el poster (y su ratio real).
      if (!item.embed && /\.(m3u8|mpd)(?:[?#].*)?$/i.test(item.url)) {
        if (!item.w || !item.h) {
          stage.classList.add("has-ratio");
          stage.style.setProperty("--video-ratio", "16 / 9");
        }
        enqueueHlsThumb(item, stage);
      }
    }
    if (!item.embed && !blobUrl && !/\.mpd($|[?#])/i.test(item.url)) {
      setupVideoHover(card, stage, item);
    }
  } else if (item.type === "audio") {
    stage.appendChild(placeholderEl("♪", item.ext || "AUDIO"));
  } else {
    stage.appendChild(placeholderEl("FILE", item.ext || ""));
  }

  // Toolbar flotante (hover): selección · abrir · descargar · zoom
  const tb = document.createElement("div");
  tb.className = "lc-toolbar";

  const sel = lcToolBtn("", "Seleccionar", () => {});
  paintSelBtn(sel, state.selected.has(item.url));
  sel.addEventListener("click", (ev) => {
    ev.stopPropagation();
    handleSelectClick(item.url, index, ev);
    paintSelBtn(sel, state.selected.has(item.url));
    card.classList.toggle("selected", state.selected.has(item.url));
    updateSelectionUI();
  });
  tb.appendChild(sel);
  tb.appendChild(lcToolBtn(iconSvg("external") || "↗", "Abrir en pestaña nueva", () => {
    chrome.tabs.create({ url: item.url }).catch(() => {});
  }));
  // Botones de acción por tipo (descarga / frame) con hover-para-revelar.
  tb.append(...typeActionButtons(item, index, card));
  tb.appendChild(lcToolBtn(iconSvg("expand") || "⤢", "Zoom (preview)", () => openPreview(item)));

  stage.appendChild(tb);
  card.appendChild(stage);

  // URL de origen debajo: gris tenue, truncada, tooltip con la URL completa.
  const urlLine = document.createElement("div");
  urlLine.className = "lc-url";
  const isData = item.url.startsWith("data:");
  urlLine.textContent = isData ? `data:${item.ext || "image"} · inline base64 (${formatSize(item.sizeKB, item.sizeUnknown)})` : item.url;
  urlLine.title = isData ? `Imagen embebida (data:${item.ext || "image"})` : item.url;
  card.appendChild(urlLine);

  // Clic en la tarjeta: preview. Ctrl/Shift = selección.
  card.addEventListener("click", (ev) => {
    if (ev.target.closest("button")) return;
    if (ev.ctrlKey || ev.metaKey || ev.shiftKey) {
      handleSelectClick(item.url, index, ev);
      paintSelBtn(sel, state.selected.has(item.url));
      card.classList.toggle("selected", state.selected.has(item.url));
      updateSelectionUI();
      return;
    }
    openPreview(item);
  });

  return card;
}

// Hover de imagen: preview ampliado bajo demanda con filtro estricto de tamaño.
// Solo se activa si la imagen real es >= 140px y más grande que el thumbnail renderizado.
function setupImageHover(card, thumb, item) {
  let hoverEl = null;

  const cleanup = () => {
    if (hoverEl) {
      hoverEl.remove();
      hoverEl = null;
    }
  };

  card.addEventListener(
    "mouseenter",
    () => {
      // 1. Si ya se conocen dimensiones y es pequeña (< 140px), descartar
      if (item.w && item.w < 140) return;
      if (item.h && item.h < 140) return;

      // 2. Si el thumbnail ya está en el DOM, verificar dimensiones reales
      const thumbImg = thumb.querySelector("img");
      if (thumbImg && thumbImg.naturalWidth > 0 && thumbImg.naturalHeight > 0) {
        // Idem que en el stage: si el <img> esta en fallback al thumb, sus
        // dimensiones son las del thumb y no deben pisar las reales.
        let esPrimaria = false;
        try { esPrimaria = new URL(thumbImg.src).href === new URL(item.url, location.href).href; } catch {}
        if (esPrimaria || !item.w) {
          item.w = thumbImg.naturalWidth;
          item.h = thumbImg.naturalHeight;
        }
        // Umbral estricto: descartar iconos, avatares y elementos < 140px
        if (item.w < 140 || item.h < 140) return;
        // Si la imagen es menor o igual al thumbnail en pantalla, no tiene sentido ampliar
        if (item.w <= thumb.clientWidth && item.h <= thumb.clientHeight) return;
      }

      if (hoverEl) return;

      hoverEl = document.createElement("div");
      hoverEl.className = "card-hover";

      const hv = document.createElement("div");
      hv.className = "hover-box";

      const big = document.createElement("img");
      big.alt = "";
      big.src = item.url;

      big.addEventListener("load", () => {
        if (big.naturalWidth > 0 && big.naturalHeight > 0) {
          item.w = big.naturalWidth;
          item.h = big.naturalHeight;
          if (big.naturalWidth < 140 || big.naturalHeight < 140) {
            cleanup();
            return;
          }
        }
      });
      big.addEventListener("error", cleanup);

      hv.appendChild(big);

      const hvMeta = document.createElement("div");
      hvMeta.className = "hover-meta";
      hvMeta.textContent = `${item.url} · ${metaString(item)}`;
      hv.appendChild(hvMeta);

      hoverEl.appendChild(hv);
      thumb.appendChild(hoverEl);
    },
    { passive: true }
  );

  card.addEventListener("mouseleave", cleanup, { passive: true });
  card.addEventListener("click", cleanup);
}

// Hover de vídeo: reproductor EN SITU con autoplay y controles.
// PERSISTENCIA (anti-flash-negro): el player (elemento + engine hls.js/dash.js)
// se CACHEA por URL — al salir del hover se pausa y desmonta, y al volver se
// REUTILIZA el mismo elemento en su posición actual, sin recrear nada.
// MUTE/ VOLUMEN PROPAGADOS: si el usuario desmutea un vídeo, los siguientes
// hovers nacen desmuteados con el mismo volumen (media engagement lo permite).
const hoverCache = new Map(); // url -> { v, engine } (recencia por inserción)
const HOVER_CACHE_MAX = 8;
let hoverMuted = true;
let hoverVolume = 1;

function hoverAcquire(item) {
  let entry = hoverCache.get(item.url);
  if (entry) {
    hoverCache.delete(item.url);
    hoverCache.set(item.url, entry); // refrescar recencia
    // Retomar en el fotograma pausado al salir (si la card se re-renderizo,
    // el objeto item es otro: la posicion vive en el item cacheado).
    const resumeAt = item._pausedAt ?? entry.item?._pausedAt;
    try {
      if (resumeAt > 0 && isFinite(entry.v.currentTime) && Math.abs(entry.v.currentTime - resumeAt) > 0.05) {
        entry.v.currentTime = resumeAt;
      }
    } catch { /* sin seek posible: reproduce desde donde este */ }
    return entry;
  }
  const v = document.createElement("video");
  v.className = "hover-video";
  v.muted = hoverMuted;
  v.volume = hoverVolume;
  v.loop = true;
  v.playsInline = true;
  v.autoplay = true;
  v.preload = "auto"; // bufferizar desde la creacion: menos lapso hasta el primer frame
  v.controls = true;
  // El fullscreen nativo muere en silencio dentro del side panel: ocultar el
  // botón roto (la vía real es ⤢ → ⛶ ventana flotante).
  try {
    v.controlsList = "nofullscreen";
  } catch {
    /* navegadores sin controlsList */
  }
  v.addEventListener("volumechange", () => {
    hoverMuted = v.muted;
    hoverVolume = v.volume;
  });
  let engine = null;
  if (/\.m3u8($|[?#])/i.test(item.url) && window.Hls && Hls.isSupported()) {
    engine = new Hls({ autoStartLoad: true, maxBufferLength: 10 });
    engine.on(Hls.Events.ERROR, (_e, data) => {
      if (data.fatal) {
        hoverCache.delete(item.url);
        v.remove();
      }
    });
    engine.loadSource(item.url);
    engine.attachMedia(v);
  } else {
    v.src = item.url;
  }
  entry = { v, engine, item };
  hoverCache.set(item.url, entry);
  // Evicción LRU: congelar el frame como poster permanente ANTES de destruir
  // el player (así la card conserva preview aunque su player sea expulsado).
  while (hoverCache.size > HOVER_CACHE_MAX) {
    const oldestKey = hoverCache.keys().next().value;
    const oldest = hoverCache.get(oldestKey);
    hoverCache.delete(oldestKey);
    freezeVideoToPoster(oldest.item, oldest.v, null);
    try { oldest.engine?.destroy?.(); } catch { /* ya destruido */ }
    try { oldest.v.remove(); } catch { /* idem */ }
  }
  return entry;
}

// Congela el frame actual del player de hover como poster permanente del
// item (si hay frame real no-blanco). Devuelve true si congeló. Lo usan la
// expulsión LRU y —sobre todo— la salida del hover: sin esto, al quitar el
// ratón el vídeo en pausa tapaba la card (negro) y la imagen "desaparecía".
function freezeVideoToPoster(item, v, stageElHint) {
  try {
    if (!item || item.thumb || !v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return false;
    const c = document.createElement("canvas");
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext("2d", { willReadFrequently: true }).drawImage(v, 0, 0);
    if (canvasIsBlank(c)) return false;
    item.thumb = c.toDataURL("image/jpeg", 0.72);
    clearPreviewError(item.url); // hay frame real: fuera del fondo de la lista
    item.w = v.videoWidth;
    item.h = v.videoHeight;
    const stageEl = stageElHint || state.cardEls.get(item.url)?.querySelector(".lc-stage, .card-thumb");
    if (stageEl) paintPoster(stageEl, item);
    const dim = state.cardEls.get(item.url)?.querySelector(".lc-badge.dim");
    if (dim) {
      dim.hidden = false;
      dim.textContent = `${item.w}×${item.h}`;
    }
    return true;
  } catch {
    return false;
  }
}

function setupVideoHover(card, thumb, item) {
  let current = null; // { v, engine } activo bajo ESTE hover
  const stop = () => {
    if (!current) return;
    const v = current.v;
    current = null;
    // Al salir: PAUSA y fotograma actual visible (política preferida sobre
    // volver al póster: el usuario estaba viendo ESE frame). El freeze a
    // póster se mantiene como seguro para la expulsión LRU/re-render (si el
    // elemento acaba destruido, la card conserva una preview), pero el
    // player NO se desmonta: queda en pausa enseñando su fotograma, sin
    // barra de controles (vuelve al entrar el hover). Si nunca llegó frame,
    // invisible sobre poster/placeholder (nunca negro).
    freezeVideoToPoster(item, v, thumb);
    try { v.pause(); } catch {}
    try { if (isFinite(v.currentTime)) item._pausedAt = v.currentTime; } catch {}
    v.style.opacity = v.readyState >= 2 && v.videoWidth ? "1" : "0";
    try { v.controls = false; } catch {}
  };
  card.addEventListener(
    "mouseenter",
    () => {
      if (current) return;
      const { v } = hoverAcquire(item);
      current = { v };
      // EN SITU, SIN FLASH NEGRO: el <video> opaco pinta negro hasta su
      // primer frame presentado — antes se montaba tapando poster/placeholder
      // (lapso negro medido en cada hover frio). Ahora entra transparente
      // (opacity ANTES de montar: ni un frame de negro) y se revela con
      // fundido cuando el frame esta presentado; debajo quedan el poster o
      // el placeholder hasta ese instante. El placeholder ya no se borra al
      // entrar: solo al revelar.
      v.controls = true; // la barra de controles solo existe durante el hover
      // Re-hover "caliente" (el player persiste montado en pausa con su
      // fotograma presentado): NO apagar a opacity 0 — eso enseñaba el
      // poster durante el fundido (lapso de preview al re-entrar). Solo el
      // primer load, sin ningun frame, entra transparente.
      const warmFrame = !!(v._operantRevealed && v.readyState >= 2 && v.videoWidth);
      v.style.opacity = warmFrame ? "1" : "0";
      thumb.appendChild(v);
      const tryPlay = () => {
        if (!v) return;
        const p = v.play();
        if (p) p.catch(() => {
          // Unmuteado bloqueado por política de autoplay: reintentar mudo.
          if (!v.muted) {
            v.muted = true;
            hoverMuted = true;
            v.play().catch(() => {});
          }
        });
      };
      // Revelado: fundido a opaco solo cuando hay frame PRESENTADO.
      // - listo ya (cacheado/pausado con frame): rVFC + respaldo temporizado
      //   (en pausa rVFC puede no disparar si no hay frame nuevo).
      // - frio: esperar loadeddata y luego rVFC; respaldo de seguridad que
      //   SOLO revela si a esas alturas hay frame (si la red fallo, el
      //   placeholder se queda visible en vez de un rectangulo negro).
      const reveal = () => {
        if (current?.v !== v) return;
        v.style.opacity = "1";
        v._operantRevealed = true; // primer frame presentado: re-hovers calientes
        thumb.querySelector(".placeholder")?.remove();
      };
      const armReveal = () => {
        let done = false;
        const go = () => {
          if (done) return;
          done = true;
          reveal();
        };
        const armFrameCb = (fallbackMs) => {
          if (typeof v.requestVideoFrameCallback === "function") {
            try { v.requestVideoFrameCallback(() => go()); } catch { go(); }
          } else {
            go();
          }
          setTimeout(go, fallbackMs);
        };
        if (v.readyState >= 2 && v.videoWidth) {
          if (warmFrame) go(); // ya presentado: instantaneo, sin fundido
          else armFrameCb(350);
        } else {
          v.addEventListener("loadeddata", () => armFrameCb(1200), { once: true });
          setTimeout(() => {
            if (v.readyState >= 2 && v.videoWidth) go();
          }, 4000);
        }
      };
      armReveal();
      // {once:true} + marca: el <video> está cacheado por item y cada hover
      // añadía listeners nuevos sin quitar nunca (crecimiento sin cota por
      // elemento, y play() llamado N veces).
      if (!v._operantHoverListening) {
        v._operantHoverListening = true;
        const onReady = () => { v._operantHoverListening = false; tryPlay(); };
        v.addEventListener("loadeddata", onReady, { once: true });
        v.addEventListener("canplay", onReady, { once: true });
      }
      tryPlay();
    },
    { passive: true }
  );
  card.addEventListener("mouseleave", stop, { passive: true });
  card.addEventListener("click", stop);
}

// --- Posters reales para cards de stream (m3u8/mpd) ---
// Una card m3u8 sin miniatura era una caja vacía: no hay frame estático que
// robar. Solución experta: decodificar el PRIMER FOTOGRAMA del stream
// headlessly (hls.js/dash.js → MSE → canvas SIN contaminación — los bytes
// llegan por buffer, no por src cross-origin) y usarlo como poster. Cola con
// concurrencia acotada (3) y REINTENTOS reales (los intentos saltados por un
// re-render no se consumen). Además, el propio hover congela su frame al
// salir como poster — la preview existe SIEMPRE, hover o no.
const hlsThumbState = { queue: [], active: 0, max: 6, attempts: new Map() };
const HLS_THUMB_MAX_ATTEMPTS = 4;
// Si los 4 intentos fallan (p. ej. bajo carga de 60 streams, con timeouts de
// 4-8s por intento), la card NO queda en placeholder para siempre: transcurrido
// el cooldown se concede un presupuesto nuevo de intentos en el proximo render.
const HLS_THUMB_RETRY_COOLDOWN_MS = 30000;
// Con el panel oculto (pestaña/panel en segundo plano), los decoders rinden
// peor y quemar intentos ahí dejaba cards sin póster para siempre: se difiere
// la cola a cuando el documento vuelve a ser visible (sin consumir intento).
try {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") pumpHlsThumbs();
  });
} catch {}

function enqueueHlsThumb(item, stage) {
  if (!stage || item.thumb) return;
  const now = Date.now();
  let rec = hlsThumbState.attempts.get(item.url);
  if (rec && rec.n >= HLS_THUMB_MAX_ATTEMPTS) {
    if (now - rec.last < HLS_THUMB_RETRY_COOLDOWN_MS) return;
    rec = { n: 0, last: now }; // cooldown cumplido: presupuesto fresco
  }
  if (!rec) rec = { n: 0, last: now };
  rec.n += 1;
  rec.last = now;
  hlsThumbState.attempts.set(item.url, rec);
  hlsThumbState.queue.push({ item, stage });
  schedulePumpHlsThumbs();
}

let thumbPumpScheduled = false;
function schedulePumpHlsThumbs() {
  if (thumbPumpScheduled) return;
  thumbPumpScheduled = true;
  const run = () => {
    thumbPumpScheduled = false;
    pumpHlsThumbs();
  };
  // El enqueue ocurre DURANTE el render, con la card aún detached (se monta
  // al volver de renderCard): bombear en el mismo tick descartaba el trabajo
  // por !isConnected en cada render — el póster automático nunca salía.
  // Al siguiente frame la card ya está en el DOM.
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  else setTimeout(run, 16);
}

function pumpHlsThumbs() {
  while (hlsThumbState.active < hlsThumbState.max && hlsThumbState.queue.length) {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") break;
    const job = hlsThumbState.queue.shift();
    if (!job.stage.isConnected) {
      // La card salió del DOM (re-render): NO consumir el intento — la próxima
      // renderización re-encola y lo reintenta.
      hlsThumbState.attempts.delete(job.item.url);
      continue;
    }
    hlsThumbState.active++;
    captureHlsFrame(job.item).then((frame) => {
      hlsThumbState.active--;
      if (frame && !job.item.thumb) {
        job.item.thumb = frame.dataUrl;
        clearPreviewError(job.item.url);
        if (frame.w) job.item.w = frame.w;
        if (frame.h) job.item.h = frame.h;
        // Pintar el poster en la card si sigue conectada (render atómico:
        // solo este nodo cambia, el grid no se reconstruye).
        const card = state.cardEls.get(job.item.url);
        if (card && card.isConnected) {
          const stageEl = card.querySelector(".lc-stage, .card-thumb");
          if (stageEl) paintPoster(stageEl, job.item);
          const dim = card.querySelector(".lc-badge.dim");
          if (dim && frame.w && frame.h) {
            dim.hidden = false;
            dim.textContent = `${frame.w}×${frame.h}`;
          }
        }
      } else if (!frame && !job.item.thumb) {
        // Sin poster y con el presupuesto de intentos agotado: fallo
        // definitivo de preview → la card baja al final (tier 2). Si solo
        // fue un intento mas, el siguiente render re-encola y reintenta.
        const rec = hlsThumbState.attempts.get(job.item.url);
        if (rec && rec.n >= HLS_THUMB_MAX_ATTEMPTS) markPreviewError(job.item.url);
      }
      pumpHlsThumbs();
    });
  }
}

// Pinta el poster de un item en su stage/thumb (idempotente) y fija la
// relación de aspecto real.
function paintPoster(stageEl, item) {
  if (!stageEl || !item.thumb) return;
  stageEl.querySelector(".placeholder")?.remove();
  if (stageEl.querySelector("img.poster")) return;
  const img = document.createElement("img");
  img.className = "poster";
  img.loading = "lazy";
  img.decoding = "async";
  img.alt = "";
  img.src = item.thumb;
  stageEl.insertBefore(img, stageEl.querySelector(".lc-toolbar"));
  if (item.w && item.h) {
    stageEl.classList.add("has-ratio");
    stageEl.style.setProperty("--video-ratio", `${item.w} / ${item.h}`);
  }
}

// Descarga acotada con timeout: si hay rango (BYTERANGE) pide solo ese trozo
// con Range; si el servidor lo ignora (200 en vez de 206) recorta localmente.
// Sin esto, un stream fMP4 de un único fichero con rangos descargaba el
// fichero ENTERO dos veces por póster (init + segmento = mismo fichero):
// 3.4MB x item en vez de ~366KB, y con 60 items la cola se ahogaba.
async function fetchBytesDirect(url, range, timeoutMs, extraOpts) {
  const ctl = new AbortController();
  const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, timeoutMs || 6000);
  try {
    const opts = { credentials: "include", cache: "no-store", signal: ctl.signal, ...extraOpts };
    if (range) opts.headers = { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` };
    const res = await fetch(url, opts);
    if (!res.ok) return null;
    let buf = new Uint8Array(await res.arrayBuffer());
    if (range && res.status === 200) {
      buf = buf.subarray(range.offset, range.offset + range.length); // Range ignorado: recorte local
    } else if (range && buf.length > range.length) {
      buf = buf.subarray(0, range.length);
    }
    return buf;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Escalera anti-403 de CDNs (medido): directo → sin referer (los CDN que
// bloquean el Referer chrome-extension:// dan 403 con el, 206 sin el) →
// SW con Referer de la pagina via DNR (los que EXIGEN referer del sitio).
async function fetchBytesOp(url, range, timeoutMs) {
  const d = await fetchBytesDirect(url, range, timeoutMs, {});
  if (d) return d;
  const n = await fetchBytesDirect(url, range, timeoutMs, { referrerPolicy: "no-referrer" });
  if (n) return n;
  const sw = await fetchRangeViaSw(url, range ? range.offset : 0, range ? range.offset + range.length - 1 : -1);
  if (!sw) return null;
  let buf = sw.bytes;
  if (range && sw.status === 200) {
    buf = buf.subarray(range.offset, range.offset + range.length);
  } else if (range && buf.length > range.length) {
    buf = buf.subarray(0, range.length);
  }
  return buf.length ? buf : null;
}

// Vía primaria del poster m3u8 SIN hls.js headless: init + PRIMER segmento
// de la variante vídeo, concatenados → fragmento fMP4 decodificable en un
// blob local (mismo principio que el motor de descarga). Ligero (solo el
// primer trozo) y determinista. Devuelve { dataUrl, w, h } | null.
async function captureHlsFrameViaSegments(item) {
  try {
    const res = await fetch(item.url, { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    const text = await res.text();
    if (!text.includes("#EXTM3U")) return null;
    let playlistText = text;
    let playlistUrl = item.url;
    if (text.includes("#EXT-X-STREAM-INF")) {
      // Master: elegir la mejor variante vídeo y leer SU media playlist.
      const m = await OperantMedia.parseManifest(item.url, "application/vnd.apple.mpegurl");
      const vids = (m?.segments || []).filter((s) => !s.audioOnly && s.url);
      if (!vids.length) return null;
      const best = vids.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
      const res2 = await fetch(best.url, { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(6000) });
      if (!res2.ok) return null;
      playlistText = await res2.text();
      playlistUrl = best.url;
    }
    const base = playlistUrl.slice(0, playlistUrl.lastIndexOf("/") + 1);
    const abs = (u) => {
      try {
        return new URL(u, base).href;
      } catch {
        return null;
      }
    };
    const mapMatch = playlistText.match(/#EXT-X-MAP:URI="([^"]+)"(?:,BYTERANGE="(\d+)@(\d+)")?/i);
    const mapUri = mapMatch ? mapMatch[1] : null;
    const mapRange = mapMatch && mapMatch[2] != null ? { length: Number(mapMatch[2]), offset: Number(mapMatch[3] || 0) } : null;
    const initUrl = mapUri ? abs(mapUri) : null;
    let firstSeg = null;
    let firstSegRange = null;
    let pendingRange = null;
    const prevEnd = mapRange ? mapRange.offset + mapRange.length : 0;
    for (const l of playlistText.split(/\r?\n/)) {
      const t = l.trim();
      const br = t.match(/^#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?/i);
      if (br) {
        pendingRange = { length: Number(br[1]), offset: br[2] != null ? Number(br[2]) : prevEnd };
        continue;
      }
      if (t && !t.startsWith("#")) {
        firstSeg = abs(t);
        firstSegRange = pendingRange;
        break;
      }
    }
    if (!firstSeg) return null;
    const parts = [];
    if (initUrl) {
      const initBytes = await fetchBytesOp(initUrl, mapRange);
      if (!initBytes) return null;
      parts.push(initBytes);
    }
    const segBytes = await fetchBytesOp(firstSeg, firstSegRange);
    if (!segBytes) return null;
    parts.push(segBytes);
    const blob = new Blob(parts, { type: initUrl ? "video/mp4" : "video/mp2t" });
    const localUrl = URL.createObjectURL(blob);
    const v = document.createElement("video");
    try {
      v.muted = true;
      v.playsInline = true;
      // En DOM (oculto) y con play(): un <video> detached puede no llegar a
      // loadeddata en algunos caminos de Chrome; montado y reproduciendo
      // (muteado) el primer frame llega siempre.
      v.style.cssText = "position:absolute;width:1px;height:1px;opacity:0;pointer-events:none";
      document.documentElement.appendChild(v);
      v.src = localUrl;
      try { v.play().catch(() => {}); } catch {}
      const dataUrl = await frameFromVideoElement(v, 4000);
      return dataUrl ? { dataUrl, w: v.videoWidth, h: v.videoHeight } : null;
    } finally {
      try { v.remove(); } catch {}
      setTimeout(() => URL.revokeObjectURL(localUrl), 10000);
    }
  } catch {
    return null;
  }
}

function captureHlsFrameViaEngine(item) {
  let finishImpl = null;
  const promise = new Promise((resolve) => {
      const v = document.createElement("video");
      v.muted = true;
      v.playsInline = true;
      v.style.cssText = "position:absolute;width:1px;height:1px;opacity:0;pointer-events:none";
      document.documentElement.appendChild(v); // en DOM: el camino bien conocido
      let engine = null;
      let done = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        try { engine?.destroy?.(); } catch { /* ya destruido */ }
        try { v.remove(); } catch { /* cleanup defensivo */ }
        resolve(r);
      };
      finishImpl = finish;
      const t = setTimeout(() => finish(null), 8000);
      try {
        if (/\.m3u8($|[?#])/i.test(item.url) && window.Hls && Hls.isSupported()) {
          engine = new Hls({ autoStartLoad: true, maxBufferLength: 2 });
          engine.on(Hls.Events.ERROR, (_e, data) => {
            if (data.fatal) finish(null);
          });
          engine.loadSource(item.url);
          engine.attachMedia(v);
          // Play muteado: fuerza la presentación del primer frame (sin él,
          // el frame puede quedarse en "loadeddata pero no dibujable").
          try { v.play().catch(() => {}); } catch {}
        } else if (/\.mpd($|[?#])/i.test(item.url) && window.dashjs && dashjs.MediaPlayer) {
          const d = dashjs.MediaPlayer().create();
          d.on(dashjs.MediaPlayer.events.ERROR, () => finish(null));
          d.initialize(v, item.url, false);
          engine = { destroy: () => d.reset() };
        } else {
          finish(null);
          return;
        }
        v.addEventListener(
          "loadeddata",
          () => {
            // frameFromVideoElement valida el frame (anti-negro) y hace seek
            // de recaptura si el primero está en blanco.
            frameFromVideoElement(v).then((dataUrl) => {
              if (!dataUrl) return finish(null);
              finish({ dataUrl, w: v.videoWidth, h: v.videoHeight });
            });
          },
          { once: true }
        );
        v.addEventListener("error", () => finish(null), { once: true });
      } catch (e) {
        console.warn("[operant] poster m3u8: engine error:", String(e));
        finish(null);
      }
    });
  return { promise, cancel: () => { try { finishImpl?.(null); } catch {} } };
}

// Carrera entre vías: la de segmentos es rápida cuando funciona; el engine
// (hls.js) cubre lo demás (AES, TS sin init decodificable...). Antes iban en
// serie con timeouts de 8s+12s: un póster podía tardar ~20s por intento (o
// no salir nunca si ambos fallaban lento). Ahora gana la primera que acierte
// y la otra se cancela.
function captureHlsFrame(item) {
  return new Promise((resolve) => {
    let settled = false;
    let failures = 0;
    let engineRun = null;
    let engineTimer = null;
    const finishWith = (frame) => {
      if (settled) return;
      if (frame) {
        settled = true;
        if (engineTimer) clearTimeout(engineTimer);
        try { engineRun?.cancel(); } catch {}
        resolve(frame);
        return;
      }
      if (++failures >= 2) {
        settled = true;
        resolve(null);
      }
    };
    captureHlsFrameViaSegments(item).then(finishWith, () => finishWith(null));
    // El engine (hls.js/dash.js) descarga el stream ENTERO por MSE: arrancarlo
    // siempre en paralelo duplicaba el trafico de cada poster (medido con 60
    // streams simultaneos: la cola se ahogaba y los intentos se quemaban). La via
    // por segmentos acierta en <<1.2s en el caso comun; el engine queda como
    // rescate (AES, variantes raras) arrancando solo si hace falta.
    engineTimer = setTimeout(() => {
      if (settled) return;
      engineRun = captureHlsFrameViaEngine(item);
      engineRun.promise.then(finishWith, () => finishWith(null));
    }, 1200);
  });
}

// --- Selección ---
function handleSelectClick(url, index, ev) {
  if (ev.shiftKey && lastClickIndex >= 0) {
    const [a, b] = [Math.min(lastClickIndex, index), Math.max(lastClickIndex, index)];
    const range = lastFiltered.slice(a, b + 1);
    const select = !state.selected.has(url);
    for (const it of range) {
      if (select) state.selected.add(it.url);
      else state.selected.delete(it.url);
    }
  } else {
    toggleSelect(url);
  }
  lastClickIndex = index;
  persistSelection();
}

function toggleSelect(url) {
  if (state.selected.has(url)) state.selected.delete(url);
  else state.selected.add(url);
}

function selWeightText() {
  let totalKb = 0;
  let unknown = 0;
  for (const it of state.items) {
    if (!state.selected.has(it.url)) continue;
    if (it.sizeKB && !it.sizeUnknown) totalKb += it.sizeKB;
    else unknown++;
  }
  if (!totalKb) return t("sel_unknown_size", { n: unknown });
  const sizeTxt = totalKb < 1024 * 1024 ? `${(totalKb / 1024).toFixed(1)} MB` : `${(totalKb / (1024 * 1024)).toFixed(2)} GB`;
  return unknown ? t("sel_size_summary", { size: sizeTxt, unknown }) : `~${sizeTxt}`;
}

function updateSelectionUI() {
  const c = state.selected.size;
  const vis = lastFiltered.length;
  selInfo.hidden = c === 0;
  if (c > 0) selInfo.textContent = `${c} sel · ${selWeightText()}`;
  btnClearSel.hidden = c === 0;
  chkSelectAll.checked = vis > 0 && lastFiltered.every((it) => state.selected.has(it.url));
  const zipN = c > 0 ? c : vis;
  btnZip.textContent = zipN > 0 ? `Zip (${zipN})` : "Zip";
  btnZip.disabled = zipN === 0;
}

function persistSelection() {
  clearTimeout(persistSelection._t);
  persistSelection._t = setTimeout(() => {
    chrome.storage.local.set({ selUrls: [...state.selected].slice(0, 400) }).catch(() => {});
  }, 300);
}

async function applyPersistedSelection() {
  if (state.selHydrated) return;
  try {
    const data = await chrome.storage.local.get(["selUrls"]);
    const urls = new Set(data.selUrls || []);
    for (const it of state.items) {
      if (urls.has(it.url)) state.selected.add(it.url);
    }
  } catch {
    /* sin selección persistida */
  }
  state.selHydrated = true;
  persistSelection();
}

chkSelectAll.addEventListener("change", () => {
  for (const it of lastFiltered) {
    if (chkSelectAll.checked) state.selected.add(it.url);
    else state.selected.delete(it.url);
  }
  updateSelectionUI();
  persistSelection();
  render();
});

btnClearSel.addEventListener("click", () => {
  state.selected.clear();
  updateSelectionUI();
  persistSelection();
  render();
});

// --- Previews ---
function openPreview(item) {
  if (item.type === "image") openLightbox(item);
  else if (item.type === "video") openVideoPlayer(item);
  else if (item.type === "audio") openAudioPlayer(item);
  else if (item.type === "file" && /\.pdf($|[?#])/i.test(item.url)) openPdfPreview(item);
  else chrome.tabs.create({ url: item.url }).catch(() => {});
}

// --- Progreso real de escaneo (barra "Analizando X de Y elementos") ---
const SCAN_PHASE_LABELS = {
  inicio: "scan_phase_inicio",
  "imágenes": "scan_phase_images",
  enlaces: "scan_phase_links",
  atributos: "scan_phase_attrs",
  medios: "scan_phase_media",
  recursos: "scan_phase_resources",
  estilos: "scan_phase_styles",
  done: "scan_phase_done",
};

let scanHideTimer = null;

function showScanProgress(done, total, phase, found) {
  clearTimeout(scanHideTimer);
  scanBar.hidden = false;

  const count = typeof found === "number" && found >= 0 ? Math.max(found, state.items.length) : state.items.length;

  if (phase === "scroll" || (typeof phase === "string" && phase.startsWith("scroll "))) {
    // Fase de auto-scroll: mostramos el paso en curso + botón de detener.
    const step = phase.split(" ")[1] || "";
    scanFill.style.width = "100%";
    scanText.textContent = t(count === 1 ? "scan_autoscroll_one" : "scan_autoscroll_many", { step, n: count });
    btnStopScan.hidden = false;
    scanHideTimer = setTimeout(() => {
      scanBar.hidden = true;
      btnStopScan.hidden = true;
    }, 3000);
    return;
  }

  if (phase === "done" || (total > 0 && done >= total)) {
    btnStopScan.hidden = true;
    scanFill.style.width = "100%";
    scanText.textContent = t(count === 1 ? "scan_done_one" : "scan_done_many", { n: count });
    scanHideTimer = setTimeout(() => {
      scanBar.hidden = true;
    }, 450);
    return;
  }

  btnStopScan.hidden = true;
  const pct = total > 0 ? Math.min(99, Math.round((done / total) * 100)) : 0;
  scanFill.style.width = `${pct}%`;

  const label = SCAN_PHASE_LABELS[phase] ? t(SCAN_PHASE_LABELS[phase]) : t("scan_analyzing_page");
  scanText.textContent = t(count === 1 ? "scan_progress_one" : "scan_progress_many", { label, pct, n: count });

  scanHideTimer = setTimeout(() => {
    scanBar.hidden = true;
  }, 4000);
}

// --- Extracción de fotogramas reales (posters de vídeo) ---
// Detecta un frame EN BLANCO (todos los píxeles muestreados idénticos): los
// vídeos arrancan con frames negros antes del primer fotograma real — sin
// esta validación, los posters salen negros.
function canvasIsBlank(canvas) {
  try {
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const w = canvas.width;
    const h = canvas.height;
    const stepX = Math.max(1, Math.floor(w / 12));
    const stepY = Math.max(1, Math.floor(h / 12));
    let first = null;
    for (let y = 0; y < h; y += stepY) {
      for (let x = 0; x < w; x += stepX) {
        const d = ctx.getImageData(x, y, 1, 1).data;
        const key = `${d[0]},${d[1]},${d[2]}`;
        if (first === null) first = key;
        else if (key !== first) return false;
      }
    }
    return true;
  } catch {
    return false; // canvas contaminado: tratado como no extraíble
  }
}

// Frame de un <video> ya cargado: captura + validación de blanco + RE-BÚSQUEDA
// (seek al 10% o 0.5s) si el primer frame es negro.
function frameFromVideoElement(v, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve(r);
    };
    const t = setTimeout(() => finish(null), timeoutMs);
    const capture = () => {
      // Esperar a que el frame este PRESENTADO antes de dibujar: en
      // loadeddata el frame puede aun no ser dibujable (canvas negro ->
      // check anti-blanco aborta -> poster imposible, medido en Chrome).
      // requestVideoFrameCallback dispara justo tras presentar el frame;
      // con fallback temporizado por si nunca llega (video pausado).
      if (typeof v.requestVideoFrameCallback === "function" && !v._rvfcWaited) {
        v._rvfcWaited = true;
        let proceeded = false;
        const proceed = () => {
          if (proceeded) return;
          proceeded = true;
          capture();
        };
        try {
          v.requestVideoFrameCallback(() => proceed());
        } catch {
          proceed();
          return;
        }
        setTimeout(proceed, 1200);
        return;
      }
      try {
        const w = v.videoWidth;
        const h = v.videoHeight;
        if (!w || !h) return finish(null);
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        c.getContext("2d", { willReadFrequently: true }).drawImage(v, 0, 0, w, h);
        if (!canvasIsBlank(c)) return finish(c.toDataURL("image/jpeg", 0.72));
        // Frame en blanco: avanzar y recapturar (una vez).
        if (!v._seekedForFrame) {
          v._seekedForFrame = true;
          const target = Math.min(0.5, (isFinite(v.duration) ? v.duration : 2) * 0.1 || 0.2);
          v.addEventListener(
            "seeked",
            () => {
              try {
                const c2 = document.createElement("canvas");
                c2.width = v.videoWidth;
                c2.height = v.videoHeight;
                c2.getContext("2d", { willReadFrequently: true }).drawImage(v, 0, 0, v.videoWidth, v.videoHeight);
                finish(canvasIsBlank(c2) ? null : c2.toDataURL("image/jpeg", 0.72));
              } catch {
                finish(null);
              }
            },
            { once: true }
          );
          try {
            v.currentTime = target;
          } catch {
            finish(null);
          }
          return;
        }
        finish(null);
      } catch {
        finish(null);
      }
    };
    if (v.readyState >= 2 && v.videoWidth) capture();
    else {
      v.addEventListener("loadeddata", capture, { once: true });
      v.addEventListener("error", () => finish(null), { once: true });
    }
  });
}

// Frame de un vídeo DIRECTO (mp4/webm/mov...). Un <video src> cross-origin
// CONTAMINA el canvas (imposible extraer el frame, con o sin host
// permissions). La vía experta es por rangos (host permissions, sin CORS) →
// blob URL del MISMO origen → canvas limpio, en escalera:
//   1. Cabeza (2MB): faststart (moov al principio) y WebM (cabecera al
//      principio) decodifican al instante.
//   2. MP4 NO-faststart (moov al FINAL: OBS, móviles, grabaciones — su
//      cabeza es solo mdat sin índice y NINGÚN reproductor puede abrirlo):
//      se trae la COLA, se localiza el box moov y se reassembla un
//      faststart en memoria parcheando los offsets stco/co64 (+tamaño del
//      moov reubicado). Solo se descargan cabeza+cola, cualquier tamaño.
//   3. Captura robusta completa vía SW (Referer/cookies, ≤64MB) para casos
//      raros (anti-hotlink que rechaza rangos, contenedores exóticos).
// Los formatos que Chrome no decodifica (AVI/WMV/FLV/MKV) quedan sin
// preview por imposibilidad del navegador, igual que su hover-player.

// Lee un rango [start,end] con tope real de memoria: si el servidor ignora
// Range (200 + cuerpo completo), se lee solo hasta `want` y se cancela el
// resto — un MP4 de 2GB que ignora Range no se materializa entero.
async function fetchRangeSliceDirect(src, start, end, extraOpts) {
  try {
    const res = await fetch(src, {
      headers: { Range: `bytes=${start}-${end}` },
      credentials: "include",
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
      ...extraOpts,
    });
    if (!res.ok && res.status !== 206) return null;
    let total = null;
    const cr = res.headers.get("content-range");
    const m = cr && /bytes \d+-\d+\/(\d+)/.exec(cr);
    if (m) total = Number(m[1]);
    else if (res.status === 200) {
      const cl = res.headers.get("content-length");
      if (cl) total = Number(cl);
    }
    const want = end - start + 1;
    let bytes;
    if (res.status === 200 && total !== null && total > want && res.body) {
      const reader = res.body.getReader();
      const chunks = [];
      let got = 0;
      while (got < want) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
      }
      try { await reader.cancel(); } catch { /* ya cortado */ }
      bytes = new Uint8Array(got);
      let off = 0;
      for (const c of chunks) { bytes.set(c, off); off += c.length; }
    } else {
      bytes = new Uint8Array(await res.arrayBuffer());
      if (res.status === 200 && bytes.length > want) bytes = bytes.subarray(start, end + 1);
    }
    return bytes.length ? { bytes, total, status: res.status } : null;
  } catch {
    return null;
  }
}

function dataUrlToBytes(dataUrl) {
  const comma = String(dataUrl).indexOf(",");
  if (comma < 0) return null;
  try {
    const bin = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

// Rango vía SW: fetch con Referer de la pagina (regla DNR exacta por URL) —
// solo alcanzable desde el SW, donde la regla puede instalarse. Ultimo
// peldaño de la escalera anti-403 (CDN que exigen referer del sitio).
async function fetchRangeViaSw(src, start, end) {
  try {
    const r = await chrome.runtime.sendMessage({
      type: "fetch-range-data", url: src, pageUrl: state.pageUrl || "", start, end,
    });
    if (!r?.ok || !r.dataUrl) return null;
    const bytes = dataUrlToBytes(r.dataUrl);
    return bytes && bytes.length ? { bytes, total: r.total ?? null, status: r.status ?? 200 } : null;
  } catch {
    return null;
  }
}

// Escalera completa: directo → sin referer → SW con referer de pagina.
async function fetchRangeSlice(src, start, end) {
  const d = await fetchRangeSliceDirect(src, start, end, {});
  if (d) return d;
  const n = await fetchRangeSliceDirect(src, start, end, { referrerPolicy: "no-referrer" });
  if (n) return n;
  return await fetchRangeViaSw(src, start, end);
}

function mimeForVideoUrl(src) {
  if (/\.webm($|[?#])/i.test(src)) return "video/webm";
  if (/\.(mp4|m4v|mov|3gp)($|[?#])/i.test(src)) return "video/mp4";
  return "";
}

// Primer frame desde un blob local: elemento montado (oculto) + play() —
// el camino que ya demostró llegar siempre a loadeddata en la vía HLS.
async function frameFromVideoBlob(blob) {
  const localUrl = URL.createObjectURL(blob);
  const v = document.createElement("video");
  v.muted = true;
  v.playsInline = true;
  v.preload = "auto";
  v.style.cssText = "position:absolute;width:1px;height:1px;opacity:0;pointer-events:none";
  document.documentElement.appendChild(v);
  v.src = localUrl;
  try { v.play().catch(() => {}); } catch { /* frameFromVideoElement cubre el resto */ }
  try {
    return await frameFromVideoElement(v, 6000);
  } finally {
    try { v.remove(); } catch { /* ya fuera */ }
    setTimeout(() => URL.revokeObjectURL(localUrl), 10000);
  }
}

// --- Utilidades de boxes ISO-BMFF (mp4/mov) para la reubicación faststart ---
function u32be(b, o) {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function boxTypeAt(b, o) {
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}
function topLevelBoxes(bytes) {
  const out = [];
  let off = 0;
  while (off + 8 <= bytes.length) {
    let size = u32be(bytes, off);
    const type = boxTypeAt(bytes, off + 4);
    let header = 8;
    if (size === 1) {
      if (off + 16 > bytes.length) break;
      size = Number(BigInt(u32be(bytes, off + 8)) * 4294967296n + BigInt(u32be(bytes, off + 12)));
      header = 16;
    } else if (size === 0) {
      size = bytes.length - off;
    }
    if (size < header) break;
    out.push({ type, start: off, size, header });
    off += size;
  }
  return out;
}

// Parchea in-place los offsets de chunk (stco/co64) de un moov: al mover el
// moov DELANTE del mdat, todo lo referenciado se desplaza +delta bytes.
function patchChunkOffsets(moovBytes, delta) {
  const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "mvex", "moof", "traf"]);
  const dv = new DataView(moovBytes.buffer, moovBytes.byteOffset, moovBytes.byteLength);
  const walk = (start, end) => {
    let off = start;
    while (off + 8 <= end) {
      let size = u32be(moovBytes, off);
      const type = boxTypeAt(moovBytes, off + 4);
      let header = 8;
      if (size === 1) {
        if (off + 16 > end) break;
        size = Number(dv.getBigUint64(off + 8));
        header = 16;
      } else if (size === 0) {
        size = end - off;
      }
      if (size < header) break;
      const payload = off + header;
      const boxEnd = Math.min(off + size, end);
      if (type === "stco") {
        const count = u32be(moovBytes, payload + 4);
        for (let i = 0; i < count; i++) {
          const p = payload + 8 + i * 4;
          if (p + 4 > boxEnd) break;
          dv.setUint32(p, (dv.getUint32(p) + delta) >>> 0);
        }
      } else if (type === "co64") {
        const count = u32be(moovBytes, payload + 4);
        for (let i = 0; i < count; i++) {
          const p = payload + 8 + i * 8;
          if (p + 8 > boxEnd) break;
          dv.setBigUint64(p, dv.getBigUint64(p) + BigInt(delta));
        }
      } else if (CONTAINERS.has(type)) {
        walk(payload, boxEnd);
      }
      off += size;
    }
  };
  walk(0, moovBytes.length);
}

// Localiza el box moov dentro de una ventana de cola: firma "moov" con
// tamaño plausible que termina en EOF (el moov de un no-faststart es el
// último box) o seguido de otro box bien formado.
function findMoovInTail(tailBytes, tailStart, total) {
  let best = null;
  for (let i = 4; i + 4 <= tailBytes.length; i++) {
    if (boxTypeAt(tailBytes, i) !== "moov") continue;
    const relStart = i - 4;
    const size = u32be(tailBytes, relStart);
    if (size < 8) continue;
    const absStart = tailStart + relStart;
    const absEnd = absStart + size;
    if (absEnd === total) {
      best = { start: absStart, size, relStart };
    } else if (absEnd < total && relStart + size + 8 <= tailBytes.length) {
      const nt = boxTypeAt(tailBytes, relStart + size + 4);
      if (/^[\x20-\x7e]{4}$/.test(nt) && u32be(tailBytes, relStart + size) >= 8) {
        best = { start: absStart, size, relStart };
      }
    }
  }
  return best;
}

// Tier 2: reassembla un faststart jugable desde cabeza+cola y extrae frame.
async function frameViaMoovRelocation(src, head) {
  const bytes = head.bytes;
  if (bytes.length < 8 || boxTypeAt(bytes, 4) !== "ftyp") return null;
  const boxes = topLevelBoxes(bytes);
  if (boxes.some((b) => b.type === "moov")) return null; // ya era faststart: no es este tier
  const mdat = boxes.find((b) => b.type === "mdat");
  if (!mdat) return null;
  let total = head.total;
  if (!total) {
    const probe = await fetchRangeSlice(src, 0, 0);
    if (probe?.total) total = probe.total;
  }
  if (!total || total <= bytes.length) return null;
  const TAIL_BYTES = 4 * 1024 * 1024;
  const tailStart = Math.max(0, total - TAIL_BYTES);
  const tail = await fetchRangeSlice(src, tailStart, total - 1);
  if (!tail) return null;
  const moovInfo = findMoovInTail(tail.bytes, tailStart, total);
  if (!moovInfo) return null;
  let moovBytes;
  if (moovInfo.relStart !== undefined && moovInfo.start >= tailStart) {
    moovBytes = tail.bytes.subarray(moovInfo.relStart, moovInfo.relStart + moovInfo.size);
    if (moovBytes.length < moovInfo.size) return null;
  } else {
    if (moovInfo.size > 16 * 1024 * 1024) return null;
    const m = await fetchRangeSlice(src, moovInfo.start, moovInfo.start + moovInfo.size - 1);
    if (!m || m.bytes.length < moovInfo.size) return null;
    moovBytes = m.bytes.subarray(0, moovInfo.size);
  }
  patchChunkOffsets(moovBytes, moovInfo.size);
  // Cabecera mdat recompuesta con el tamaño REAL incluido (solo la cabeza
  // de datos: para el primer frame bastan los primeros GOPs).
  const mdatDataStart = mdat.start + mdat.header;
  const mdatHeadData = bytes.subarray(mdatDataStart);
  const mdatHeader = Uint8Array.from(bytes.subarray(mdat.start, mdatDataStart));
  const newMdatSize = mdat.header + mdatHeadData.length;
  const dv = new DataView(mdatHeader.buffer);
  if (mdat.header === 16) {
    dv.setBigUint64(8, BigInt(newMdatSize));
  } else {
    dv.setUint32(0, newMdatSize);
  }
  const prefix = bytes.subarray(0, mdat.start);
  const blob = new Blob([prefix, moovBytes, mdatHeader, mdatHeadData], { type: "video/mp4" });
  return await frameFromVideoBlob(blob);
}

function blobToDataUrl(blob) {
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve(typeof r.result === "string" ? r.result : null);
    r.onerror = () => resolve(null);
    r.readAsDataURL(blob);
  });
}

async function videoFirstFrame(src) {
  try {
    const head = await fetchRangeSlice(src, 0, 2097151);
    if (head && head.bytes.length >= 1024) {
      const f1 = await frameFromVideoBlob(new Blob([head.bytes], { type: mimeForVideoUrl(src) }));
      if (f1) return f1;
      const f2 = await frameViaMoovRelocation(src, head);
      if (f2) return f2;
    }
    // Tier 3: cadena robusta completa (Referer vía DNR + bytes vía SW).
    try {
      const { blob } = await captureItemFrame({ url: src, type: "video" }, null, "image/jpeg");
      return await blobToDataUrl(blob);
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

// --- Lightbox de imágenes (zoom con rueda / botones + navegación) ---
let lbList = [];
let lbIndex = -1;
let lbZoom = 1;
const LB_MAX = 6;
const LB_MIN = 0.25;

function applyLbZoom() {
  lbZoom = Math.min(LB_MAX, Math.max(LB_MIN, lbZoom));
  lbImg.style.transform = `scale(${lbZoom})`;
  lbImg.style.cursor = lbZoom > 1 ? "zoom-out" : "zoom-in";
  lbZoomVal.textContent = `${Math.round(lbZoom * 100)}%`;
}

// Ajustar al ancho del escenario (en el panel lateral: el ancho del sidebar).
// El ancho mostrado a zoom 1 es rect/zoom (el transform no altera el layout
// que fija max-width/max-height por CSS), así que el zoom de ajuste es
// stageW / anchoMostrado. Para imágenes altas limita el alto: el escenario
// tiene overflow:auto y el transform se centra (comportamiento clásico de
// "fit width" en visores).
function lbFitWidth() {
  const shownW = lbImg.getBoundingClientRect().width / (lbZoom || 1);
  if (!shownW || !lbStage.clientWidth) return;
  lbZoom = lbStage.clientWidth / shownW;
  applyLbZoom();
}

function showLbErr(text) {
  lbErr.hidden = false;
  lbErr.textContent = text;
}

function lbShow() {
  const item = lbList[lbIndex];
  if (!item) return;
  lbZoom = 1;
  lbTitle.textContent = itemName(item);
  lbMeta.textContent = `${item.url} · ${metaString(item)}`;
  lbErr.hidden = true;
  lbImg.style.transform = "";
  applyLbZoom();
  lbImg.referrerPolicy = "no-referrer";
  if (item.url.startsWith("blob:")) {
    showLbErr(t("prev_blob_url"));
    lbImg.onerror = null;
    lbImg.src = "";
  } else {
    lbImg.onerror = () => {
      markPreviewError(item.url);
      if (item.thumb && lbImg.src !== item.thumb) {
        lbImg.src = item.thumb;
        showLbErr(t("prev_thumb_fallback"));
      } else {
        showLbErr(t("prev_image_load_err"));
      }
    };
    lbImg.src = item.url;
  }
  lbPrev.hidden = lbIndex <= 0;
  lbNext.hidden = lbIndex >= lbList.length - 1;
}

function openLightbox(item) {
  // Navegación sobre las imágenes visibles (filtradas) de la vista actual.
  lbList = lastFiltered.filter((it) => it.type === "image" && !it.url.startsWith("blob:"));
  lbIndex = lbList.findIndex((it) => it.url === item.url);
  if (lbIndex < 0) {
    lbList = [item];
    lbIndex = 0;
  }
  lbShow();
  lightboxDialog.showModal();
}

function lbNav(delta) {
  if (lbList.length < 2) return;
  const next = lbIndex + delta;
  if (next < 0 || next >= lbList.length) return;
  lbIndex = next;
  lbShow();
}

lbPrev.addEventListener("click", () => lbNav(-1));
lbNext.addEventListener("click", () => lbNav(1));

// Teclado dentro del lightbox: ← → navegan, Esc cierra.
lightboxDialog.addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") {
    lbNav(-1);
    e.preventDefault();
  } else if (e.key === "ArrowRight") {
    lbNav(1);
    e.preventDefault();
  } else if (e.key === "f" || e.key === "F") {
    lbFitWidth();
    e.preventDefault();
  } else if (e.key === "0") {
    lbZoom = 1;
    applyLbZoom();
    e.preventDefault();
  }
});

// Swipe táctil (izquierda/derecha) en el escenario del lightbox.
let lbTouchX = 0;
lbStage.addEventListener("touchstart", (e) => {
  lbTouchX = e.touches[0].clientX;
}, { passive: true });
lbStage.addEventListener("touchend", (e) => {
  const dx = e.changedTouches[0].clientX - lbTouchX;
  if (Math.abs(dx) > 40) lbNav(dx > 0 ? -1 : 1);
}, { passive: true });

lbZoomIn.addEventListener("click", () => {
  lbZoom *= 1.5;
  applyLbZoom();
});
lbZoomOut.addEventListener("click", () => {
  lbZoom /= 1.5;
  applyLbZoom();
});
lbReset.addEventListener("click", () => {
  lbZoom = 1;
  applyLbZoom();
});
lbFit.addEventListener("click", lbFitWidth);
lbClose.addEventListener("click", () => lightboxDialog.close());
lightboxDialog.addEventListener("cancel", () => lightboxDialog.close());
lbStage.addEventListener("wheel", (e) => {
  if (!lightboxDialog.open) return;
  e.preventDefault();
  lbZoom *= e.deltaY < 0 ? 1.15 : 1 / 1.15;
  applyLbZoom();
}, { passive: false });
lbImg.addEventListener("click", () => {
  lbZoom = lbZoom > 1 ? 1 : 2;
  applyLbZoom();
});
lbDownload.addEventListener("click", () => {
  if (lbList[lbIndex]) downloadOne(lbList[lbIndex]);
});
lbOpen.addEventListener("click", () => {
  if (lbList[lbIndex]) chrome.tabs.create({ url: lbList[lbIndex].url }).catch(() => {});
});

// --- Reproductor de vídeo (controles nativos + HLS vía hls.js + DASH vía dash.js) ---
let hlsInstance = null;
let dashInstance = null;
let vdItem = null;
// Navegación ← → sobre los vídeos visibles (paridad con el lightbox de imágenes).
let vdList = [];
let vdIndex = -1;

function vdUpdateNav() {
  vdPrev.hidden = vdIndex <= 0;
  vdNext.hidden = vdIndex < 0 || vdIndex >= vdList.length - 1;
}

function vdNav(delta) {
  const next = vdIndex + delta;
  if (next < 0 || next >= vdList.length) return;
  openVideoPlayer(vdList[next]);
}

function showVdErr(text) {
  vdErr.hidden = false;
  vdErr.textContent = text;
}

// Construye la URL del iframe del player real para un embed detectado.
function embedIframeUrl(item) {
  const id = item.embedId;
  try {
    const u = new URL(item.url);
    const host = u.hostname;
    if (item.embed === "youtube") {
      const vid = id || u.searchParams.get("v") || (u.pathname.match(/\/(?:embed|shorts)\/([\w-]+)/) || [])[1] || u.pathname.split("/").filter(Boolean).pop();
      return vid ? `https://www.youtube-nocookie.com/embed/${vid}` : null;
    }
    if (item.embed === "vimeo") {
      const v = id || u.pathname.match(/(\d+)/)?.[1];
      return v ? `https://player.vimeo.com/video/${v}` : null;
    }
    if (item.embed === "dailymotion") {
      const d = id || u.pathname.match(/(?:video|embed\/video)\/([\w]+)/)?.[1];
      return d ? `https://www.dailymotion.com/embed/video/${d}` : null;
    }
    if (item.embed === "twitter") {
      // X/Twitter no tiene iframe embed público directo; devolver null -> usa yt-dlp.
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

// Metadata real del embed vía oEmbed (título, thumbnail) — APIs públicas.
async function fetchEmbedMeta(item) {
  let endpoint = "";
  try {
    const u = new URL(item.url);
    if (item.embed === "youtube") {
      const vid = u.searchParams.get("v") || (u.pathname.match(/(?:embed|shorts)\/([\w-]+)/) || [])[1] || u.pathname.split("/").filter(Boolean).pop();
      endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${vid}`)}&format=json`;
    } else if (item.embed === "vimeo") {
      const v = u.pathname.match(/(\d+)/)?.[1];
      endpoint = `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(`https://vimeo.com/${v}`)}`;
    } else if (item.embed === "dailymotion") {
      endpoint = `https://www.dailymotion.com/services/oembed?url=${encodeURIComponent(item.url)}&format=json`;
    }
    if (!endpoint) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(endpoint, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function openVideoPlayer(item) {
  vdItem = item;
  // Navegación ← → sobre los vídeos visibles de la vista actual.
  vdList = lastFiltered.filter((it) => it.type === "video");
  vdIndex = vdList.findIndex((it) => it.url === item.url);
  vdUpdateNav();
  vdTitle.textContent = itemName(item);
  vdMeta.textContent = `${item.url} · ${metaString(item)}`;
  vdErr.hidden = true;
  if (hlsInstance) {
    hlsInstance.destroy();
    hlsInstance = null;
  }
  if (dashInstance) {
    dashInstance.destroy();
    dashInstance = null;
  }
  vdEl.pause();
  vdEl.removeAttribute("src");
  vdEl.load();

  if (item.embed) {
    // Preview REAL del embed: incrustar el iframe del player de la plataforma.
    const embedUrl = embedIframeUrl(item);
    if (embedUrl) {
      vdEmbed.textContent = "";
      const frame = document.createElement("iframe");
      frame.src = embedUrl;
      frame.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
      frame.allowFullscreen = true;
      frame.setAttribute("referrerpolicy", "strict-origin-when-cross-origin");
      vdEmbed.appendChild(frame);
      vdEmbed.hidden = false;
      vdEl.hidden = true;
      // Título real vía oEmbed (metadata, no solo el iframe).
      fetchEmbedMeta(item).then((meta) => {
        if (meta && meta.title) vdTitle.textContent = meta.title;
      }).catch(() => {});
    } else {
      showVdErr(t("prev_embed_player_err", { embed: item.embed }));
    }
    videoDialog.showModal();
    return;
  }
  // Limpiar el iframe si lo había de una vista previa anterior.
  vdEmbed.hidden = true;
  vdEmbed.textContent = "";
  vdEl.hidden = false;
  if (item.url.startsWith("blob:")) {
    // El objeto blob vive en el contexto de la página: el panel no puede
    // reproducirlo directamente (inviable por diseño del navegador). Si el
    // content script capturó metadata real del <video> en vivo, se muestra.
    const metaBits = [];
    if (item.durationSec) metaBits.push(t("prev_duration", { d: formatDuration(item.durationSec) }));
    if (item.w && item.h) metaBits.push(`${item.w}×${item.h}`);
    showVdErr(
      t("prev_blob_video_info") +
        (metaBits.length ? ` ${metaBits.join(" · ")}.` : "") +
        t("prev_blob_download_hint")
    );
    videoDialog.showModal();
    return;
  }
  if (/\.mpd($|[?#])/i.test(item.url)) {
    // DASH (.mpd): reproducir con dash.js (equivalente a hls.js pero para DASH).
    if (window.dashjs && dashjs.MediaPlayer) {
      try {
        const dash = dashjs.MediaPlayer().create();
        dash.on(dashjs.MediaPlayer.events.ERROR, (e) => {
          showVdErr(t("prev_dash_err", { msg: (e && e.error && e.error.message) || t("error_word") }));
        });
        dash.initialize(vdEl, item.url, true);
        dashInstance = dash;
      } catch {
        showVdErr(t("prev_dash_start_err"));
      }
    } else {
      showVdErr(t("prev_dash_unsupported"));
    }
  } else if (/\.m3u8($|[?#])/i.test(item.url)) {
    if (window.Hls && Hls.isSupported()) {
      try {
        const hls = new Hls();
        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (data.fatal) {
            showVdErr(t("prev_hls_err", { detail: data.details || t("error_word") }));
          }
        });
        hls.loadSource(item.url);
        hls.attachMedia(vdEl);
        hlsInstance = hls;
      } catch {
        showVdErr(t("prev_hls_start_err"));
      }
    } else if (vdEl.canPlayType("application/vnd.apple.mpegurl")) {
      vdEl.src = item.url;
    } else {
      showVdErr(t("prev_hls_unsupported"));
    }
  } else {
    vdEl.src = item.url;
    vdEl.addEventListener(
      "error",
      () => showVdErr(t("prev_video_load_err")),
      { once: true }
    );
  }
  videoDialog.showModal();
  vdEl.play().catch(() => {});
}

vdClose.addEventListener("click", () => videoDialog.close());
// PANTALLA COMPLETA REAL: el side panel no puede ir a fullscreen (superficie
// del navegador) — el botón nativo del reproductor muere en silencio. Vía
// experta: intentar fullscreen del elemento y, si la superficie lo bloquea,
// abrir una VENTANA FLOTANTE con reproductor propio (fullscreen nativo OK).
function openVideoPopout(item) {
  const url =
    chrome.runtime.getURL("panel/player.html") +
    "?src=" +
    encodeURIComponent(item.url) +
    "&name=" +
    encodeURIComponent(itemName(item));
  chrome.windows.create({ url, type: "popup", width: 980, height: 620 }).catch(() => {
    statusText.textContent = t("prev_popout_err");
  });
}
vdPopout.addEventListener("click", async () => {
  if (!vdItem) return;
  try {
    await vdEl.requestFullscreen();
    return; // la superficie lo permite: fullscreen real del elemento
  } catch {
    /* side panel: vía popout */
  }
  openVideoPopout(vdItem);
});
vdPrev.addEventListener("click", () => vdNav(-1));
vdNext.addEventListener("click", () => vdNav(1));
// Teclado del reproductor: ← → navegan entre vídeos visibles, Esc cierra.
videoDialog.addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") {
    vdNav(-1);
    e.preventDefault();
  } else if (e.key === "ArrowRight") {
    vdNav(1);
    e.preventDefault();
  }
});
videoDialog.addEventListener("cancel", () => videoDialog.close());
videoDialog.addEventListener("close", () => {
  if (hlsInstance) {
    hlsInstance.destroy();
    hlsInstance = null;
  }
  if (dashInstance) {
    dashInstance.destroy();
    dashInstance = null;
  }
  vdEl.pause();
  vdEl.removeAttribute("src");
});
vdDownload.addEventListener("click", () => {
  if (vdItem) downloadOne(vdItem);
});
vdOpen.addEventListener("click", () => {
  if (vdItem) chrome.tabs.create({ url: vdItem.url }).catch(() => {});
});

// --- Reproductor de audio ---
let adItem = null;

function showAdErr(text) {
  adErr.hidden = false;
  adErr.textContent = text;
}

function openAudioPlayer(item) {
  adItem = item;
  adTitle.textContent = itemName(item);
  adMeta.textContent = `${item.url} · ${metaString(item)}`;
  adErr.hidden = true;
  adEl.pause();
  adEl.removeAttribute("src");
  adEl.load();
  if (item.url.startsWith("blob:")) {
    showAdErr(t("prev_blob_audio_info"));
  } else {
    adEl.src = item.url;
    adEl.addEventListener(
      "error",
      () => showAdErr(t("prev_audio_load_err")),
      { once: true }
    );
  }
  audioDialog.showModal();
  adEl.play().catch(() => {});
}

adClose.addEventListener("click", () => audioDialog.close());
audioDialog.addEventListener("cancel", () => audioDialog.close());
audioDialog.addEventListener("close", () => {
  adEl.pause();
  adEl.removeAttribute("src");
});
adDownload.addEventListener("click", () => {
  if (adItem) downloadOne(adItem);
});
adOpen.addEventListener("click", () => {
  if (adItem) chrome.tabs.create({ url: adItem.url }).catch(() => {});
});

// --- Preview de PDF (embebido en el panel) ---
let pdfItem = null;
const pdfDialog = document.getElementById("pdfDialog");
const pdfTitle = document.getElementById("pdfTitle");
const pdfFrame = document.getElementById("pdfFrame");
const pdfErr = document.getElementById("pdfErr");
const pdfDownload = document.getElementById("pdfDownload");
const pdfOpen = document.getElementById("pdfOpen");
const pdfClose = document.getElementById("pdfClose");

function openPdfPreview(item) {
  pdfItem = item;
  pdfTitle.textContent = itemName(item);
  pdfErr.hidden = true;
  pdfFrame.src = item.url; // Chrome renderiza PDF nativamente en iframes
  pdfDialog.showModal();
}

pdfClose.addEventListener("click", () => pdfDialog.close());
pdfDialog.addEventListener("cancel", () => pdfDialog.close());
pdfDialog.addEventListener("close", () => {
  pdfFrame.src = "";
});
pdfDownload.addEventListener("click", () => {
  if (pdfItem) downloadOne(pdfItem);
});
pdfOpen.addEventListener("click", () => {
  if (pdfItem) chrome.tabs.create({ url: pdfItem.url }).catch(() => {});
});

// --- Popover de filtros / vista ---
function closePopover() {
  filterPop.hidden = true;
  btnFilter.classList.remove("active");
  btnFilter.setAttribute("aria-expanded", "false");
}

btnFilter.addEventListener("click", (e) => {
  e.stopPropagation();
  const open = filterPop.hidden;
  filterPop.hidden = !open;
  btnFilter.classList.toggle("active", open);
  btnFilter.setAttribute("aria-expanded", String(open));
});

document.addEventListener("click", (e) => {
  if (filterPop.hidden) return;
  if (!filterPop.contains(e.target) && e.target !== btnFilter && !btnFilter.contains(e.target)) {
    closePopover();
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !filterPop.hidden) {
    closePopover();
    e.stopPropagation();
  }
});

function clearFilters() {
  search.value = "";
  fMinSize.value = "0";
  fExt.value = "";
  fDomain.value = "";
  fMinW.value = "0";
  fMinH.value = "0";
  fMaxSize.value = "0";
  fOrient.value = "";
  fMaxW.value = "0";
  fMaxH.value = "0";
  fDurMin.value = "0";
  fDurMax.value = "0";
  fSource.value = "";
  chkColor.checked = false;
  viewPrefs.colorEnabled = false;
  if (colorStatus) colorStatus.hidden = true;
  viewPrefs.hideSmall = false;
  chkHideSmall.checked = false;
  saveViewPrefs();
  render();
}

btnClearFilters.addEventListener("click", clearFilters);
btnEmptyReset.addEventListener("click", clearFilters);

// --- Vistas / ordenación / tamaño / filtros (persistidos) ---
async function saveViewPrefs() {
  viewPrefs.tab = state.tab;
  viewPrefs.fMinSize = fMinSize.value;
  viewPrefs.fExt = fExt.value;
  viewPrefs.fDomain = fDomain.value;
  viewPrefs.fMinW = fMinW.value;
  viewPrefs.fMinH = fMinH.value;
  viewPrefs.fMaxSize = fMaxSize.value;
  viewPrefs.fOrient = fOrient.value;
  viewPrefs.fMaxW = fMaxW.value;
  viewPrefs.fMaxH = fMaxH.value;
  viewPrefs.fDurMin = fDurMin.value;
  viewPrefs.fDurMax = fDurMax.value;
  viewPrefs.fSource = fSource.value;
  viewPrefs.colorEnabled = chkColor.checked;
  viewPrefs.colorHex = fColor.value;
  viewPrefs.colorTol = Number(fColorTol.value) || 30;
  viewPrefs.namePattern = fNamePattern.value;
  viewPrefs.lang = fLang.value;
  try {
    await chrome.storage.local.set({ viewPrefs });
  } catch {
    /* almacenamiento no disponible */
  }
}

async function loadViewPrefs() {
  let data = {};
  try {
    data = await chrome.storage.local.get(["viewPrefs"]);
  } catch {
    data = {};
  }
  Object.assign(viewPrefs, data.viewPrefs || {});
  // Migración: las vistas grid/list de versiones anteriores desaparecen.
  if (!TABS_VIEWS.includes(viewPrefs.view)) viewPrefs.view = "full";
  if (!viewPrefs.sort || viewPrefs.sort === "detect" || viewPrefs.sort === "size") viewPrefs.sort = "smart";
  layoutSel.value = viewPrefs.view;
  sortBy.value = viewPrefs.sort;
  thumbSize.value = viewPrefs.thumb;
  thumbVal.textContent = viewPrefs.thumb;
  dlMode.value = viewPrefs.hoverDl === "hold" ? "hold" : "click";
  chkHideSmall.checked = !!viewPrefs.hideSmall;
  chkDupes.checked = viewPrefs.dupes !== false;
  fMinSize.value = viewPrefs.fMinSize || "0";
  fDomain.value = viewPrefs.fDomain || "";
  fMinW.value = viewPrefs.fMinW || "0";
  fMinH.value = viewPrefs.fMinH || "0";
  fMaxSize.value = viewPrefs.fMaxSize || "0";
  fOrient.value = viewPrefs.fOrient || "";
  fMaxW.value = viewPrefs.fMaxW || "0";
  fMaxH.value = viewPrefs.fMaxH || "0";
  fDurMin.value = viewPrefs.fDurMin || "0";
  fDurMax.value = viewPrefs.fDurMax || "0";
  fSource.value = viewPrefs.fSource || "";
  chkColor.checked = !!viewPrefs.colorEnabled;
  fColor.value = viewPrefs.colorHex || "#ff0000";
  fColorTol.value = String(viewPrefs.colorTol ?? 30);
  colorTolVal.textContent = `${fColorTol.value}%`;
  fNamePattern.value = viewPrefs.namePattern || "";
  fLang.value = viewPrefs.lang || "auto";
  applyLang(viewPrefs.lang);
  if (TABS.includes(viewPrefs.tab)) state.tab = viewPrefs.tab;
  document.querySelectorAll(".tab").forEach((b) => {
    const on = b.dataset.tab === state.tab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  });
}

const TABS_VIEWS = ["full", "masonry"];

fLang.addEventListener("change", () => {
  viewPrefs.lang = fLang.value;
  saveViewPrefs();
  applyLang(viewPrefs.lang);
  render();
});

layoutSel.addEventListener("change", () => {
  viewPrefs.view = layoutSel.value;
  saveViewPrefs();
  render();
});

sortBy.addEventListener("change", () => {
  viewPrefs.sort = sortBy.value;
  saveViewPrefs();
  render();
});

thumbSize.addEventListener("input", () => {
  viewPrefs.thumb = Number(thumbSize.value);
  thumbVal.textContent = viewPrefs.thumb;
  clearTimeout(thumbSize._t);
  thumbSize._t = setTimeout(() => {
    saveViewPrefs();
    render();
  }, 60);
});

dlMode.addEventListener("change", () => {
  viewPrefs.hoverDl = dlMode.value === "hold" ? "hold" : "click";
  saveViewPrefs();
  render();
});

chkHideSmall.addEventListener("change", () => {
  viewPrefs.hideSmall = chkHideSmall.checked;
  saveViewPrefs();
  render();
});

chkDupes.addEventListener("change", () => {
  viewPrefs.dupes = chkDupes.checked;
  saveViewPrefs();
  render();
});

// Overlay en la página real: persiste en storage.local (lo escucha content.js).
chkOverlay.addEventListener("change", () => {
  try {
    chrome.storage.local.set({ overlayEnabled: chkOverlay.checked });
  } catch {
    /* storage no disponible */
  }
});

// Filtros del overlay (tamaño mínimo e ignorar SVG), configurables aquí.
const chkOverlayIgnoreSvg = document.getElementById("chkOverlayIgnoreSvg");
const overlayMinSizeInput = document.getElementById("overlayMinSize");
if (chkOverlayIgnoreSvg) {
  chkOverlayIgnoreSvg.addEventListener("change", () => {
    try {
      chrome.storage.local.set({ overlayIgnoreSvg: chkOverlayIgnoreSvg.checked });
    } catch {
      /* storage no disponible */
    }
  });
}
if (overlayMinSizeInput) {
  overlayMinSizeInput.addEventListener("change", () => {
    try {
      const v = Math.max(0, Number(overlayMinSizeInput.value) || 0);
      overlayMinSizeInput.value = String(v);
      chrome.storage.local.set({ overlayMinSize: v });
    } catch {
      /* storage no disponible */
    }
  });
}

// --- Historial de descargas + export ---
async function recordHistory(item, displayName) {
  try {
    const data = await chrome.storage.local.get(["history"]);
    const hist = data.history || [];
    const tab = await chrome.tabs.get(state.tabId).catch(() => null);
    hist.unshift({
      ts: Date.now(),
      url: item.url,
      name: displayName || itemName(item),
      sizeKB: item.sizeKB,
      page: tab ? tab.url : "",
      title: tab ? tab.title : "",
    });
    if (hist.length > 300) hist.length = 300;
    await chrome.storage.local.set({ history: hist });
  } catch {
    /* sin historial */
  }
}

async function renderHistory() {
  const q = historySearch.value.trim().toLowerCase();
  let data = {};
  try {
    data = await chrome.storage.local.get(["history"]);
  } catch {
    data = {};
  }
  const hist = (data.history || []).filter(
    (h) =>
      !q ||
      h.name.toLowerCase().includes(q) ||
      h.url.toLowerCase().includes(q) ||
      (h.page || "").toLowerCase().includes(q)
  );
  historyList.textContent = "";
  for (const h of hist) {
    const row = document.createElement("div");
    row.className = "hist-row";
    const info = document.createElement("div");
    info.className = "hist-info";
    const name = document.createElement("div");
    name.className = "hist-name";
    name.textContent = h.name;
    name.title = h.url;
    const page = document.createElement("div");
    page.className = "hist-page";
    page.textContent = `${new Date(h.ts).toLocaleTimeString()} · ${h.page || "?"}`;
    info.append(name, page);
    const re = document.createElement("button");
    re.className = "chip-btn";
    re.textContent = "Re-descargar";
    re.addEventListener("click", () => {
      dlStart({ url: h.url, filename: h.name }).catch(() => {});
      statusText.textContent = `Re-descargando ${h.name}…`;
    });
    row.append(info, re);
    historyList.appendChild(row);
  }
}

btnHistory.addEventListener("click", () => {
  historyDialog.showModal();
  renderHistory();
});

historySearch.addEventListener("input", () => {
  clearTimeout(historySearch._t);
  historySearch._t = setTimeout(renderHistory, 150);
});

btnHistoryExport.addEventListener("click", async () => {
  let data = {};
  try {
    data = await chrome.storage.local.get(["history"]);
  } catch {
    data = {};
  }
  const blob = new Blob([JSON.stringify(data.history || [], null, 2)], { type: "application/json" });
  await dlAnchorDownload(blob, "operant-history.json").catch(() => {});
});

btnExport.addEventListener("click", async () => {
  const items = sortedItems();
  const txt = items.map((it) => it.url).join("\n");
  const blob = new Blob([txt], { type: "text/plain" });
  await dlAnchorDownload(blob, `operant-urls-${Date.now()}.txt`).catch(() => {});
  statusText.textContent = `${items.length} URLs exportadas.`;
});

// --- Descargas ---
// Observa el estado final REAL de una descarga del gestor de Chrome (igual que
// el SW): { ok, bytes } al completarse o { ok: false, error } al interrumpirse.
// Es la pieza que impide afirmar "descargado" cuando el servidor devolvió 403.
function monitorDownload(id) {
  return new Promise((resolve) => {
    let settled = false;
    // Watchdog de estancamiento (espejo del SW): sin progreso en 10 min la
    // descarga se declara fallida en vez de colgar el job para siempre.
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
        finish({ ok: true, bytes: (d && d.fileSize) || 0, filename: (d && d.filename) || null });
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
      if (!d) return finish({ ok: false, error: t("err_download_not_started") });
      if (typeof d.bytesReceived === "number") lastBytes = d.bytesReceived;
      if (d.state === "complete") finish({ ok: true, bytes: d.fileSize || 0, filename: d.filename || null });
      else if (d.state === "interrupted") finish({ ok: false, error: `descarga interrumpida (${d.error || "desconocido"})` });
    })();
  });
}

// Jerarquía de descarga de vídeo (PARTE B del rediseño):
//   1. URL directa (dom / network con .mp4/.webm/.mov…) -> cola por chunks, sin yt-dlp.
//   2. Manifiesto HLS/DASH (.m3u8/.mpd) -> intentar parseo propio para ofrecer
//      calidades sin yt-dlp; si el parseo no da una URL descargable, caer a yt-dlp.
//   3. Embed de plataforma (YouTube/Vimeo…) -> yt-dlp como único camino viable.
// El permiso `cookies` es OPCIONAL y se pide bajo gesto de usuario (Chrome
// solo muestra el diálogo la primera vez; después se resuelve al instante).
//
// Por qué hace falta: el service worker no puede leer cookies HttpOnly sin ese
// permiso, así que sus fetch contra contenido autenticado fallan con 403 aunque
// la página los esté mostrando. `chrome.downloads.download` sí lleva las
// cookies del perfil (va por la pila de red del navegador), pero el problema
// típico es el Referer, y de eso se ocupa DNR. Este permiso cierra el hueco
// restante SIN declararlo como permiso obligatorio: se pide al descargar, que
// es cuando el usuario tiene contexto para entenderlo, y se puede revocar.
let cookiesPermAsked = false;
function ensureCookiesPermission() {
  if (cookiesPermAsked) return;
  cookiesPermAsked = true;
  try {
    if (!chrome.permissions || !chrome.permissions.request) return;
    chrome.permissions.request({ permissions: ["cookies"] }, (granted) => {
      // Si se perdió el gesto, el SW responderá con lastError al comprobarlo:
      // se ignora y la descarga sigue su curso sin cookies.
      if (!granted || chrome.runtime.lastError) return;
      chrome.runtime.sendMessage({ type: "auth-permission-changed" }).catch(() => {});
    });
  } catch {
    /* el panel puede no tener el API de permisos: no es fatal */
  }
}

async function downloadOne(item, indicator = null) {
  const dlName = downloadName(item, visibleIndexOf(item));
  // Primera sentencia a propósito: `permissions.request` exige un gesto de
  // usuario vivo, y cualquier `await` anterior lo consumiría.
  ensureCookiesPermission();

  // 1. IMÁGENES Y ARCHIVOS DIRECTOS:
  // Nunca deben invocar yt-dlp, ffmpeg, DASH, HLS ni selectores de calidad de vídeo.
  if (item.type === "image" || item.type === "file") {
      statusText.textContent = t("st_downloading", { name: dlName });
    try {
      if (/^blob:|^data:/.test(item.url)) {
        const blob = await fetch(item.url).then((r) => r.blob());
        await dlAnchorDownload(blob, dlName);
        statusText.textContent = t("st_completed", { name: dlName });
        recordHistory(item, dlName);
        if (indicator) indicator.success();
        return;
      }

      await chrome.downloads.download({ url: item.url, filename: dlName, conflictAction: "uniquify" }).then(async (id) => {
        // HONESTIDAD: el id solo significa "descarga iniciada". Se espera el
        // estado final real antes de afirmar nada; si se interrumpe (403,
        // anti-hotlink, red), se lanza y se activa la cadena de fallback.
        const r = await monitorDownload(id);
        if (!r.ok) throw new Error(r.error);
        statusText.textContent = t("st_completed_size", { name: dlName, size: formatBytes(r.bytes) });
      });
      recordHistory(item, dlName);
      if (indicator) indicator.success();
      return;
    } catch {
      // Fallback si la URL directa es bloqueada por CORS o anti-hotlink en el navegador:
      try {
        await downloadInPageFallback(item);
        if (indicator) indicator.success();
        return;
      } catch {
        if (item.thumb && item.thumb !== item.url) {
          try {
            await chrome.downloads.download({ url: item.thumb, filename: `thumb_${dlName}`, conflictAction: "uniquify" });
            statusText.textContent = t("st_thumb_fallback_done", { name: dlName });
            recordHistory(item, dlName);
            if (indicator) indicator.success();
            return;
          } catch {}
        }
        statusText.textContent = t("st_failed", { name: dlName });
        if (indicator) indicator.error();
        return;
      }
    }
  }

  const method = item.method || (item.embed ? "embed" : item.source === "network" ? "network" : "dom");

  // Vídeo blob: (MSE — X/Instagram): el blob vive en la página y ni el panel
  // ni yt-dlp pueden leerlo. La cadena verificada del SW resuelve la URL de
  // red real capturada por webRequest (mismo camino que el overlay).
  if (item.type === "video" && item.url.startsWith("blob:")) {
    statusText.textContent = t("st_resolving_stream", { name: dlName });
    const r = await chrome.runtime
      .sendMessage({ type: "overlay-download", url: "", filename: dlName, kind: "video", blobOnly: true })
      .catch((e) => ({ ok: false, error: String(e?.message || e) }));
    if (r?.ok) {
      statusText.textContent = r.note || `Descargado: ${dlName}`;
      recordHistory(item, dlName);
    } else {
      statusText.textContent = `No se pudo descargar: ${r?.error || t("st_stream_not_captured")}`;
    }
    return;
  }

  // Embeds y vídeos de plataforma -> yt-dlp.
  if (method === "embed") {
    if (toolInfo("yt-dlp").status === "installed") {
      downloadWithYtdl(item);
    } else {
      statusText.textContent = t("st_embedded_install_ytdlp");
    }
    return;
  }

  // Clasificar la URL con la ÚNICA fuente de verdad (media-core.js) — la misma
  // cadena (extensión → HEAD → magic bytes → manifiesto → yt-dlp) que el SW.
  const c = await OperantMedia.classifyDownload(item.url, item.type || "video");

  // DASH con vídeo y audio SEPARADOS (Reddit/Instagram/…): el manifiesto trae
  // dos listas. Se ofrece el selector de calidades con vídeo, y al elegir se
  // remuxea con el audio de mayor bitrate vía el host (dash-merge).
  if (c.strategy === "manifest" && c.manifest?.hasSeparateAudio) {
    const vids = c.manifest.segments?.video || [];
    if (vids.length) {
      const parsed = {
        type: "dash",
        qualities: vids.map((s) => ({ id: s.id, label: s.label, url: s.url })),
        audio: c.manifest.segments?.audio || [],
        native: toolInfo("ffmpeg").status === "installed",
      };
      openManifestQuality(item, parsed);
      return;
    }
  }
  // Media playlist HLS (una sola calidad): ruta rápida 100% en navegador —
  // parseo + fetch paralelo + AES-128 (WebCrypto) + concat fMP4/TS. No hace
  // falta el host nativo (ffmpeg no aporta nada en una única calidad: el
  // fMP4 concatenado ya es un MP4 válido).
  if (c.strategy === "manifest" && c.manifest?.type === "hls") {
    // La URL capturada suele ser la VARIANTE de un master con audio separado
    // (X/Twitter): resolver el master para muxear vídeo+audio. Sin master o
    // sin companion, se entrega la variante tal cual con nota honesta.
    const candidates = state.items
      .filter((i) => i.type === "video" && /\.m3u8/i.test(i.url) && i.url !== item.url)
      .map((i) => i.url);
    const found = await OperantMedia.findHlsMaster(item.url, candidates);
    if (found?.variant?.audioUrl) {
      // El companion se decide por la RESPUESTA REAL del SW (la caché de
      // herramientas puede no estar inicializada en el momento del clic).
      statusText.textContent = t("st_hls_mux_downloading");
      const res = await chrome.runtime.sendMessage({
        type: "ffmpeg-op",
        url: found.variant.url,
        op: "hls-dash",
        options: { audioUrl: found.variant.audioUrl, filename: dlName },
      });
      if (!res?.ok) statusText.textContent = res?.error || t("err_manifest_process");
      return;
    }
    await runHlsFast(item, item.url);
    return;
  }
  if (c.strategy === "manifest" && c.manifest?.type === "hls-master" && c.manifest.segments.length > 0) {
    // Master playlist: selector de variantes. Con host → ffmpeg (remux);
    // sin host → la misma ruta rápida con la variante elegida.
    const parsed = {
      type: "hls-master",
      qualities: c.manifest.segments.map((s) => ({ id: s.id, label: s.label, url: s.url })),
      native: toolInfo("ffmpeg").status === "installed",
    };
    openManifestQuality(item, parsed);
    return;
  }
  if (c.strategy === "manifest" && c.manifest?.type === "dash" && !c.manifest.hasSeparateAudio) {
    // DASH de una sola pista: ensamblado en navegador (init + segmentos en
    // orden, streaming a OPFS). El de audio separado va arriba (host).
    await runDashFast(item, item.url);
    return;
  }
  if (c.strategy === "manifest") {
    // Manifiesto no parseable (mpd raro u otro): remux con ffmpeg del host.
    const res = await chrome.runtime.sendMessage({ type: "ffmpeg-op", url: item.url, op: "hls-dash", options: { filename: dlName } });
    if (!res?.ok) statusText.textContent = res?.error || t("err_manifest_process");
    return;
  }
  if (c.strategy === "ytdl") {
    if (toolInfo("yt-dlp").status === "installed") {
      statusText.textContent = `Usando yt-dlp (${dlName})…`;
      downloadWithYtdl(item);
    } else {
      statusText.textContent = t("st_url_not_downloadable");
    }
    return;
  }

  // strategy "direct" (o "unknown" que cae aquí): cola por chunks.
  // Defensa ANTI-INIT: un "vídeo" de <50KB suele ser un init segment de fMP4
  // (metadata sin mdat). No encolar un archivo roto.
  if (item.method === "init" || (item.sizeKB !== null && item.sizeKB !== undefined && item.sizeKB > 0 && item.sizeKB < 50)) {
    statusText.textContent = t("st_init_segment_explained");
    return;
  }
  statusText.textContent = t("st_downloading_queue", { name: dlName });
  const pageUrl = state.pageUrl || "";
  // Anti-hotlink: si hay una página real de origen, crear la regla DNR efímera
  // que inyecta su Referer a las peticiones de la extensión (verificado: la
  // regla aplica también al fetch del panel — la cola por chunks descarga así
  // archivos grandes con protección de cabecera Referer). Se limpia
  // al terminar el job.
  let ruleId = null;
  if (/^https?:/.test(item.url) && pageUrl) {
    try {
      const r = await chrome.runtime.sendMessage({ type: "set-dnr-referer", url: item.url, pageUrl });
      if (r?.ok) ruleId = r.ruleId;
    } catch { ruleId = null; }
  }
  const ok = await dlStart({ url: item.url, filename: dlName, dnrUrl: ruleId ? item.url : null, indicator });
  if (ok) {
    statusText.textContent = t("st_queued", { name: dlName });
    // El historial se registra al COMPLETAR el job (dlFinish), no al encolar:
    // antes una descarga fallida quedaba en el historial como si hubiera ido.
  } else {
    try {
      if (/^blob:|^data:/.test(item.url)) {
        const blob = await fetch(item.url).then((r) => r.blob());
        await dlAnchorDownload(blob, dlName);
      } else {
        await chrome.downloads.download({ url: item.url, filename: dlName, conflictAction: "uniquify" });
      }
      statusText.textContent = "Descarga iniciada.";
    } catch {
      // La descarga directa falló (CORS, anti-hotlink, URL expirada…):
      // reintentar capturando el recurso DESDE la página (con cookies y
      // Referer de sesión) antes de rendirse.
      await downloadInPageFallback(item);
    }
  }
}

// Fallback anti-hotlink en 2 niveles:
//   Nivel A — el SW hace el fetch (sin CORS con <all_urls>) con el Referer de
//     la página inyectado por declarativeNetRequest. Resuelve servidores que NO mandan
//     Access-Control-Allow-Origin donde el content script muere
//     por CORS. El blob vuelve al panel vía download-blob -> chrome.downloads.
//   Nivel B — captura DESDE la página (cookies + Referer reales): para CDNs que
//     SÍ mandan ACAO y exigen la sesión de la página.
async function downloadInPageFallback(item) {
  try {
    const res = await withTimeout(
      chrome.runtime.sendMessage({
        type: "sw-fetch-blob",
        url: item.url,
        tabId: state.tabId,
        pageUrl: state.pageUrl || "",
        filename: downloadName(item, visibleIndexOf(item)),
      }),
      120000
    );
    if (res?.ok) {
      statusText.textContent = t("st_sw_fallback_done");
      recordHistory(item);
      return;
    }
    if (!/^http/.test(item.url)) {
      statusText.textContent = res?.error ? t("st_failed_error", { error: res.error }) : t("st_failed_plain");
      return;
    }
    // Nivel B: el SW no pudo (cookies HttpOnly / DNR no aplica) — capturar desde la página.
    statusText.textContent = t("st_direct_failed_capturing", { name: itemName(item) });
    const res2 = await withTimeout(
      chrome.runtime.sendMessage({
        type: "capture-in-page",
        url: item.url,
        tabId: state.tabId,
        filename: downloadName(item, visibleIndexOf(item)),
      }),
      120000
    );
    if (res2?.ok) {
      statusText.textContent = t("st_page_session_done");
      recordHistory(item);
    } else {
      statusText.textContent = res2?.error ? t("st_failed_error", { error: res2.error }) : t("st_page_download_failed");
    }
  } catch (e) {
    statusText.textContent = t("st_capture_failed", { error: String(e.message || e) });
  }
}

// --- Ruta rápida HLS (100% en navegador, sin host nativo) ---
// Ejecuta shared/hls-fast.js sobre la cola dlJobs existente: progreso por
// segmentos, anti-hotlink con reglas DNR POR HOST (una por dominio de CDN, no
// por segmento: cientos de reglas reventarían el límite), entrega como .mp4
// (fMP4) o .ts (MPEG-TS) vía el createObjectURL del panel.
// Pausable vía AbortController (downloadHls ya lo soporta); reanudar = reinicio.
// Devuelve una PROMESA {ok} | {ok:false,error} que se resuelve al terminar el
// job — permite al flujo de calidades encadenar fallbacks (navegador→host).
function runDashFast(item, manifestUrl) {
  return new Promise((resolve) => {
    const job = {
      id: dlNextId++,
      url: manifestUrl,
      pageUrl: state.pageUrl || "", // capturada AL CREAR: si el usuario cambia de pestaña en cola, el runner no debe tomar el referer de otra pagina
      name: downloadName(item, visibleIndexOf(item)).replace(/\.(m3u8|mpd)$/i, ""),
      status: "queued",
      received: 0,
      total: 0,
      error: null,
      dnrUrl: null,
      indicator: null,
      kind: "dash",
      ac: new AbortController(),
      paused: false,
      failed: false,
      chunks: null,
      count: 0,
      nextChunk: 0,
      item,
      hostsTouched: new Set(),
      _resolve: resolve,
    };
    dlJobs.set(job.id, job);
    dlBroadcast();
    dlPump();
  });
}

async function dlRunDashJob(job) {
  const pageUrl = job.pageUrl || state.pageUrl || "";
  const hostsTouched = job.hostsTouched || new Set();
  job.hostsTouched = hostsTouched;
  const dashSink = await dlMakeStreamingSink(job, "operant-dash");
  job._sinkTmp = dashSink ? { dir: "operant-dash", name: dashSink.tmpName } : null;
  if (job._sinkTmp) dlBroadcast(); // persistir la referencia cuanto antes
  try {
    const result = await OperantDash.downloadDash({
      url: job.url,
      signal: job.ac.signal,
      streamSink: dashSink?.sink || null,
      beforeFetch: async (segUrl) => {
        try {
          const host = new URL(segUrl).hostname;
          if (pageUrl && /^https?:/.test(segUrl) && !hostsTouched.has(host)) {
            hostsTouched.add(host);
            const r = await chrome.runtime.sendMessage({ type: "set-dnr-referer-host", host, pageUrl });
            if (!r?.ok) hostsTouched.delete(host);
          }
        } catch {
          /* sin regla por host: el fetch con <all_urls> suele bastar */
        }
      },
      onProgress: (done, total, bytes) => {
        job.received = bytes;
        job.total = total;
        dlBroadcast();
      },
    });
    job.status = "assembling";
    dlBroadcast();
    const name = /\.mpd$/i.test(job.name)
      ? job.name.replace(/\.mpd$/i, ".mp4")
      : /\.\w+$/.test(job.name)
        ? job.name.replace(/\.\w+$/, ".mp4")
        : job.name + ".mp4";
    let deliverBlob = result.blob;
    if (result.streamed && dashSink) deliverBlob = await dashSink.finishFile();
    await dlDeliver(deliverBlob, { ...job, name });
    job._sinkTmp = null;
    await dashSink?.cleanup();
    job.status = "done";
    dlReportIndicator(job, "done");
    dlBroadcast();
    const mb = (result.bytes / 1048576).toFixed(1);
    statusText.textContent = `Descargado DASH: ${result.segments} segmentos, ${mb} MB.`;
    if (job.item) recordHistory(job.item, job.finalName || name);
    else recordJobHistory({ ...job, name });
    job._resolve?.({ ok: true });
    job._resolve = null;
  } catch (e) {
    // El temporal se conserva (error o pausa): "Guardar parcial" puede
    // entregar lo ya bajado; Quitar/Reanudar lo limpia (ver handlers).
    if (job.paused) {
      job.status = "paused";
      dlBroadcast();
      job._resolve?.({ ok: false, error: t("job_paused") });
      job._resolve = null;
      return;
    }
    job.status = "error";
    job.error = String(e?.message || e);
    dlReportIndicator(job, "error");
    statusText.textContent = t("st_dash_fast_failed", { error: job.error });
    job._resolve?.({ ok: false, error: job.error });
    job._resolve = null;
  }
  dlBroadcast();
  for (const host of hostsTouched) {
    chrome.runtime.sendMessage({ type: "clear-dnr-referer-host", host }).catch(() => {});
  }
  job.hostsTouched = new Set();
  setTimeout(() => {
    const cur = dlJobs.get(job.id);
    // Solo retirar si sigue terminal y sin temporal recuperable: reanudar
    // reutiliza el id en curso, y un parcial retenido debe sobrevivir en el
    // registro el tiempo que haga falta para poder guardarlo.
    if (cur && (cur.status === "done" || cur.status === "error") && !cur._sinkTmp && !cur._restoredSink) {
      dlJobs.delete(job.id);
      dlBroadcast();
    }
  }, 60000);
}

function runHlsFast(item, playlistUrl) {
  return new Promise((resolve) => {
    const job = {
      id: dlNextId++,
      url: playlistUrl,
      pageUrl: state.pageUrl || "", // capturada AL CREAR (ver runDashFast)
      name: downloadName(item, visibleIndexOf(item)).replace(/\.(m3u8|mpd)$/i, ""),
      status: "queued",
      received: 0,
      total: 0,
      error: null,
      dnrUrl: null,
      indicator: null,
      kind: "hls",
      ac: new AbortController(),
      paused: false,
      failed: false,
      chunks: null,
      count: 0,
      nextChunk: 0,
      item,
      hostsTouched: new Set(),
      _resolve: resolve,
    };
    dlJobs.set(job.id, job);
    dlBroadcast();
    dlPump();
  });
}

// Sink OPFS compartido (HLS/DASH): fichero temporal donde el motor escribe
// los segmentos en orden según llegan. finishFile() cierra y devuelve el
// File para entregar; cleanup() aborta y borra el temporal (éxito o error).
async function dlMakeStreamingSink(job, dirName) {
  let handle = null;
  let tmpName = null;
  let dir = null;
  try {
    if (!navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    dir = await root.getDirectoryHandle(dirName, { create: true });
    tmpName = `job-${job.id}-${Date.now()}.tmp`;
    handle = await dir.getFileHandle(tmpName, { create: true });
  } catch {
    return null;
  }
  // Escritura DURADERA por segmento: un writable abierto sin close() no
  // commitea (Chrome bufferea; si el panel muere, lo escrito se pierde y el
  // temporal queda a 0 — medido). Reabrir por chunk con keepExistingData +
  // seek(offset) + write + close deja cada segmento en disco al instante,
  // recuperable aunque el panel se cierre a mitad de grabacion. El motor
  // escribe en orden (flushChain), nunca en paralelo sobre el sink.
  let offset = 0;
  let chain = Promise.resolve();
  return {
    tmpName,
    dirName,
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
      if (dir && tmpName) {
        try { await dir.removeEntry(tmpName); } catch {}
      }
    },
  };
}

async function dlRunHlsJob(job) {
  const pageUrl = job.pageUrl || state.pageUrl || "";
  const hostsTouched = job.hostsTouched;
  // ¿El MP4 fMP4 concatenado lleva pista de audio? (scan de cajas en los
  // primeros 3MB: el init con moov/trak va al principio). Solo para AVISAR
  // honestamente — el archivo se entrega igual.
  const blobHasAudioTrack = async (blob) => {
    try {
      const ab = await blob.slice(0, 3 * 1024 * 1024).arrayBuffer();
      return new TextDecoder("latin1").decode(new Uint8Array(ab)).includes("soun");
    } catch {
      return true; // no determinar: no avisar en falso
    }
  };
  // Destino OPFS en streaming: el motor escribe los segmentos en orden a un
  // fichero temporal según llegan (RAM acotada por la ventana de
  // concurrencia, no por el tamaño). Sin OPFS, Blob en memoria como siempre.
  if (job._sinkTmp) {
    await dlRemoveOpfsTmp(job._sinkTmp);
    job._sinkTmp = null;
  }
  const hlsSink = await dlMakeStreamingSink(job, "operant-hls");
  const streamSink = hlsSink?.sink || null;
  // Referencia al temporal OPFS: si el panel muere grabando (live), el
  // registro permite recuperar y entregar lo ya capturado al reabrir.
  job._sinkTmp = hlsSink ? { dir: "operant-hls", name: hlsSink.tmpName } : null;
  if (job._sinkTmp) dlBroadcast(); // persistir la referencia cuanto antes
  const cleanupHlsTmp = async () => { if (hlsSink) await hlsSink.cleanup(); };
  try {
    const result = await HLSFast.downloadHls({
      url: job.url,
      concurrency: 6,
      signal: job.ac.signal,
      streamSink,
      requireAudio: true, // variante muda (audio separado) → error honesto
      beforeFetch: async (segUrl) => {
        try {
          const host = new URL(segUrl).hostname;
          if (pageUrl && /^https?:/.test(segUrl) && !hostsTouched.has(host)) {
            hostsTouched.add(host);
            const r = await chrome.runtime.sendMessage({ type: "set-dnr-referer-host", host, pageUrl });
            if (!r?.ok) hostsTouched.delete(host); // sin regla: no limpiar lo ajeno
          }
        } catch {
          /* URL relativa rara: la regla global de la página ya cubre lo típico */
        }
      },
      onProgress: (a, b) => {
        // VOD: (done, total). Live: objeto {bytes, segments, durationSec, ...}.
        if (a && typeof a === "object" && a.live) {
          job.live = true;
          job.startedAt = job.startedAt || Date.now();
          job.received = a.bytes;
          job.total = 0;
          job.segmentsLive = a.segments;
          job.durationLive = a.durationSec;
        } else {
          job.received = a;
          job.total = b;
        }
        dlBroadcast();
      },
    });
    job.status = "assembling";
    dlBroadcast();
    const ext = result.kind === "ts" ? ".ts" : ".mp4";
    const name = /\.\w+$/.test(job.name) ? job.name.replace(/\.\w+$/, ext) : job.name + ext;
    let deliverBlob = result.blob;
    if (result.streamed && hlsSink) deliverBlob = await hlsSink.finishFile();
    await dlDeliver(deliverBlob, { ...job, name });
    job._sinkTmp = null;
    await cleanupHlsTmp();
    job.status = "done";
    dlReportIndicator(job, "done");
    dlBroadcast();
    const mb = (result.bytes / 1048576).toFixed(1);
    const withAudio = result.blob ? await blobHasAudioTrack(result.blob) : result.hasAudio !== false;
        statusText.textContent =
      t("st_fast_done", { segments: result.segments, mb }) +
      (result.encrypted ? t("st_fast_encrypted") : "") +
      (result.hasDiscontinuity ? t("st_fast_discontinuity") : "") +
      (withAudio ? "" : t("st_no_audio_warn"));
    recordHistory(job.item);
    job._resolve?.({ ok: true });
    job._resolve = null;
  } catch (e) {
    // En live NO se borra el temporal: lo grabado hasta el fallo/paro queda
    // recuperable ("Guardar parcial") aunque el motor haya muerto.
    if (!job.live) {
      await cleanupHlsTmp();
      job._sinkTmp = null;
    }
    if (job.paused && !job.live) {
      // Sin limpiar las reglas DNR por host: la reanudación las reutiliza.
      job.status = "paused";
      dlBroadcast();
      job._resolve?.({ ok: false, error: t("job_paused") });
      job._resolve = null;
      return;
    }
    if (job.paused && job.live) {
      // Parada de una grabación live: downloadHlsLive ya finaliza y entrega;
      // aquí solo llega un error simultáneo — tratar como cierre limpio.
      job.status = "done";
      dlBroadcast();
      job._resolve?.({ ok: true });
      job._resolve = null;
      return;
    }
    job.status = "error";
    job.error = String(e?.message || e);
    dlReportIndicator(job, "error");
    statusText.textContent = t("st_fast_failed", { error: job.error });
    job._resolve?.({ ok: false, error: job.error });
    job._resolve = null;
  }
  dlBroadcast();
  for (const host of hostsTouched) {
    chrome.runtime.sendMessage({ type: "clear-dnr-referer-host", host }).catch(() => {});
  }
  job.hostsTouched = new Set();
  setTimeout(() => {
    const cur = dlJobs.get(job.id);
    // Solo retirar si sigue terminal y sin temporal recuperable: reanudar
    // reutiliza el id en curso, y un parcial retenido debe sobrevivir en el
    // registro el tiempo que haga falta para poder guardarlo.
    if (cur && (cur.status === "done" || cur.status === "error") && !cur._sinkTmp && !cur._restoredSink) {
      dlJobs.delete(job.id);
      dlBroadcast();
    }
  }, 60000);
}

// --- Selector de calidades para manifiestos (parseo propio, sin yt-dlp) ---
let manifestQualityItem = null;
let manifestQualityData = null;

// Lista de URLs a descargar para un track DASH: init + media segments.
function buildSegList(q) {
  if (q && Array.isArray(q.segments) && q.segments.length) {
    const list = [];
    if (q.initUrl) list.push(q.initUrl);
    for (const s of q.segments) list.push(s);
    return list;
  }
  return q && q.url ? [q.url] : [];
}

function openManifestQuality(item, parsed) {
  manifestQualityItem = item;
  manifestQualityData = parsed;
  qualityItem = null;
  qualityDialog.showModal();
  qualityList.textContent = "";
  const hasAudio = !!(parsed.audio && parsed.audio.length);
  const native = parsed.native !== false; // por defecto se asume host disponible
  qualityStatus.textContent = hasAudio
    ? native
      ? t("quality_dash_intro")
      : t("quality_dash_noaudio")
    : native
      ? t("quality_parsed_intro")
      : t("quality_nohost_intro");
  qualityStatus.className = "proc-status";
  qualityRun.disabled = true;
  for (const q of parsed.qualities) {
    const label = document.createElement("label");
    label.className = "fmt-row";
    const rb = document.createElement("input");
    rb.type = "radio";
    rb.name = "mfmt";
    rb.value = q.id;
    rb.checked = true;
    const span = document.createElement("span");
    span.textContent = q.audioUrl ? `${q.label} ${t("quality_audio_separate_suffix")} — ${q.url}` : `${q.label} — ${q.url}`;
    label.append(rb, span);
    label.addEventListener("click", () => {
      qualityRun.disabled = false;
    });
    qualityList.appendChild(label);
  }
  qualityRun.disabled = false;
}

// --- Cola de descargas por chunks (vive en el panel: el SW no tiene createObjectURL) ---
const DL_CHUNK = 4 * 1024 * 1024;
// Persistencia de chunks en OPFS para trabajos grandes: los bytes viven en
// disco (almacenamiento local del navegador) y no en RAM, así cerrar el
// panel no los pierde — al reabrir, la reanudación solo pide los que falten.
// Por debajo del umbral (ficheros pequeños) se usa RAM, sin tocar OPFS.
const DL_OPFS_MIN = 8 * 1024 * 1024;

function dlOpfsDirName(persistId) {
  return `operant-dl-${persistId}`;
}

async function dlGetOpfsDir(job) {
  if (job._opfsDirPromise) return job._opfsDirPromise;
  job._opfsDirPromise = (async () => {
    try {
      if (!job.persistId || !navigator.storage?.getDirectory) return null;
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle(dlOpfsDirName(job.persistId), { create: true });
    } catch {
      return null;
    }
  })();
  return job._opfsDirPromise;
}

async function dlOpfsWriteChunk(job, index, buf) {
  const dir = await dlGetOpfsDir(job);
  if (!dir) return false;
  const handle = await dir.getFileHandle(`${index}.part`, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(buf);
    await writable.close();
  } catch (e) {
    try { await writable.abort(); } catch {}
    throw e;
  }
  return true;
}

async function dlOpfsReadPart(job, index) {
  const dir = await dlGetOpfsDir(job);
  if (!dir) return null;
  try {
    const handle = await dir.getFileHandle(`${index}.part`);
    return await handle.getFile();
  } catch {
    return null;
  }
}

async function dlCleanupJobStorage(job) {
  if (!job?.persistId || !navigator.storage?.getDirectory) return;
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(dlOpfsDirName(job.persistId), { recursive: true });
  } catch {
    /* ya borrado o sin OPFS */
  }
}

// Tamaño de un chunk esté donde esté: RAM, OPFS de esta sesión o restaurado.
function dlChunkSize(job, i) {
  if (job.storedChunks && job.storedChunks[i]) return job.storedChunks[i];
  if (job._restoredStored && job._restoredStored[i]) return job._restoredStored[i];
  return job.chunks?.[i]?.byteLength || 0;
}
const DL_MAX_IN_FLIGHT = 8;
const dlJobs = new Map();
let dlNextId = 1;
let dlInFlight = 0;
let dlConcurrencyValue = 3;

async function dlStart({ url, filename, dnrUrl = null, indicator = null }) {
  const job = {
    id: dlNextId++, url, name: filename || "descarga", status: "queued",
    received: 0, total: 0, error: null, dnrUrl, indicator,
    kind: "chunk", ac: new AbortController(), paused: false, failed: false,
    chunks: null, count: 0, nextChunk: 0, item: null, hostsTouched: null,
    persistId: "j" + Date.now().toString(36) + Math.random().toString(36).slice(2, 9),
    storedChunks: null, _restoredStored: null,
  };
  dlJobs.set(job.id, job);
  dlBroadcast();
  dlPump();
  return true;
}

// Cancelar: aborta y cierra el job como error explícito del usuario (no como
// fallo de red). En HLS la promesa del job se resuelve {ok:false} para que
// la cadena de fallbacks no encadene otra descarga tras una cancelación.
function dlCancel(job) {
  if (!job) return;
  job.cancelled = true;
  job.paused = false;
  if (job.kind === "screenrec") {
    stopScreenRecord(true);
    return;
  }
  try { job.ac?.abort(); } catch {}
  if (job.kind === "hls" || job.kind === "dash") {
    if (job._resolve) {
      job._resolve({ ok: false, error: t("job_cancelled_lower") });
      job._resolve = null;
    }
    // El catch de dlRunHlsJob fija status/error al propagar el abort.
  } else {
    job.status = "error";
    job.error = t("job_cancelled");
    job.failed = true;
    dlCleanupJobStorage(job).catch(() => {});
    dlClearDnr(job);
    dlReportIndicator(job, "error");
    dlBroadcast();
  }
}

// Pausa: aborta el fetch en curso; el catch del runner cierra el job como
// "paused" conservando chunks, cursor y reglas DNR para la reanudación.
function dlPause(job) {
  if (job.kind === "screenrec") return; // una grabación de pantalla no se pausa: se para y guarda, o se descarta
  if (job.status !== "queued" && job.status !== "downloading") return;
  job.paused = true;
  if (job.status === "queued") {
    job.status = "paused";
    dlBroadcast();
  } else {
    job.ac?.abort();
  }
}

// Reanudar (o reintentar un error): los chunks ya recibidos no se repiten.
// En single/hls no hay estado de chunks reutilizable → arranque completo.
function dlResume(job) {
  if (job.status !== "paused" && job.status !== "error") return;
  job.paused = false;
  // Reanudar una grabacion restaurada empieza de cero: su temporal parcial
  // ya no hace falta (o se entrega con "Guardar parcial" antes de reanudar).
  if (job._restoredSink) {
    dlRemoveOpfsTmp(job._restoredSink).catch(() => {});
    job._restoredSink = null;
  }
  if (job._sinkTmp) {
    dlRemoveOpfsTmp(job._sinkTmp).catch(() => {});
    job._sinkTmp = null;
  }
  job.failed = false;
  job.error = null;
  job.ac = new AbortController();
  if (job.kind === "chunk" && (job.chunks || job.storedChunks || job._restoredStored)) {
    job.storedChunks = { ...(job._restoredStored || {}), ...(job.storedChunks || {}) };
    job.received = 0;
    let firstHole = job.count;
    for (let i = 0; i < job.count; i++) {
      const sz = dlChunkSize(job, i);
      if (sz) job.received += sz;
      else if (firstHole === job.count) firstHole = i;
    }
    job.nextChunk = firstHole;
  } else {
    job.chunks = null;
    job.received = 0;
  }
  if (job.indicator && job.total > 0) {
    job.indicator.setProgress(job.received / job.total);
  }
  job.status = "queued";
  dlBroadcast();
  dlPump();
}

// Guarda el prefijo contiguo descargado (desde el byte 0 hasta el primer hueco).
async function dlSavePartial(job) {
  if (job.kind !== "chunk") return;
  let contig = 0;
  while (contig < job.count && dlChunkSize(job, contig) > 0) contig++;
  if (contig === 0) return;
  const parts = [];
  for (let i = 0; i < contig; i++) {
    if (job.chunks?.[i]) parts.push(job.chunks[i]);
    else parts.push(await dlOpfsReadPart(job, i));
  }
  if (parts.some((p) => !p)) return;
  const m = job.name.match(/^(.*?)(\.\w+)?$/);
  const partialName = `${m[1]}.parcial${m[2] || ""}`;
  const blob = new Blob(parts, { type: "application/octet-stream" });
  await dlDeliver(blob, { ...job, name: partialName });
}

// Borra un temporal OPFS de sink (fire-and-forget seguro).
async function dlRemoveOpfsTmp(tmp) {
  if (!tmp?.dir || !tmp?.name) return;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(tmp.dir, { create: false });
    await dir.removeEntry(tmp.name);
  } catch { /* ya borrado o sin OPFS */ }
}

// Entrega lo grabado hasta la muerte del panel (job live restaurado): abre
// el temporal OPFS superviviente, lo entrega con nombre y extensión según
// magic bytes (ftyp → mp4, si no → ts) y lo borra.
async function dlDeliverRestoredSink(job) {
  // El dialogo renderiza summaries (dlSummary): el temporal viene como
  // sinkTmp; el job vivo lo lleva como _restoredSink (restaurado) o _sinkTmp
  // (sesion actual, p. ej. live parado con error). Se aceptan los tres.
  const tmp = job._restoredSink || job._sinkTmp || job.sinkTmp;
  if (!tmp || job._deliveringPartial) return;
  job._deliveringPartial = true;
  const liveJob = dlJobs.get(job.id) || job;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(tmp.dir, { create: false });
    const fh = await dir.getFileHandle(tmp.name);
    const file = await fh.getFile();
    if (!file.size) throw new Error("grabación vacía");
    const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
    const isMp4 = head.length >= 8 && String.fromCharCode(head[4], head[5], head[6], head[7]) === "ftyp";
    // Nombre honesto: es un parcial (grabacion interrumpida), no un completo.
    const name = `${(job.name || "grabacion").replace(/\.\w+$/, "")}.parcial${isMp4 ? ".mp4" : ".ts"}`;
    await dlDeliver(file, { ...job, name });
    statusText.textContent = t("st_completed", { name });
    job._restoredSink = null;
    job._sinkTmp = null;
    liveJob._restoredSink = null;
    liveJob._sinkTmp = null;
    liveJob.status = "done";
    liveJob.error = null;
    await dlRemoveOpfsTmp(tmp);
    dlBroadcast();
  } catch (e) {
    statusText.textContent = `${t("st_failed", { name: job.name })}: ${String(e?.message || e)}`;
  } finally {
    job._deliveringPartial = false;
    liveJob._deliveringPartial = false;
  }
}

// Limpia la regla DNR efímera del job (si se creó) al terminar.
function dlClearDnr(job) {
  if (job.dnrUrl) {
    chrome.runtime.sendMessage({ type: "clear-dnr-referer", url: job.dnrUrl }).catch(() => {});
    job.dnrUrl = null;
  }
}

// Reporta el fin del job al indicador de motion design (check o error).
function dlReportIndicator(job, status) {
  if (!job.indicator) return;
  if (status === "error") job.indicator.error();
  else job.indicator.success();
}

// Registro durable de jobs (solo METADATOS, nunca los bytes): cerrar el
// panel ya no hace desaparecer la cola en silencio — al reabrir, los jobs en
// curso aparecen como error/pausa reanudables (los chunks en RAM se perdieron,
// pero la intención y el destino quedan registrados). Clave documentada en
// PRIVACY.md §2.
let dlPersistTimer = null;
function dlPersistRegistry() {
  clearTimeout(dlPersistTimer);
  dlPersistTimer = setTimeout(() => {
    chrome.storage.local.set({ dlJobsRegistry: dlSummary() }).catch(() => {});
  }, 400);
}

async function restoreDlJobs() {
  try {
    const data = await chrome.storage.local.get(["dlJobsRegistry"]);
    const saved = Array.isArray(data.dlJobsRegistry) ? data.dlJobsRegistry : [];
    let restored = 0;
    for (const s of saved.slice(0, 50)) {
      if (!s || typeof s.url !== "string" || s.status === "done") continue;
      const wasActive = s.status === "queued" || s.status === "downloading" || s.status === "assembling";
      const job = {
        id: dlNextId++,
        url: s.url,
        name: s.name || "descarga",
        status: wasActive ? "error" : "paused",
        received: 0,
        total: s.total || 0,
        error: wasActive
          ? t("job_restored_error")
          : s.error || null,
        dnrUrl: null,
        indicator: null,
        kind: s.kind === "hls" ? "hls" : s.kind === "dash" ? "dash" : "chunk",
        pageUrl: s.pageUrl || "",
        live: !!s.live,
        startedAt: s.startedAt || 0,
        segmentsLive: s.segmentsLive || 0,
        ac: new AbortController(),
        paused: s.status === "paused",
        failed: wasActive,
        chunks: null,
        count: 0,
        nextChunk: 0,
        item: null,
        hostsTouched: new Set(),
        _resolve: null,
        _restored: true,
        persistId: s.persistId || null,
        storedChunks: null,
        _restoredStored: null,
        _sinkTmp: null,
        _restoredSink: s.sinkTmp || null,
      };
      dlJobs.set(job.id, job);
      if (job.kind === "chunk" && job.persistId && navigator.storage?.getDirectory) {
        try {
          const root = await navigator.storage.getDirectory();
          const dir = await root.getDirectoryHandle(dlOpfsDirName(job.persistId));
          const stored = {};
          for await (const [name, handle] of dir.entries()) {
            const mm = name.match(/^(\d+)\.part$/);
            if (mm && handle.kind === "file") stored[Number(mm[1])] = (await handle.getFile()).size;
          }
          if (Object.keys(stored).length) job._restoredStored = stored;
        } catch {
          /* sin chunks OPFS de una sesión anterior */
        }
      }
      restored++;
    }
    // Barrido de directorios OPFS huérfanos (trabajos ya no registrados):
    // ni fuga de cuota ni restos eternos tras cancelar/cerrar sin pasar
    // por los caminos de limpieza.
    try {
      const root = await navigator.storage.getDirectory();
      const keep = new Set([...dlJobs.values()].map((j) => j.persistId).filter(Boolean));
      for await (const [name] of root.entries()) {
        if (name.startsWith("operant-dl-") && !keep.has(name.slice("operant-dl-".length))) {
          await root.removeEntry(name, { recursive: true }).catch(() => {});
        }
      }
    } catch {
      /* sin OPFS */
    }
    // Temporales de sink (operant-hls/operant-dash) huérfanos de jobs no restaurados:
    // se conservan solo los referenciados por jobs restaurados/en curso.
    try {
      const keepTmp = new Set([...dlJobs.values()].flatMap((j) => [j._restoredSink?.name, j._sinkTmp?.name].filter(Boolean)));
      const root2 = await navigator.storage.getDirectory();
      for (const dirName of ["operant-hls", "operant-dash"]) {
        const hdir = await root2.getDirectoryHandle(dirName, { create: false }).catch(() => null);
        if (hdir) {
          for await (const [name] of hdir.entries()) {
            if (!keepTmp.has(name)) await hdir.removeEntry(name).catch(() => {});
          }
        }
      }
    } catch {
      /* sin OPFS */
    }
    if (restored) dlBroadcast();
  } catch {
    /* sin registro previo */
  }
}

function dlBroadcast() {
  dlPersistRegistry();
  renderDlJobs();
  const active = [...dlJobs.values()].filter((j) => j.status !== "done" && j.status !== "error" && j.status !== "paused").length;
  btnDl.hidden = dlJobs.size === 0;
  btnDl.textContent = `Descargas (${active})`;
}

function dlSummary() {
  return [...dlJobs.values()].map((j) => ({
    id: j.id, name: j.name, url: j.url, status: j.status, kind: j.kind,
    received: j.received, total: j.total, error: j.error || null,
    live: !!j.live, segmentsLive: j.segmentsLive || 0, startedAt: j.startedAt || 0,
    persistId: j.persistId || null,
    pageUrl: j.pageUrl || null,
    sinkTmp: j._sinkTmp || j._restoredSink || null,
    progress: j.total > 0 ? Math.min(100, Math.round((j.received / j.total) * 100)) : 0,
  }));
}

async function dlPump() {
  const active = [...dlJobs.values()].filter((j) => j.status === "downloading" || j.status === "assembling").length;
  if (active >= dlConcurrencyValue) return;
  const next = [...dlJobs.values()].find((j) => j.status === "queued");
  if (next) {
    next.status = "downloading";
    dlBroadcast();
    dlRunJob(next).then(() => dlPump());
  }
}

// Último recurso de la cola: el SW captura el recurso con el Referer real de
// la página (regla DNR efímera) y lo entrega verificado. Se usa UNA vez por
// job, solo cuando la cola directa falló — así cualquier medio con
// anti-hotlink tiene su cadena completa antes de declarar un error.
async function dlSwFallback(job) {
  if (!/^https?:/i.test(job.url)) return false;
  try {
    const res = await chrome.runtime.sendMessage({
      type: "sw-fetch-blob",
      url: job.url,
      tabId: state.tabId,
      pageUrl: state.pageUrl || "",
      filename: job.name,
    });
    return !!res?.ok;
  } catch {
    return false;
  }
}

async function dlRunJob(job) {
  if (job.kind === "hls") return dlRunHlsJob(job);
  if (job.kind === "dash") return dlRunDashJob(job);
  const signal = job.ac.signal;
  try {
    if (!job.chunks) {
      const probe = await fetch(job.url, { method: "HEAD", cache: "no-store", signal });
      const acceptRanges = (probe.headers.get("accept-ranges") || "").toLowerCase() === "bytes";
      const total = Number(probe.headers.get("content-length") || 0);
      // Verificación honesta ANTES de descargar: si el servidor responde con
      // una página HTML (anti-hotlink / sesión / URL expirada), fallar YA con
      // la causa real — nunca entregar un "vídeo" que es HTML.
      const probeCt = (probe.headers.get("content-type") || "").toLowerCase();
      if (/text\/html|application\/xhtml/i.test(probeCt)) {
        throw new Error(t("err_html_instead_of_file"));
      }

      if (!acceptRanges || total <= DL_CHUNK || /^blob:|^data:/.test(job.url)) {
        // Ruta single-shot: sin estado de chunks, la pausa aborta y la
        // reanudación rearranca desde cero. El cuerpo se streamea a OPFS
        // según llega (RAM acotada al chunk de red, progreso real); sin
        // OPFS o si el stream falla, Blob clásico como respaldo.
        job.kind = "single";
        job.total = total || 0;
        job.received = 0;
        const res = await fetch(job.url, { cache: "no-store", signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        let blob = null;
        let singleTmpDir = null;
        let singleTmpName = null;
        if (/^https?:/i.test(job.url) && navigator.storage?.getDirectory && res.body?.getReader) {
          try {
            if (!job.persistId) job.persistId = "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
            const root = await navigator.storage.getDirectory();
            singleTmpDir = await root.getDirectoryHandle("operant-single", { create: true });
            singleTmpName = `single-${job.persistId}.tmp`;
            const handle = await singleTmpDir.getFileHandle(singleTmpName, { create: true });
            const writable = await handle.createWritable();
            const reader = res.body.getReader();
            let readTotal = 0;
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                await writable.write(value);
                readTotal += value.byteLength;
                job.received = readTotal;
                if (job.total > 0 && job.indicator) {
                  job.indicator.setProgress(Math.min(1, readTotal / job.total));
                }
                dlBroadcast();
              }
              await writable.close();
            } catch (streamErr) {
              try { await writable.abort(); } catch {}
              try { await singleTmpDir.removeEntry(singleTmpName); } catch {}
              throw streamErr;
            }
            if (readTotal === 0) throw new Error(t("err_no_data"));
            blob = await handle.getFile();
            job.total = readTotal;
          } catch (e) {
            if (job.paused || signal.aborted) throw e;
            // El cuerpo ya se consumió a medias: respaldo con re-fetch entero.
            const res2 = await fetch(job.url, { cache: "no-store", signal });
            if (!res2.ok) throw new Error(`HTTP ${res2.status}`);
            blob = await res2.blob();
          }
        }
        if (!blob) blob = await res.blob();
        if (blob.size === 0) throw new Error(t("err_no_data"));
        job.received = blob.size;
        job.total = blob.size;
        dlBroadcast();
        await dlDeliver(blob, job);
        job.status = "done";
        recordJobHistory(job);
        if (singleTmpDir && singleTmpName) {
          try { await singleTmpDir.removeEntry(singleTmpName); } catch {}
        }
        dlClearDnr(job);
        dlReportIndicator(job, "done");
        dlBroadcast();
        return;
      }

      job.total = total;
      // Progreso real: si el total se conoce, el indicador muestra el % real.
      if (job.indicator) {
        job.indicator.setProgress(0);
      }
      job.count = Math.ceil(total / DL_CHUNK);
      job.chunks = new Array(job.count);
      job.nextChunk = 0;
      dlBroadcast();
    }

    while (job.nextChunk < job.count && !job.failed) {
      if (job.cancelled) {
        job.status = "error";
        job.error = t("job_cancelled");
        dlClearDnr(job);
        dlReportIndicator(job, "error");
        dlBroadcast();
        return;
      }
      if (job.paused) {
        job.status = "paused";
        dlBroadcast();
        return; // sin limpiar DNR: la reanudación reutiliza la regla efímera
      }
      if (dlInFlight >= DL_MAX_IN_FLIGHT) {
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      // Reanudación: saltar los chunks ya recibidos (RAM u OPFS).
      if (dlChunkSize(job, job.nextChunk)) {
        job.nextChunk++;
        continue;
      }
      // Esperar a que el chunk termine antes de lanzar el siguiente: sin
      // esto, dlInFlight no se respeta y se lanzan TODOS los chunks a la vez
      // (75 chunks × 4MB = 300MB en vuelo -> "Failed to fetch").
      await dlFetchChunk(job);
    }
    if (job.cancelled) {
      job.status = "error";
      job.error = t("job_cancelled");
      dlClearDnr(job);
      dlReportIndicator(job, "error");
      dlBroadcast();
      return;
    }
    if (job.paused) {
      job.status = "paused";
      dlBroadcast();
      return;
    }
    if (job.failed) {
      // La cola directa falló: capturar con el Referer de la página (SW) antes
      // de declarar el error — honesto con la causa y con el último recurso.
      const salvado = await dlSwFallback(job);
      if (salvado) {
        job.status = "done";
        dlClearDnr(job);
        dlReportIndicator(job, "done");
        statusText.textContent = t("st_sw_fallback_named", { name: job.name });
        dlBroadcast();
        return;
      }
      job.status = "error";
      dlClearDnr(job);
      dlReportIndicator(job, "error");
      dlBroadcast();
      return;
    }
    await dlFinish(job, job.chunks);
  } catch (err) {
    if (job.paused) {
      job.status = "paused";
      dlBroadcast();
      return;
    }
    // Mismo último recurso en errores no recuperables de la cola directa.
    const salvado = await dlSwFallback(job);
    if (salvado) {
      job.status = "done";
      dlClearDnr(job);
      dlReportIndicator(job, "done");
      statusText.textContent = t("st_sw_fallback_named", { name: job.name });
      dlBroadcast();
      return;
    }
    job.status = "error";
    job.error = String(err.message || err);
    dlClearDnr(job); // regla efímera: limpiar al terminar (aunque falle)
    dlReportIndicator(job, "error");
    dlBroadcast();
  }
}

async function dlFetchChunk(job) {
  const index = job.nextChunk++;
  const start = index * DL_CHUNK;
  const end = Math.min(job.total - 1, start + DL_CHUNK - 1);
  const expected = end - start + 1;
  dlInFlight++;
  try {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (job.paused || job.ac.signal.aborted) throw Object.assign(new Error("pausado"), { paused: true });
      try {
        const res = await fetch(job.url, { headers: { Range: `bytes=${start}-${end}` }, cache: "no-store", signal: job.ac.signal });
        // Range EXIGIDO: un 200 significa "el servidor ignoró el Range" y su
        // cuerpo entero se ensamblaría desalineado en este chunk (el bug de
        // corrupción silenciosa DL-17). Sin 206 no hay chunk válido.
        if (res.status !== 206) {
          throw new Error(res.status === 200 ? t("err_range_ignored") : `HTTP ${res.status}`);
        }
        const buf = await res.arrayBuffer();
        const verdict = OperantMedia.validateRangeChunk({
          status: res.status,
          contentRange: res.headers.get("content-range"),
          start,
          end,
          total: job.total,
          byteLength: buf.byteLength,
        });
        if (!verdict.ok) {
          throw new Error(
            verdict.reason === "range-ignored"
              ? t("err_range_ignored")
              : t("err_chunk_invalid", { index, reason: verdict.reason, got: buf.byteLength, expected })
          );
        }
        if (job.total > DL_OPFS_MIN) {
          try {
            if (await dlOpfsWriteChunk(job, index, buf)) {
              job.storedChunks = job.storedChunks || {};
              job.storedChunks[index] = buf.byteLength;
              job.chunks[index] = null; // vive en OPFS, no en RAM
            } else {
              job.chunks[index] = buf;
            }
          } catch {
            job.chunks[index] = buf; // sin OPFS/cuota: RAM como respaldo
          }
        } else {
          job.chunks[index] = buf;
        }
        job.received += buf.byteLength;
        if (job.indicator && job.total > 0) {
          job.indicator.setProgress(job.received / job.total);
        }
        dlBroadcast();
        return;
      } catch (e) {
        lastErr = e;
        if (job.paused || job.ac.signal.aborted) throw e;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 300 * (attempt + 1) + Math.random() * 200));
      }
    }
    throw lastErr || new Error("chunk fallido");
  } catch (err) {
    // Pausa o fallo: este rango se repite al reanudar.
    job.nextChunk = index;
    if (job.cancelled) {
      job.failed = true;
      job.error = t("job_cancelled");
    } else if (!job.paused && !job.ac.signal.aborted) {
      job.failed = true;
      job.error = String(err.message || err);
    }
  } finally {
    dlInFlight--;
  }
}

function recordJobHistory(job) {
  const finalName = job.finalName || job.name || "descarga";
  const extFromName = (finalName.match(/\.([a-z0-9]+)$/i) || [])[1] || (job.item && job.item.ext) || "";
  return recordHistory({
    url: job.url,
    name: finalName,
    ext: extFromName,
    sizeKB: job.total > 0 ? Math.round(job.total / 1024) : (job.item ? job.item.sizeKB : null),
  });
}

async function dlFinish(job, chunks) {
  job.status = "assembling";
  dlBroadcast();
  try {
    // Verificación transaccional ANTES de entregar nada: todos los chunks
    // presentes, cada uno con su longitud exacta, y la suma == total
    // declarado. Si algo no cuadra se entrega CERO bytes y se declara error
    // (antes un cuerpo 200 entero o un hueco se entregaban como "done").
    if (!chunks || chunks.length !== job.count) {
      throw new Error(`Ensamble incompleto (${chunks ? chunks.length : 0}/${job.count} chunks)`);
    }
    let total = 0;
    const partSizes = [];
    for (let i = 0; i < job.count; i++) {
      const sz = dlChunkSize(job, i);
      if (!sz) throw new Error(t("err_chunk_missing", { i }));
      const expected = i < job.count - 1 ? DL_CHUNK : job.total - i * DL_CHUNK;
      if (sz !== expected) {
        throw new Error(t("err_chunk_unexpected_size", { i, sz, expected }));
      }
      partSizes.push(sz);
      total += sz;
    }
    if (job.total > 0 && total !== job.total) {
      throw new Error(t("err_assembly_total_mismatch", { total, declared: job.total }));
    }
    const parts = [];
    for (let i = 0; i < job.count; i++) {
      if (chunks[i]) {
        parts.push(chunks[i]);
      } else {
        const file = await dlOpfsReadPart(job, i);
        if (!file || file.size !== partSizes[i]) {
          throw new Error(t("err_chunk_unrecoverable", { i }));
        }
        parts.push(file);
      }
    }
    const blob = new Blob(parts, { type: "application/octet-stream" });
    if (blob.size !== total) throw new Error(t("err_blob_assembly_mismatch"));
    await dlDeliver(blob, job);
    job.status = "done";
    recordJobHistory(job);
    dlCleanupJobStorage(job).catch(() => {});
  } catch (err) {
    job.status = "error";
    job.error = String(err.message || err);
  }
  dlClearDnr(job); // regla efímera: limpiar al terminar
  dlReportIndicator(job, job.status === "error" ? "error" : "done");
  dlBroadcast();
  setTimeout(() => {
    const cur = dlJobs.get(job.id);
    // Solo retirar si sigue terminal y sin temporal recuperable: reanudar
    // reutiliza el id en curso, y un parcial retenido debe sobrevivir en el
    // registro el tiempo que haga falta para poder guardarlo.
    if (cur && (cur.status === "done" || cur.status === "error") && !cur._sinkTmp && !cur._restoredSink) {
      dlJobs.delete(job.id);
      dlBroadcast();
    }
  }, 60000);
}

async function restoreFsDir() {
  const field = document.getElementById("fsDirField");
  if (!OperantFsTarget?.isFsAccessSupported()) {
    if (field) field.hidden = true;
    return;
  }
  try {
    const handle = await OperantFsTarget.loadDirHandle();
    if (handle) {
      fsDirHandle = handle;
      fsDirName.textContent = handle.name;
      btnClearFsDir.hidden = false;
    }
  } catch {
    /* sin carpeta previa */
  }
}

btnPickDir.addEventListener("click", async () => {
  try {
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    fsDirHandle = handle;
    fsDirName.textContent = handle.name;
    btnClearFsDir.hidden = false;
    await OperantFsTarget.saveDirHandle(handle);
    statusText.textContent = t("st_fs_dir_chosen", { name: handle.name });
  } catch {
    /* cancelado por el usuario: sin cambio */
  }
});

btnClearFsDir.addEventListener("click", async () => {
  fsDirHandle = null;
  fsDirName.textContent = "";
  btnClearFsDir.hidden = true;
  await OperantFsTarget.clearDirHandle();
});

// Entrega blob con nombre HONRADO por Chrome: en las versiones actuales,
// chrome.downloads.download() ignora `filename` para URLs blob:/data:
// (genera UUID + extensión del MIME — un File sin tipo acaba en ".txt",
// verificado). Un <a download> en este documento sí honra el nombre. El
// item creado se localiza por exclusión de ids + nombre/tamaño y se
// monitoriza como siempre; si no aparece, respaldo al gestor clásico.
async function dlAnchorDownload(blob, filename) {
  const objUrl = URL.createObjectURL(blob);
  let revoked = false;
  const revoke = () => {
    if (!revoked) {
      revoked = true;
      URL.revokeObjectURL(objUrl);
    }
  };
  try {
    const beforeIds = new Set((await chrome.downloads.search({ limit: 500 }).catch(() => [])).map((d) => d.id));
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    const item = await OperantDownloadMatch.waitForNewDownload({
      searchFn: () => chrome.downloads.search({ limit: 500 }),
      beforeIds,
      filename,
      size: blob.size || 0,
      timeoutMs: 15000,
    });
    if (item) {
      const r = await monitorDownload(item.id);
      if (!r.ok) throw new Error(r.error || "descarga interrumpida");
      return { id: item.id, filename: r.filename || item.filename, bytes: r.bytes };
    }
    const id = await chrome.downloads.download({ url: objUrl, filename, conflictAction: "uniquify" });
    const r = await monitorDownload(id);
    if (!r.ok) throw new Error(r.error || "descarga interrumpida");
    return { id, filename: r.filename, bytes: r.bytes };
  } finally {
    setTimeout(revoke, 3000);
  }
}

async function dlDeliver(blob, job) {
  // Carpeta destino elegida (FS Access): si el permiso sigue concedido, el
  // fichero va ahí en vez del gestor de descargas. Sin gesto en este punto
  // async, un permiso "prompt" no se puede pedir: decideDeliverTarget cae
  // a chrome.downloads en ese caso. Las descargas directas por URL
  // (downloadOne) no pasan por aquí y usan el gestor del navegador.
  if (fsDirHandle && OperantFsTarget) {
    const perm = await OperantFsTarget.queryWritePermission(fsDirHandle).catch(() => "denied");
    if (OperantFsTarget.decideDeliverTarget({ hasHandle: true, permission: perm }) === "fs") {
      job.finalName = await OperantFsTarget.writeBlobToDir(fsDirHandle, job.name, blob);
      return;
    }
  }
  // Honestidad: "done" solo al completar de verdad (monitor dentro de
  // dlAnchorDownload), y el nombre final es el real en disco.
  const r = await dlAnchorDownload(blob, job.name);
  if (r?.filename) job.finalName = OperantDownloadMatch.basenameOfPath(r.filename);
}

// Entrega de un blob capturado por el SW (anti-hotlink) al gestor de descargas.
// El panel tiene URL.createObjectURL (el SW de MV3 no) y chrome.downloads.
async function dlDeliverBlob(blob, name) {
  // El nombre venía sin sanear por este sink legacy: mismo saneador que
  // todas las demás rutas de descarga.
  const safe = sanitizeFileName(name || "descarga", { fallback: "descarga" });
  const filename = /\.\w+$/.test(safe) ? safe : `${safe}.mp4`;
  await dlAnchorDownload(blob, filename);
}

// Construye el zip con exactamente las URLs dadas (selección si la hay,
// si no, todo lo visible). Extraído para poder verificar el contenido en
// pruebas (hook __operant.zipCount).
async function buildZipFromUrls(urls) {
  const items = urls.map((u) => state.items.find((it) => it.url === u)).filter(Boolean);
  const zip = new JSZip();
  const used = new Set();
  let okCount = 0;
  let failCount = 0;
  let skipped = 0; // streams/blob: excluidos con aviso, no basura silenciosa

  for (const item of items) {
    // Los manifiestos (m3u8/mpd) y los blob: NO son archivos empaquetables:
    // un .m3u8 en el zip sería un archivo de texto inútil y un blob: es
    // memoria de la página. Se cuentan y se reportan, no se incrustan.
    if (/\.(m3u8|mpd)(?:[?#].*)?$/i.test(item.url) || item.url.startsWith("blob:")) {
      skipped++;
      continue;
    }
    try {
      let blob = null;
      try {
        blob = await fetch(item.url).then((r) => {
          if (!r.ok) throw new Error(r.status);
          return r.blob();
        });
      } catch {
        if (item.thumb) {
          blob = await fetch(item.thumb).then((r) => {
            if (!r.ok) throw new Error(r.status);
            return r.blob();
          }).catch(() => null);
        }
      }
      if (!blob || blob.size === 0) throw new Error("fetch-failed");
      // El ZIP es el ÚNICO punto donde el nombre no pasa por el saneador de
      // Chrome: la entrada la extrae el usuario con la herramienta que quiera,
      // y "../" o una ruta absoluta en el nombre es el patrón clásico de
      // zip-slip. `zipEntryName` garantiza que cada entrada es un nombre plano
      // dentro de la raíz del archivo, y deduplica preservando la extensión.
      const unique = zipEntryName(downloadName(item, urls.indexOf(item.url)), used);
      zip.file(unique, blob);
      okCount++;
    } catch {
      failCount++;
    }
  }

  return {
    okCount,
    failCount,
    skipped,
    blob: okCount > 0 ? await zip.generateAsync({ type: "blob" }) : null,
  };
}

async function downloadZip() {
  const urls = state.selected.size > 0 ? [...state.selected] : lastFiltered.map((it) => it.url);
  const total = urls.length;
  if (total === 0) return;
  statusText.textContent = t("st_zip_compressing", { n: total });
  btnZip.disabled = true;

  const { okCount, failCount, skipped, blob } = await buildZipFromUrls(urls);

  if (!blob) {
    statusText.textContent = skipped > 0
      ? t("err_zip_none_streams", { n: skipped })
      : t("err_zip_none_cors");
    btnZip.disabled = false;
    return;
  }

  try {
    await dlAnchorDownload(blob, "operant.zip");
    statusText.textContent = t("st_zip_created", { ok: okCount, failed: failCount ? t("zip_failed_suffix", { n: failCount }) : "", skipped: skipped ? t("zip_skipped_suffix", { n: skipped }) : "" });
  } catch {
    statusText.textContent = t("err_zip_generate");
  }
  btnZip.disabled = false;
}

async function downloadWithYtdl(item) {
  // Guard honesto: yt-dlp necesita una URL pública; un blob: de la página o
  // un data: no son resolubles por el extractor.
  if (/^(blob|data):/i.test(item.url)) {
    statusText.textContent = t("st_ytdlp_blob_warning");
    return;
  }
  statusText.textContent = t("st_consulting_qualities", { name: itemName(item) });
  const res = await chrome.runtime.sendMessage({ type: "ytdl-list-formats", url: item.url });
  if (!res?.ok) {
    statusText.textContent = res?.error || t("err_qualities_fetch");
    return;
  }
  qualityItem = item;
  qualityDialog.showModal();
  qualityList.textContent = "";
  qualityStatus.textContent = "Cargando calidades…";
  qualityStatus.className = "proc-status busy";
  qualityRun.disabled = true;
}

// --- Selector de calidad (paridad FetchV) ---
let qualityItem = null;
const qualityDialog = document.getElementById("qualityDialog");
const qualityList = document.getElementById("qualityList");
const qualityStatus = document.getElementById("qualityStatus");
const qualityRun = document.getElementById("qualityRun");
let qualityFormats = [];

function renderFormats(formats) {
  qualityList.textContent = "";
  qualityFormats = formats;
  if (!formats.length) {
    qualityStatus.textContent = t("st_ytdlp_no_formats");
    qualityStatus.className = "proc-status err";
    qualityRun.disabled = false;
    return;
  }
  const best = document.createElement("label");
  best.className = "fmt-row";
  const rb = document.createElement("input");
  rb.type = "radio";
  rb.name = "fmt";
  rb.value = "";
  rb.checked = true;
  const span = document.createElement("span");
  span.textContent = t("quality_best_label");
  best.append(rb, span);
  qualityList.appendChild(best);
  for (const f of formats) {
    const label = document.createElement("label");
    label.className = "fmt-row";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "fmt";
    radio.value = f.id;
    const s = document.createElement("span");
    s.textContent = `#${f.id} · ${f.ext || "?"} · ${f.note.slice(0, 90)}`;
    label.append(radio, s);
    qualityList.appendChild(label);
  }
  qualityStatus.textContent = `${formats.length} formatos disponibles.`;
  qualityStatus.className = "proc-status";
  qualityRun.disabled = false;
}

qualityRun.addEventListener("click", async () => {
  // Modo manifiesto (parseo propio, nivel 2): procesar con ffmpeg del host.
  if (manifestQualityItem) {
    const sel = qualityList.querySelector('input[name="mfmt"]:checked');
    const q = manifestQualityData.qualities.find((x) => x.id === sel?.value) || manifestQualityData.qualities[0];
    const item = manifestQualityItem;
    const audio = manifestQualityData.audio || null;
    const sourceUrl = manifestQualityData.sourceUrl || item.url;
    const native = manifestQualityData.native !== false;
    manifestQualityItem = null;
    manifestQualityData = null;
    qualityDialog.close();
    if (audio && audio.length) {
      // DASH con audio separado: mux ffmpeg vía companion. El companion se
      // decide por la RESPUESTA REAL del SW — nunca por el estado de caché
      // de herramientas (podía no estar inicializado y bloqueaba descargas
      // con companion presente).
      const bestAudio = audio.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
      statusText.textContent = t("st_dash_downloading", { label: q.label });
      const res = await chrome.runtime.sendMessage({
        type: "ffmpeg-op",
        url: q.url,
        op: "dash-merge",
        options: {
          videoUrl: q.url,
          audioUrl: bestAudio.url,
          filename: downloadName(item, visibleIndexOf(item)),
          videoSegments: buildSegList(q),
          audioSegments: buildSegList(bestAudio),
        },
      });
      if (!res?.ok) statusText.textContent = res?.error || t("err_dash_mux");
      return;
    }

    // HLS: variante con audio en pista SEPARADA (X/Twitter, YouTube Live) —
    // el navegador no puede muxearla → companion (decidido por respuesta real).
    if (q.audioUrl) {
      statusText.textContent = t("st_hls_mux_downloading_label", { label: q.label });
      const res = await chrome.runtime.sendMessage({
        type: "ffmpeg-op",
        url: q.url,
        op: "hls-dash",
        options: { audioUrl: q.audioUrl, filename: downloadName(item, visibleIndexOf(item)) },
      });
      if (!res?.ok) statusText.textContent = res?.error || t("err_manifest_process");
      return;
    }

    // Variante MUXED (audio+video en los segmentos): la RUTA RÁPIDA DEL
    // NAVEGADOR es la vía principal (entrega verificada); el companion solo
    // como fallback si falla.
    statusText.textContent = t("st_browser_fast_route", { label: q.label });
    const r = await runHlsFast(item, q.url);
    if (r?.ok) return;
    statusText.textContent = t("st_fast_retry_companion", { error: r?.error || "?" });
    const res = await chrome.runtime.sendMessage({
      type: "ffmpeg-op",
      url: q.url,
      op: "hls-dash",
      options: { sourceUrl, filename: downloadName(item, visibleIndexOf(item)) },
    });
    if (!res?.ok) statusText.textContent = res?.error || t("err_manifest_process");
    return;
  }

  // Modo yt-dlp (nivel 3): selector de formatos clásico.
  const selected = qualityList.querySelector('input[name="fmt"]:checked');
  const fmtId = selected ? selected.value : "";
  qualityDialog.close();
  statusText.textContent = t("st_ytdl_downloading", { name: downloadName(qualityItem, visibleIndexOf(qualityItem)), suffix: fmtId ? t("quality_format_suffix", { fmt: fmtId }) : t("quality_suffix_max") });
  const res = await chrome.runtime.sendMessage({
    type: "ytdl-download",
    url: qualityItem.url,
    filename: downloadName(qualityItem, visibleIndexOf(qualityItem)),
    format: fmtId,
  });
  if (!res?.ok) statusText.textContent = res?.error || t("err_ytdlp_launch");
});

// --- Postprocesado con ffmpeg nativo (vía host, sin WASM) ---
let procUrl = null;

const FFMPEG_OPS_NEEDING_QUALITY = new Set(["compress"]);

function populateProcSource() {
  procSource.textContent = "";
  const none = document.createElement("option");
  none.value = "";
  none.textContent = t("proc_choose_medium");
  procSource.appendChild(none);
  // El host descarga por URL: los blob: (memoria de la página) no son
  // procesables — se excluyen del selector en lugar de fallar después.
  const candidates = state.items.filter(
    (it) => (it.type === "image" || it.type === "video" || it.type === "audio") && !/^blob:/i.test(it.url)
  );
  for (const it of candidates) {
    const opt = document.createElement("option");
    opt.value = it.url;
    opt.textContent = `${itemName(it)} (${it.ext})`;
    procSource.appendChild(opt);
  }
  procUrl = "";
  procSource.value = "";
}

procOp.addEventListener("change", () => {
  procQualityField.hidden = !FFMPEG_OPS_NEEDING_QUALITY.has(procOp.value);
});

async function runProcessor() {
  if (!procUrl) {
    procStatus.textContent = t("err_proc_choose_first");
    procStatus.className = "proc-status err";
    return;
  }
  procRun.disabled = true;
  procBar.value = 0;
  procStatus.textContent = t("st_sending_native");
  procStatus.className = "proc-status busy";
  try {
    const res = await chrome.runtime.sendMessage({
      type: "ffmpeg-op",
      url: procUrl,
      op: procOp.value,
      options: { crf: Number(procQuality.value) || 28 },
    });
    if (!res?.ok) throw new Error(res?.error || "error");
    procStatus.textContent = t("st_downloading_processing_pc");
  } catch (err) {
    procStatus.textContent = `Error: ${err.message}`;
    procStatus.className = "proc-status err";
    procRun.disabled = false;
  }
}

btnProcess.addEventListener("click", () => {
  populateProcSource();
  procQualityField.hidden = !FFMPEG_OPS_NEEDING_QUALITY.has(procOp.value);
  procStatus.textContent = t("proc_status");
  procStatus.className = "proc-status";
  procBar.value = 0;
  procDialog.showModal();
});

procSource.addEventListener("change", () => {
  procUrl = procSource.value;
});

procRun.addEventListener("click", runProcessor);

// --- Diálogo de Descargas (cola local por chunks) ---
async function refreshDlDialog() {
  dlConcurrency.value = dlConcurrencyValue;
  renderDlJobs();
}

function dlRowBtn(label, fn) {
  const b = document.createElement("button");
  b.className = "chip-btn";
  b.textContent = label;
  b.addEventListener("click", fn);
  return b;
}

function renderDlJobs() {
  if (!dlDialog.open) return;
  const jobs = dlSummary();
  dlJobsEl.textContent = "";
  let sumReceived = 0;
  let sumTotal = 0;
  let done = 0;
  let failed = 0;
  for (const j of jobs) {
    sumReceived += j.received || 0;
    sumTotal += j.total || 0;
    if (j.status === "done") done++;
    if (j.status === "error") failed++;

    const job = dlJobs.get(j.id);
    const row = document.createElement("div");
    row.className = "dl-job";
    const head = document.createElement("div");
    head.className = "dl-job-head";
    const name = document.createElement("span");
    name.className = "dl-job-name";
    name.textContent = j.name;
    name.title = j.name;
    const st = document.createElement("span");
    st.className = "dl-job-status" + (j.status === "done" ? " done" : j.status === "error" ? " error" : j.status === "paused" ? " paused" : "");
    const size = j.total ? `${formatBytes(j.received)} / ${formatBytes(j.total)}` : formatBytes(j.received);
    if (j.live && (j.status === "downloading" || j.status === "queued")) {
      const elapsed = j.startedAt ? Math.max(0, Math.round((Date.now() - j.startedAt) / 1000)) : 0;
      const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
      const ss = String(elapsed % 60).padStart(2, "0");
      st.textContent = j.kind === "screenrec"
        ? `grabando pantalla · ${formatBytes(j.received)} · ${mm}:${ss}`
        : `grabando · ${formatBytes(j.received)} · ${j.segmentsLive} seg · ${mm}:${ss}`;
    } else {
      st.textContent = j.status === "done" ? "✓"
        : j.status === "error" ? `error: ${j.error || "?"}`
        : j.status === "paused" ? t("dl_paused_status", { size, pct: j.progress })
        : `${size} · ${j.progress}%`;
    }
    head.append(name, st);
    row.appendChild(head);
    const bar = document.createElement("progress");
    bar.value = j.progress || 0;
    bar.max = 100;
    if (j.live && (j.status === "downloading" || j.status === "queued")) {
      bar.hidden = true; // sin total conocido: el texto lleva el progreso
    }
    row.appendChild(bar);
    const actions = document.createElement("div");
    actions.className = "dl-job-actions";
    if (j.kind === "screenrec" && (j.status === "downloading" || j.status === "queued")) {
      actions.appendChild(dlRowBtn("Parar y guardar", () => { stopScreenRecord(false); }));
      actions.appendChild(dlRowBtn("Descartar", () => { dlCancel(job); }));
    } else if (j.live && (j.status === "downloading" || j.status === "queued")) {
      actions.appendChild(dlRowBtn("Parar y guardar", () => { dlPause(job); refreshDlDialog(); }));
    } else if (j.status === "downloading" || j.status === "queued") {
      actions.appendChild(dlRowBtn("Pausar", () => { dlPause(job); refreshDlDialog(); }));
    }
    if (j.status === "paused") {
      actions.appendChild(dlRowBtn("Reanudar", () => { dlResume(job); refreshDlDialog(); }));
      if (j.kind === "chunk" && job?.chunks?.some(Boolean)) {
        actions.appendChild(dlRowBtn("Guardar parcial", () => dlSavePartial(job).catch(() => {})));
      }
    }
    if ((j.status === "downloading" || j.status === "queued") && !j.live) {
      actions.appendChild(dlRowBtn("Cancelar", () => { dlCancel(job); refreshDlDialog(); }));
    }
    if ((j.kind === "hls" || j.kind === "dash") && (j._restoredSink || j._sinkTmp || j.sinkTmp) && (j.status === "paused" || j.status === "error")) {
      actions.appendChild(dlRowBtn("Guardar parcial", () => dlDeliverRestoredSink(job)));
    }
    if (j.status === "done" || j.status === "error") {
      actions.appendChild(dlRowBtn("Quitar", () => {
        if (job) {
          if (job._sinkTmp) dlRemoveOpfsTmp(job._sinkTmp).catch(() => {});
          if (job._restoredSink) dlRemoveOpfsTmp(job._restoredSink).catch(() => {});
          dlJobs.delete(job.id);
          dlCleanupJobStorage(job).catch(() => {});
        }
        dlBroadcast();
        refreshDlDialog();
      }));
    }
    if (j.status === "error" && j.url) {
      actions.appendChild(dlRowBtn("Reintentar", () => {
        // Con estado de chunks reanuda por rangos; si no, rearranca.
        if (job) dlResume(job);
        else dlStart({ url: j.url, filename: j.name });
        refreshDlDialog();
      }));
    }
    if (actions.childElementCount > 0) row.appendChild(actions);
    dlJobsEl.appendChild(row);
  }
  const pct = sumTotal > 0 ? Math.round((sumReceived / sumTotal) * 100) : 0;
  dlTotalBar.value = pct;
  dlTotalText.textContent = t("dl_total_summary", { done, failed, pct });
}

btnDl.addEventListener("click", async () => {
  dlDialog.showModal();
  await refreshDlDialog();
  renderDlJobs();
});

dlConcurrency.addEventListener("change", async () => {
  dlConcurrencyValue = Math.max(1, Math.min(8, Number(dlConcurrency.value) || 3));
  dlConcurrency.value = dlConcurrencyValue;
  await chrome.storage.local.set({ dlConcurrency: dlConcurrencyValue });
  refreshDlDialog();
});

// --- Comunicación con el service worker ---
// Coalescencia de requestState: SPAs y previews (lightbox de imágenes,
// carruseles) disparan onUpdated en ráfaga; cada petición ponía skeletons y
// relanzaba el ciclo de carga. Las peticiones concurrentes se fusionan en UNA
// (con re-ejecución final si llegó alguna durante el vuelo).
let stateReqInFlight = false;
let stateReqQueued = false;

async function requestState() {
  if (stateReqInFlight) {
    stateReqQueued = true;
    return;
  }
  stateReqInFlight = true;
  loading = true;
  render();
  statusText.textContent = t("scanning");
  let res = null;
  try {
    res = await withTimeout(chrome.runtime.sendMessage({ type: "get-state", tabId: state.tabId }), 8000);
  } catch {
    res = null;
  }
  stateReqInFlight = false;
  if (res && Array.isArray(res.items)) {
    setItems(res.items);
    await applyPersistedSelection();
    state.reachable = !!res.reachable;
    statusText.textContent = res.reachable
      ? `${t("st_detected_count", { n: state.items.length })}`
      : "";
  } else {
    // El SW no respondió (MV3 dormido, recarga de extensión…). NO se vacían
    // los items: conservar el último estado conocido evita el "Sin resultados"
    // falso con contador lleno.
    if (state.items.length > 0) {
      statusText.textContent = t("st_sw_unreachable_show", { n: state.items.length });
    } else {
      statusText.textContent = t("st_sw_unreachable_none");
    }
  }
  loading = false;
  render();
  if (stateReqQueued) {
    stateReqQueued = false;
    requestState();
  }
}

function populateExtOptions() {
  const exts = new Set(state.items.map((it) => it.ext).filter(Boolean));
  const doms = new Set(state.items.map((it) => it.domain).filter(Boolean));
  // Reconstruir el <select> y el datalist en cada broadcast era trabajo en
  // vano cuando el conjunto no cambia (la firma lo evita; el valor elegido
  // se conserva porque no tocamos los nodos si la firma coincide).
  const sig = [...exts].sort().join(",") + "|" + [...doms].sort().join(",");
  if (sig === populateExtOptions._sig) return;
  populateExtOptions._sig = sig;
  fExt.textContent = "";
  const all = document.createElement("option");
  all.value = "";
  all.textContent = t("ext_all");
  fExt.appendChild(all);
  for (const e of [...exts].sort()) {
    const opt = document.createElement("option");
    opt.value = e;
    opt.textContent = e;
    fExt.appendChild(opt);
  }
  fExt.value = viewPrefs.fExt || "";
  if (fExt.value && !exts.has(fExt.value)) viewPrefs.fExt = "";

  // Datalist de dominios conocidos para el filtro de dominio.
  domainList.textContent = "";
  for (const d of doms) {
    const opt = document.createElement("option");
    opt.value = d;
    domainList.appendChild(opt);
  }
}

async function refreshNativeStatus() {
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ type: "native-healthcheck" });
  } catch {
    res = null;
  }
  if (res?.status) state.native = res.status;
  renderNativeChip();
  renderTools();
}

function renderNativeChip() {
  if (!state.native.installed) {
    nativeChip.hidden = false;
    // textContent, nunca innerHTML con datos del host (yt.version es texto de
    // un binario externo: dentro de un innerHTML sería script en el panel).
    const dotOff = document.createElement("span");
    dotOff.className = "chip-status-dot off";
    nativeChip.replaceChildren(dotOff, document.createTextNode("Companion: inactivo"));
    nativeChip.classList.add("off");
    return;
  }
  nativeChip.hidden = false;
  nativeChip.classList.remove("off");
  const yt = toolInfo("yt-dlp");
  const ff = toolInfo("ffmpeg");
  const ytOk = yt.status === "installed" || yt.legacy;
  const ffOk = ff.status === "installed" || ff.legacy;
  const dotOn = document.createElement("span");
  dotOn.className = "chip-status-dot on";
  nativeChip.replaceChildren(
    dotOn,
    document.createTextNode(`yt-dlp ${ytOk ? (yt.version || "✓") : "no"} · ffmpeg ${ffOk ? "✓" : "no"}`)
  );
  // Coherencia con ytOk: un yt-dlp "legacy" (del sistema) SÍ funciona — el
  // botón no debe quedar oculto como con status !== "installed" a secas.
  btnYtdl.hidden = !(ytOk);
}

// --- Dialogo de Herramientas (auto-gestion de yt-dlp / ffmpeg) ---
const toolsDialog = document.getElementById("toolsDialog");
const toolsPath = document.getElementById("toolsPath");

const TOOL_LABELS = { "yt-dlp": "yt-dlp", ffmpeg: "ffmpeg" };

async function openToolsDialog() {
  toolsDialog.showModal();
  for (const tool of ["yt-dlp", "ffmpeg"]) setToolProgress(tool, null);
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ type: "native-tools-status" });
  } catch {
    res = null;
  }
  if (res?.status) state.native = res.status;
  renderTools();
  refreshNativeStatus();
}

function setToolProgress(tool, value) {
  const bar = document.getElementById(`bar-${tool}`);
  const phase = document.getElementById(`phase-${tool}`);
  if (value === null || value === undefined) {
    bar.hidden = true;
    phase.textContent = "";
    return;
  }
  bar.hidden = false;
  bar.value = value;
}

function renderTools() {
  if (!toolsDialog.open) return;
  const banner = document.getElementById("companionBanner");
  const title = document.getElementById("companionStatusTitle");
  const desc = document.getElementById("companionStatusDesc");
  const pulse = document.getElementById("companionPulse");

  const btnReconnect = document.getElementById("btnReconnectHost");

  if (!state.native.installed) {
    if (banner) banner.className = "companion-banner disconnected";
    if (title) title.textContent = "Operant Companion: No detectado";
    if (desc) desc.textContent = "Descarga operant-host.exe desde la página de Releases del repositorio y ábrelo con doble clic para activar yt-dlp y ffmpeg sin consola.";
    if (pulse) pulse.className = "companion-pulse off";
    if (btnReconnect) btnReconnect.hidden = false;
  } else {
    if (banner) banner.className = "companion-banner connected";
    if (title) title.textContent = "Operant Companion: Conectado (Rust)";
    if (desc) desc.textContent = t("st_companion_linked");
    if (pulse) pulse.className = "companion-pulse on";
    if (btnReconnect) btnReconnect.hidden = true;
  }

  for (const tool of ["yt-dlp", "ffmpeg"]) {
    const info = toolInfo(tool);
    const stateEl = document.getElementById(`state-${tool}`);
    const btn = document.getElementById(`btn-${tool}`);
    const uninstBtn = document.getElementById(`btn-uninstall-${tool}`);
    const note = document.getElementById(`note-${tool}`);
    const phase = document.getElementById(`phase-${tool}`);

    if (uninstBtn) uninstBtn.hidden = true;

    if (!state.native.installed) {
      stateEl.textContent = t("tools_host_missing");
      stateEl.className = "tool-state err";
      btn.hidden = true;
      note.textContent = t("tools_host_hint");
      continue;
    }
    if (info.unknown && !info.installed && !info.version) {
      stateEl.textContent = t("tools_not_detected");
      stateEl.className = "tool-state warn";
      btn.hidden = false;
      btn.textContent = t("btn_install");
      btn.disabled = false;
      note.textContent = t("tools_install_in_bin");
      continue;
    }
    if (info.status !== "installed") {
      stateEl.textContent = t("tools_not_installed");
      stateEl.className = "tool-state err";
      btn.hidden = false;
      btn.textContent = t("btn_install");
      btn.disabled = false;
      note.textContent = info.latestVersion ? t("tools_latest_version", { v: info.latestVersion }) : t("tools_install_in_bin");
      continue;
    }

    const isApp = info.source === "app";
    stateEl.textContent = t("tools_version_source", { version: info.version || "?", source: isApp ? "Operant" : t("tools_system") });
    stateEl.className = "tool-state ok";

    // Si fue instalado por Operant en ~/Operant/bin/, mostrar opción de desinstalar.
    // Si ya estaba en el PC del usuario (sistema/PATH), NO desinstalar y señalarlo con claridad.
    if (isApp) {
      if (uninstBtn) {
        uninstBtn.hidden = false;
        uninstBtn.disabled = false;
      }
    }

    if (info.updateAvailable && info.latestVersion) {
      stateEl.textContent = t("tools_update_available", { version: info.version, latest: info.latestVersion });
      stateEl.className = "tool-state warn";
      btn.hidden = false;
      btn.textContent = t("tools_update_btn");
      btn.disabled = false;
      note.textContent = isApp ? t("tools_installed_by_operant") : t("tools_detected_path");
    } else if (info.updateCheckError) {
      stateEl.textContent = t("tools_version_no_check", { version: info.version });
      stateEl.className = "tool-state warn";
      btn.hidden = true;
      note.textContent = isApp ? t("tools_installed_by_operant") : t("tools_detected_path");
    } else if (isApp && tool === "ffmpeg") {
      btn.hidden = false;
      btn.textContent = t("tools_reinstall_btn");
      btn.disabled = false;
      note.textContent = t("tools_installed_by_operant");
    } else {
      btn.hidden = true;
      note.textContent = isApp ? t("tools_installed_by_operant") : t("tools_detected_path");
    }
    if (phase.textContent && !phase.textContent.includes("desinstalado")) setToolProgress(tool, 0);
  }
}

async function toolAction(tool, action) {
  const btn = document.getElementById(`btn-${tool}`);
  const uninstBtn = document.getElementById(`btn-uninstall-${tool}`);
  if (btn) btn.disabled = true;
  if (uninstBtn) uninstBtn.disabled = true;
  setToolProgress(tool, 1);
  const phaseEl = document.getElementById(`phase-${tool}`);
  if (phaseEl) {
    phaseEl.textContent = action === "uninstall" ? t("tools_phase_uninstall") : action === "install" ? t("tools_phase_download") : t("tools_phase_update");
    phaseEl.style.color = "";
  }
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ type: "native-tool-action", action, tool });
  } catch {
    res = null;
  }
  if (!res?.ok) {
    if (phaseEl) {
      phaseEl.textContent = res?.error || t("err_host_comm");
      phaseEl.style.color = "var(--danger)";
    }
    if (btn) btn.disabled = false;
    if (uninstBtn) uninstBtn.disabled = false;
  }
}

document.getElementById("btn-yt-dlp").addEventListener("click", () => {
  const info = toolInfo("yt-dlp");
  toolAction("yt-dlp", info.status === "installed" ? "update" : "install");
});
document.getElementById("btn-ffmpeg").addEventListener("click", () => {
  const info = toolInfo("ffmpeg");
  toolAction("ffmpeg", info.status === "installed" ? "update" : "install");
});

const btnUninstallYtdl = document.getElementById("btn-uninstall-yt-dlp");
if (btnUninstallYtdl) {
  btnUninstallYtdl.addEventListener("click", () => toolAction("yt-dlp", "uninstall"));
}
const btnUninstallFfmpeg = document.getElementById("btn-uninstall-ffmpeg");
if (btnUninstallFfmpeg) {
  btnUninstallFfmpeg.addEventListener("click", () => toolAction("ffmpeg", "uninstall"));
}

nativeChip.addEventListener("click", openToolsDialog);

async function retargetTab() {
  // En tests (headless) `pin` fija el tabId objetivo: un número lo usa tal
  // cual; `true` busca la pestaña de contenido (la que no es el propio panel).
  const pinned = window.__operant?.pin;
  let tab = null;
  if (typeof pinned === "number") {
    state.tabId = pinned;
  } else {
    try {
      if (pinned === true) {
        const all = await chrome.tabs.query({});
        const panelUrl = chrome.runtime.getURL("panel/panel.html");
        tab = all.find((t) => t.id !== chrome.tabs.TAB_ID_NONE && !t.url?.startsWith(panelUrl) && !t.url?.startsWith("chrome://")) || null;
      } else {
        [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      }
    } catch {
      tab = null;
    }
    state.tabId = tab?.id ?? null;
    state.pageUrl = tab?.url || "";
    console.log(`[operant-panel] retargetTab -> state.tabId=${state.tabId} (pin=${window.__operant?.pin})`);
  }
  if (state.tabId === null) {
    state.items = [];
    loading = false;
    render();
    return;
  }
  await requestState();
}

// Re-aim al cambiar de pestaña activa: el side panel debe seguir a la pestaña
// que el usuario tiene delante, no quedarse mirando la anterior.
chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (window.__operant?.pin) return; // tests fijan el tab
  state.tabId = tabId;
  chrome.tabs.get(tabId).then((t) => { state.pageUrl = t?.url || ""; }).catch(() => {});
  loading = true;
  render();
  requestState();
});

// Re-aim al navegar dentro de la pestaña (también cubre el caso de que la
// pestaña cambie de URL sin recarga del panel). SIN borrado por "loading":
// las SPAs/previews disparan onUpdated en ráfaga y ese wipe+bucle era el
// ciclo de carga. La limpieza autoritativa al navegar la hace el SW
// (mensaje tab-navigated, webNavigation.onCommitted). Los cambios de URL
// (pushState) refrescan el estado con debounce.
let navRefreshTimer = null;

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (window.__operant?.pin) return;
  if (tabId !== state.tabId) return;
  if (changeInfo.url) {
    state.pageUrl = changeInfo.url;
    clearTimeout(navRefreshTimer);
    navRefreshTimer = setTimeout(requestState, 500);
  }
});

// --- Eventos de UI ---

// Modo grabación: captura los buffers MSE del reproductor de la pestaña y los
// ensambla con ffmpeg del host nativo. Estado gestionado por el SW.
let recState = "idle";
// Id de la petición `rec-end` que lanzó el ensamblado con ffmpeg, o null si no
// hay ninguno (o si el host es viejo y no devuelve ids). Ver el manejador de
// mensajes "native".
let recAssembleJobId = null;

// --- Grabación de pantalla de la pestaña (fallback sin stream) ---
// Cuando la página no expone un stream descargable ni buffers MSE (player
// opaco, canvas, WebRTC), tabCapture + MediaRecorder capturan la pestaña
// tal cual se ve. Es el fallback que usan los competidores (FetchV entre
// ellos); la extracción MSE/yt-dlp sigue siendo la vía primaria por calidad.
// El permiso tabCapture es OPCIONAL: se pide en el gesto del clic y sin
// concederlo el resto de la extensión funciona igual.
let screenRec = null;

function screenRecMime() {
  const candidates = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"];
  try {
    return candidates.find((m) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) || null;
  } catch {
    return null;
  }
}

async function startScreenRecord() {
  if (screenRec) {
    stopScreenRecord(false);
    return;
  }
  if (typeof MediaRecorder === "undefined") {
    statusText.textContent = t("sr_unavailable");
    return;
  }
  // El permiso va PRIMERO: concede el namespace chrome.tabCapture (sin él
  // ni siquiera existe, como chrome.cookies) y debe pedirse en el gesto.
  // activeTab acompaña: sin invocación vigente en la pestaña, capture()
  // rechaza ("Extension has not been invoked for the current page").
  let granted = false;
  try {
    granted = await chrome.permissions.contains({ permissions: ["tabCapture", "activeTab"] }).catch(() => false);
    if (!granted) granted = await chrome.permissions.request({ permissions: ["tabCapture", "activeTab"] });
  } catch {
    granted = false;
  }
  if (!granted) {
    statusText.textContent = t("sr_denied");
    return;
  }
  if (!chrome.tabCapture?.capture) {
    statusText.textContent = t("sr_unavailable");
    return;
  }
  const mime = screenRecMime();
  if (!mime) {
    statusText.textContent = t("sr_no_format");
    return;
  }
  const stream = await new Promise((resolve, reject) => {
    let settled = false;
    const done = (v, e) => {
      if (settled) return;
      settled = true;
      if (e) reject(e);
      else resolve(v);
    };
    try {
      const p = chrome.tabCapture.capture({ audio: true, video: true }, (s) => {
        if (chrome.runtime.lastError) done(null, new Error(chrome.runtime.lastError.message));
        else if (s) done(s);
      });
      if (p && typeof p.then === "function") p.then((s) => done(s), (e) => done(null, e));
    } catch (e) {
      done(null, e);
    }
  }).catch((e) => {
    statusText.textContent = t("sr_capture_failed", { error: String(e?.message || e) });
    return null;
  });
  if (!stream) return;

  // Destino OPFS en streaming (mismo patrón que chunks/HLS): los fragmentos
  // del MediaRecorder se escriben según llegan; la RAM no acumula la grabación.
  let writable = null;
  let tmpHandle = null;
  let tmpName = null;
  let rootDir = null;
  try {
    const root = await navigator.storage.getDirectory();
    rootDir = await root.getDirectoryHandle("operant-screenrec", { create: true });
    tmpName = `rec-${Date.now()}.tmp`;
    tmpHandle = await rootDir.getFileHandle(tmpName, { create: true });
    writable = await tmpHandle.createWritable();
  } catch {
    writable = null; // sin OPFS: partes en RAM como respaldo
  }

  const ext = mime.includes("mp4") ? "mp4" : "webm";
  const job = {
    id: dlNextId++,
    url: state.pageUrl || "",
    name: `pantalla-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${ext}`,
    status: "downloading",
    received: 0,
    total: 0,
    error: null,
    dnrUrl: null,
    indicator: null,
    kind: "screenrec",
    ac: new AbortController(),
    paused: false,
    failed: false,
    cancelled: false,
    chunks: null,
    count: 0,
    nextChunk: 0,
    item: null,
    hostsTouched: null,
    persistId: null,
    live: true,
    startedAt: Date.now(),
    segmentsLive: 0,
  };
  dlJobs.set(job.id, job);

  const rec = {
    job,
    stream,
    recorder: null,
    writable,
    tmpHandle,
    tmpName,
    rootDir,
    parts: writable ? null : [],
    writeChain: Promise.resolve(),
    discard: false,
    stopped: null,
  };
  let recorder;
  try {
    recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 12000000 });
  } catch (e) {
    stream.getTracks().forEach((tr) => { try { tr.stop(); } catch {} });
    dlJobs.delete(job.id);
    statusText.textContent = t("sr_recorder_init_failed", { error: String(e?.message || e) });
    return;
  }
  rec.recorder = recorder;
  rec.stopped = new Promise((res) => { recorder.onstop = () => res(); });
  recorder.ondataavailable = (e) => {
    if (!e.data || e.data.size === 0 || rec.discard) return;
    job.received += e.data.size;
    if (writable) {
      rec.writeChain = rec.writeChain.then(() => writable.write(e.data)).catch(() => {});
    } else {
      rec.parts.push(e.data);
    }
    dlBroadcast();
  };
  recorder.onerror = () => { job.error = t("sr_recorder_error"); };
  screenRec = rec;
  btnScreenRec.classList.add("recording");
  btnScreenRec.setAttribute("aria-pressed", "true");
  statusText.textContent = t("sr_recording_hint");
  try {
    recorder.start(1000);
  } catch (e) {
    screenRec = null;
    stream.getTracks().forEach((tr) => { try { tr.stop(); } catch {} });
    dlJobs.delete(job.id);
    statusText.textContent = t("sr_start_failed", { error: String(e?.message || e) });
    return;
  }
  dlBroadcast();
}

async function stopScreenRecord(discard) {
  const rec = screenRec;
  if (!rec) return;
  screenRec = null;
  rec.discard = !!discard;
  btnScreenRec.classList.remove("recording");
  btnScreenRec.setAttribute("aria-pressed", "false");
  const job = rec.job;
  try {
    if (rec.recorder && rec.recorder.state !== "inactive") rec.recorder.stop();
  } catch {}
  await rec.stopped.catch(() => {});
  await rec.writeChain;
  rec.stream?.getTracks?.().forEach((tr) => { try { tr.stop(); } catch {} });
  const cleanupTmp = async () => {
    try {
      if (rec.rootDir && rec.tmpName) await rec.rootDir.removeEntry(rec.tmpName);
    } catch {}
  };
  if (discard || job.cancelled) {
    try { await rec.writable?.abort(); } catch {}
    await cleanupTmp();
    job.status = "error";
    job.error = t("sr_discarded");
    dlBroadcast();
    refreshDlDialog();
    return;
  }
  job.status = "assembling";
  dlBroadcast();
  try {
    let blob;
    if (rec.writable && rec.tmpHandle) {
      await rec.writable.close();
      rec.writable = null;
      blob = await rec.tmpHandle.getFile();
    } else {
      blob = new Blob(rec.parts || [], { type: rec.recorder?.mimeType || "video/webm" });
    }
    if (!blob || blob.size === 0) throw new Error(t("sr_empty"));
    job.received = blob.size;
    job.total = blob.size;
    await dlDeliver(blob, job);
    job.status = "done";
    recordJobHistory(job);
    statusText.textContent = t("sr_saved", { name: job.finalName || job.name, size: formatBytes(blob.size) });
  } catch (e) {
    job.status = "error";
    job.error = String(e?.message || e);
    statusText.textContent = t("sr_save_failed", { error: job.error });
  }
  await cleanupTmp();
  dlBroadcast();
  refreshDlDialog();
}

// Visible donde puede funcionar: OJO, sin el permiso concedido el namespace
// chrome.tabCapture ni existe (mismo patrón que chrome.cookies), así que
// detectar por su presencia lo ocultaría para siempre. En Chromium el botón
// se muestra y el permiso se pide al clic; en Firefox (sin tabCapture) ni
// aparece. Si MediaRecorder faltara, tampoco hay nada que ofrecer.
btnScreenRec.hidden =
  typeof MediaRecorder === "undefined" ||
  (typeof navigator !== "undefined" && /Firefox\//.test(navigator.userAgent));
btnScreenRec.addEventListener("click", () => {
  if (screenRec) stopScreenRecord(false);
  else startScreenRecord().catch(() => {});
});

btnRecord.addEventListener("click", async () => {
  if (recState === "recording" || recState === "starting") {
    chrome.runtime.sendMessage({ type: "record-stop" }).catch(() => {});
    statusText.textContent = t("st_rec_stopping");
    return;
  }
  if (recState !== "idle") return; // transfiriendo/ensamblando: no tocar
  const r = await chrome.runtime
    .sendMessage({ type: "record-start", tabId: state.tabId })
    .catch((e) => ({ ok: false, error: String(e) }));
  if (!r?.ok) {
    statusText.textContent = r?.error || t("st_rec_start_failed");
  }
});

btnRefresh.addEventListener("click", async () => {
  statusText.textContent = "Re-escaneando…";
  // Barra de progreso real: force-rescan hace fluir done/total del content script.
  clearTimeout(scanHideTimer);
  scanBar.hidden = false;
  scanFill.style.width = "0%";
  scanText.textContent = "Analizando…";
  scanHideTimer = setTimeout(() => { scanBar.hidden = true; }, 6000);
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ type: "request-scan", tabId: state.tabId });
  } catch {
    res = null;
  }
  if (res && Array.isArray(res.items)) {
    setItems(res.items);
    statusText.textContent = `${t("st_detected_count", { n: state.items.length })}`;
    render();
  } else {
    statusText.textContent = t("st_rescan_failed");
  }
});

btnStopScan.addEventListener("click", async () => {
  btnStopScan.hidden = true;
  scanText.textContent = "Deteniendo…";
  try {
    await chrome.tabs.sendMessage(state.tabId, { type: "cancel-scan" });
  } catch {
    /* content script no responde (página cerrada o en otra pestaña) */
  }
  scanBar.hidden = true;
});

btnAuto.addEventListener("change", async () => {
  try {
    await chrome.runtime.sendMessage({ type: "set-auto", value: btnAuto.checked });
  } catch {
    /* SW inalcanzable */
  }
});

btnZip.addEventListener("click", downloadZip);

btnYtdl.addEventListener("click", () => {
  const first = sortedItems().find((it) => it.type === "video" || it.type === "audio");
  if (first) downloadWithYtdl(first);
});
btnYtdl.hidden = true;

fColorTol.addEventListener("input", () => {
  colorTolVal.textContent = `${fColorTol.value}%`;
  viewPrefs.colorTol = Number(fColorTol.value) || 30;
  clearTimeout(fColorTol._t);
  fColorTol._t = setTimeout(() => {
    saveViewPrefs();
    render();
  }, 80);
});

for (const el of [search, fMinSize, fExt, fDomain, fMinW, fMinH, fNamePattern, fMaxSize, fOrient, fMaxW, fMaxH, fDurMin, fDurMax, fSource, chkColor, fColor]) {
  el.addEventListener("input", () => {
    clearTimeout(render._t);
    render._t = setTimeout(() => {
      saveViewPrefs();
      render();
    }, 80);
  });
}

{
  const tabListEl = document.querySelector('[role="tablist"]');
  if (tabListEl) {
    document.querySelectorAll(".tab").forEach((b) => {
      b.tabIndex = b.classList.contains("active") ? 0 : -1;
    });
    tabListEl.addEventListener("keydown", (ev) => {
      const tabs = [...tabListEl.querySelectorAll(".tab")];
      const i = tabs.indexOf(document.activeElement);
      if (i < 0) return;
      let n = null;
      if (ev.key === "ArrowRight") n = tabs[(i + 1) % tabs.length];
      else if (ev.key === "ArrowLeft") n = tabs[(i - 1 + tabs.length) % tabs.length];
      else if (ev.key === "Home") n = tabs[0];
      else if (ev.key === "End") n = tabs[tabs.length - 1];
      if (!n) return;
      ev.preventDefault();
      n.focus();
      n.click();
    });
  }
  grid.addEventListener("keydown", (ev) => {
    const cards = [...grid.querySelectorAll(".card:not(.skeleton)")];
    if (!cards.length) return;
    const card = ev.target.closest?.(".card");
    if (!card) {
      if (ev.key === "ArrowDown" || ev.key === "ArrowRight") {
        ev.preventDefault();
        cards[0].focus();
      }
      return;
    }
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      card.click();
      return;
    }
    const i = cards.indexOf(card);
    if (i < 0) return;
    let n = null;
    if (ev.key === "ArrowRight" || ev.key === "ArrowDown") n = cards[i + 1] || cards[0];
    else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") n = cards[i - 1] || cards[cards.length - 1];
    else if (ev.key === "Home") n = cards[0];
    else if (ev.key === "End") n = cards[cards.length - 1];
    if (n) {
      ev.preventDefault();
      n.focus();
    }
  });
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => {
      b.classList.remove("active");
      b.setAttribute("aria-selected", "false");
      b.tabIndex = -1;
    });
    btn.tabIndex = 0;
    btn.classList.add("active");
    btn.setAttribute("aria-selected", "true");
    state.tab = btn.dataset.tab;
    saveViewPrefs();
    render({ preserveScroll: false }); // cambiar de pestaña = volver arriba
  });
});

// --- Petición de tamaños faltantes (resuelve el "…" persistente) ---
let sizeReqInFlight = false;
let sizeReqRetries = 0;
let sizeReqCooldownUntil = 0; // evita bucles: tras agotar reintentos, esperar

async function requestMissingSizes() {
  if (sizeReqInFlight) return;
  if (Date.now() < sizeReqCooldownUntil) return; // cooldown tras reintentos agotados
  sizeReqInFlight = true;
  try {
    const res = await withTimeout(
      chrome.runtime.sendMessage({ type: "get-missing-sizes", tabId: state.tabId }),
      15000
    );
    if (res && Array.isArray(res.items)) {
      // Fusión por URL, NUNCA reemplazo de la lista: la respuesta del SW es
      // una foto anterior de su estado y puede no contener items que el
      // panel ya conoce (o contener un subconjunto tras enriquecer solo
      // una tanda). Reemplazar descartaba items en silencio —medido en la
      // auditoría: 26 items inyectados quedaban en 8 tras esta respuesta—.
      const byUrl = new Map(res.items.map((i) => [i.url, i]));
      let changed = false;
      for (const it of state.items) {
        const r = byUrl.get(it.url);
        if (!r) continue;
        // Nunca degradar un tamaño CONOCIDO: si el SW no pudo enriquecer
        // (sizeKB=0/desconocido) y el panel ya tenía el tamaño real del
        // escaneo, gana el conocido. (Medido: iconos de 2-7KB quedaban en
        // "desconocido" y el filtro <10KB dejaba de ocultarlos.)
        const knownHere = it.sizeKB !== null && it.sizeKB !== undefined && it.sizeKB > 0 && !it.sizeUnknown;
        if (!knownHere && r.sizeKB !== null && r.sizeKB !== undefined && r.sizeKB !== it.sizeKB) {
          it.sizeKB = r.sizeKB;
          changed = true;
        }
        if (!knownHere && r.sizeBytes && r.sizeBytes !== it.sizeBytes) {
          it.sizeBytes = r.sizeBytes;
          changed = true;
        }
        if (!knownHere && r.sizeUnknown !== undefined && r.sizeUnknown !== it.sizeUnknown) {
          it.sizeUnknown = r.sizeUnknown;
          changed = true;
        }
      }
      if (changed) applyPersistedSelection().then(applyStateUpdate);
      // Si quedan nulls y aún no hemos reintentado mucho, volver a pedir:
      // algunos tardan (GET pesado) o entraron tarde.
      const stillNull = state.items.filter((i) => i.sizeKB === null && !i.sizeUnknown).length;
      if (stillNull > 0 && sizeReqRetries < 3) {
        sizeReqRetries++;
        setTimeout(() => {
          sizeReqInFlight = false;
          requestMissingSizes();
        }, 2000);
        return;
      }
      sizeReqRetries = 0;
      // Quedan nulls tras agotar reintentos: cooldown para no martillear.
      if (stillNull > 0) sizeReqCooldownUntil = Date.now() + 15000;
    }
  } catch {
    /* SW inalcanzable o timeout: los "…" quedan como estaban */
  } finally {
    sizeReqInFlight = false;
  }
}

// --- Observador de scroll para lazy-render ---
const observer = new IntersectionObserver(
  (entries) => {
    if (entries.some((e) => e.isIntersecting)) {
      // Snapshot fijo del ciclo de render actual (ver render()).
      const visible = state.visibleList || sortedItems();
      if (state.rendered < visible.length) renderChunk(visible);
    }
  },
  { root: grid, rootMargin: "400px" }
);

// --- Listener del service worker (actualizaciones en vivo) ---
let stateRenderTimer = null;

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === "screenrec-start") {
    if (!screenRec) startScreenRecord().catch(() => {});
    return;
  }
  if (msg.type === "fast-progress") {
    // Progreso de la ruta rápida ejecutada EN EL SW (fallback del overlay):
    // solo reflejar en la barra de estado; los jobs del panel llevan su progreso.
    if (msg.total > 0) {
      statusText.textContent = t("st_sw_fast_progress", { done: msg.done, total: msg.total });
    }
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "download-blob") {
    // El SW reenvía un blob capturado DESDE LA PÁGINA (con validación de cabecera
    // Referer). El panel tiene URL.createObjectURL y chrome.downloads.
    // El SW ahora descarga él mismo con data URL (no envía chunks al panel);
    // este receptor queda por compatibilidad con flujos antiguos que enviaban
    // un array plano pequeño o un data URL.
    (async () => {
      try {
        const data = msg.data;
        // Cota previa a la conversión (este sink legacy convierte en el panel).
        if ((Array.isArray(data) && data.length > 128 * 1024 * 1024) || (typeof data === "string" && data.length > 175 * 1024 * 1024)) {
          throw new Error(t("err_blob_limit"));
        }
        const mime = msg.mime || "application/octet-stream";
        let bytes;
        if (data instanceof ArrayBuffer) {
          bytes = new Uint8Array(data);
        } else if (data instanceof Uint8Array) {
          bytes = data;
        } else if (Array.isArray(data)) {
          bytes = Uint8Array.from(data);
        } else if (ArrayBuffer.isView(data)) {
          bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        } else if (typeof data === "string" && /^data:/.test(data)) {
          // Fallback data URL (SW sin panel vivo): reconstruir desde base64.
          const comma = data.indexOf(",");
          const b64 = data.slice(comma + 1);
          const bin = atob(b64);
          bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        } else {
          throw new Error(t("err_blob_format"));
        }
        const blob = new Blob([bytes], { type: mime });
        await dlDeliverBlob(blob, msg.filename || "descarga.mp4");
        statusText.textContent = t("st_page_session_done");
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true; // respuesta asíncrona
  }
  if (msg.type === "state-updated" && msg.tabId === state.tabId) {
    loading = false; // datos reales: los skeletons nunca se quedan colgados
    // Aislamiento del seam de tests: si setState inyectó un estado (solo con
    // ?operant-debug + pin), los broadcasts del SW no lo pisan a mitad de un
    // check — era la causa de la intermitencia del filtro <10KB en la
    // auditoría (el SW reponía los items reales de la pestaña).
    if (window.__operant?.pin && state._testInjected) return;
    setItems(msg.items || []);
    // Render ATÓMICO y debounced: si la lista visible no cambió, cero DOM;
    // si solo se añadieron items, append incremental; nunca un reset ciego.
    clearTimeout(stateRenderTimer);
    stateRenderTimer = setTimeout(() => {
      applyPersistedSelection().then(applyStateUpdate);
    }, 250);
    statusText.textContent = `${t("st_detected_count", { n: state.items.length })}`;
    if (!scanBar.hidden) {
      scanFill.style.width = "100%";
      const count = state.items.length;
      scanText.textContent = t(count === 1 ? "scan_done_one" : "scan_done_many", { n: count });
      clearTimeout(scanHideTimer);
      scanHideTimer = setTimeout(() => { scanBar.hidden = true; }, 450);
    }
    // Si quedan tamaños sin resolver, pedirlos al SW (resuelve el "…").
    if ((msg.items || []).some((i) => i.sizeKB === null)) requestMissingSizes();
    return;
  }
  if (msg.type === "tab-navigated" && msg.tabId === state.tabId) {
    // La página navegó: limpiar la vista para no mostrar caché de la URL vieja
    // mientras el nuevo escaneo puebla. Los datos frescos llegan vía state-updated.
    console.log(`[operant-panel] tab-navigated tabId=${msg.tabId} url=${(msg.url || "").slice(0, 80)}`);
    state.items = [];
    loading = true;
    render();
    statusText.textContent = t("st_scanning_new_page");
    return;
  }
  if (msg.type === "scan-progress" && msg.tabId === state.tabId) {
    showScanProgress(Number(msg.done) || 0, Number(msg.total) || 0, msg.phase, typeof msg.found === "number" ? msg.found : undefined);
    return;
  }
  if (msg.type === "rec") {
    // Estado del modo grabación (buffers MSE → host nativo).
    recState = msg.state || "idle";
    // `jobId` es el id de la petición `rec-end` que lanzó el ensamblado. Los
    // mensajes que lleguen con ese id son del ensamblado; el resto son de
    // descargas en curso y no deben escribirse en la barra de la grabación.
    recAssembleJobId = msg.jobId || null;
    btnRecord.classList.toggle("recording", recState === "recording" || recState === "starting");
    btnRecord.setAttribute("aria-pressed", String(recState === "recording" || recState === "starting"));
    if (recState === "starting") statusText.textContent = t("rec_starting");
    else if (recState === "recording") statusText.textContent = `Grabando… ${formatBytes(msg.bytes || 0)} · ${msg.segments || 0} segmentos`;
    else if (recState === "transferring") statusText.textContent = t("rec_delivering");
    else if (recState === "assembling") statusText.textContent = t("rec_assembling");
    else if (recState === "error") {
      statusText.textContent = t("rec_error", { message: msg.message || t("error_word") });
      recState = "idle";
    } else if (recState === "idle") statusText.textContent = "";
    return;
  }
  if (msg.type === "native") {
    const m = msg.msg || msg;
    // Un mensaje es del ensamblado de la grabación si su `id` es el de la
    // petición `rec-end` que lo lanzó.
    //
    // Antes la condición era solo `recState === "assembling"`, y eso atendía
    // CUALQUIER `ffmpeg-progress` que llegara: el de una descarga en curso
    // escribía "Ensamblando grabación… 40%" en la barra de estado. Y al revés:
    // si `recState` ya había vuelto a "idle" mientras el ensamblado seguía vivo,
    // su progreso caía en el diálogo "Descargando a tu PC…" y lo pisaba.
    //
    // Con host v2 la atribución es por `id` y no depende de `recState`, que es
    // una pista de UI y no un hecho del job. Con un host viejo, que no devuelve
    // ids, se conserva la condición anterior: no se puede distinguir, y es
    // preferible a descartar el mensaje.
    const isAssembly = recAssembleJobId
      ? msg.id === recAssembleJobId
      : recState === "assembling";
    if (isAssembly) {
      // Progreso del ffmpeg que ensambla la grabación (el diálogo de
      // procesado no está abierto: todo va a la barra de estado).
      if (m.type === "ffmpeg-progress") {
        statusText.textContent = t("rec_assembling_pct", { pct: m.progress || 0 });
      } else if (m.type === "ffmpeg-done") {
        statusText.textContent = t("rec_ready", { name: m.name, output: m.output || "~/Downloads/Operant/" });
        recState = "idle";
        btnRecord.classList.remove("recording");
        btnRecord.setAttribute("aria-pressed", "false");
      } else if (m.type === "ffmpeg-error" || m.type === "rec-error") {
        statusText.textContent = t("rec_error", { message: m.message || t("error_word") });
        recState = "idle";
        btnRecord.classList.remove("recording");
        btnRecord.setAttribute("aria-pressed", "false");
      }
      return;
    }
    if (m.type === "progress") {
      const line = m.line || "";
      const pct = line.match(/\[download\]\s+([\d.]+)%/);
      statusText.textContent = pct ? `yt-dlp: ${pct[1]}%…` : `yt-dlp: ${line.slice(0, 60)}…`;
    } else if (m.type === "done") {
      statusText.textContent = t("ytdl_done_folder", { folder: m.folder || "Downloads/Operant" });
    } else if (m.type === "error") {
      statusText.textContent = `yt-dlp: ${m.message || "error"}`;
    } else if (m.type === "ffmpeg-progress") {
      procBar.value = m.progress || 0;
      procStatus.textContent = m.phase === "download"
        ? t("st_downloading_pc_pct", { pct: m.progress })
        : t("st_processing_ffmpeg_pct", { pct: m.progress });
      procStatus.className = "proc-status busy";
    } else if (m.type === "ffmpeg-done") {
      procBar.value = 100;
      const before = formatBytes(m.sizeBefore || 0);
      const after = formatBytes(m.sizeAfter || 0);
      procStatus.textContent = t("st_process_ready", { name: m.name, before, after, output: m.output || "~/Downloads/Operant/" });
      procStatus.className = "proc-status ok";
      procRun.disabled = false;
      // Reflejo SIEMPRE visible: una op encolada (overlay/calidades) no debe
      // completarse en silencio.
      statusText.textContent = t("st_companion_ready", { name: m.name, output: m.output || "~/Downloads/Operant/" });
    } else if (m.type === "ffmpeg-error") {
      procStatus.textContent = `Error: ${m.message || "desconocido"}`;
      procStatus.className = "proc-status err";
      procRun.disabled = false;
      statusText.textContent = `Companion: error — ${m.message || "desconocido"}`;
    } else if (m.type === "formats") {
      renderFormats(m.formats || []);
    } else if (m.type === "formats-error") {
      qualityStatus.textContent = m.message || t("err_list_formats");
      qualityStatus.className = "proc-status err";
      qualityRun.disabled = false;
    } else if (m.type === "tool-progress") {
      setToolProgress(m.tool, m.progress);
      const phase = document.getElementById(`phase-${m.tool}`);
      if (phase) phase.textContent = `${m.phase} ${m.progress}%`;
    } else if (m.type === "tool-done") {
      setToolProgress(m.tool, 100);
      const phase = document.getElementById(`phase-${m.tool}`);
      if (phase) phase.textContent = `${TOOL_LABELS[m.tool]} instalado (v${m.version}).`;
      const btn = document.getElementById(`btn-${m.tool}`);
      if (btn) btn.disabled = false;
      state.native = { ...state.native, checkedAt: 0 };
      refreshNativeStatus();
      renderTools();
    } else if (m.type === "tool-uninstalled") {
      setToolProgress(m.tool, 0);
      const phase = document.getElementById(`phase-${m.tool}`);
      if (phase) {
        phase.textContent = t("tool_uninstalled", { tool: TOOL_LABELS[m.tool] || m.tool });
        phase.style.color = "var(--text-muted)";
      }
      const btn = document.getElementById(`btn-${m.tool}`);
      if (btn) btn.disabled = false;
      const uninstBtn = document.getElementById(`btn-uninstall-${m.tool}`);
      if (uninstBtn) {
        uninstBtn.disabled = false;
        uninstBtn.hidden = true;
      }
      state.native = { ...state.native, checkedAt: 0 };
      if (m.tools) {
        state.native.tools = m.tools;
      }
      refreshNativeStatus();
      renderTools();
    } else if (m.type === "tool-error") {
      const phase = document.getElementById(`phase-${m.tool}`);
      if (phase) {
        phase.textContent = `Error: ${m.message || "desconocido"}`;
        phase.style.color = "var(--danger)";
      }
      const btn = document.getElementById(`btn-${m.tool}`);
      if (btn) btn.disabled = false;
      setToolProgress(m.tool, 0);
    } else if (m.type === "pong" || m.type === "tools-status") {
      if (m.tools) {
        state.native = { installed: true, checkedAt: Date.now(), tools: m.tools };
        renderNativeChip();
        renderTools();
      }
    }
  }
});

// --- Gestión de Tema (Warm Ink Neutrals sinc con la web) ---
let currentThemeSetting = "dark";

function resolveEffectiveTheme(pref) {
  if (pref === "system") {
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return pref === "light" ? "light" : "dark";
}

function updateThemeSegmentUI(setting) {
  document.querySelectorAll(".theme-segment-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.themeVal === setting);
  });
}

function setTheme(themeSetting, save = true) {
  currentThemeSetting = themeSetting;
  const effectiveTheme = resolveEffectiveTheme(themeSetting);
  const root = document.documentElement;
  root.classList.add("theme-switching");
  root.dataset.theme = effectiveTheme;

  try {
    localStorage.setItem("theme", themeSetting);
  } catch {}

  if (save) {
    chrome.storage.local.set({ theme: themeSetting });
  }

  updateThemeSegmentUI(themeSetting);
  setTimeout(() => root.classList.remove("theme-switching"), 100);
}

function initTheme() {
  let stored = null;
  try {
    stored = localStorage.getItem("theme");
  } catch {}

  if (stored) {
    setTheme(stored, false);
  } else {
    chrome.storage.local.get(["theme"]).then((data) => {
      const pref = data?.theme || "dark";
      setTheme(pref, false);
    }).catch(() => {});
  }

  if (window.matchMedia) {
    window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
      if (currentThemeSetting === "system") {
        setTheme("system", false);
      }
    });
  }
}

const themeToggle = document.getElementById("themeToggle");
if (themeToggle) {
  themeToggle.addEventListener("click", () => {
    const curEffective = document.documentElement.dataset.theme || "dark";
    const next = curEffective === "dark" ? "light" : "dark";
    setTheme(next, true);
  });
}

document.querySelectorAll(".theme-segment-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const val = btn.dataset.themeVal;
    if (val) setTheme(val, true);
  });
});

const btnCompanionHeader = document.getElementById("btnCompanionHeader");
if (btnCompanionHeader) {
  btnCompanionHeader.addEventListener("click", openToolsDialog);
}

const btnReconnectHost = document.getElementById("btnReconnectHost");
if (btnReconnectHost) {
  btnReconnectHost.addEventListener("click", async () => {
    btnReconnectHost.disabled = true;
    btnReconnectHost.textContent = "Verificando…";
    state.native.checkedAt = 0;
    try {
      const res = await chrome.runtime.sendMessage({ type: "native-tools-status" });
      if (res?.status) state.native = res.status;
    } catch {}
    await refreshNativeStatus();
    renderTools();
    btnReconnectHost.disabled = false;
    btnReconnectHost.textContent = "Reconectar";
  });
}

// --- Arranque ---
(async () => {
  initTheme();
  await loadViewPrefs();
  let data = {};
  try {
    data = await chrome.storage.local.get(["autoDetect", "dlConcurrency", "overlayEnabled", "overlayMinSize", "overlayIgnoreSvg"]);
  } catch {
    data = {};
  }
  btnAuto.checked = data.autoDetect !== false;
  chkOverlay.checked = data.overlayEnabled !== false;
  dlConcurrencyValue = Math.max(1, Math.min(8, data.dlConcurrency || 3));
  dlConcurrency.value = dlConcurrencyValue;
  if (chkOverlayIgnoreSvg) chkOverlayIgnoreSvg.checked = data.overlayIgnoreSvg !== false;
  if (overlayMinSizeInput) {
    const min = Number(data.overlayMinSize);
    overlayMinSizeInput.value = String(Number.isFinite(min) && min >= 0 ? min : 0);
  }
  await restoreDlJobs();
  await restoreFsDir();
  await retargetTab();
  // Bandera del menú contextual "Grabar pantalla": si el panel no existía
  // aún, el SW la dejó en session storage y aquí se recoge (una sola vez).
  try {
    const pending = await chrome.storage.session.get(["operantPendingScreenRec"]);
    if (pending.operantPendingScreenRec != null) {
      await chrome.storage.session.remove("operantPendingScreenRec");
      if (pending.operantPendingScreenRec === state.tabId && !screenRec) {
        startScreenRecord().catch(() => {});
      }
    }
  } catch {
    /* sin pendiente */
  }
  refreshNativeStatus();
})();

// --- Hooks de pruebas (auditoría headless) ---
// Solo con ?operant-debug en la URL del panel: en uso normal el panel no
// expone una superficie de control a cualquier script con acceso al contexto.
const OPERANT_DEBUG_HOOKS = (() => {
  try { return new URLSearchParams(location.search).has("operant-debug"); } catch { return false; }
})();
if (OPERANT_DEBUG_HOOKS) window.__operant = {
  pin: false,
  retargetTab,
  startDl: dlStart,
  dlState: dlSummary,
  // Replica EXACTAMENTE el camino de un state-updated (setItems → atómico).
  updateState: (items) => {
    setItems(Array.isArray(items) ? items : []);
    return applyPersistedSelection().then(() => {
      applyStateUpdate();
      return document.querySelectorAll("#grid .card:not(.skeleton)").length;
    });
  },
  getState: () => ({ items: state.items, tab: state.tab, tabId: state.tabId, selected: [...state.selected], loading }),
  __debug: () => {
    const next = sortedItems();
    const prev = state.visibleList;
    return {
      same: prev ? sameVisibleList(prev, next) : null,
      append: prev ? isAppendOnly(prev, next) : null,
      prevLen: prev ? prev.length : null,
      nextLen: next.length,
      p0: prev ? prev[0].url.slice(-8) : null,
      n0: next[0] ? next[0].url.slice(-8) : null,
      rendered: state.rendered,
    };
  },
  setState(items, opts = {}) {
    state._testInjected = true;
    state.items = Array.isArray(items) ? items : [];
    loading = false;
    if (opts.resetFilters) {
      search.value = "";
      fMinSize.value = "0";
      fMinW.value = "0";
      fMinH.value = "0";
      fExt.value = "";
      fDomain.value = "";
      viewPrefs.hideSmall = false;
      chkHideSmall.checked = false;
    }
    if (opts.tab && TABS.includes(opts.tab)) {
      state.tab = opts.tab;
      document.querySelectorAll(".tab").forEach((b) => {
        const on = b.dataset.tab === state.tab;
        b.classList.toggle("active", on);
        b.setAttribute("aria-selected", String(on));
      });
    }
    populateExtOptions();
    render();
  },
  // Verifica el contenido del zip (misma lógica que el botón real).
  nameOf: (item, idx) => downloadName(item, idx || 0),
  zipCount: async (urls) => {
    const r = await buildZipFromUrls(urls);
    return { ok: r.okCount, fail: r.failCount, skip: r.skipped };
  },
};
