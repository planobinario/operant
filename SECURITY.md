# Seguridad en Operant

## Reportar una vulnerabilidad

Usa el **informe privado de vulnerabilidades de GitHub**
(*Report a vulnerability* en la pestaña Security del repositorio). No abras
un issue público para un fallo de seguridad: primero hay que entenderlo y
corregirlo, después se publica.

Incluye, si puedes:

- Qué componente (extensión Chromium, paquete de Firefox, host nativo Rust,
  host Python de referencia) y en qué versión.
- Pasos para reproducirlo y el impacto que observas.
- Si el fallo toca el protocolo de Native Messaging, el registro del host o
  el manejo de claves, dilo explícitamente: ese código tiene invariantes que
  no se ven en un test aislado (ver `docs/PROTOCOL-NATIVO.md`).

## Alcance

Entra en esta política:

- La extensión (`src/`): inyección de contenido de páginas en el panel o en
  descargas, fugas de datos a terceros no documentadas en `PRIVACY.md`,
  permisos declarados de más o usados sin declarar.
- El host nativo (`native-host-rs/`, `native-host/operant_host.py`): lectura
  de perfiles del navegador, ejecución de comandos construidos con entrada
  de la página, descargas de herramientas desde orígenes no verificados.
- La cadena de release (`.github/workflows/release.yml`): publicación de
  binarios sin las puertas de tests, sin checksum o sin coincidencia
  tag↔versión.
- Material secreto en el repo: la clave privada de la extensión **nunca**
  debe estar en git (vive fuera del índice; ver `docs/KEY-ROTATION.md`). Un
  `check-no-secrets` en rojo suele ser esto.

Fuera de alcance: contenido que descargas de terceros (es tu responsabilidad
al descargar), y DRM/anti-bot de los sitios de origen.

## Versiones soportadas

| Versión | Soporte |
|---|---|
| 0.5.x (actual) | Sí |
| < 0.5.0 | No |

Solo se corrigen las vulnerabilidades en la última versión publicada. La
extensión no tiene servidor propio: una corrección llega como release nueva
y el navegador la instala por su canal habitual.

## Lo que Operant protege por diseño

- Sin telemetría ni servidor: `PRIVACY.md` describe el comportamiento y
  `tests/unit/privacy-claims.test.js` lo comprueba contra el código en CI.
- El host nativo no abre perfiles del navegador ni extrae credenciales.
- Los binarios de release viajan con SHA-256 y provenance atestada
  (ver `release.yml`); el binario **no está firmado** por Authenticode,
  y SmartScreen lo dirá — verifica el hash antes de ejecutarlo.
