# Contribuir a Operant

## Puertas que tiene que pasar cualquier cambio

```bash
npm ci            # instala exactamente lo del lockfile
npm test          # <-- la puerta completa
```

`npm test` encadena: sintaxis (acorn) → tests unitarios (incl. packaging,
que **construye** los zips si faltan) → coherencia del manifest → escaneo de
secretos → coherencia del extension ID → coherencia de versiones → vendor
(SHA-256 y licencias de `src/vendor/`). Debe salir en verde **sin red** y
**sin builds previos**: si un test necesita algo que no existe, lo crea o
falla explicando por qué; nunca se salta en silencio.

Extras que conviene correr según qué toques:

| Qué tocas | Corre además |
|---|---|
| `src/` | `npm run lint:js` (ESLint de correctitud en `eslint.config.js`) |
| Protocolo nativo | `npm run test:contract` (necesita el binario: `cargo build --release --manifest-path native-host-rs/Cargo.toml`) |
| Cualquier cosa visible en navegador | `npm run test:verify:strict` (descarga el Chrome pinneado de `tests/chrome-version.txt` una vez) |
| Panel | `npm run test:audit` |
| Paquete de Firefox | `npm run test:firefox` (necesita un Firefox: `FIREFOX_EXE=...` o `--playwright`) |
| Rust | `cargo fmt/clippy/test --locked --manifest-path native-host-rs/Cargo.toml` |

## La regla hermética (no negociable)

Un test que no comprueba nada es peor que ningún test, porque convierte
`npm test` en una mentira verde. Por eso en este repo:

- **Nada de `return` temprano si falta un artefacto**: o se construye, o el
  test falla. Los `skip` existentes dicen qué falta y por qué, y los
  contadores los cuentan aparte (no como PASS).
- **Nada de tautologías**: un test de contrato importa el código real de
  `src/`; una reimplementación en el test solo se comprueba a sí misma.
- **`[0]` arbitrario prohibido** al elegir entre varios candidatos (zips,
  ejecutables): orden determinista (versión, mtime, nombre) y aserción.
- **Pinneado, no flotante**: versiones de Chrome/Playwright y cualquier
  descarga de test se fijan en el repo (`tests/chrome-version.txt`,
  `PLAYWRIGHT_VERSION`, `vendor.lock.json`). `@latest`/`@stable` en un test
  es un no determinista con otro nombre.
- **Sin red en la puerta rápida**: `npm test` no descarga nada. Los casos
  contra sitios públicos viven en `test:verify:public`, fuera de CI.

## Dónde va cada cosa

- `src/` — extensión. No mezcles cambios de `src/` con refactors de
  tooling/tests en el mismo commit si puedes evitarlo.
- `native-host-rs/` — host Rust (Windows-first). `native-host/` — host
  Python de referencia y registro multiplataforma.
- `scripts/check-*.mjs` — cada afirmación de README/PRIVACY que se puede
  comprobar tiene aquí su guard. Si añades una afirmación, añade el check.
- `tests/` — unitarios en `tests/unit/` (corren en `npm test`); harnesses
  con navegador en la raíz de `tests/` (corren en CI `integration`).

## Commits

- Mensajes como el historial: `feat(scope):`, `fix(security):`,
  `ci:`, `build:`, `docs(...)`. Explica el POR QUÉ en el cuerpo; los
  comentarios largos del código de este repo siguen esa misma regla
  (explican el motivo, no narran el diff).

## Seguridad

Si el cambio toca claves, registro del host, protocolo nativo o manifests,
léete antes `docs/KEY-ROTATION.md` y `docs/PROTOCOL-NATIVO.md`. Nunca
commitees la clave privada de la extensión (`native-host/.secrets/` está en
`.gitignore` a propósito) ni binarios compilados.
