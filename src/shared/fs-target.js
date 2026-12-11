// fs-target.js — Destino de descarga vía File System Access API.
/* global module, exports */
//
// Por qué existe este módulo: en el panel de Chromium la extensión puede
// ofrecer "elegir carpeta de descarga" con showDirectoryPicker(). El
// FileSystemDirectoryHandle elegido es clonable vía structured clone, así
// que puede persistir entre sesiones del panel en IndexedDB
// (base "operant-fs", almacén "handles") y reutilizarse después.
//
// Firefox no tiene showDirectoryPicker: esa capacidad se oculta (feature
// hide) consultando isFsAccessSupported(), nunca asumiendo la API.
//
// Las descargas se entregan desde código asíncrono (dlDeliver), sin gesto
// del usuario, y requestPermission() EXIGE un gesto. Por eso la decisión
// de destino es pura y testeable (decideDeliverTarget): solo se escribe en
// la carpeta elegida con permiso ya concedido ("granted"); cualquier otro
// estado ("prompt" incluido, que necesitaría un gesto imposible en ese
// momento) degrada a la descarga normal del navegador ("downloads").
//
// Todos los envoltorios de IndexedDB y de permisos degradan sin lanzar
// (false / null / "denied"): los llaman rutas de UI, donde una excepción
// sería un panel roto en vez de una descarga de respaldo. La única que
// lanza es writeBlobToDir, que envuelve el fallo con un mensaje en
// español apto para mostrar al usuario.
//
// Se carga como script clásico si el panel lo cablea así o como módulo
// ESM; en ambos casos publica globalThis.OperantFsTarget.

