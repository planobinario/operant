// tests/unit/packaging.test.js - Lo que DENTRO de los paquetes se distribuye.
//
// POR QUÉ ESTE FICHERO EXISTE
// ---------------------------
// `npm run build` (Chromium) y `npm run build:firefox` escribían los dos en
// `web-ext-artifacts/` con el MISMO nombre de fichero, porque web-ext deriva el
// zip del nombre+versión de la extensión. El segundo build sobrescribía al
// primero. Ambos terminaban con código 0, `npm test` pasaba, la CI subía
// `web-ext-artifacts/*.zip` y.Clickingly: se distribucía UN paquete.
//
// Es decir: el paquete de CHROME —la plataforma para la que existe la
// extensión— no se publicaba, y nada en el repositorio lo señalaba. Todo lo
// que se comprobaba era que el código fuente fuera correcto, nunca que el
// artefacto lo reflejara.
//
// Estos tests son esa red. Leen los zips ya construidos y comprueban que cada
// destino produce el manifest que le corresponde. Si alguien vuelve a unificar
// los directorios, o si una traducción de Firefox deja de aplicarse, falla aquí
// y no en la tienda.
//
// Los builds NO son un requisito previo que el lector deba recordar: si los
// zips no existen, `before()` los construye (`npm run build` +
// `build:firefox`) y un fallo de build es un FALLO del test. Saltarse la
// verificación en silencio dejaba `npm test` verde sin comprobar ningún
// paquete, que era exactamente el bug que este fichero existe para cazar.

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ARTIFACTS = resolve(ROOT, "web-ext-artifacts");
const PKG_VERSION = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")).version;

// Un ZIP es un contenedor simple: el índice central es la lista de entradas con
// su offset, y cada entrada tiene su cabecera local con el tamaño real del
// dato. Los paquetes de web-ext van comprimidos con DEFLATE (método 8), así que
// leer un fichero exige inflarlo; `zlib` viene en Node, así que esto no añade
// dependencias al proyecto.
const STORED = 0;
const DEFLATED = 8;

function readZip(zipPath) {
  const buf = readFileSync(zipPath);
  // Firma End of Central Directory (PK\005\006), barrida desde el final.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.notEqual(eocd, -1, `no parece un ZIP valido: ${zipPath}`);
  const count = buf.readUInt16LE(eocd + 10); // u16: leerlo como u32 arrastra el tamaño del índice
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, "entrada central corrupta en el indice central");
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);

    // La cabecera local repite nombre y extra con longitudes propias, que no
    // tienen por que coincidir con las del indice central.
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compressedSize);

    let data;
    if (method === STORED) data = Buffer.from(raw);
    else if (method === DEFLATED) data = inflateRawSync(raw);
    else throw new Error(`metodo de compresion no soportado (${method}) en ${name}`);

    files.set(name, { data, method, compressedSize, size: data.length });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { files };
}

function manifestOf(zipPath) {
  const { files } = readZip(zipPath);
  const f = files.get("manifest.json");
  assert.ok(f, `el zip no contiene manifest.json: ${zipPath}`);
  return JSON.parse(f.data.toString("utf8"));
}

