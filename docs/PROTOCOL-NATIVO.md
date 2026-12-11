# Protocolo del host nativo

Contrato entre la extensión (`src/background.js`) y `operant-host.exe`
(`native-host-rs/`). Es la frontera con coste por usuario: hay `.exe` ya
instalados que hablan v1, y la extensión puede hablar con un host viejo o nuevo
sin que nadie tenga que reinstalar nada.

## Framing

Native Messaging: longitud `uint32` little-endian + JSON UTF-8, por stdin/stdout.
Lo implementa `protocol.rs` y no ha cambiado desde el principio.

## v1 (histórico, sigue vivo)

Objeto plano. El discriminante `type` va en la raíz y el resto de campos también.

```json
{"type": "ytdl", "url": "https://…", "format": "bestaudio/best"}
{"type": "pong", "tools": {"ffmpeg": {…}, "yt-dlp": {…}}, "protocols": [1, 2]}
```

## v2 (actual)

Envelope con versión y correlación.

```json
{"v": 2, "id": "j-m1x8-3-a9f2c1", "type": "ffmpeg-op",
 "payload": {"url": "https://…", "op": "dash-merge", "options": {…}}}
```

Respuesta:

```json
{"v": 2, "id": "j-m1x8-3-a9f2c1", "type": "ffmpeg-progress",
 "payload": {"phase": "process", "progress": 42}}
```

- `v` — versión del protocolo. La respuesta usa SIEMPRE la versión de la petición.
- `id` — correlación. El host lo devuelve en **todos** los mensajes de esa
  petición, incluidos los asíncronos de ffmpeg, yt-dlp y el recorder.
- `type` — mismo vocabulario que v1.
- `payload` — los campos que en v1 iban en la raíz.

## Handshake

1. El cliente manda `{"type": "ping"}` **siempre en v1 plano**.
2. El host responde en v1 e incluye `protocols: [1, 2]` y `protocol: 2`.
3. Si la respuesta trae 2 en `protocols`, el cliente usa v2 a partir de ahí.
4. Si no lo trae, el host es viejo y se sigue en v1.

Es **aditivo** a propósito: un cliente v1 ve campos que no conoce y los ignora.
Por eso el ping es la única petición que no necesita envelope para detectar si
el host lo soporta.

`protocol: 2` sin `protocols` NO cuenta como capacidad: la versión tiene que
probarse, no declararse. Un host no puede declararse v2 sin confirmar que sigue
hablando v1.

## Matriz de compatibilidad

| Cliente | Host | Resultado |
|---|---|---|
| v1 | nuevo | Funciona. El pong trae campos extra que v1 ignora. |
| v2 | nuevo | Funciona. Envelope + `id` en todas las respuestas. |
| v2 | viejo | Funciona. Se queda en v1 tras el handshake. |
| v1 | viejo | Funciona. Sin cambios. |

Nadie necesita reinstalar nada en ningún caso.

## Por qué `id`

Sin correlación, dos descargas concurrentes emiten mensajes indistinguibles y el
panel los atribuía al trabajo equivocado. Casos reales que ya estaban en el
código y que el `id` elimina:

- `panel.js` manejaba `ffmpeg-progress` en dos sitios. El progreso del ensamblado
  de una grabación escribía «Ensamblando grabación… 40 %» sobre una descarga en
  curso, y al revés: si el estado ya había vuelto a `idle`, el progreso de la
  grabación caía en el diálogo «Descargando a tu PC…».
- Dos descargas con `yt-dlp` simultáneas: el segundo `done` pisaba el estado del
  primero.
- `error` es un tipo genérico compartido por yt-dlp, «URL vacía» y los errores de
  decodificación JSON del propio protocolo. Los tres se pintaban como «yt-dlp: …».

Con `id`, la atribución es un hecho del mensaje y no una conjetura del panel.

## Dónde se resuelve la versión

**En el borde, una sola vez.**

- Rust: `Incoming::parse` normaliza cualquier forma a `Incoming { version, id,
  kind, payload }`. `main.rs` lee los argumentos con `incoming.arg*()`.
- El contexto de respuesta viaja **dentro del `MessageSender`**, no por los
  argumentos de cada función. `ytdl`, `ffmpeg_ops`, `recorder` y `tools` tienen
  ~30 llamadas a `send()` y **ninguna ha cambiado**: `sender.for_request(&incoming)`
  devuelve un sender que envuelve automáticamente. Esa es la diferencia entre
  cambiar un contrato y reescribir cuatro módulos.
- JS: `src/shared/native-protocol.js` desenvuelve una vez en el service worker.
  El panel sigue viendo `{ type, ...campos }` más un `id`, exactamente donde los
  buscaba antes.

