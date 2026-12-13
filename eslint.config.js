// eslint.config.js — Correctitud, no estilo (flat config de ESLint 9).
//
// POR QUÉ SOLO CORRECTITUD
// ------------------------
// Este repo heredó monolitos legacy (`src/background.js`, `panel.js`) donde
// una regla de estilo (indentación, comillas, llaves) produciría miles de
// avisos sin información. Las reglas activas cazan BUGS que rompen en
// runtime: nombres no definidos, claves duplicadas en un literal (la segunda
// machaca a la primera en silencio), expresiones constantes en binarios,
// código inalcanzable, huecos en arrays (sparse, iteran raro), `isNaN` con
// coerción, y `typeof` con operandos que nunca valen eso.
//
// POR QUÉ NO `no-unused-vars`
// ---------------------------
// En código legacy mezclado con seams de test (`window.__operant.*`, hooks
// que solo existen para el harness) y código defensivo aún no ejercitado,
// avisar de cada variable no usada entrena a ignorar el linter entero. Es la
// misma decisión que el baseline de addons-linter: pocos avisos, todos
// accionables. Cuando los monolitos se partan en módulos, esta regla se
// activa por fichero.
//
// Alcance: `npm run lint:js` = `eslint src scripts tests`. Los hallazgos en
// `src/` los arregla quien toca src/; aquí solo se fijan las reglas.

const CORRECTNESS = {
  "no-undef": "error",
  "no-dupe-keys": "error",
  "no-constant-binary-expression": "error",
  "no-unreachable": "error",
  "no-sparse-arrays": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
};

// Globales de navegador suficientes para que `no-undef` no dispare sobre el
// entorno (no sobre el código). `chrome`/`browser` son los namespaces de las
// APIs de extensión, inyectados por el navegador en cada contexto.
const BROWSER_GLOBALS = {
  window: "readonly",
  document: "readonly",
  navigator: "readonly",
  location: "readonly",
  history: "readonly",
  console: "readonly",
  setTimeout: "readonly",
  clearTimeout: "readonly",
  setInterval: "readonly",
  clearInterval: "readonly",
  requestAnimationFrame: "readonly",
  cancelAnimationFrame: "readonly",
  fetch: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  Blob: "readonly",
  File: "readonly",
  FileReader: "readonly",
  FormData: "readonly",
  Headers: "readonly",
  Request: "readonly",
  Response: "readonly",
  XMLHttpRequest: "readonly",
  WebSocket: "readonly",
  Image: "readonly",
  Audio: "readonly",
  VideoFrame: "readonly",
  MediaRecorder: "readonly",
  MediaSource: "readonly",
  DOMParser: "readonly",
  XMLSerializer: "readonly",
  MutationObserver: "readonly",
  IntersectionObserver: "readonly",
  ResizeObserver: "readonly",
  Event: "readonly",
  CustomEvent: "readonly",
  KeyboardEvent: "readonly",
  MouseEvent: "readonly",
  PointerEvent: "readonly",
  AbortController: "readonly",
  AbortSignal: "readonly",
  Promise: "readonly",
  Symbol: "readonly",
  Map: "readonly",
  Set: "readonly",
  WeakMap: "readonly",
  WeakSet: "readonly",
  JSON: "readonly",
  Math: "readonly",
  Date: "readonly",
  Number: "readonly",
  String: "readonly",
  Boolean: "readonly",
  Array: "readonly",
  Object: "readonly",
  RegExp: "readonly",
  Error: "readonly",
  TypeError: "readonly",
  RangeError: "readonly",
  SyntaxError: "readonly",
  ReferenceError: "readonly",
  parseInt: "readonly",
  parseFloat: "readonly",
  isNaN: "readonly",
  isFinite: "readonly",
  encodeURIComponent: "readonly",
  decodeURIComponent: "readonly",
  encodeURI: "readonly",
  decodeURI: "readonly",
  btoa: "readonly",
  atob: "readonly",
  crypto: "readonly",
  performance: "readonly",
  localStorage: "readonly",
  sessionStorage: "readonly",
  alert: "readonly",
  confirm: "readonly",
  prompt: "readonly",
  getComputedStyle: "readonly",
  getSelection: "readonly",
  requestIdleCallback: "readonly",
  cancelIdleCallback: "readonly",
  queueMicrotask: "readonly",
  structuredClone: "readonly",
  globalThis: "readonly",
  self: "readonly",
  HTMLElement: "readonly",
  HTMLImageElement: "readonly",
  HTMLVideoElement: "readonly",
  HTMLCanvasElement: "readonly",
  HTMLAnchorElement: "readonly",
  HTMLIFrameElement: "readonly",
  HTMLAudioElement: "readonly",
  HTMLSourceElement: "readonly",
  HTMLObjectElement: "readonly",
  HTMLEmbedElement: "readonly",
  SVGSVGElement: "readonly",
  SVGElement: "readonly",
  HTMLMediaElement: "readonly",
  HTMLInputElement: "readonly",
  HTMLButtonElement: "readonly",
  HTMLSelectElement: "readonly",
  HTMLTextAreaElement: "readonly",
  TextEncoder: "readonly",
  TextDecoder: "readonly",
  // Globales que inyectan los scripts vendorizados clásicos (src/vendor/*.js)
  // cargados antes que el panel: no son imports, pero existen en runtime.
  Hls: "readonly",
  dashjs: "readonly",
  JSZip: "readonly",
  Element: "readonly",
  Node: "readonly",
  NodeFilter: "readonly",
  Text: "readonly",
  Comment: "readonly",
  DocumentFragment: "readonly",
  CSS: "readonly",
  ClipboardItem: "readonly",
  Path2D: "readonly",
  OffscreenCanvas: "readonly",
  ImageBitmap: "readonly",
  createImageBitmap: "readonly",
  chrome: "readonly",
  browser: "readonly",
};

