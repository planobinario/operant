<p align="center">
  <img src="src/icons/icon128.png" width="112" alt="Operant" />
</p>

# Operant — Browser Agent & Media Engine

<p align="center">
  <strong>Motor de medios local para descubrimiento, extracción y procesado de medios en la web moderna.</strong><br/>
  Sin cuentas. Sin servidores. Sin telemetría.
</p>

<p align="center">
  <a href="https://github.com/planobinario/operant/releases/latest"><img src="https://img.shields.io/github/v/release/planobinario/operant.svg" alt="Última release" /></a>
  <a href="https://github.com/planobinario/operant/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/planobinario/operant/ci.yml.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Manifest-V3-brightgreen.svg" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/Companion-Rust%20Standalone-orange.svg" alt="Rust Native Host" />
  <img src="https://img.shields.io/badge/License-GPL--3.0--or--later-lightgrey.svg" alt="License: GPL-3.0-or-later" />
</p>

<p align="center">
  <a href="https://operant.planobinario.com">Web oficial</a> ·
  <a href="https://github.com/planobinario/operant/releases/latest">Descargar</a> ·
  <a href="PRIVACY.md">Privacidad</a> ·
  <a href="SECURITY.md">Seguridad</a> ·
  <a href="CONTRIBUTING.md">Contribuir</a>
</p>

<p align="center">
  <img src="https://operant.planobinario.com/panel-en.jpg" width="860" alt="Panel lateral de Operant con la lista de medios detectados en una página" />
</p>

---

## Índice