Los módulos de dominio no saben que existe una v2. `recorder::append` sigue
recibiendo `&str`, no `&Incoming`.

## Añadir un mensaje nuevo

1. Añadir el `type` al `match` de `main.rs`.
2. Leer los argumentos con `incoming.arg_string()` / `arg_value()`.
3. **Responder con `sender`** (el que lleva contexto), nunca con `base_sender`:
   si se responde con el base, el mensaje sale en v1 plano y un cliente v2 recibe
   algo que no entiende.
4. Añadir el `type` a los terminales si cierra el job.
5. Añadir el caso al `contract.mjs`.

Un mensaje nuevo **no requiere** subir la versión: v2 es un envelope, no una
colección de tipos versionados. La versión sube cuando cambie la FORMA.

## Normas de robustez y seguridad (normativo)

Estas reglas fijan el comportamiento del host nativo ante entradas hostiles o
corruptas. El host Python (`native-host/operant_host.py`) implementa las de
framing/validación en paridad-lite; el host Rust es la referencia.

### Framing y tramas malas

- **Tamaño máximo de trama entrante: 10 MiB.** Por encima de eso la trama se
  considera oversize.
- **JSON inválido dentro del tope** (o trama vacía): el host responde con una
  trama de error (`{"type": "error", "message": …}`, sin `id` si no se pudo
  conocer) y **continúa el bucle**. Una trama mala no mata el host ni los
  trabajos en curso.
- **Trama oversize (> 10 MiB y ≤ 64 MiB):** el host **drena/descarta el cuerpo
  completo** (tope de drenado: 64 MiB), responde con error y continúa con el
  stream ya realineado en la siguiente trama.
- **Trama > 64 MiB:** se supera el tope de drenado; el host responde con error
  y **sale** (no se puede confiar en el alineamiento del stream).
- El **EOF limpio** (el navegador cierra el pipe) es la única salida normal.
- **`id` v2 entrante con más de 256 caracteres: se descarta el `id`** (la
  petición se atiende sin correlación) en vez de propagarlo.
- La lista de formatos de `ytdl-list-formats` se capa a los **primeros 200**.

### Política de URLs (esquemas y SSRF)

Toda URL que el host descarga o pasa a ffmpeg/yt-dlp — descargas directas,
segmentos DASH/HLS, `audioUrl`/`videoUrl`, URL de yt-dlp — debe cumplir:

- Solo esquemas **`http`/`https`** (sin importar mayúsculas).
- **Metadatos de nube bloqueados siempre:** `169.254.169.254` y
  `fd00:ec2::254` se rechazan incluso con lo siguiente activado.
- **Bloqueados salvo `OPERANT_ALLOW_PRIVATE=1`:** loopback (`127.0.0.0/8`,
  `::1`, `localhost`, `*.localhost`), rangos privados (`10/8`, `172.16/12`,
  `192.168/16`, `fc00::/7`), link-local (`169.254/16`, `fe80::/10`), sufijo
  `.local`, y direcciones no públicas (`0.0.0.0/8`, CGNAT `100.64/10`).
- El host se extrae ignorando el userinfo: `http://example.com@127.0.0.1/`
  apunta a `127.0.0.1` a efectos del check.
- Al leer medios por URL, ffmpeg recibe
  **`-protocol_whitelist http,https,tcp,tls`** como opción de entrada, antes
  de cada `-i` de red (y de la fuente en ffprobe).

### Inyección de argumentos en yt-dlp

- La URL de yt-dlp se valida con la política anterior y **no puede empezar por
  `-`**; además se inserta **`--`** antes de la URL en `-F` y en la descarga.
- El selector `format` se valida contra una allowlist con forma de selector:
  longitud ≤ 200, no empieza por `-`, sin espacios ni `;` (ningún carácter
  fuera de `[A-Za-z0-9_+\-*/.\[\](),!|<>="'%:]`). Un selector inválido se
  rechaza con error antes de lanzar nada.
- La descarga usa `--restrict-filenames --no-overwrites` con el template
  `%(title).120s [%(id)s].%(ext)s` (compatibles: restringen los campos, no el
  template).

### Timeouts de subprocesos

Ningún `wait()` es infinito: hay deadline con polling (`try_wait` cada ~50 ms)
y `kill()` al vencer. Con std solo se mata al hijo directo.

