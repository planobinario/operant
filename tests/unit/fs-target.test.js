// tests/unit/fs-target.test.js — Destino FS Access (lógica pura + guardas).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { OperantFsTarget } from "../../src/shared/fs-target.js";

const {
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
} = OperantFsTarget;

describe("isFsAccessSupported", () => {
  test("solo true con showDirectoryPicker como función en el entorno dado", () => {
    assert.equal(isFsAccessSupported({}), false);
    assert.equal(isFsAccessSupported({ showDirectoryPicker: async () => {} }), true);
    assert.equal(isFsAccessSupported({ showDirectoryPicker: 42 }), false);
  });
});

describe("decideDeliverTarget", () => {
  test("fs solo con handle y permiso granted; prompt/denied/ausencia -> downloads", () => {
    assert.equal(decideDeliverTarget({ hasHandle: true, permission: "granted" }), "fs");
    assert.equal(decideDeliverTarget({ hasHandle: true, permission: "prompt" }), "downloads");
    assert.equal(decideDeliverTarget({ hasHandle: true, permission: "denied" }), "downloads");
    assert.equal(decideDeliverTarget({ hasHandle: false, permission: "granted" }), "downloads");
    assert.equal(decideDeliverTarget({ hasHandle: true, permission: undefined }), "downloads");
    assert.equal(decideDeliverTarget({ hasHandle: true, permission: null }), "downloads");
    assert.equal(decideDeliverTarget({}), "downloads");
    assert.equal(decideDeliverTarget(), "downloads");
    // Un handle real (objeto) también cuenta como hasHandle.
    assert.equal(decideDeliverTarget({ hasHandle: {}, permission: "granted" }), "fs");
  });
});

describe("sanitizeNameForFs", () => {
  test("los separadores / y \\ se convierten en _ (nunca quedan en el nombre)", () => {
    assert.equal(sanitizeNameForFs("a/b.mp4"), "a_b.mp4");
    assert.equal(sanitizeNameForFs("a\\b.mp4"), "a_b.mp4");
    const r = sanitizeNameForFs("carpeta/sub\\fichero.mp4");
    assert.ok(!r.includes("/"), r);
    assert.ok(!r.includes("\\"), r);
  });

  test("el traversal ..\\evil.mp4 ya no empieza por punto ni contiene segmentos ..", () => {
    const r = sanitizeNameForFs("..\\evil.mp4");
    assert.equal(r, "_evil.mp4");
    assert.ok(!r.startsWith("."), r);
    assert.ok(!r.includes("\\"), r);
    assert.ok(!r.includes("/"), r);
    assert.ok(!r.includes(".."), r);
  });

  test("vacío, solo espacios/puntos o nulo -> descarga", () => {
    assert.equal(sanitizeNameForFs(""), "descarga");
    assert.equal(sanitizeNameForFs("   "), "descarga");
    assert.equal(sanitizeNameForFs("..."), "descarga");
    assert.equal(sanitizeNameForFs(null), "descarga");
    assert.equal(sanitizeNameForFs(undefined), "descarga");
  });

  test("un nombre normal se conserva tal cual; se quitan puntos/espacios iniciales", () => {
    assert.equal(sanitizeNameForFs("Mi Video (2024) - final.mp4"), "Mi Video (2024) - final.mp4");
    assert.equal(sanitizeNameForFs("canción ♪ favorita.mp3"), "canción ♪ favorita.mp3");
    assert.equal(sanitizeNameForFs("  ..oculto.mp4"), "oculto.mp4");
  });

  test("los controles se colapsan a un único _ y no queda ninguno", () => {
    const ctrl = String.fromCharCode(0, 7, 31);
    const r = sanitizeNameForFs(`a${ctrl}b.mp4`);
    assert.equal(r, "a_b.mp4");
    for (let i = 0; i < r.length; i++) {
      const c = r.charCodeAt(i);
      assert.ok(c >= 0x20 && !(c >= 0x7f && c <= 0x9f), `control en ${i}: ${c}`);
    }
  });

  test("un nombre muy largo se acota a <=180 caracteres", () => {
    const r = sanitizeNameForFs("a".repeat(300) + ".mp4");
    assert.ok(r.length <= 180, `length=${r.length}`);
    assert.equal(r, "a".repeat(180));
  });

  test("el corte no parte un emoji (sin surrogates sueltos en el borde)", () => {
    const tieneSurrogateSuelto = (s) => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const sig = s.charCodeAt(i + 1);
          if (!(sig >= 0xdc00 && sig <= 0xdfff)) return true;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          const ant = s.charCodeAt(i - 1);
          if (!(ant >= 0xd800 && ant <= 0xdbff)) return true;
        }
      }
      return false;
    };
    // Emoji justo a caballo del corte: se descarta entero.
    const cortado = sanitizeNameForFs("a".repeat(179) + "😀" + "b".repeat(20));
    assert.ok(cortado.length <= 180, `length=${cortado.length}`);
    assert.equal(cortado, "a".repeat(179));
    assert.ok(!tieneSurrogateSuelto(cortado));
    // Emoji que cabe justo: se conserva completo en 180 unidades.
    const justo = sanitizeNameForFs("a".repeat(178) + "😀" + "b".repeat(5));
    assert.equal(justo.length, 180);
    assert.equal(justo.slice(-2), "😀");
    assert.ok(!tieneSurrogateSuelto(justo));
  });
});

