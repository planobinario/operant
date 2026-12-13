## Qué cambia y por qué

<!-- El por qué, no la narración del diff. Si toca permisos, red, claves o
     el protocolo nativo, enlaza PRIVACY.md / docs/PROTOCOL-NATIVO.md. -->

## Puertas ejecutadas

<!-- Marca solo lo que has corrido de verdad y en verde. Ver CONTRIBUTING.md. -->

- [ ] `npm test` (puerta completa y hermética)
- [ ] `npm run lint:js` (si tocas `src/`)
- [ ] `cargo fmt/clippy/test --locked --manifest-path native-host-rs/Cargo.toml` (si tocas Rust)
- [ ] `npm run test:contract` (si tocas el protocolo o el host)
- [ ] `npm run test:verify:strict` / `npm run test:audit` (si tocas navegador/panel)
- [ ] `npm run test:firefox` (si tocas el paquete de Firefox)

## Riesgos colaterales

<!-- Permisos nuevos, destinos de red, cambios de comportamiento por defecto,
     impacto en Firefox/Windows/Linux/macOS, necesidad de release. Si una
     afirmación de README/PRIVACY cambia, ¿trae su check en scripts/? -->