const NODE_GLOBALS = {
  process: "readonly",
  console: "readonly",
  Buffer: "readonly",
  __dirname: "readonly",
  __filename: "readonly",
  module: "readonly",
  require: "readonly",
  exports: "readonly",
  setTimeout: "readonly",
  clearTimeout: "readonly",
  setInterval: "readonly",
  clearInterval: "readonly",
  setImmediate: "readonly",
  clearImmediate: "readonly",
  queueMicrotask: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  fetch: "readonly",
  AbortSignal: "readonly",
  AbortController: "readonly",
  globalThis: "readonly",
  TextEncoder: "readonly",
  TextDecoder: "readonly",
  Blob: "readonly",
  File: "readonly",
};

// Los harnesses de tests contienen callbacks que se ejecutan DENTRO de la
// página del navegador (page.evaluate), donde `window`/`document` sí existen.
// Sin estos dos globales, `no-undef` dispararía sobre código correcto.
const TEST_PAGE_GLOBALS = {
  window: "readonly",
  document: "readonly",
  // Los callbacks de run-panel-audit corren en la página del panel (extensión),
  // donde `chrome` existe: se sustituye tabCapture/permisos vía evaluateOnNewDocument.
  chrome: "readonly",
  navigator: "readonly",
  location: "readonly",
  history: "readonly",
  HTMLElement: "readonly",
  Event: "readonly",
  KeyboardEvent: "readonly",
  MouseEvent: "readonly",
  getComputedStyle: "readonly",
};

export default [
  {
    // Artefactos descargados/generados: el Chrome for Testing cacheado en
    // tests/.chrome (tras correr test:verify) no es código del proyecto y
    // lintarlo haría `lint:js` rojo por las tripas de Chrome.
    ignores: ["tests/.chrome/**", "tests/results/**", "dist-firefox/**", "web-ext-artifacts/**", "node_modules/**"],
  },
  {
    files: ["src/**/*.js"],
    ignores: ["src/vendor/**"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: BROWSER_GLOBALS,
    },
    rules: CORRECTNESS,
  },
  {
    files: ["scripts/**/*.mjs", "eslint.config.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: NODE_GLOBALS,
    },
    rules: CORRECTNESS,
  },
  {
    files: ["tests/**/*.js", "tests/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...NODE_GLOBALS, ...TEST_PAGE_GLOBALS },
    },
    rules: CORRECTNESS,
  },
];