| Operación | Timeout |
|---|---|
| Probes de versión (`--version` / `-version`) | 20 s |
| `yt-dlp -F` (listado de formatos) | 120 s |
| `ffprobe` (`probe_duration`) | 30 s |
| Descarga con yt-dlp | 3600 s (último recurso) |
| Operaciones ffmpeg (`ffmpeg-op`) | 3600 s (último recurso) |
| Ensamblado final de grabación (recorder) | 3600 s |

Un timeout se anota en el tail de stderr que va en el mensaje de error:
`[timeout: proceso terminado tras … sin responder]`.

### Topes de recursos

| Recurso | Tope |
|---|---|
| Descarga de yt-dlp (binario) | 100 MB |
| Archivo de herramienta (zip/tar de ffmpeg) | 500 MB |
| Descarga directa de medios (`ffmpeg-op`) | 500 MB |
| Segmento DASH individual | 256 MB |
| Segmentos por lista (`segment_list`) | 10000 |
| Extracción de paquete: por entrada / total | 500 MB / 1 GB |
| Sesión de grabación (append acumulado) | 4 GB |
| Directorios `operant-rec-*` huérfanos al arrancar | barridos si > 24 h |

Al superar un tope de descarga, esta se aborta y se borra el parcial.

### Concurrencia y «busy»

- Máximo **4 trabajos de medios concurrentes** (`ytdl`, `ffmpeg-op`,
  `ytdl-list-formats`, `check-updates`), vía contador atómico en el host.
- El exceso recibe de inmediato un **`tool-error` con mensaje `busy: …`**;
  no se encola ni se lanza el proceso.
- `ping` se responde en un hilo (no bloquea el hilo principal) y
  `tools_status` tiene caché en memoria de 60 s, invalidada al instalar o
  desinstalar; la última versión de yt-dlp comparte la misma caché, así que
  `check-updates` no duplica la petición.
- Cancelación: no hay op de cancelación de jobs de medios; un job en curso se
  abandona solo si el cliente cierra el host. El recorder sí tiene
  `rec-cancel` (descarta la sesión y su TempDir).

### Integridad de herramientas descargadas

- Toda descarga de herramienta es **solo HTTPS** (máx. 10 redirecciones) y se
  verifica por **SHA-256 antes de ejecutar** el binario: si el hash no
  coincide — o no se puede obtener — la instalación **aborta (fail-closed)**
  sin renombrar ni ejecutar nada.
- **yt-dlp:** se resuelve el tag exacto del redirect `latest`, se descarga
  `SHA2-256SUMS` de esa release y el binario desde la URL **versionada**; el
  hash de esa sums para el activo (`yt-dlp`/`yt-dlp.exe`) es el esperado.
- **ffmpeg en Windows (gyan):** se verifica el zip contra
  `ffmpeg-release-essentials.zip.sha256` publicado junto al archivo.
- **ffmpeg en Linux/macOS (BtbN):** se verifica el archivo contra la entrada
  correspondiente de `checksums.sha256` de la release `latest`.
- Esto protege frente a corrupción en tránsito/CDN y descargas manipuladas en
  el camino; la autenticidad última sigue siendo TLS hasta el origen que
  publica las sumas. Tras el hash, `verify_and_install` además ejecuta
  `--version`/`-version` y solo entonces reemplaza el binario anterior
  (en Windows: rename; si el destino existe, retirarlo y reintentar, solo
  tras verificar).

### Nombres de fichero

Los nombres derivados de URLs o del cliente pasan por un saneador compartido:
fuera `<>:"/\|?*` y controles, sin puntos/espacios finales, sin nombres
reservados de Windows (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`, también
con extensión) y con tope de ~200 bytes por frontera de carácter.

## Tests

| Suite | Qué fija | Por qué |
|---|---|---|
| `cargo test protocol` (17) | Parseo v1/v2, envoltura, `id`, handshake, round-trip | Lógica pura del host. |
| `tests/unit/native-protocol.test.js` (21) | Negociación y desenvoltura del cliente | Módulo puro, corre en Node sin Chrome. |
| `npm run test:contract` (11) | El binario real cumple lo que el cliente espera | Habla con el `.exe`. Una reimplementación en JS del protocolo comprobaría que el JS coincide consigo mismo. |
| `npm run test:firefox` | La build de Gecko arranca | El linter no ejecuta nada. |

```bash
npm run host:build        # el contrato necesita el binario release
npm run test:contract
```

## Pendiente

El envelope no arregla el modelo de ejecución. Los jobs siguen viviendo en el heap
del panel (`panel.js`, `job.chunks[index] = buf`), y el service worker sigue
tratando la memoria como persistente. Eso es trabajo aparte, y es lo que hace
necesario este `id`: sin correlación no se puede mover un job al service worker
sin que sus mensajes dejen de poder atribuirse.
