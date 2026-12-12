// offscreen.js — Entrega de descargas desde el documento offscreen.
//
// Por qué: en Chrome actual, chrome.downloads.download() IGNORA el parámetro
// `filename` para URLs blob:/data: (verificado: genera UUID + extensión del
// MIME; un File sin tipo acaba en ".txt"). Un <a download> en un documento
// con DOM sí honra el nombre — pero el service worker no tiene DOM. Este
// documento mínimo es el puente: recibe los bytes (structured clone vía
// puerto — runtime.sendMessage los serializa a JSON y los destruye) y hace
// el click con el nombre correcto.

async function deliverEntry(entry) {
  let url = null;
  let revoke = null;
  try {
    if (entry.kind === "url") {
      url = String(entry.url || "");
      if (!url) return { ok: false };
    } else {
      // Los bytes viajan en base64: la mensajería de extensiones serializa
      // a JSON (también por puerto) y un ArrayBuffer llegaba como {} —
      // "[object Object]", 15 bytes, medido en Chrome real.
      const bin = atob(entry.b64 || "");
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: entry.mime || "application/octet-stream" });
      url = URL.createObjectURL(blob);
      revoke = () => URL.revokeObjectURL(url);
    }
    const a = document.createElement("a");
    a.href = url;
    a.download = entry.filename || "descarga";
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (revoke) setTimeout(revoke, 30000);
    return { ok: true };
  } catch {
    if (revoke) {
      try { revoke(); } catch {}
    }
    return { ok: false };
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "operant-deliver") return;
  port.onMessage.addListener(async (msg) => {
    const res = await deliverEntry(msg || {});
    try {
      port.postMessage(res);
    } catch {}
  });
});

// Variante URL (data: ya construida por el SW): el mensaje clásico basta
// (es una cadena, JSON-safe).
chrome.runtime.onMessage.addListener(async (msg) => {
  if (msg?.type !== "operant-deliver-url") return;
  return deliverEntry({ kind: "url", url: msg.url, filename: msg.filename });
});