function zipIn(dir) {
  if (!existsSync(dir)) return null;
  // Determinista (nada de `[0]` arbitrario): solo el zip de la versión de
  // package.json, y si hubiera varios, el más reciente por mtime (empate:
  // orden alfabético). Un zip de otra versión NO cuenta como build válido.
  const suffix = `${PKG_VERSION}.zip`;
  const zips = readdirSync(dir)
    .filter((f) => f.endsWith(suffix))
    .map((f) => resolve(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs || a.localeCompare(b));
  return zips.length ? zips[0] : null;
}

const chromiumZip = () => zipIn(resolve(ARTIFACTS, "chromium"));
const firefoxZip = () => zipIn(resolve(ARTIFACTS, "firefox"));

const hasBuilds = () => !!(chromiumZip() && firefoxZip());

// Sin builds previos NO se salta nada (eso era vacuidad: `npm test` verde sin
// verificar ningún paquete). Se construyen aquí; si el build falla, el hook
// lanza y toda la suite falla, que es el comportamiento honesto.
function ensureBuilds() {
  if (hasBuilds()) return;
  const isWin = process.platform === "win32";
  const npmCmd = isWin ? "npm.cmd" : "npm";
  // Node >=22.12 (mitigación CVE-2024-27980) rechaza lanzar un .cmd sin
  // shell (spawnSync npm.cmd EINVAL) y cancelaba los 7 tests de paquetes
  // solo en Windows. Con shell los argumentos literales de abajo no llevan
  // entrada de usuario, así que no hay superficie de inyección.
  const opts = { cwd: ROOT, stdio: "inherit", shell: isWin };
  console.log("[packaging] sin builds: ejecutando `npm run build && npm run build:firefox`…");
  execFileSync(npmCmd, ["run", "build"], opts);
  execFileSync(npmCmd, ["run", "build:firefox"], opts);
  assert.ok(hasBuilds(), "tras construir faltan los zips de Chromium/Firefox para la versión de package.json");
}

describe("paquetes distribuibles", () => {
  before(() => {
    ensureBuilds();
  });

  test("Chromium y Firefox se empaquetan en directorios DISTINTOS", () => {
    // Esta es la aserción que habría atrapado la sobrescritura. Los dos
    // artefactos comparten nombre de fichero por diseño (nombre+versión), así
    // que la única forma de distinguirlos es el directorio.
    assert.ok(chromiumZip() && firefoxZip(), "faltan los builds (before() debió construirlos)");
    assert.ok(chromiumZip(), "falta el paquete de Chromium (web-ext-artifacts/chromium/)");
    assert.ok(firefoxZip(), "falta el paquete de Firefox (web-ext-artifacts/firefox/)");
    assert.notEqual(chromiumZip(), firefoxZip(), "ambos paquetes apuntan al mismo fichero: uno sobrescribe al otro");
  });

  test("el paquete de Chromium conserva service_worker, side_panel y la clave", () => {
    assert.ok(chromiumZip() && firefoxZip(), "faltan los builds (before() debió construirlos)");
    const m = manifestOf(chromiumZip());
    assert.equal(m.background.service_worker, "background.js");
    assert.equal(m.side_panel.default_path, "panel/panel.html");
    assert.ok(m.key, "Chrome necesita `key` para conservar el extension ID entre instalaciones");
    assert.ok(m.permissions.includes("sidePanel"), "Chrome necesita el permiso sidePanel");
  });

  test("el paquete de Firefox usa background.scripts y sidebar_action, sin clave", () => {
    assert.ok(chromiumZip() && firefoxZip(), "faltan los builds (before() debió construirlos)");
    const m = manifestOf(firefoxZip());
    assert.deepEqual(m.background.scripts, ["background.js"], "Gecko no tiene service workers");
    assert.equal(m.background.service_worker, undefined, "Firefox no soporta service_worker");
    assert.equal(m.side_panel, undefined, "Firefox no tiene sidePanel API");
    assert.equal(m.sidebar_action.default_panel, "panel/panel.html");
    assert.equal(m.key, undefined, "la clave pública de Chrome no viaja al paquete de Firefox");
    assert.ok(!m.permissions.includes("sidePanel"), "sidePanel no existe en Firefox");
  });

  test("ambos paquetes llevan la misma versión, y es la de package.json", () => {
    assert.ok(chromiumZip() && firefoxZip(), "faltan los builds (before() debió construirlos)");
    const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
    assert.equal(manifestOf(chromiumZip()).version, pkg.version);
    assert.equal(manifestOf(firefoxZip()).version, pkg.version);
    assert.ok(chromiumZip().endsWith(`${pkg.version}.zip`), `el zip no se renombra con la versión: ${chromiumZip()}`);
    assert.ok(firefoxZip().endsWith(`${pkg.version}.zip`), `el zip no se renombra con la versión: ${firefoxZip()}`);
  });

  test("ningún paquete incluye el ejecutable del host nativo", () => {
    assert.ok(chromiumZip() && firefoxZip(), "faltan los builds (before() debió construirlos)");
    for (const z of [chromiumZip(), firefoxZip()]) {
      const { files } = readZip(z);
      const offenders = [...files.keys()].filter((n) => /\.(exe|dll|msi|so|dylib)$/i.test(n));
      assert.deepEqual(offenders, [], `${z} incluye binarios: ${offenders.join(", ")}`);
    }
  });

  test("ningún paquete incluye la clave privada ni material de secretos", () => {
    assert.ok(chromiumZip() && firefoxZip(), "faltan los builds (before() debió construirlos)");
    for (const z of [chromiumZip(), firefoxZip()]) {
      const { files } = readZip(z);
      const marker = ["BEGIN", "PRIVATE KEY"].join(" ");
      for (const [name, f] of files) {
        if (f.size > 4 * 1024 * 1024) continue;
        assert.ok(!f.data.toString("latin1").includes(marker), `${z}: ${name} contiene material de clave privada`);
      }
    }
  });

  test("el paquete incluye el código que el motor necesita", () => {
    // Un build de Firefox que se olvidara de un fichero compartido fallaría en
    // runtime, no en el linter: el linter solo mira el manifest.
    assert.ok(chromiumZip() && firefoxZip(), "faltan los builds (before() debió construirlos)");
    const required = [
      "manifest.json",
      "background.js",
      "panel/panel.html",
      "panel/panel.js",
      "panel/theme-boot.js",
      "panel/player.js",
      "content.js",
      "shared/hls-fast.js",
      "shared/media-core.js",
      "shared/filename.js",
      "shared/icons.js",
      "icons/icon48.png",
    ];
    const { files } = readZip(firefoxZip());
    const names = [...files.keys()];
    for (const f of required) {
      assert.ok(names.includes(f), `el paquete de Firefox no incluye ${f}`);
    }
  });
});
