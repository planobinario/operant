// scripts/check-lint-baseline.mjs — Congela la deuda conocida de lint y
// falla ante cualquier deuda NUEVA.
//
// POR QUÉ NO BASTA CON `--warnings-as-errors`
// -------------------------------------------
// Ponerlo hace la CI roja desde el primer día por 20 avisos que nadie ha
// revisado todavía, y la reacción natural sería subir el umbral o silenciar el
// linter. Peor: un `--warnings-as-errors` que alguien relaja una vez ya no
// vuelve a detectar nada.
//
// Lo que hace este script en su lugar:
//   · ejecuta addons-linter y lee el JSON;
//   · falla si hay CUALQUIER error (nunca se perdona un error);
//   · compara recuentos POR (fichero, código) contra lint-baseline.json y
//     falla ante cualquier diferencia: un aviso nuevo sin baseline, uno que
//     sube, y también uno que baja (hay que fijar el número nuevo a mano).
//
// La deuda queda anotada y justificada fichero a fichero, y añadir un
// innerHTML nuevo obliga a decidir si es seguro en vez de compensarlo
// quitando otro en otro fichero (lo que el recuento global permitía).
//
// Uso:  node scripts/check-lint-baseline.mjs
// Requiere que exista dist-firefox/ (npm run build:firefox).

import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const baseline = JSON.parse(readFileSync(resolve(ROOT, "lint-baseline.json"), "utf8"));

if (!existsSync(resolve(ROOT, "dist-firefox/manifest.json"))) {
  console.error("dist-firefox/ no existe. Ejecuta `npm run build:firefox` antes de este check.");
  process.exit(1);
}

// `npx` no es un ejecutable en Windows: se invoca a través del shell que lo
// acompaña, o se llama directamente al binario local de web-ext si está
// instalado (que es lo que hace `npm run`, sin descargar nada de la red).
function runLinter() {
  const candidates = [
    { file: process.platform === "win32" ? "npx.cmd" : "npx", args: ["--yes", "web-ext", "lint", "--source-dir=./dist-firefox", "--output=json"] },
    { file: "node", args: [resolve(ROOT, "node_modules/web-ext/bin/web-ext.js"), "lint", "--source-dir=./dist-firefox", "--output=json"] },
  ];
  let lastErr = null;
  for (const c of candidates) {
    try {
      return execFileSync(c.file, c.args, {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 32 * 1024 * 1024,
      });
    } catch (e) {
      // addons-linter sale con código distinto de 0 si hay errores, pero su
      // salida JSON sigue siendo válida: hay que leerla igualmente. Solo se
      // considera fallido el intento si no produjo nada usable.
      if (e.stdout && String(e.stdout).trim()) return String(e.stdout);
      lastErr = e;
    }
  }
  throw lastErr || new Error("no se pudo ejecutar addons-linter");
}

let raw = "";
try {
  raw = runLinter();
} catch (e) {
  console.error("no se pudo ejecutar addons-linter:", String(e.message || e));
  process.exit(1);
}

// A veces el JSON viene precedido de líneas de log.
const start = raw.indexOf("{");
if (start < 0) {
  console.error("addons-linter no devolvió JSON legible.");
  process.exit(1);
}
let report;
try {
  report = JSON.parse(raw.slice(start));
} catch (e) {
  console.error("no se pudo parsear el JSON de addons-linter:", String(e.message || e));
  process.exit(1);
}

const errors = report.errors || [];
const warnings = report.warnings || [];
const notices = report.notices || [];

const failures = [];

if (errors.length > 0) {
  failures.push(`${errors.length} error(es) de addons-linter (nunca se aceptan):`);
  for (const e of errors.slice(0, 10)) failures.push(`  · [${e.code}] ${e.file}: ${e.message}`);
}

// Recuento POR (fichero, código), no global: el baseline anterior dejaba mover
// avisos entre ficheros (uno nuevo en content.js se compensaba quitando otro
// en panel.js). Con la forma por-fichero, CUALQUIER diferencia —suba o baje—
// obliga a revisar y actualizar lint-baseline.json a mano: subir es deuda
// nueva; bajar es buena noticia que hay que registrar, no silencio.
const normFile = (f) => (f || "").replace(/^\.\/dist-firefox\//, "").replace(/^dist-firefox\//, "");
const observed = new Map(); // "file\0code" -> count
for (const w of warnings) {
  const key = `${normFile(w.file)}\0${w.code}`;
  observed.set(key, (observed.get(key) || 0) + 1);
}

const baselineFiles = baseline.files || {};
const baselineKeys = new Set();
for (const [file, codes] of Object.entries(baselineFiles)) {
  for (const [code, n] of Object.entries(codes)) {
    const key = `${file}\0${code}`;
    baselineKeys.add(key);
    const seen = observed.get(key) || 0;
    if (seen !== n) {
      failures.push(
        `${file} [${code}]: ${seen} aviso(s) observados vs ${n} en baseline. ` +
          (seen > n
            ? `Deuda NUEVA: si es un innerHTML con datos de página, es inyección (usa textContent/DOM); si es SVG estático, debe cubrirlo tests/unit/icons.test.js.`
            : `Ha bajado: actualiza lint-baseline.json a mano para fijar el nuevo número.`)
      );
    }
  }
}
for (const [key, count] of observed) {
  if (!baselineKeys.has(key)) {
    const [file, code] = key.split("\0");
    failures.push(`Aviso SIN baseline: ${file} [${code}] (${count}). Añádelo a lint-baseline.json con su justificación o elimínalo.`);
  }
}
if (errors.length > (baseline.errors ?? 0)) {
  failures.push(`errores por encima del baseline (${baseline.errors ?? 0}): ${errors.length}`);
}

const total = warnings.length;
const ownUnsafe = warnings.filter((w) => w.code === "UNSAFE_VAR_ASSIGNMENT" && !/vendor\//.test(normFile(w.file))).length;
const vendorEval = warnings.filter((w) => w.code === "DANGEROUS_EVAL" && /vendor\//.test(normFile(w.file))).length;

console.log(
  `addons-linter: ${errors.length} errores · ${total} avisos ` +
    `(${ownUnsafe} innerHTML en código propio con invariante cubierta por tests/unit/icons.test.js, ` +
    `${vendorEval} en vendor) · ${notices.length} avisos informativos`
);

if (failures.length) {
  console.error("\nLa validación del paquete falla:");
  for (const f of failures) console.error(`  · ${f}`);
  process.exit(1);
}
console.log("Baseline respetado (sin errores, sin avisos nuevos).");