- [Descripción General](#descripción-general)
- [Capacidades Principales](#capacidades-principales)
- [Estructura del Repositorio](#estructura-del-repositorio)
- [Instalación y Puesta en Marcha](#instalación-y-puesta-en-marcha)
- [Scripts Disponibles](#scripts-disponibles)
- [Sistema de Diseño y Estética](#sistema-de-diseño-y-estética)
- [Permisos del Navegador](#permisos-del-navegador)
- [Privacidad](#privacidad)
- [Licencia](#licencia)
- [Enlaces](#enlaces)

---

## Descripción General

**Operant** es una extensión avanzada y modular para navegadores basados en Chromium (Chrome, Edge, Brave, Opera) y Firefox, diseñada para **descubrir, extraer, descargar y procesar medios desde cualquier página web**: imágenes en alta resolución, vídeos HTML5 nativos, audio, streams de red (HLS/DASH), enlaces de descarga y contenido protegido por visores dinámicos.

Incorpora un **Side Panel profesional** de alta densidad visual, descargas optimizadas con **Range requests en paralelo (chunks)**, un **host nativo autónomo en Rust puro (`operant-host.exe`)** que gestiona y ejecuta `ffmpeg` y `yt-dlp` fuera del sandbox del navegador, y un motor de grabación de buffers MSE para capturar flujos multimedia en tiempo real.

---

## Capacidades Principales

### 1. Detección Universal Profunda de Medios
* **Escaneo Exhaustivo en 5 Fases**: Inspecciona elementos `<img>`, `<picture>`, `srcset`, imágenes embebidas en `<svg>`, renders en `<canvas>` (editores gráficos y diagramas), y fondos CSS computados (`background-image`).
* **Resolución Original en Parámetros de Enlace**: Extrae las URLs reales de alta resolución contenidas en parámetros de enlaces (`imgurl`, `original`, `src`, `media`, `download`) en motores de búsqueda, galerías y agregadores web.
* **Atributos Dinámicos y Visores JS**: Decodifica atributos profundos (`data-src`, `data-zoom`, `data-original`, `data-highres`, `[m]`) y analiza estructuras de datos estructurados **Schema.org / JSON-LD**.
* **Captura de Red Pasiva (`webRequest`)**: Detecta automáticamente listas de reproducción y manifiestos de streaming (`.m3u8`, `.mpd`) mientras navegas, sin requerir interacción manual.

### 2. Barra de Progreso Milimétrica, Fluida y Transparente
* **Cálculo Unificado de Unidades de Trabajo**: La carga total se determina matemáticamente antes de comenzar ($N_{\text{img}} + N_{\text{links}} + N_{\text{deep}} + N_{\text{media}} + N_{\text{bg}}$), garantizando un avance monótono y exacto de 0% a 100%.
* **Contador en Vivo**: Notifica en tiempo real el número de medios descubiertos en cada fase (`found: store.size`) directamente en la barra.
* **Física y Estética Visual**: Gradiente *Signal Red* (`#e04e39` $\to$ `#f08271`), curva de aceleración cubic-bezier y tipografía con **números tabulares (`tabular-nums`)** para erradicar cualquier temblor o desplazamiento horizontal durante el conteo.

### 3. Ordenación Inteligente por Defecto (`sort: "smart"`)
* **Imágenes Grandes/Pesadas Primero en Orden Cronológico**: Sitúa el contenido principal de alta resolución en la parte superior respetando escrupulosamente su **orden natural de aparición en la página web** (de arriba hacia abajo en el DOM).
* **Relegación de Elementos Decorativos**: Favicons, avatares e iconos (< 100×100 px o < 3 KB) se envían al final de la cuadrícula sin entorpecer la visualización del contenido principal.

### 4. Desacoplamiento Estricto Imagen/Vídeo & Anti-Hotlinking
* **Aislamiento Total de Descargas**: Las imágenes y archivos se descargan directamente vía `chrome.downloads` o cola por chunks; nunca invocan `yt-dlp` ni modales de calidad de streaming.
* **Cabecera `referrerpolicy="no-referrer"`**: Aplicada universalmente a todas las tarjetas y al Lightbox, eliminando el origen de extensión (`chrome-extension://...`) para eludir bloqueos por anti-hotlink y CORS en servidores de terceros.
* **Miniatura Local como Respaldo Seguro**: Cada imagen de alta resolución conserva su miniatura funcional en el DOM (`item.thumb`). Si un servidor externo deniega el acceso o la URL remota expira, el panel y el Lightbox conmutan automáticamente a la miniatura local sin mostrar carteles de error ni dejar tarjetas rotas.

### 5. Operant Companion — Host Nativo Autónomo en Rust Puro
* **Binario Standalone Ligero (2.5 MB)**: Implementado en Rust (`native-host-rs/`) y publicado como artefacto de release (no versionado en git). **Cero dependencias de Python, sin necesidad de consola.**
* **Registro en 1 Doble Clic**: Ejecutar `operant-host.exe` abre un asistente nativo con interfaz Win32 que detecta automáticamente los navegadores instalados (Chrome, Edge, Firefox) y registra el manifiesto de Native Messaging en el Registro de Windows.
* **Auto-Gestión de `yt-dlp` y `ffmpeg`**: Detecta versiones instaladas en el sistema (PATH) o en su directorio aislado (`~/Operant/bin/`). Descarga, verifica y actualiza binarios oficiales de forma atómica y silenciosa.
* **Procesado Multimedia de Alto Rendimiento**: Remux a MP4 sin pérdida, compresión H.264/AAC con CRF configurable, extracción de audio MP3 y reescalado de vídeo.

### 6. Grabación en Tiempo Real (MSE + pantalla)
* Captura los segmentos multimedia transmitidos por reproductores web modernos directamente desde el contexto de la página.
* Transfiere los flujos al host nativo para su concatenación y empaquetado instantáneo con `ffmpeg` en `~/Downloads/Operant/`.
* **Fallback de pantalla** (`tabCapture`, permiso opcional): cuando no hay stream ni buffers MSE accesibles, graba la pestaña tal cual se ve (`MediaRecorder` → fichero en streaming por OPFS) desde el botón de la cabecera o desde el menú contextual «Grabar pantalla de la pestaña».

### 7. DASH en navegador, carpeta destino e idiomas
* **DASH sin companion**: los manifiestos DASH de una sola pista se descargan y ensamblan en el navegador (init + segmentos en orden, streaming a disco vía OPFS); los de audio separado se muxean con el host nativo.
* **Carpeta destino** (Chromium): elige una carpeta una vez y las entregas por cola/HLS/DASH/grabaciones se escriben ahí directamente (persistida entre sesiones); sin permiso vigente se usa el gestor de descargas del navegador.
* **Interfaz es/en**: selector de idioma en Ajustes (auto/es/en) persistido; el panel y el reproductor siguen el idioma elegido.

---

## Estructura del Repositorio

```
operant/
├── src/                               # Extensión de navegador (Manifest V3)
│   ├── manifest.json                  # Declaración MV3, sidePanel, permissions
│   ├── background.js                  # Service worker: captura webRequest, DNR, Native Messaging
│   ├── content.js                     # Motor de escaneo profundo (DOM, links, deep attrs, CSS)
│   ├── recorder-main.js               # Inyector de captura de buffers MSE en páginas web
│   ├── offscreen.js / .html           # Entrega de descargas blob/OPFS con nombre correcto (Chromium)
│   ├── panel-entry-chromium.js        # Entrada del panel/sidebar: sidePanel (Chromium)
│   ├── panel-entry-gecko.js           # Entrada del panel/sidebar: sidebar_action (Firefox)
│   ├── panel/
│   │   ├── panel.html                 # Interfaz consolidada del panel lateral
│   │   ├── panel.js                   # Lógica de UI, filtros, lightbox, descargas y estado
│   │   ├── panel.css                  # Sistema de diseño Operant (Warm Ink + Signal Red)
│   │   ├── player.html / .js          # Reproductor multimedia integrado
│   │   └── theme-boot.js              # Arranque de tema sin parpadeo (claro/oscuro)
│   ├── shared/
│   │   ├── media-core.js              # Clasificador universal de medios y detección mágica
│   │   ├── hls-fast.js / dash-fast.js # Parsers y descargadores HLS/DASH en navegador (fMP4/TS)
│   │   ├── filename.js                # Nombres de fichero seguros para la descarga
│   │   ├── native-protocol.js         # Cliente del protocolo nativo v1/v2 (envelope + correlación)
│   │   ├── dnr-filter.js              # Reglas declarativeNetRequest anti-hotlinking
│   │   ├── fs-target.js               # Carpeta destino (File System Access API)
│   │   ├── i18n.js / icons.js         # Textos es/en y gramática SVG de iconos
│   │   └── dl-indicator.js            # Anillo de progreso y micro-interacciones de descarga
│   ├── _locales/                      # Cadenas de tienda y chrome://extensions (es/en)
│   ├── vendor/                        # hls.js, dash.js y JSZip vendorizados (SHA-256 fijado)
│   └── icons/                         # Identidad visual de la extensión (16, 48, 128 px)
│
├── native-host/                       # Aplicación satélite Native Messaging
│   ├── operant_host.py                # Host de referencia en Python (stdlib pura)
│   ├── install_host.bat / .sh         # Scripts de registro multiplataforma
│   └── operant_host_manifest.json     # Plantilla de manifiesto Native Messaging
│                                        # (el .exe NO se versiona: es artefacto de release)
│
├── native-host-rs/                    # Código fuente en Rust del Operant Companion
│   ├── Cargo.toml                     # Configuración del paquete Cargo y dependencias
│   └── src/                           # main.rs, installer.rs, protocol.rs, tools.rs, ytdl.rs,
│                                      # recorder.rs, ffmpeg_ops.rs, proc.rs
│
├── scripts/                           # Gates herméticos: sintaxis, manifest, secretos, vendor, baseline
├── docs/                              # Protocolo nativo, rotación de claves y documentos de diseño
├── .github/workflows/                 # CI (sintaxis, tests, lint, Rust, Firefox) y release firmado
│
└── tests/                             # Batería exhaustiva de pruebas funcionales
    ├── unit/                          # Tests unitarios de la puerta rápida (`npm test`)
    ├── run-verification.js            # Runner automatizado con Chrome for Testing
    ├── run-panel-audit.js             # Auditoría del panel en navegador real
    ├── host-e2e.py                    # Suite de validación del host nativo
    ├── fixtures-server.js             # Servidor local de casos de prueba deterministas
    └── chrome-version.txt             # Build de Chrome for Testing pinneado para los harnesses
```

---

## Instalación y Puesta en Marcha

### Descarga directa (sin compilar)

Desde [**Releases**](https://github.com/planobinario/operant/releases/latest):

1. Descarga el zip de tu navegador (`operant-<versión>-chromium.zip` o `operant-<versión>-firefox.zip`) y, en Windows, también `operant-host.exe`.
2. Verifica el SHA-256 de lo descargado con el checksum incluido en la release (`operant-host.exe.sha256` / `SHA256SUMS`).
3. Descomprime el zip, carga la carpeta descomprimida como extensión (pasos siguientes) y ejecuta `operant-host.exe` con doble clic para registrar el host nativo.

### Desde el código

#### 1. Cargar la Extensión en el Navegador
1. Clona el repositorio:
   ```bash
   git clone https://github.com/planobinario/operant.git
   cd operant
   ```
2. Instala dependencias de desarrollo y compila los paquetes:
   ```bash
   npm install
   npm run build
   ```
3. En Google Chrome o Microsoft Edge, navega a `chrome://extensions/`.
4. Activa el **Modo de desarrollador** (esquina superior derecha).
5. Pulsa **Cargar descomprimida** y selecciona la carpeta **`src/`** del repositorio.

#### 2. Activar el Operant Companion (Host Nativo)
* **En Windows (Recomendado)**:
  1. Descarga `operant-host.exe` desde la sección **Releases** del repositorio
     (GitHub → *Releases* → el tag que estés usando). Verifica el SHA-256 con
     `operant-host.exe.sha256`, también incluido en el release.
  2. Haz **doble clic en `operant-host.exe`**.
  3. Un cuadro de diálogo confirmará la vinculación con Chrome, Edge y Firefox automáticamente.

  El binario **no está en el repositorio a propósito**: es un artefacto compilado
  por CI en un runner nativo de Windows. Compílalo tú mismo con `npm run host:build`
  si prefieres revisar el código antes de ejecutarlo (el fuente está en `native-host-rs/`).
* **En Linux / macOS (o usando Python)**:
  ```bash
  cd native-host
  chmod +x install_host.sh
  ./install_host.sh <ID_DE_TU_EXTENSION>
  ```
  *(Puedes consultar el ID de tu extensión en `chrome://extensions`).*

---

## Scripts Disponibles

| Comando | Acción |
|---|---|
| `npm run dev` | Lanza una instancia aislada de Chromium con la extensión cargada y recarga automática. |
| `npm run dev:firefox` | Compila el manifiesto compatible y lanza Firefox con la extensión. |
| `npm run build` | Empaqueta la extensión para producción en `web-ext-artifacts/chromium/`. |
| `npm run build:firefox` | Genera `dist-firefox/` (manifiesto Gecko) y empaqueta en `web-ext-artifacts/firefox/`. |
| `npm run test:verify` | Ejecuta la batería de pruebas locales deterministas (10 suites en Chrome for Testing). |
| `npm run test:verify:public` | Ejecuta las pruebas locales más 5 validaciones sobre sitios web públicos reales. |
| `npm test` | Puerta rápida y **hermética**: sintaxis, 301 tests unitarios, coherencia del manifest, escaneo de secretos, coherencia del extension ID y de la versión, y verificación del vendor. No necesita ningún build previo. |
| `npm run test:audit` | Auditoría integral del panel en Chrome for Testing (panel, descargas, carpeta destino, grabación, DASH). |
| `npm run host:build` | Compila el host nativo en Rust con optimizaciones de release y copia el ejecutable a `native-host/`. |
| `npm run test:contract` | Verifica el contrato con el host contra el **binario real**, no contra una reimplementación en JS. |
| `npm run test:firefox` | Ejecuta la build de Firefox en un **Gecko real** y comprueba que instala el add-on sin errores de JS. |
| `npm run check:manifest` | Comprueba que los permisos declarados se usan, que `minimum_chrome_version` no miente y que el paquete de Firefox no declara APIs de Chromium. |
| `npm run check:secrets` | Escanea el índice por material de claves privadas y binarios compilados. |
| `npm run check:vendor` | Verifica el SHA-256 de `src/vendor/` contra `vendor.lock.json` y que las licencias (`THIRD_PARTY.md`) están presentes. |
| `npm run lint` | Gate de sintaxis (acorn) sobre todo el JS del repo; es el primer paso de `npm test`. |
| `npm run lint:js` | ESLint de correctitud (`no-undef`, `no-dupe-keys`, …) sobre `src scripts tests`; ver `eslint.config.js`. |
| `npm run lint:web-ext` | Lint de la build de Firefox contra el baseline congelado por (fichero, código): 0 errores y ningún aviso nuevo. Requiere `dist-firefox/` (lo genera). |
| `npm run key:verify` | Comprueba que el extension ID coincide en el manifest, en `key_info.json` y en el instalador del host. |
| `npm run host:test` | Ejecuta la suite de verificación de protocolo, herramientas y ffmpeg del host nativo. |
| `npm run host:lint` | `cargo fmt --check` + `clippy` con `-D warnings` sobre el host Rust. |

---

## Sistema de Diseño y Estética

Operant utiliza los tokens de diseño oficiales de **Warm Ink Neutrals**:

* **Tema Oscuro**:
  * Fondo: `#161311` (`--bg`) | Superficies: `#1d1a17` (`--surface`), `#232019` (`--surface-2`)
  * Bordes: `#322d27` (`--border`) | Bordes acentuados: `#474038` (`--border-strong`)
  * Color de Acento: `#f2554d` (*Signal Red*)
  * Texto: `#ece8e2` (`--text`) | Texto atenuado: `#a49c92` (`--text-muted`)
* **Tema Claro**:
  * Fondo: `#f7f5f2` | Superficies: `#fdfcfa`, `#efece7`
  * Bordes: `#e4e0d9` | Acento: `#cc2929`
* **Tipografía de Precisión**: Inter para interfaces de usuario y JetBrains Mono para insignias de dimensiones (`1920×1080`), formatos (`WEBP`, `MP4`) y tamaños de archivo.
* **Selector de Tema Cero-Latencia**: Alternancia instantánea entre Claro y Oscuro con persistencia en `chrome.storage.local`.

---

## Permisos del Navegador

Cada permiso está **usado en el código**, y eso se comprueba:
`npm run check:manifest` falla si algún permiso declarado no se usa, si falta
alguno que sí se usa, o si `minimum_chrome_version` promete menos de lo que el
código exige. Un permiso sin usar infla lo que le enseñas al usuario y es
material de revisión para las tiendas.

| Permiso | Justificación Técnica |
|---|---|
| `sidePanel` | Panel lateral persistente que no interrumpe la navegación del usuario. |
| `webRequest` | Detección pasiva de flujos multimedia de red (`m3u8`, `mpd`) que no existen en el DOM. |
| `downloads` | Gestión y guardado de descargas individuales y archivos ZIP consolidados. |
| `storage` | Persistencia de preferencias del usuario y estado de medios por pestaña (`storage.session`). |
| `nativeMessaging` | Canal de comunicación bidireccional con el Operant Companion (`operant-host.exe`). |
| `declarativeNetRequest` | Reglas efímeras de cabeceras para descargas protegidas por anti-hotlinking. **Solo Chromium**: el paquete de Firefox no lo declara porque Gecko no tiene esa API. |
| `scripting` | Reinyección del script de contenido cuando la extensión se recarga, para no dejar pestañas a medias. |
| `contextMenus` | «Descargar con Operant» / «Abrir panel» en el clic derecho sobre medios y enlaces. |
| `offscreen` | Documento oculto que entrega descargas blob con el nombre correcto (Chrome ignora `filename` en blob/data). Solo Chromium. |
| `tabCapture` + `activeTab` (**opcionales**) | Grabación de pantalla de la pestaña como fallback sin stream. Solo se piden al pulsar el botón de grabar pantalla; `activeTab` es temporal (solo pestaña activa, hasta navegar). |
| `webNavigation` | Detectar cambios de URL y recargas, que es cuando hay que re-escanear. |
| `host_permissions: <all_urls>` | Inyección del content script y análisis universal sin listas blancas restrictivas. |
| `cookies` (**opcional**) | Reenviar tus cookies al descargar cuando el sitio exige sesión. **Solo si lo aceptas**, y se puede retirar sin dejar de usar la extensión. |

### `activeTab`, solo como opcional emparejado con `tabCapture`

La 0.4.1 declaraba `activeTab` en solitario y sin usarlo. En 0.5.0 volvió
**solo** dentro de `optional_permissions`, emparejado con `tabCapture`: la
extensión lo pide únicamente al iniciar la grabación de pantalla, para la
pestaña activa y hasta que esa pestaña navega. Declararlo como permiso
obligatorio o sin ese emparejamiento hace fallar `check:manifest` y los
tests de privacidad.

### Compatibilidad

| Navegador | Versión mínima | Motivo |
|---|---|---|
| Chrome / Edge / Brave / Opera | **114** | `chrome.sidePanel` |
| Firefox | **128** | `sidebar_action` + content scripts en mundo MAIN (recorder) |

El mínimo no es una suposición: `scripts/check-manifest.mjs` mantiene una tabla
de API → versión y falla si el manifest declara menos de lo que el código usa.

---

## Privacidad

Ver **[PRIVACY.md](PRIVACY.md)**. Resumen: no hay telemetría ni analítica, no
hay servidor, el host nativo no lee tu perfil de navegador, y la única función
que envía contenido a un tercero —la búsqueda inversa de imagen— pide
confirmación explícita y usa un alojamiento temporal de una hora.

Las afirmaciones de esa política están **comprobadas por tests**
(`tests/unit/privacy-claims.test.js`): si alguien introduce telemetría, o el host
empieza a leer perfiles del navegador, o aparece un destino de red sin
documentar, la CI se pone roja.

---

## Licencia

Distribuido bajo licencia **GPL-3.0-or-later**. Consulta el archivo `LICENSE` para más detalles.

---

## Enlaces

- **Web oficial:** <https://operant.planobinario.com>
- **Descargas y releases:** <https://github.com/planobinario/operant/releases/latest>
- **Registro de cambios:** [CHANGELOG.md](CHANGELOG.md)
- **Privacidad:** [PRIVACY.md](PRIVACY.md) · **Seguridad:** [SECURITY.md](SECURITY.md) · **Contribuir:** [CONTRIBUTING.md](CONTRIBUTING.md)

<p align="center">
  <a href="#operant--browser-agent--media-engine">↑ Volver arriba</a>
</p>
