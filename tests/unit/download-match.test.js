// tests/unit/download-match.test.js — Localización del item de descarga creado por <a download>.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  basenameOfPath,
  matchesExpectedName,
  pickNewDownloadItem,
  waitForNewDownload,
} from "../../src/shared/download-match.js";

describe("basenameOfPath", () => {
  test("rutas unix/windows y nombre plano", () => {
    assert.equal(basenameOfPath("/home/u/Downloads/video.mp4"), "video.mp4");
    assert.equal(basenameOfPath("C:\\Users\\u\\Downloads\\video.mp4"), "video.mp4");
    assert.equal(basenameOfPath("video.mp4"), "video.mp4");
    assert.equal(basenameOfPath(""), "");
    assert.equal(basenameOfPath(null), "");
  });
});

describe("matchesExpectedName", () => {
  test("exacto y uniquificados de Chrome", () => {
    assert.equal(matchesExpectedName("video.mp4", "video.mp4"), true);
    assert.equal(matchesExpectedName("video (1).mp4", "video.mp4"), true);
    assert.equal(matchesExpectedName("video (23).mp4", "video.mp4"), true);
    assert.equal(matchesExpectedName("video (1).mp4", "otro.mp4"), false);
    assert.equal(matchesExpectedName("video2.mp4", "video.mp4"), false);
    assert.equal(matchesExpectedName("video.mp4", "video.mkv"), false);
    assert.equal(matchesExpectedName("", "video.mp4"), false);
  });

  test("sin extensión y con puntos en el stem", () => {
    assert.equal(matchesExpectedName("archive.tar (2).gz", "archive.tar.gz"), true);
    assert.equal(matchesExpectedName("README (1)", "README"), true);
  });
});

describe("pickNewDownloadItem", () => {
  const before = new Set([1]);
  const item = (id, filename, totalBytes = 0) => ({ id, filename, totalBytes, fileSize: totalBytes });

  test("excluye ids previos y elige el que casa por nombre", () => {
    const items = [item(1, "/dl/video.mp4"), item(2, "/dl/otro.mp4"), item(3, "/dl/video.mp4")];
    assert.equal(pickNewDownloadItem(items, before, "video.mp4", 0).id, 3);
  });

  test("entre varios con el mismo nombre manda el tamaño esperado", () => {
    const items = [item(2, "/dl/v.mp4", 100), item(3, "/dl/v.mp4", 200)];
    assert.equal(pickNewDownloadItem(items, before, "v.mp4", 200).id, 3);
  });

  test("sin match de nombre: candidato único por tamaño; si no, el más antiguo", () => {
    const items = [item(2, "/dl/uuid-a", 555), item(3, "/dl/uuid-b", 777)];
    assert.equal(pickNewDownloadItem(items, before, "v.mp4", 777).id, 3);
    assert.equal(pickNewDownloadItem(items, before, "v.mp4", 0).id, 2);
  });

  test("sin items nuevos devuelve null", () => {
    assert.equal(pickNewDownloadItem([item(1, "/dl/v.mp4")], before, "v.mp4", 0), null);
    assert.equal(pickNewDownloadItem([], before, "v.mp4", 0), null);
    assert.equal(pickNewDownloadItem(null, before, "v.mp4", 0), null);
  });
});

describe("waitForNewDownload", () => {
  test("sondea hasta que aparece el item con nuestro nombre", async () => {
    let calls = 0;
    const found = await waitForNewDownload({
      searchFn: async () => {
        calls++;
        return calls < 3 ? [] : [{ id: 9, filename: "/dl/clip.mp4", totalBytes: 10 }];
      },
      beforeIds: new Set(),
      filename: "clip.mp4",
      size: 10,
      timeoutMs: 2000,
      intervalMs: 5,
    });
    assert.equal(found.id, 9);
    assert.ok(calls >= 3);
  });

  test("timeout sin candidatos devuelve null", async () => {
    const found = await waitForNewDownload({
      searchFn: async () => [{ id: 1, filename: "/dl/viejo.mp4", totalBytes: 5 }],
      beforeIds: new Set([1]),
      filename: "clip.mp4",
      size: 10,
      timeoutMs: 30,
      intervalMs: 5,
    });
    assert.equal(found, null);
  });
});
