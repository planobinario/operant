// tests/chrome-resolve.js — Resolución ÚNICA de Chrome for Testing para los
// harnesses (run-verification, run-panel-audit). Antes cada harness buscaba
// `chrome.exe` a mano (imposible en Linux: el panel-audit ni arrancaba) o
// descargaba `chrome@stable` flotante (build distinto en cada ejecución).
//
// Orden de resolución:
//   1. $CHROME_PATH si existe.
//   2. Caché local en tests/.chrome/chrome/<plataforma>/<build>: cualquier `chrome`/`chrome.exe`.
//   3. Descarga del build PINNEADO en tests/chrome-version.txt con
//      @puppeteer/browsers (mismo build en local y en CI; la CI además cachea
//      tests/.chrome con actions/cache clave = ese fichero).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CHROME_CACHE = join(TESTS_DIR, ".chrome");

export function pinnedChromeVersion() {
  const file = join(TESTS_DIR, "chrome-version.txt");
  const version = readFileSync(file, "utf8").trim().split(/\s+/)[0];
  if (!version) throw new Error(`tests/chrome-version.txt está vacío: sin build pinneado no hay resolución determinista`);
  return version;
}

function puppeteerPlatform() {
  if (process.platform === "win32") return "win64";
  if (process.platform === "darwin") return process.arch === "arm64" ? "mac_arm64" : "mac";
  return "linux";
}

function walkForChrome(dir, depth, out) {
  if (depth < 0 || !existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isFile() && (entry === "chrome" || entry === "chrome.exe")) out.push(full);
    else if (st.isDirectory()) walkForChrome(full, depth - 1, out);
  }
}

/** Busca un ejecutable de Chrome ya descargado bajo cacheDir/chrome. */
export function findChromeInCache(cacheDir = DEFAULT_CHROME_CACHE) {
  const found = [];
  walkForChrome(join(cacheDir, "chrome"), 3, found);
  if (!found.length) return null;
  const wanted = process.platform === "win32" ? "chrome.exe" : "chrome";
  return found.find((f) => f.endsWith(wanted)) || found[0];
}

/**
 * Resuelve el ejecutable de Chrome for Testing.
 * @returns {Promise<{executablePath: string, note: string}>}
 */
export async function resolveChrome(cacheDir = DEFAULT_CHROME_CACHE) {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
    return {
      executablePath: process.env.CHROME_PATH,
      note: "CHROME_PATH (puede que no cargue extensiones en Stable >= 137)",
    };
  }
  const cached = findChromeInCache(cacheDir);
  if (cached) return { executablePath: cached, note: `Chrome for Testing (caché en ${cacheDir})` };

  const buildId = pinnedChromeVersion();
  console.log(`Descargando Chrome for Testing ${buildId} (pinneado en tests/chrome-version.txt, una sola vez)...`);
  const { install, computeExecutablePath, resolveBuildId } = await import("@puppeteer/browsers");
  const platform = puppeteerPlatform();
  const resolved = await resolveBuildId("chrome", platform, buildId);
  await install({ browser: "chrome", platform, buildId: resolved, cacheDir });
  let executablePath = computeExecutablePath({ browser: "chrome", platform, buildId: resolved, cacheDir });
  if (!existsSync(executablePath)) executablePath = findChromeInCache(cacheDir);
  if (!executablePath || !existsSync(executablePath)) {
    throw new Error(`no se encontró el ejecutable de Chrome for Testing ${resolved} tras instalar en ${cacheDir}`);
  }
  return { executablePath, note: `Chrome for Testing ${resolved} (descargado, pinneado)` };
}

/** Puerto libre efímero: escuchar en 0 y soltar, para no chocar con instancias del usuario en 8765. */
export function pickFreePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePromise(port));
    });
  });
}

/** Espera a que la URL responda HTTP (cualquier estado), con timeout. Sustituye a los sleep fijos. */
export async function waitForHttp(url, { timeoutMs = 15000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(2000) });
      return true;
    } catch (e) {
      lastError = e;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
  throw new Error(`sin respuesta HTTP en ${url} tras ${timeoutMs} ms (${lastError?.message || "timeout"})`);
}