describe("IndexedDB sin disponibilidad (guardas)", () => {
  test("loadDirHandle/saveDirHandle/clearDirHandle no lanzan y degradan", async () => {
    const hayIdb = typeof globalThis.indexedDB !== "undefined";
    const cargado = await loadDirHandle();
    const guardado = await saveDirHandle({ fake: true });
    const borrado = await clearDirHandle();
    if (!hayIdb) {
      assert.equal(cargado, null);
      assert.equal(guardado, false);
      assert.equal(borrado, false);
    } else {
      // Entorno con IndexedDB: al menos el contrato de tipos se cumple.
      assert.ok(cargado === null || typeof cargado === "object");
      assert.equal(typeof guardado, "boolean");
      assert.equal(typeof borrado, "boolean");
    }
  });

  test("idbOpen/idbGet/idbSet/idbDel tampoco lanzan sin IndexedDB", async () => {
    const hayIdb = typeof globalThis.indexedDB !== "undefined";
    const abierto = await idbOpen();
    const leido = await idbGet("downloadDir");
    const escrito = await idbSet("downloadDir", { fake: true });
    const borrado = await idbDel("downloadDir");
    if (!hayIdb) {
      assert.equal(abierto, null);
      assert.equal(leido, null);
      assert.equal(escrito, false);
      assert.equal(borrado, false);
    } else {
      assert.equal(typeof escrito, "boolean");
      assert.equal(typeof borrado, "boolean");
      assert.ok(leido === null || typeof leido === "object");
    }
  });
});

describe("permisos sobre el handle", () => {
  test("queryWritePermission pide readwrite y devuelve el estado", async () => {
    let opciones = null;
    const handle = {
      queryPermission: async (opts) => {
        opciones = opts;
        return "prompt";
      },
    };
    assert.equal(await queryWritePermission(handle), "prompt");
    assert.deepEqual(opciones, { mode: "readwrite" });
  });

  test("requestWritePermission es true solo con granted", async () => {
    assert.equal(
      await requestWritePermission({ requestPermission: async () => "granted" }),
      true
    );
    assert.equal(
      await requestWritePermission({ requestPermission: async () => "prompt" }),
      false
    );
    assert.equal(
      await requestWritePermission({ requestPermission: async () => "denied" }),
      false
    );
  });

  test("sin handle/método o si lanzan, degradan a denied/false sin lanzar", async () => {
    assert.equal(await queryWritePermission(null), "denied");
    assert.equal(await queryWritePermission({}), "denied");
    assert.equal(
      await queryWritePermission({
        queryPermission: async () => {
          throw new Error("permiso no disponible");
        },
      }),
      "denied"
    );
    assert.equal(await requestWritePermission(null), false);
    assert.equal(await requestWritePermission({}), false);
    assert.equal(
      await requestWritePermission({
        requestPermission: async () => {
          throw new Error("se necesita un gesto del usuario");
        },
      }),
      false
    );
  });
});

describe("writeBlobToDir", () => {
  function crearDirFalso({ fallaAlEscribir = false } = {}) {
    const estado = { nombre: null, opciones: null, escritos: [], cerrado: false, abortado: false };
    const writable = {
      async write(blob) {
        if (fallaAlEscribir) throw new Error("disco lleno");
        estado.escritos.push(blob);
      },
      async close() {
        estado.cerrado = true;
      },
      async abort() {
        estado.abortado = true;
      },
    };
    const dir = {
      async getFileHandle(nombre, opciones) {
        estado.nombre = nombre;
        estado.opciones = opciones;
        return {
          async createWritable() {
            return writable;
          },
        };
      },
    };
    return { dir, estado };
  }

  test("escribe el blob con el nombre saneado, cierra y devuelve el nombre seguro", async () => {
    const { dir, estado } = crearDirFalso();
    const blob = new Blob(["contenido"], { type: "video/mp4" });
    const nombre = await writeBlobToDir(dir, "a/b.mp4", blob);
    assert.equal(nombre, "a_b.mp4");
    assert.equal(estado.nombre, "a_b.mp4");
    assert.deepEqual(estado.opciones, { create: true });
    assert.equal(estado.escritos.length, 1);
    assert.equal(estado.escritos[0], blob);
    assert.equal(estado.cerrado, true);
    assert.equal(estado.abortado, false);
  });

  test("si write falla, aborta e indica el error en español con la causa", async () => {
    const { dir, estado } = crearDirFalso({ fallaAlEscribir: true });
    const blob = new Blob(["contenido"], { type: "video/mp4" });
    await assert.rejects(writeBlobToDir(dir, "video.mp4", blob), (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /No se pudo escribir/);
      assert.match(err.message, /disco lleno/);
      return true;
    });
    assert.equal(estado.abortado, true);
    assert.equal(estado.cerrado, false);
  });

  test("sin carpeta destino lanza el mensaje esperado", async () => {
    const blob = new Blob(["x"]);
    await assert.rejects(writeBlobToDir(null, "x.mp4", blob), /Sin carpeta destino seleccionada/);
    await assert.rejects(writeBlobToDir(undefined, "x.mp4", blob), /Sin carpeta destino seleccionada/);
  });
});
