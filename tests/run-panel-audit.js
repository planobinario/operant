// run-panel-audit.js — Auditoria de producto del panel (Bloques 1-7).
// Suite independiente de la bateria de scraping: lanza CfT + extension,
// abre la pagina del panel y valida rendimiento (DOM acotado), cola de
// descargas con Range real, sincronizacion entre pestanas, y captura
// capturas de las vistas grid/lista/masonry.
// Uso: node tests/run-panel-audit.js

import puppeteer from "puppeteer-core";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { start as startFixtures } from "./fixtures-server.js";
import { resolveChrome, pickFreePort, waitForHttp } from "./chrome-resolve.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_SRC = path.resolve(__dirname, "..", "src");
const RESULTS = path.join(__dirname, "results");
// Puerto efímero elegido en main() (nada de 8765 fijo).
let FIXTURE = "http://localhost:8765";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let PASS = 0;
let FAIL = 0;

function check(cond, desc) {
  if (cond) PASS++;
  else FAIL++;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${desc}`);
}

const panelEval = (p, expr, label, ms = 12000) =>
  Promise.race([
    p.evaluate(expr).then((r) => ({ ok: true, value: r })),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: `timeout: ${label}` }), ms)),
  ]);

(async () => {
  fs.mkdirSync(RESULTS, { recursive: true });
  const { executablePath: chromeExe, note: chromeNote } = await resolveChrome();
  console.log("Navegador:", chromeNote);
  const fixturePort = await pickFreePort();
  FIXTURE = `http://localhost:${fixturePort}`;
  startFixtures(fixturePort);
  await waitForHttp(FIXTURE + "/big.html");
  const browser = await puppeteer.launch({
    executablePath: chromeExe,
    headless: true,
    userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), "operant-audit-")),
    ignoreDefaultArgs: ["--disable-extensions", "--enable-automation"],
    args: [
      `--load-extension=${EXT_SRC}`,
      `--disable-extensions-except=${EXT_SRC}`,
      "--enable-unsafe-extension-debugging",
      // Flags de CI: /dev/shm limitado, sin sandbox ni GPU en el runner.
      "--disable-dev-shm-usage",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });
  let sw = null;
  for (let i = 0; i < 40; i++) {
    sw = browser.targets().find((t) => t.type() === "service_worker" && t.url().includes("background.js"));
    if (sw) break;
    await sleep(500);
  }
  const extId = /chrome-extension:\/\/([^/]+)\//.exec(sw.url())[1];
  console.log("Extension:", extId);

  // ============ A1: rendimiento del panel + capturas ============
  console.log("== A1. Rendimiento del panel (600 items) + vistas ==");
  const page = await browser.newPage();
  await page.goto(FIXTURE + "/big.html", { waitUntil: "domcontentloaded" });
  await sleep(1200);

  const panel = await browser.newPage();
  const panelErrors = [];
  panel.on("pageerror", (e) => panelErrors.push(String(e).slice(0, 200)));
  panel.on("console", (m) => {
    if (m.type() === "error") panelErrors.push(m.text().slice(0, 200));
  });
  // ?operant-debug: el panel solo expone el seam __operant (pin/setState/dlState,
  // que usa esta auditoría) con esa query; sin ella no hay hooks de test.
  await panel.goto(`chrome-extension://${extId}/panel/panel.html?operant-debug`, { waitUntil: "domcontentloaded" });
  await sleep(1500);
  await page.bringToFront();
  await sleep(4000);

  // El layout de una pestaña oculta esta congelado en Chrome: se "fija" el
  // tab del panel (hook de test) y se trae al primer plano para medir
  // geometria y lazy-render (en uso real el side panel siempre esta visible).
  await panel.evaluate(`window.__operant.pin = true`);
  await panel.bringToFront();
  await sleep(1500);

  const s1 = await panelEval(panel, `({
    cards: document.querySelectorAll('#grid .card:not(.skeleton)').length,
    total: document.getElementById('countImage').textContent
  })`, "estado inicial");
  check(s1.ok, `panel responde (${s1.ok ? "si" : s1.error})`);
  if (s1.ok) {
    check(Number(s1.value.total) >= 590, `contador total 600 (${s1.value.total})`);
    check(s1.value.cards >= 60 && s1.value.cards <= 130, `DOM activo acotado: 1-2 chunks de 600 (${s1.value.cards} nodos)`);

    // Regresión v0.4: el thumb computaba height:0 (align-self stretch + grid
    // con altura definida) => imágenes invisibles. Ahora debe tener altura real.
    // Con reintentos: durante un re-render el grid se vacía transitoriamente.
    let thumbOk = false;
    for (let i = 0; i < 6 && !thumbOk; i++) {
      const r = await panelEval(panel, `(() => { const el = document.querySelector('#grid .card img'); return el ? parseInt(getComputedStyle(el).height) > 0 : false; })()`, "thumb altura");
      thumbOk = !!(r.ok && r.value === true);
      if (!thumbOk) await sleep(400);
    }
    check(thumbOk, `thumbnail con altura computada > 0 (colapso arreglado)`);

    // El scroll-lazy se confirma visualmente (screenshots); en headless el
    // layout de pestanas ocultas esta congelado y no es medible de forma fiable.
    const t0 = Date.now();
    await panelEval(panel, `(() => { const i = document.getElementById('search'); i.value = 'biglazy9'; i.dispatchEvent(new Event('input')); })()`, "busqueda");
    await sleep(400);
    const s3 = await panelEval(panel, `document.querySelectorAll('#grid .card:not(.skeleton)').length`, "filtro");
    check(s3.ok && s3.value >= 10 && s3.value <= 40, `filtro en tiempo real acotado (${s3.ok ? s3.value : "?"} coincidencias)`);

    await panelEval(panel, `(() => { const i = document.getElementById('search'); i.value = ''; i.dispatchEvent(new Event('input')); })()`, "limpiar");
    await sleep(500);
    for (const view of ["full", "masonry"]) {
      await panelEval(panel, `document.getElementById('layoutSel').value = '${view}'; document.getElementById('layoutSel').dispatchEvent(new Event('change'));`, `vista ${view}`);
      await sleep(800);
      await panel.screenshot({ path: path.join(RESULTS, `screenshot-${view}.png`) });
    }
  // AVISOS QUE ESTE HARNESS DABA POR BUENOS Y NO LO ERAN
  // -----------------------------------------------------
  // 1) `check(true, ...)` incondicional: sumaba un PASS al recuento sin
  //    comprobar nada. Ahora se comprueba que los ficheros existen de verdad.
  //    Ojo: la lista tiene que ser la de las capturas que ESTE bloque acaba de
  //    escribir (screenshot-full/masonry del bucle de arriba). La anterior
  //    pedía screenshot-grid/list, que ya no se generan: solo pasaba si
  //    quedaban ficheros viejos en tests/results/ (en un clon limpio/CI eso
  //    es un FAIL permanente sin relación con el producto).
  const expectedShots = ["screenshot-full.png", "screenshot-masonry.png"];
  const missingShots = expectedShots.filter((f) => !fs.existsSync(path.join(RESULTS, f)));
  check(
    missingShots.length === 0,
    `capturas generadas (faltan: ${missingShots.join(", ") || "ninguna"})`
  );
  if (missingShots.length === 0) {
    console.log(`  [INFO] capturas: ${expectedShots.join(", ")} en tests/results/`);
  }
  }
  if (panelErrors.length) console.log("  [WARN] errores del panel:", panelErrors.join(" | "));
  await panel.close().catch(() => {});
  await page.close().catch(() => {});

  // ============ A2: cola de descargas por chunks (Range real) ============
  console.log("== A2. Cola de descargas por chunks (Range real) x3 ==");
  const panel2 = await browser.newPage();
  await panel2.goto(`chrome-extension://${extId}/panel/panel.html?operant-debug`, { waitUntil: "domcontentloaded" });
  await sleep(1200);
  for (let i = 1; i <= 3; i++) {
    await panel2.evaluate(`window.__operant.startDl({url: '${FIXTURE}/ranged.bin', filename: 'ranged-${i}.bin'})`);
  }
  let jobs = [];
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    jobs = await panel2.evaluate(`window.__operant.dlState()`);
    if (jobs.length >= 3 && jobs.every((j) => j.status === "done" || j.status === "error")) break;
  }
  check(jobs.length >= 3, `3 jobs creados (${jobs.length})`);
  // 2) `[].every(...)` es TRUE sobre un array vacío: con 0 jobs, "todos
  //    completados" y "progreso al 100%" pasaba sin comprobar nada. Ese bug
  //    llegó a grabarse como evidencia en tests/results/A2-dl-queue.json con
  //    verdict PASS. Ahora se exige que haya jobs y que ninguno esté en error.
  const notDone = jobs.filter((j) => j.status !== "done");
  check(jobs.length > 0 && notDone.length === 0, `todos completados (${jobs.map((j) => j.status).join(",") || "sin jobs"})`);
  if (jobs.some((j) => j.status === "error")) {
    console.log("  [INFO] errores de job:", [...new Set(jobs.map((j) => j.error || "?"))].join(" | "));
  }
  const notFull = jobs.filter((j) => j.progress !== 100);
  check(jobs.length > 0 && notFull.length === 0, `progreso real al 100% (${jobs.map((j) => j.progress).join(",") || "sin jobs"})`);
  const wrongSize = jobs.filter((j) => j.total !== 12 * 1024 * 1024);
  check(
    jobs.length > 0 && wrongSize.length === 0,
    `tamano total 12 MB correcto (${jobs.map((j) => j.total).join(",") || "sin jobs"})`
  );
  await panel2.close().catch(() => {});

  // ============ A3: sincronizacion entre pestanas ============
  console.log("== A3. Sincronizacion: el panel sigue a SU pestana ==");
  const tabGallery = await browser.newPage();
  await tabGallery.goto(FIXTURE + "/gallery.html", { waitUntil: "domcontentloaded" });
  const tabBig = await browser.newPage();
  await tabBig.goto(FIXTURE + "/big.html", { waitUntil: "domcontentloaded" });
  await sleep(1200);
  const panel3 = await browser.newPage();
  await panel3.goto(`chrome-extension://${extId}/panel/panel.html?operant-debug`, { waitUntil: "domcontentloaded" });
  await sleep(1200);

  await tabBig.bringToFront();
  await sleep(3500);
  const bigCount = await panel3.evaluate(`document.getElementById('countImage').textContent`);
  await tabGallery.bringToFront();
  await sleep(3500);
  const galCount = await panel3.evaluate(`document.getElementById('countImage').textContent`);

  check(Number(bigCount) >= 590, `pestana big.html -> 600 items (${bigCount})`);
  check(Number(galCount) >= 200 && Number(galCount) < 400, `pestana gallery.html -> 325 items (${galCount})`);
  check(bigCount !== galCount, `contadores sin mezclar (${bigCount} vs ${galCount})`);
  await panel3.close().catch(() => {});
  await tabBig.close().catch(() => {});
  await tabGallery.close().catch(() => {});

  // ============ A4: REGRESION del estado vacio falso ============
  // Bug v0.3: con 26 items y contador correcto, el grid mostraba skeletons
  // colgados y "Nada coincide con los filtros" con 0 cards. Causas raiz:
  //   (1) "ocultar <10 KB" activado por defecto ocultaba todos los items
  //       pequenos detectados por red (sizeKB 1-9) => grid 0 con contador N.
  //   (2) requestState() sin try/catch: si el sendMessage al SW fallaba,
  //       loading quedaba true y los skeletons se quedaban para siempre.
  // Test: N items SIN filtros => grid con exactamente N cards, nunca 0.
  console.log("== A4. Regresion estado vacio (26 items sin filtros => 26 cards) ==");
  const panel4 = await browser.newPage();
  const panelErrors4 = [];
  panel4.on("pageerror", (e) => panelErrors4.push(String(e).slice(0, 200)));
  await panel4.goto(`chrome-extension://${extId}/panel/panel.html?operant-debug`, { waitUntil: "domcontentloaded" });
  await sleep(800);
  await panel4.evaluate(`window.__operant.pin = true`);

  const MIX = JSON.stringify([
    ...Array.from({ length: 20 }, (_, i) => ({
      url: `https://cdn.example.com/img/photo-${i}.png`,
      type: "image", ext: "png", domain: "cdn.example.com",
      sizeKB: null, sizeUnknown: false, source: "dom", w: 800, h: 600,
    })),
    ...Array.from({ length: 6 }, (_, i) => ({
      url: `https://cdn.example.com/img/icon-${i}.png`,
      type: "image", ext: "png", domain: "cdn.example.com",
      sizeKB: 2 + i, sizeUnknown: false, source: "network", w: 32, h: 32,
    })),
  ]);

  await panel4.evaluate(`window.__operant.setState(${MIX}, { tab: "image" })`);
  await sleep(400);

  const s4a = await panel4.evaluate(`({
    total: document.getElementById('countImage').textContent,
    cards: document.querySelectorAll('#grid .card:not(.skeleton)').length,
    skeletons: document.querySelectorAll('#grid .card.skeleton').length,
    emptyHidden: document.getElementById('empty').hidden,
    hideSmall: document.getElementById('chkHideSmall').checked
  })`);
  check(Number(s4a.total) === 26, `contador imagen = 26 (${s4a.total})`);
  check(s4a.cards === 26, `grid con 26 cards, no 0 (${s4a.cards})`);
  check(s4a.skeletons === 0, `0 skeletons tras cargar (${s4a.skeletons})`);
  check(s4a.emptyHidden === true, `estado vacio oculto con contenido real`);
  check(s4a.hideSmall === false, `"ocultar <10 KB" DESACTIVADO por defecto (${s4a.hideSmall})`);

  // Con "ocultar <10 KB" activado, los 6 pequenos se ocultan pero no se
  // muestra vacio: quedan 20 visibles.
  // Re-inyectar MIX justo antes: el SW puede pisar el estado inyectado con
  // items reales de la pestaña (broadcast state-updated compartiendo perfil
  // entre secciones), y el filtro se mediria sobre otra lista — la causa de
  // la intermitencia histórica de este check.
  await panel4.evaluate(`window.__operant.setState(${MIX}, { tab: "image" })`);
  await panel4.waitForFunction(
    () => document.querySelectorAll('#grid .card:not(.skeleton)').length === 26,
    { timeout: 8000 }
  ).catch(() => {});
  await panel4.evaluate(`(() => { const c = document.getElementById('chkHideSmall'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
  // Espera real al re-render (debounce + persistencia async): el sleep fijo
  // de 400ms era la causa de la intermitencia de este check.
  await panel4.waitForFunction(
    () => document.querySelectorAll('#grid .card:not(.skeleton)').length === 20,
    { timeout: 8000 }
  ).catch(() => {});
  await sleep(400);
  const s4b = await panel4.evaluate(`({
    cards: document.querySelectorAll('#grid .card:not(.skeleton)').length,
    emptyHidden: document.getElementById('empty').hidden
  })`);
  check(s4b.cards === 20, `con filtro <10KB activo quedan 20 (${s4b.cards})`);
  check(s4b.emptyHidden === true, `vacio NO se muestra si quedan visibles`);
  await panel4.evaluate(`(() => { const c = document.getElementById('chkHideSmall'); c.checked = false; c.dispatchEvent(new Event('change')); })()`);

  // Busqueda sin coincidencias: vacio con mensaje correcto, sin skeletons.
  await panel4.evaluate(`(() => { const i = document.getElementById('search'); i.value = 'zzz-no-existe'; i.dispatchEvent(new Event('input')); })()`);
  await sleep(400);
  const s4c = await panel4.evaluate(`({
    emptyHidden: document.getElementById('empty').hidden,
    title: document.getElementById('emptyTitle').textContent,
    skeletons: document.querySelectorAll('#grid .card.skeleton').length
  })`);
  check(s4c.emptyHidden === false, `vacio visible cuando el filtro excluye todo`);
  // Bilingüe a propósito: la UI sigue el idioma del navegador (en un runner
  // en-US el título viene en inglés y debe pasar igual).
  check(/Nada coincide|Nothing matches/.test(s4c.title), `titulo del vacio correcto ("${s4c.title}")`);
  check(s4c.skeletons === 0, `sin skeletons en el estado vacio`);
  await panel4.evaluate(`(() => { const i = document.getElementById('search'); i.value = ''; i.dispatchEvent(new Event('input')); })()`);
  await sleep(400);
  const s4d = await panel4.evaluate(`document.querySelectorAll('#grid .card:not(.skeleton)').length`);
  check(s4d === 26, `al limpiar la busqueda vuelven las 26 cards (${s4d})`);

  // Pestañas independientes: Imagenes | Videos | Audio | Archivos
  const MIXTABS = JSON.stringify([
    ...Array.from({ length: 10 }, (_, i) => ({ url: `https://cdn.example.com/img/t-${i}.jpg`, type: "image", ext: "jpg", domain: "cdn.example.com", sizeKB: 200, sizeUnknown: false, source: "dom" })),
    { url: "https://cdn.example.com/vid/a.mp4", type: "video", ext: "mp4", domain: "cdn.example.com", sizeKB: 5000, sizeUnknown: false, source: "dom", durationSec: 125 },
    { url: "https://cdn.example.com/vid/stream.m3u8", type: "video", ext: "m3u8", domain: "cdn.example.com", sizeKB: 3, sizeUnknown: false, source: "network" },
    { url: "https://cdn.example.com/aud/song.mp3", type: "audio", ext: "mp3", domain: "cdn.example.com", sizeKB: 4000, sizeUnknown: false, source: "dom", durationSec: 254 },
    ...Array.from({ length: 3 }, (_, i) => ({ url: `https://cdn.example.com/dl/doc-${i}.pdf`, type: "file", ext: "pdf", domain: "cdn.example.com", sizeKB: 800, sizeUnknown: false, source: "dom" })),
  ]);
  await panel4.evaluate(`window.__operant.setState(${MIXTABS}, { tab: "image" })`);
  await sleep(400);
  const s4e = await panel4.evaluate(`({
    img: document.getElementById('countImage').textContent,
    vid: document.getElementById('countVideo').textContent,
    aud: document.getElementById('countAudio').textContent,
    fil: document.getElementById('countFile').textContent
  })`);
  check(s4e.img === "10" && s4e.vid === "2" && s4e.aud === "1" && s4e.fil === "3",
    `contadores por pestana 10/2/1/3 (${s4e.img}/${s4e.vid}/${s4e.aud}/${s4e.fil})`);
  const tabCards = {};
  for (const [tab, want] of [["image", 10], ["video", 2], ["audio", 1], ["file", 3]]) {
    await panel4.evaluate(`document.querySelector('.tab[data-tab="${tab}"]').click()`);
    await sleep(250);
    tabCards[tab] = await panel4.evaluate(`document.querySelectorAll('#grid .card:not(.skeleton)').length`);
  }
  check(tabCards.image === 10 && tabCards.video === 2 && tabCards.audio === 1 && tabCards.file === 3,
    `cada pestana muestra solo su tipo (${JSON.stringify(tabCards)})`);

  if (panelErrors4.length) console.log("  [WARN] errores del panel:", panelErrors4.join(" | "));
  await panel4.close().catch(() => {});

  // ============ A5: popover de filtros (toggle / click-fuera / Escape) ============
  // Bug v0.4: el atributo hidden era machacado por `.popover { display:flex }`
  // (regla del autor gana al [hidden] del UA stylesheet) => el popover estaba
  // SIEMPRE visible, tapa el grid, y ni el toggle ni el click-fuera ni Escape
  // lo cerraban. Mismo bug en los overlays de error de preview (#lbErr etc.).
  console.log("== A5. Popover: hidden efectivo, toggle, click fuera, Escape ==");
  const panel5 = await browser.newPage();
  const panelErrors5 = [];
  panel5.on("pageerror", (e) => panelErrors5.push(String(e).slice(0, 200)));
  await panel5.goto(`chrome-extension://${extId}/panel/panel.html?operant-debug`, { waitUntil: "domcontentloaded" });
  await sleep(800);
  await panel5.evaluate(`window.__operant.pin = true`);
  // Aislamiento: A4 pudo dejar la vista guardada en storage.local.
  await panel5.evaluate(`document.getElementById('layoutSel').value = 'full'; document.getElementById('layoutSel').dispatchEvent(new Event('change'))`);
  await sleep(200);
  await panel5.evaluate(`window.__operant.setState([], { tab: "image" })`);
  await sleep(200);

  const hiddenPop = await panel5.evaluate(`document.getElementById('filterPop').hidden`);
  check(hiddenPop === true, `popover OCULTO al arrancar (hidden efectivo, ${hiddenPop})`);

  await panel5.evaluate(`document.getElementById('btnFilter').click()`);
  await sleep(150);
  const opened = await panel5.evaluate(`({
    hidden: document.getElementById('filterPop').hidden,
    expanded: document.getElementById('btnFilter').getAttribute('aria-expanded')
  })`);
  check(opened.hidden === false && opened.expanded === "true", `abre con el icono (toggle on)`);

  await panel5.evaluate(`document.body.click()`);
  await sleep(150);
  const closedByOutside = await panel5.evaluate(`document.getElementById('filterPop').hidden`);
  check(closedByOutside === true, `cierra con click fuera`);

  await panel5.evaluate(`document.getElementById('btnFilter').click()`);
  await sleep(150);
  await panel5.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await sleep(150);
  const closedByEsc = await panel5.evaluate(`document.getElementById('filterPop').hidden`);
  check(closedByEsc === true, `cierra con Escape`);

  await panel5.evaluate(`document.getElementById('btnFilter').click()`);
  await sleep(150);
  await panel5.evaluate(`document.getElementById('btnFilter').click()`);
  await sleep(150);
  const closedByToggle = await panel5.evaluate(`document.getElementById('filterPop').hidden`);
  check(closedByToggle === true, `cierra pulsando el mismo icono (toggle off)`);

  const overlaysHidden = await panel5.evaluate(`({
    lb: document.getElementById('lbErr').hidden,
    vd: document.getElementById('vdErr').hidden,
    ad: document.getElementById('adErr').hidden
  })`);
  check(
    overlaysHidden.lb && overlaysHidden.vd && overlaysHidden.ad,
    `overlays de error de preview ocultos (${JSON.stringify(overlaysHidden)})`
  );
  await panel5.screenshot({ path: path.join(RESULTS, "screenshot-popover-closed.png") });

  // Evidencia visual: popover abierto + lightbox con una imagen real del fixture.
  const MIX5 = JSON.stringify([
    ...Array.from({ length: 8 }, (_, i) => ({
      url: `${FIXTURE}/img/photo-${i}.png`,
      type: "image", ext: "png", domain: new URL(FIXTURE).host,
      sizeKB: 5 + i, sizeUnknown: false, source: "dom",
      // sin w/h a propósito: la vista full mide la imagen al cargar
    })),
  ]);
  await panel5.evaluate(`window.__operant.setState(${MIX5}, { tab: "image" })`);
  await sleep(400);
  await panel5.evaluate(`document.getElementById('btnFilter').click()`);
  await sleep(200);
  await panel5.screenshot({ path: path.join(RESULTS, "screenshot-popover-open.png") });
  await panel5.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await sleep(200);
  await panel5.evaluate(`document.querySelector('#grid .card').click()`);
  await sleep(500);
  const lbOpen = await panel5.evaluate(`document.getElementById('lightboxDialog').open`);
  check(lbOpen === true, `lightbox se abre al hacer clic en una imagen`);

  // Navegación del lightbox: siguiente/anterior recorren los resultados.
  const lbFirst = await panel5.evaluate(`document.getElementById('lbTitle').textContent`);
  await panel5.evaluate(`document.getElementById('lbNext').click()`);
  await sleep(300);
  const lbSecond = await panel5.evaluate(`document.getElementById('lbTitle').textContent`);
  check(lbFirst !== lbSecond, `lightbox navega a la siguiente imagen (${lbFirst} -> ${lbSecond})`);
  await panel5.evaluate(`document.getElementById('lbPrev').click()`);
  await sleep(300);
  const lbBack = await panel5.evaluate(`document.getElementById('lbTitle').textContent`);
  check(lbBack === lbFirst, `lightbox vuelve con anterior (${lbBack})`);
  await panel5.screenshot({ path: path.join(RESULTS, "screenshot-lightbox.png") });
  await panel5.evaluate(`document.getElementById('lbClose').click()`);

  // Diseño de la vista lista (POR DEFECTO): sin nombre de archivo, URL debajo.
  const listCheck = await panel5.evaluate(`(() => {
    const c = document.querySelector('#grid .card');
    const url = c.querySelector('.lc-url');
    return {
      hasUrl: !!url,
      urlTitle: url ? url.title : null,
      hasFileName: !!c.querySelector('.card-name'),
      toolbar: c.querySelectorAll('.lc-toolbar button').length,
    };
  })()`);
  check(listCheck.hasUrl && listCheck.urlTitle === `${FIXTURE}/img/photo-0.png`,
    `vista full: URL de origen debajo de la imagen (${listCheck.urlTitle})`);
  check(listCheck.hasFileName === false, `sin texto de nombre de archivo (ImageEye-style)`);
  check(listCheck.toolbar === 4, `toolbar hover con 4 acciones (${listCheck.toolbar})`);

  // Aspect ratio real sin recortar: la imagen 1x1 del fixture se mide al
  // cargar y el badge de dimensiones aparece; la card crece a su altura real.
  // La geometría (aspect-ratio/altura) solo se resuelve con la pestaña
  // visible: en headless la página oculta congela el layout (1px). Traer el
  // panel al frente antes de medir — sin esto el check mide el entorno.
  await panel5.bringToFront().catch(() => {});
  await sleep(800);
  const aspectCheck = await panel5.evaluate(`(() => {
    const card = document.querySelector('#grid .card');
    const img = card.querySelector('.lc-stage img');
    const dimBadge = card.querySelector('.lc-badge.dim');
    return {
      loaded: !!(img && img.complete && img.naturalWidth > 0), // fixture 1x1: naturalWidth=1
      renderedH: img ? Math.round(img.getBoundingClientRect().height) : 0,
      badge: dimBadge ? dimBadge.textContent : null,
    };
  })()`);
  check(aspectCheck.loaded === true, `imagen cargada en la card (${JSON.stringify(aspectCheck)})`);
  // La 1x1 debe renderizarse cuadrada (~ancho del panel) y no recortada a 16:9
  check(aspectCheck.renderedH > 200 && aspectCheck.renderedH <= 560,
    `imagen a su aspecto real sin recortar (altura ${aspectCheck.renderedH}px)`);
  check(aspectCheck.badge === "1×1", `badge de dimensiones medido en vivo ("${aspectCheck.badge}")`);

  // Flujo combinado: seleccionar 3 de 8 por checkbox y verificar que el zip
  // contiene EXACTAMENTE esos 3 archivos (misma lógica que el botón real).
  await panel5.evaluate(`(() => {
    const sels = [...document.querySelectorAll('#grid .card [aria-label="Seleccionar"]')];
    sels.slice(0, 3).forEach(b => b.click());
  })()`);
  await sleep(300);
  const selState = await panel5.evaluate(`({
    info: document.getElementById('selInfo').textContent,
    zip: document.getElementById('btnZip').textContent,
    selected: document.querySelectorAll('#grid .card.selected').length
  })`);
  check(selState.selected === 3 && /3 sel/.test(selState.info) && selState.zip === "Zip (3)",
    `3 seleccionados por checkbox (${JSON.stringify(selState)})`);
  await panel5.screenshot({ path: path.join(RESULTS, "screenshot-list-selected.png") });
  const zipRes = await panel5.evaluate(`window.__operant.zipCount(window.__operant.getState().selected)`);
  check(zipRes.ok === 3 && zipRes.fail === 0, `zip con exactamente 3 archivos (${JSON.stringify(zipRes)})`);
  if (panelErrors5.length) console.log("  [WARN] errores del panel:", panelErrors5.join(" | "));
  await panel5.close().catch(() => {});

  // ============ A6: navegacion SPA no produce vacio falso ============
  // Bug v0.4: onUpdated(url) hacia `state.items = []` ANTES de re-fetch; si el
  // fetch fallaba, el grid quedaba "Sin resultados" con el contador lleno.
  // Ahora el re-fetch conserva el estado anterior y solo pinta el vacío si el
  // filtrado real da 0.
  console.log("== A6. Navegacion SPA: el grid no se vacia por pushState ==");
  const tabSpa = await browser.newPage();
  await tabSpa.goto(FIXTURE + "/gallery.html", { waitUntil: "domcontentloaded" });
  const panel6 = await browser.newPage();
  await panel6.goto(`chrome-extension://${extId}/panel/panel.html?operant-debug`, { waitUntil: "domcontentloaded" });
  await tabSpa.bringToFront();
  await sleep(3500);
  await panel6.evaluate(`window.__operant.pin = true`);
  // Aislamiento: A4 pudo dejar otra pestaña persistida en storage.local.
  await panel6.evaluate(`document.querySelector('.tab[data-tab="image"]').click()`);
  await sleep(500);

  const s6a = await panel6.evaluate(`({
    cards: document.querySelectorAll('#grid .card:not(.skeleton)').length,
    status: document.getElementById('statusText').textContent,
    emptyHidden: document.getElementById('empty').hidden
  })`);
  check(s6a.cards > 0, `grid con contenido real antes de navegar (${s6a.cards} cards)`);

  await tabSpa.evaluate(`history.pushState({}, '', '/gallery.html?nav=1')`);
  await sleep(1500);
  const s6b = await panel6.evaluate(`({
    cards: document.querySelectorAll('#grid .card:not(.skeleton)').length,
    status: document.getElementById('statusText').textContent,
    emptyHidden: document.getElementById('empty').hidden
  })`);
  check(s6b.cards > 0, `grid sigue pintado tras pushState (${s6b.cards} cards)`);
  check(s6b.emptyHidden === true, `sin estado vacio tras navegacion`);
  // El panel responde en su locale: en el runner (en-US) el status viene en
  // inglés; exigir solo el español hacía fallar la CI aunque el conteo fuera correcto.
  check(/(medios? detectados?|media items? detected)/.test(s6b.status), `status coherente ("${s6b.status}")`);
  await panel6.close().catch(() => {});
  await tabSpa.close().catch(() => {});

  // ============ A7: evidencia visual con contenido real ============
  // photos.html sirve PNGs con gradiente real (ratios variados, no iconos
  // SVG de UI): capturas de las 3 vistas para comparar contra las referencias.
  console.log("== A7. Evidencia visual con contenido real (photos.html) ==");
  const tabPhotos = await browser.newPage();
  await tabPhotos.goto(FIXTURE + "/photos.html", { waitUntil: "domcontentloaded" });
  const panel7 = await browser.newPage();
  await panel7.goto(`chrome-extension://${extId}/panel/panel.html?operant-debug`, { waitUntil: "domcontentloaded" });
  await tabPhotos.bringToFront();
  await sleep(3500);
  await panel7.evaluate(`window.__operant.pin = true`);
  // Aislamiento: forzar vista full (predeterminada) y pestaña Imágenes aunque
  // otros bloques hayan persistido masonry/otra pestaña en storage.local.
  await panel7.evaluate(`document.querySelector('.tab[data-tab="image"]').click()`);
  await sleep(300);
  await panel7.evaluate(`document.getElementById('layoutSel').value = 'full'; document.getElementById('layoutSel').dispatchEvent(new Event('change'))`);
  await sleep(800);
  // Idem A5: el lazy-load por IntersectionObserver no dispara en una pestaña
  // oculta de headless. Frente ANTES de scrollear + espera real (los PNG del
  // fixture se generan al vuelo y tardan).
  await panel7.bringToFront().catch(() => {});
  await panel7.evaluate(`(() => { const g = document.getElementById('grid'); g.scrollTop = g.scrollHeight; })()`);
  await panel7.waitForFunction(
    () => [...document.querySelectorAll('#grid .lc-stage img')].filter((i) => i.complete && i.naturalWidth > 1).length >= 8,
    { timeout: 30000 }
  ).catch(() => {});
  await sleep(1200);
  const s7 = await panel7.evaluate(`({
    cards: document.querySelectorAll('#grid .card:not(.skeleton)').length,
    counter: document.getElementById('counterText')?.textContent || '',
    imgsLoaded: [...document.querySelectorAll('#grid .lc-stage img')].filter(i => i.complete && i.naturalWidth > 1).length,
    badges: document.querySelector('#grid .card') ? document.querySelectorAll('#grid .card .lc-badge').length : 0
  })`);
  check(s7.cards >= 10, `fotos reales en el panel (${s7.cards} cards)`);
  check(s7.imgsLoaded >= 8, `imágenes cargadas en las cards (${s7.imgsLoaded})`);
  check(s7.badges >= 3, `metadata (formato · dims · peso) en cada card (${s7.badges} badges)`);
  await panel7.screenshot({ path: path.join(RESULTS, "screenshot-full-real.png") });
  await panel7.evaluate(`document.getElementById('layoutSel').value = 'masonry'; document.getElementById('layoutSel').dispatchEvent(new Event('change'))`);
  await sleep(800);
  await panel7.screenshot({ path: path.join(RESULTS, "screenshot-masonry-real.png") });
  await panel7.close().catch(() => {});
  await tabPhotos.close().catch(() => {});

  // ============ A8: Carpeta destino FS Access (picker simulado) ============
  // El picker nativo no es conducible en headless; se simula el handle (con
  // queryPermission granted) y se verifica la rama FS de dlDeliver de verdad:
  // el fichero se escribe en el handle, no en el gestor de descargas.
  console.log("== A8. Carpeta destino FS Access (handle simulado) ==");
  const panel8 = await browser.newPage();
  await panel8.evaluateOnNewDocument(() => {
    window.__fsWritten = [];
    const fakeDir = {
      kind: "directory",
      name: "CarpetaPrueba",
      async queryPermission() { return "granted"; },
      async requestPermission() { return "granted"; },
      async getFileHandle(name) {
        return {
          kind: "file",
          name,
          async createWritable() {
            const parts = [];
            return {
              async write(b) { parts.push(b); },
              async close() { window.__fsWritten.push({ name, size: parts.reduce((a, p) => a + (p.size ?? p.byteLength ?? 0), 0) }); },
              async abort() {},
            };
          },
        };
      },
    };
    window.showDirectoryPicker = async () => fakeDir;
  });
  await panel8.goto(`chrome-extension://${extId}/panel/panel.html?operant-debug`, { waitUntil: "domcontentloaded" });
  await sleep(900);
  await panel8.evaluate(`document.getElementById('btnPickDir').click()`);
  await sleep(600);
  const fsLabel = await panel8.evaluate(`document.getElementById('fsDirName').textContent`);
  check(fsLabel === "CarpetaPrueba", `carpeta destino elegida visible (${fsLabel})`);
  await panel8.evaluate(`window.__operant.startDl({ url: '${FIXTURE}/media/sample.zip', filename: 'fs-audit.zip' })`);
  await panel8.waitForFunction(() => {
    const j = window.__operant.dlState();
    return j.length && j[0].status === "done";
  }, { timeout: 30000 }).catch(() => {});
  const fsWritten = await panel8.evaluate(`window.__fsWritten`);
  const zipSize = fs.statSync(path.join(__dirname, "fixtures/media/sample.zip")).size;
  check(fsWritten.length === 1 && fsWritten[0].name === "fs-audit.zip" && fsWritten[0].size === zipSize,
    `escrito en la carpeta destino (${JSON.stringify(fsWritten)}, esperado ${zipSize} bytes)`);
  await panel8.close().catch(() => {});

  // ============ A9: Grabacion de pantalla (captura simulada) ============
  // tabCapture real exige invocacion autentica en la pestana (no simulable
  // en headless): se sustituye el origen por un canvas.captureStream y se
  // verifica el pipeline completo (MediaRecorder -> OPFS -> entrega).
  console.log("== A9. Grabacion de pantalla (captura simulada) ==");
  const panel9 = await browser.newPage();
  await panel9.evaluateOnNewDocument(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext("2d");
    let x = 0;
    setInterval(() => {
      ctx.fillStyle = `hsl(${(x += 7) % 360} 70% 50%)`;
      ctx.fillRect(0, 0, 320, 180);
    }, 100);
    try {
      chrome.tabCapture = {
        capture: (opts, cb) => {
          const s = canvas.captureStream(10);
          if (cb) cb(s);
          return Promise.resolve(s);
        },
      };
    } catch {}
    try {
      const orig = chrome.permissions;
      chrome.permissions = { ...orig, contains: async () => true, request: async () => true };
    } catch {}
  });
  await panel9.goto(`chrome-extension://${extId}/panel/panel.html?operant-debug`, { waitUntil: "domcontentloaded" });
  await sleep(900);
  await panel9.click("#btnScreenRec");
  await sleep(2500);
  const rec1 = await panel9.evaluate(`({
    pressed: document.getElementById('btnScreenRec').getAttribute('aria-pressed'),
    jobs: window.__operant.dlState(),
  })`);
  check(rec1.pressed === "true" && rec1.jobs.some((j) => j.kind === "screenrec" && j.received > 0),
    `grabando con job screenrec (${JSON.stringify(rec1.jobs.map((j) => [j.kind, j.status, j.received]))})`);
  await panel9.click("#btnScreenRec");
  await panel9.waitForFunction(() => {
    const j = window.__operant.dlState().find((x) => x.kind === "screenrec");
    return j && j.status === "done";
  }, { timeout: 30000 }).catch(() => {});
  const rec2 = await panel9.evaluate(`({
    status: document.getElementById('statusText').textContent,
    jobs: window.__operant.dlState(),
  })`);
  check(rec2.jobs.some((j) => j.kind === "screenrec" && j.status === "done" && j.received > 0),
    `grabacion guardada como trabajo completado (${JSON.stringify(rec2.jobs.map((j) => [j.kind, j.status, j.received]))})`);
  check(/Grabación guardada|Recording saved/.test(rec2.status), `estado final de grabacion visible ("${rec2.status}")`);
  await panel9.close().catch(() => {});

  // ============ A10: DASH de una pista por la card ============
  console.log("== A10. DASH en navegador desde la card (sin companion) ==");
  const panel10 = await browser.newPage();
  await panel10.goto(`chrome-extension://${extId}/panel/panel.html?operant-debug`, { waitUntil: "domcontentloaded" });
  await sleep(900);
  await panel10.evaluate(`window.__operant.pin = true`);
  await panel10.evaluate(`window.__operant.setState(${JSON.stringify([{ url: FIXTURE + "/media/dash-test.mpd", type: "video", ext: "mpd", domain: "localhost", sizeKB: null }])}, { tab: "video" })`);
  await sleep(600);
  // La toolbar de la card es hover-revelada (no clicable por Puppeteer sin
  // hover): se revela con hover y se activa por DOM, que dispara el mismo
  // listener que un clic real.
  await panel10.hover("#grid .card").catch(() => {});
  await sleep(300);
  await panel10.evaluate(`document.querySelector('#grid .card button[aria-label="Descargar vídeo"], #grid .card button[aria-label="Download video"]')?.click()`);
  await panel10.waitForFunction(() => {
    const j = window.__operant.dlState().find((x) => x.kind === "dash");
    return j && j.status === "done";
  }, { timeout: 30000 }).catch(() => {});
  const dashState = await panel10.evaluate(`({
    status: document.getElementById('statusText').textContent,
    jobs: window.__operant.dlState(),
  })`);
  check(dashState.jobs.some((j) => j.kind === "dash" && j.status === "done" && j.received > 0),
    `job DASH completado (${JSON.stringify(dashState.jobs.map((j) => [j.kind, j.status, j.received]))})`);
  check(dashState.status.includes("Descargado DASH"), `estado de fin DASH visible ("${dashState.status}")`);
  await panel10.close().catch(() => {});

  console.log(`\n===== AUDITORIA PANEL: ${PASS} PASS / ${FAIL} FAIL =====`);
  await browser.close();
  process.exit(FAIL ? 1 : 0);
})().catch((e) => {
  console.error("Fallo del audit:", e);
  process.exit(1);
});
