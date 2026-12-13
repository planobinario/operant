# Registro de cambios

Formato basado en [Keep a Changelog](https://keepachangelog.com/). Las
fechas son las de git; el detalle fino vive en el historial de commits.

## [Unreleased]

## [0.5.2] — 2026-12-13

### Corregido

- **El timeout mata al árbol entero**: los procesos capturados nacen en su
  propio grupo y, al vencer el deadline, se mata al grupo (killpg en unix,
  `taskkill /T` en Windows) en vez de solo al hijo directo. Antes, un nieto
  que heredaba stdout/stderr (un `sleep` tras `sh`, un ffmpeg de yt-dlp)
  mantenía los pipes abiertos y los hilos lectores esperaban a que
  terminara por su cuenta: el timeout no mandaba nada. Añadida gracia
  acotada al join y test de regresión determinista con nieto en segundo
  plano. 64 tests de Rust en verde.

## [0.5.1] — 2026-12-13

### Añadido

- **Alias estables de descarga**: cada release publica además
  `operant-chromium.zip` y `operant-firefox.zip` (mismos bytes que los
  ficheros versionados, incluidos en `SHA256SUMS` y en la atestación SLSA),
  para que los enlaces `releases/latest/download/...` de la web no cambien
  entre versiones.
- **SW sin tope de 128 MB**: la ruta rápida escribe los segmentos a un sink
  OPFS con escritura duradera por chunk y entrega el fichero desde el
  offscreen; la ruta en memoria queda como fallback acotado. Reglas DNR con
  lock por clave y refcount, y watchdog de descargas ante estancamiento.
- **Motores con abort real**: cada intento usa su `AbortController`
  vinculado al signal del llamador y el cuerpo se lee con timeout de
  estancamiento por chunk (HLS y DASH); el refresco de manifiesto tras un
  401/403 ya no duplica init segments ni desplaza los cursores BYTERANGE.
- **Parciales recuperables de verdad**: cerrar el panel a mitad de una
  grabación live conserva la referencia al temporal; «Guardar parcial»
  entrega un fichero `.parcial` honesto y los jobs reanudados ya no
  desaparecen por el timer de limpieza.

### Corregido / infraestructura

- CI con dientes: matriz ubuntu(20/22) + windows(22) con `cargo fmt --check`
  realmente ejecutado, clippy/test con `--locked`, y contrato del protocolo
  contra el binario real resuelto por sistema operativo (nada de pedir un
  `.exe` en Linux).
- Integración determinista: Chrome for Testing **pinneado**
  (`tests/chrome-version.txt` + caché de CI), verificación en modo
  `--strict`, job nuevo de Firefox real (Gecko), y baseline de lint por
  (fichero, código) en vez de recuentos globales.
- Tests sin vacuidades: `packaging.test.js` construye los zips si faltan y
  falla si el build falla; el caso 10 del harness exige pong real en
  `--strict`; el contrato nativo importa el wrapper real de
  `src/shared/native-protocol.js` y prueba argumentos/eco y sesión viva.
- Harnesses en ESM (`"type": "module"`), puerto de fixtures efímero, fixtures
  HLS/DASH servidos desde `src/vendor/` con manifiesto DASH local (sin CDN).
- Dependencias muertas eliminadas (`@ffmpeg/core`, `@ffmpeg/ffmpeg`, `jszip`
  de npm: se usan las copias vendorizadas), `engines.node >= 20`, ESLint de
  correctitud (`npm run lint:js`), y `vendor.lock.json` con SHA-256 +
  licencias de las librerías vendorizadas verificados en `npm test`.
- Release endurecido: puertas `npm ci` + `npm test`, tag == versión de
  `package.json`, contrato contra el `.exe` de release, zips de Chromium y
  Firefox publicados con `SHA256SUMS` y provenance atestada (SLSA).
- `check-manifest.mjs` detecta APIs usadas cuyo permiso no está declarado
  (dirección que faltaba); `check-version.mjs` falla si no puede consultar
  git y vigila también el User-Agent del host Python; `check-no-secrets`
  marca ficheros versionados > 4 MB.
- **Auditoría exhaustiva 0.5.x→ (seguridad e integridad de descargas):**
  overlay sin `ReferenceError` (`base` indefinido), reglas DNR por host que
  vuelven a casar (`||host` ya no se escapa a literal) con cookies por URL
  real y filtros exactos anclados, cola de chunks transaccional (exige 206,
  valida `Content-Range` y longitud por chunk, reintenta, y no entrega nada
  si el ensamble no cuadra), entrega monitorizada hasta estado terminal con
  nombre final real, historial al completar, y registro durable de jobs.
- **Grabador:** token aleatorio por carga (fuera la constante pública),
  comandos solo autenticados, secuencia de chunks validada en el SW,
  `installed` honesto sin MSE, y teardown de generaciones sin observers
  zombi (la extinción ya no la dispara un `CustomEvent` de la página).
- **Detección:** imágenes también por red (+manifiestos huérfanos),
  `onHeadersReceived` pasivo, `notify()` O(n) con mapa de Performance,
  raíces cacheadas, canvas cacheado, srcset con tokenizador correcto,
  CSSOM en shadow/iframes con `@font-face`/`@import`, resolución contra el
  `baseURI` dueño, clasificación única (pathname) también en el content
  script vía `shared/classify.js` con test de sincronía, y hook
  `createObjectURL` para correlacionar `blob:` con su MIME.
- **MV3:** preferencias rehidratadas al despertar el SW (`autoDetect` ya
  no se reinicia sola), barrido de reglas DNR huérfanas al arrancar, SPA
  que limpia también el estado del SW, y cachés acotadas.
- **Segunda oleada (frontend medido):** imágenes a su ratio real también
  cuando se conocen las dimensiones al cargar (una 1×1 ya no mide 1px);
  tamaños fusionados por URL sin degradar datos conocidos ni reemplazar la
  lista (la respuesta de `get-missing-sizes` pisaba el estado del panel);
  chunks de descargas >8 MB persistidos en OPFS (cerrar el panel ya no
  pierde lo descargado; limpieza y barrido de huérfanos); navegación por
  teclado en tabs (roving tabindex + flechas) y en el grid (flechas/Intro),
  foco visible, `aria-live` en el estado, movimiento reducido global en
  panel y overlay, tokens de contraste llevados a WCAG AA medido
  (`--text-dim` oscuro y `--ok` claro no llegaban), `--muted-2` definido
  (se usaba sin existir), botón yt-dlp visible de verdad cuando hay
  companion, targets táctiles de 28px, y Cancelar/Quitar en el diálogo de
  descargas. Auditoría del panel: **50/50 PASS** (antes 48/50).
- **Paridad con competidores (FetchV/ImageEye):** menú contextual
  «Descargar con Operant» / «Abrir panel» / «Grabar pantalla»; filtros por
  ancho/alto mínimos (las dimensiones desconocidas nunca excluyen);
  streaming HLS a OPFS sin cargar el stream en RAM (acotado por ventana de
  concurrencia, no por tamaño); y grabación de pantalla de la pestaña
  (`tabCapture`+`activeTab` opcionales) como fallback cuando no hay stream,
  con entrega como trabajo más de la cola.
- **Segunda tanda de paridad:** manifiesto localizado es/en (nombre,
  descripción, tooltip y títulos del menú contextual vía `chrome.i18n`,
  con test de paridad de locales); ruta single-shot en streaming a OPFS
  con progreso real; sink de streaming también en HLS live (flush por seq
  contigua, huecos resueltos al cerrar); y patrones de nombre con tokens
  `{name} {ext} {n} {domain} {title} {date} {w} {h}` aplicados solo al
  descargar, con el mismo saneador anti-traversal.
- **Cierre de gaps de competidor:** UI del panel localizada es/en
  (diccionario con paridad exigida por test, selector de idioma
  persistido, ~110 claves estáticas y flujos dinámicos principales;
  el reproductor también); DASH de una sola pista descargable en el
  navegador con streaming ordenado a OPFS (el de audio separado sigue
  yendo al companion para muxear); sink de streaming también en HLS
  live; ruta single-shot en streaming a OPFS; y carpeta destino
  elegida por el usuario (FS Access, persistida en IndexedDB) para las
  entregas por cola/HLS/DASH/grabaciones, con fallback al gestor de
  descargas cuando el permiso no está concedido.
- **Extracciones puras y auditoría ampliada:** predicado de filtros y
  construcción de filtros DNR viven en módulos compartidos testeados
  (la regresión del `||host` escapado queda fijada por test); la auditoría
  del panel suma secciones A8 (entrega a carpeta destino), A9 (pipeline de
  grabación de pantalla con captura simulada) y A10 (DASH desde la card):
  57 checks en verde.
- **Host nativo (Rust y Python):** timeouts con kill en subprocesos, ping
  asíncrono con caché, política de URLs (solo http/https, privadas
  bloqueadas salvo `OPERANT_ALLOW_PRIVATE=1`, metadata siempre), `--` y
  allowlist en yt-dlp, frames malos/oversize que ya no matan el host,
  cotas de descarga/segmentos/zip/grabación/concurrencia, SHA-256 de las
  herramientas verificado ANTES de ejecutarlas, instalador con manifiestos
  reales por navegador en Linux/macOS, ffmpeg Unix (BtbN), y paridad de
  protocolo v2 en el host Python. 63 tests Rust (antes 34), clippy limpio.

## [0.5.0] — 2026-10-10

### Añadido

- Protocolo nativo versionado (v1 plano / v2 envelope con `id` de
  correlación) y handshake aditivo por `ping`/`pong` (`protocols`):
  un `.exe` viejo sigue funcionando en v1 sin reinstalar.
- CI de GitHub (`ci.yml`): sintaxis + unitarios + Rust + verificación en
  Chrome real + build de Firefox, con escaneo de secretos como script.
- `PRIVACY.md` verificable: `tests/unit/privacy-claims.test.js` ata las
  afirmaciones del documento (sin telemetría, host sin perfiles de
  navegador, destinos de red documentados) al código en cada CI.
- `keepachangelog`-style: este fichero.

### Cambiado

- El permiso muerto `activeTab` se elimina del manifest; se declara el
  mínimo real y `check-manifest.mjs` falla si un permiso declarado no se
  usa. `minimum_chrome_version` queda atado a las APIs que el código usa.
- Los artefactos de Chromium y Firefox se separan en
  `web-ext-artifacts/chromium/` y `web-ext-artifacts/firefox/` (antes se
  pisaban: el segundo build sobrescribía el zip del primero).
- La coherencia de versiones se comprueba en un solo sitio
  (`scripts/check-version.mjs`, con `package.json` como fuente de verdad).

### Seguridad

- Purga de la clave privada de la extensión del historial de git y
  rotación de clave/ID (la clave publicada quedó comprometida; ver
  `docs/KEY-ROTATION.md`). El binario `operant-host.exe` deja de
  versionarse: se compila en CI y se publica como artefacto de release
  con checksum.
- Se cierran los 19 `test.todo()` pendientes; los tests dejan de ser
  placeholders.

## [0.4.0] — 2026-09-20

### Añadido

- Primera release pública: extensión multi-navegador (Chrome, Edge,
  Firefox) de captura y procesado de medios — detección de vídeo/audio e
  imágenes, descarga vía yt-dlp, procesado con ffmpeg del host nativo,
  rutas rápidas HLS/DASH, grabación MSE y host nativo autónomo en Rust.
- Licencia GPL-3.0-or-later.