(function (global) {
  "use strict";

  const IDB_NOMBRE = "operant-fs";
  const IDB_VERSION = 1;
  const IDB_STORE = "handles";
  const CLAVE_DIR = "downloadDir";
  const NOMBRE_FALLBACK = "descarga";
  const LONGITUD_MAX = 180;

  // ¿Existe la File System Access API en este entorno? `env` es inyectable
  // para poder testearlo con objetos falsos ({} / {showDirectoryPicker: fn}).
  function isFsAccessSupported(env = globalThis) {
    return typeof env?.showDirectoryPicker === "function";
  }

  // Sanea un nombre para usarlo como nombre de fichero dentro de la carpeta
  // elegida: nunca puede escapar de ella ni romperla. Función pura.
  //   - "/" y "\" se convierten en "_" (sin separadores no hay traversal).
  //   - Los caracteres de control se colapsan (cada racha -> "_").
  //   - Se quitan los puntos/espacios iniciales (nada de ".." ni ocultos
  //     a propósito): "..\\evil.mp4" -> "_evil.mp4", "..oculto" -> "oculto".
  //   - Si tras sanear no queda nada, "descarga".
  //   - Longitud acotada a 180 unidades UTF-16 sin partir un par surrogate
  //     (un emoji justo en el borde se descarta entero, nunca a medias).
  function sanitizeNameForFs(name) {
    let s = typeof name === "string" ? name : String(name ?? "");
    s = s.replace(/^[\s.]+/, "");
    s = s.replace(/[/\\]/g, "_");
    s = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, "_");
    s = s.replace(/^[\s.]+/, "");
    if (!s) return NOMBRE_FALLBACK;
    if (s.length > LONGITUD_MAX) {
      s = s.slice(0, LONGITUD_MAX);
      const ultimo = s.charCodeAt(s.length - 1);
      if (ultimo >= 0xd800 && ultimo <= 0xdbff) s = s.slice(0, -1);
    }
    return s || NOMBRE_FALLBACK;
  }

  // Decisión pura de destino en el momento de entregar la descarga.
  // "fs" (escribir en la carpeta elegida) SOLO con handle y permiso ya
  // concedido. "prompt" no sirve aquí: pedirlo exige un gesto del usuario
  // y dlDeliver corre en código asíncrono sin gesto, así que la descarga
  // normal del navegador es el respaldo correcto.
  function decideDeliverTarget(entrada) {
    const { hasHandle, permission } = entrada || {};
    return hasHandle && permission === "granted" ? "fs" : "downloads";
  }

  // --- Mini-envoltorio de IndexedDB (sin dependencias) --------------------
  // Nunca lanza: si IndexedDB no existe (Node, Firefox antiguo, modo
  // privado…) se resuelve null/false y la UI degrada a "downloads".

  function idbOpen() {
    return new Promise((resolve) => {
      let idb;
      try {
        idb = global.indexedDB;
      } catch {
        resolve(null);
        return;
      }
      if (!idb || typeof idb.open !== "function") {
        resolve(null);
        return;
      }
      let req;
      try {
        req = idb.open(IDB_NOMBRE, IDB_VERSION);
      } catch {
        resolve(null);
        return;
      }
      if (!req) {
        resolve(null);
        return;
      }
      try {
        req.onupgradeneeded = () => {
          try {
            const db = req.result;
            const nombres = db?.objectStoreNames;
            const existe =
              nombres && typeof nombres.contains === "function"
                ? nombres.contains(IDB_STORE)
                : false;
            if (!existe) db.createObjectStore(IDB_STORE);
          } catch {
            /* el fallo de la transacción de actualización llegará por onerror */
          }
        };
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  function cerrarDb(db) {
    try {
      db?.close?.();
    } catch {
      /* cerrar es limpieza: nunca debe romper la operación */
    }
  }

  // Guarda `value` bajo `key` (claves fuera de línea: el almacén no tiene
  // keyPath). Resuelve true solo cuando la transacción confirma; ante
  // cualquier fallo, false.
  async function idbSet(key, value) {
    let db = null;
    try {
      db = await idbOpen();
      if (!db) return false;
      return await new Promise((resolve) => {
        let terminado = false;
        const terminar = (valor) => {
          if (terminado) return;
          terminado = true;
          cerrarDb(db);
          resolve(valor);
        };
        try {
          const tx = db.transaction(IDB_STORE, "readwrite");
          const store = tx.objectStore(IDB_STORE);
          const req = store.put(value, key);
          req.onsuccess = () => {};
          req.onerror = () => terminar(false);
          tx.oncomplete = () => terminar(true);
          tx.onerror = () => terminar(false);
          tx.onabort = () => terminar(false);
        } catch {
          terminar(false);
        }
      });
    } catch {
      cerrarDb(db);
      return false;
    }
  }

  // Lee `key`; una clave ausente (undefined en el almacén) se normaliza a
  // null. Ante cualquier fallo, null.
  async function idbGet(key) {
    let db = null;
    try {
      db = await idbOpen();
      if (!db) return null;
      return await new Promise((resolve) => {
        let terminado = false;
        const terminar = (valor) => {
          if (terminado) return;
          terminado = true;
          cerrarDb(db);
          resolve(valor);
        };
        try {
          const tx = db.transaction(IDB_STORE, "readonly");
          const store = tx.objectStore(IDB_STORE);
          const req = store.get(key);
          req.onsuccess = () => terminar(req.result ?? null);
          req.onerror = () => terminar(null);
          tx.onerror = () => terminar(null);
          tx.onabort = () => terminar(null);
        } catch {
          terminar(null);
        }
      });
    } catch {
      cerrarDb(db);
      return null;
    }
  }

  // Borra `key`. Borrar una clave ausente también es éxito en IndexedDB.
  // Ante cualquier fallo, false.
  async function idbDel(key) {
    let db = null;
    try {
      db = await idbOpen();
      if (!db) return false;
      return await new Promise((resolve) => {
        let terminado = false;
        const terminar = (valor) => {
          if (terminado) return;
          terminado = true;
          cerrarDb(db);
          resolve(valor);
        };
        try {
          const tx = db.transaction(IDB_STORE, "readwrite");
          const store = tx.objectStore(IDB_STORE);
          const req = store.delete(key);
          req.onsuccess = () => {};
          req.onerror = () => terminar(false);
          tx.oncomplete = () => terminar(true);
          tx.onerror = () => terminar(false);
          tx.onabort = () => terminar(false);
        } catch {
          terminar(false);
        }
      });
    } catch {
      cerrarDb(db);
      return false;
    }
  }

  // Persistencia del directorio de descarga elegido en el panel. El handle
  // sobrevive entre sesiones porque IndexedDB lo guarda por structured
  // clone, igual que lo restauraría loadDirHandle().
  function saveDirHandle(handle) {
    return idbSet(CLAVE_DIR, handle);
  }

  function loadDirHandle() {
    return idbGet(CLAVE_DIR);
  }

  function clearDirHandle() {
    return idbDel(CLAVE_DIR);
  }

  // --- Permisos sobre el handle -------------------------------------------
  // Solo tocan métodos del handle recibido (sin globales) y degradan a
  // "denied"/false ante cualquier problema: son la puerta a decideDeliverTarget.

  async function queryWritePermission(handle) {
    if (!handle?.queryPermission) return "denied";
    try {
      return await handle.queryPermission({ mode: "readwrite" });
    } catch {
      return "denied";
    }
  }

  // OJO: requestPermission() exige un gesto del usuario (transient
  // activation). Quien llame a esto debe hacerlo desde un gesto (p. ej. el
  // clic en "elegir carpeta"), nunca desde dlDeliver.
  async function requestWritePermission(handle) {
    if (!handle?.requestPermission) return false;
    try {
      return (await handle.requestPermission({ mode: "readwrite" })) === "granted";
    } catch {
      return false;
    }
  }

  // Escribe `blob` como fichero dentro de `handle` con el nombre saneado y
  // devuelve ese nombre. Si algo falla a mitad, intenta abortar el writable
  // y relanza un Error en español con la causa original incluida.
  async function writeBlobToDir(handle, fileName, blob) {
    if (!handle) throw new Error("Sin carpeta destino seleccionada");
    const safeName = sanitizeNameForFs(fileName);
    let writable = null;
    try {
      const fileHandle = await handle.getFileHandle(safeName, { create: true });
      writable = await fileHandle.createWritable();
      await writable.write(blob);
      await writable.close();
      return safeName;
    } catch (err) {
      if (writable) {
        try {
          await writable.abort();
        } catch {
          /* se informa del error original, no del de abortar */
        }
      }
      const detalle =
        err && typeof err.message === "string" && err.message
          ? err.message
          : String(err || "error desconocido");
      throw new Error(
        `No se pudo escribir "${safeName}" en la carpeta destino: ${detalle}`,
        { cause: err }
      );
    }
  }

  const OperantFsTarget = {
    isFsAccessSupported,
    sanitizeNameForFs,
    decideDeliverTarget,
    idbOpen,
    idbSet,
    idbGet,
    idbDel,
    saveDirHandle,
    loadDirHandle,
    clearDirHandle,
    queryWritePermission,
    requestWritePermission,
    writeBlobToDir,
  };
  global.OperantFsTarget = OperantFsTarget;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = OperantFsTarget;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);

export const OperantFsTarget = globalThis.OperantFsTarget;
export default globalThis.OperantFsTarget;
