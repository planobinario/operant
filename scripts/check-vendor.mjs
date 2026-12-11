// scripts/check-vendor.mjs — Las librerías vendorizadas no se tocan en silencio.
//
// `src/vendor/` contiene código de terceros minificado (hls.js, dash.js,
// JSZip): nadie lo lee en un diff. Este check ata cada fichero a su SHA-256 y
// a su texto de licencia en vendor.lock.json (resumen en THIRD_PARTY.md).
// Si un fichero cambia —actualización deliberada o manipulación— el hash no
// coincide y hay que actualizar el lock a mano, revisando qué ha entrado.
//
// Uso:  node scripts/check-vendor.mjs

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(readFileSync(resolve(ROOT, "vendor.lock.json"), "utf8"));
const errors = [];

if (!Array.isArray(lock.files) || !lock.files.length) {
  console.error("vendor.lock.json no declara ningún fichero: el extractor estaría roto.");
  process.exit(1);
}

for (const entry of lock.files) {
  const abs = resolve(ROOT, entry.file);
  if (!existsSync(abs)) {
    errors.push(`${entry.file}: no existe (declarado en vendor.lock.json)`);
    continue;
  }
  const sha = createHash("sha256").update(readFileSync(abs)).digest("hex");
  if (sha !== entry.sha256) {
    errors.push(
      `${entry.file}: SHA-256 ${sha} != ${entry.sha256} del lock. ` +
        `Si es una actualización deliberada, revisa el diff upstream y actualiza vendor.lock.json (y THIRD_PARTY.md).`
    );
  }
  const licAbs = resolve(ROOT, entry.licenseFile || "");
  if (!entry.licenseFile || !existsSync(licAbs) || statSync(licAbs).size === 0) {
    errors.push(`${entry.file}: falta el texto de licencia ${entry.licenseFile} (ver THIRD_PARTY.md)`);
  }
}

if (errors.length) {
  console.error("Vendor no coincide con vendor.lock.json:");
  for (const e of errors) console.error(`  · ${e}`);
  process.exit(1);
}

console.log(`Vendor verificado: ${lock.files.length} fichero(s) con SHA-256 y licencia presentes.`);
