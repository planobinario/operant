# Terceros incluidos en Operant

Operant distribuye tres librerías minificadas en `src/vendor/`. Son código de
terceros, intacto: nadie las parchea en el repo. Cada una lleva junto a su
fichero el texto completo de su licencia (`*.LICENSE.txt`), y
`scripts/check-vendor.mjs` (dentro de `npm test`) verifica que el SHA-256 de
cada binario es el declarado en `vendor.lock.json` y que el texto de licencia
existe. Si un hash no coincide, la librería ha cambiado — hay que revisar el
diff upstream antes de actualizar el lock.

| Fichero | Versión | Licencia | Procedencia |
|---|---|---|---|
| `src/vendor/hls.min.js` | hls.js 1.5.17 | Apache-2.0 | https://github.com/video-dev/hls.js — texto en `hls.min.js.LICENSE.txt` |
| `src/vendor/dash.all.min.js` | dash.js 4.7.4 | BSD-3-Clause | https://github.com/Dash-Org/dash.js — texto en `dash.all.min.js.LICENSE.txt` |
| `src/vendor/jszip.min.js` | JSZip 3.10.1 | MIT o GPLv3 (a elegir; Operant es GPL-3.0) | https://github.com/Stuk/jszip — texto en `jszip.min.js.LICENSE.txt` (incluye la licencia MIT de pako, que usa JSZip internamente) |

## Notas para quien renueve una librería

1. Descarga la versión nueva, sustituye el fichero en `src/vendor/`.
2. Reemplaza el `*.LICENSE.txt` por el texto de esa versión (upstream).
3. Actualiza `version` y `sha256` en `vendor.lock.json` y la tabla de arriba.
4. `npm run check:vendor` y `npm test` deben pasar; el baseline de lint
   (`lint-baseline.json`) puede necesitar ajuste si cambian los avisos del
   linter en código vendorizado.
