/**
 * Valida las variables de entorno ANTES de tocar la base de datos.
 *
 * ── Por qué existe este archivo ───────────────────────────────────────────
 *
 * El arranque del contenedor era
 *
 *     ensure-prisma-client.js && migrate-deploy.js && dist/main.js
 *
 * y la validación vivía dentro de `main.js`, o sea DESPUÉS de las migraciones.
 * Comprobado arrancando la imagen sin `SETUP_SECRET`: las migraciones se
 * aplicaron («All migrations have been successfully applied») y sólo después la
 * validación negó el arranque y el proceso salió con 1.
 *
 * Fallar cerrado es correcto; el orden no lo era. En Render, un deploy al que
 * le falte una variable crítica deja la base **ya migrada** mientras la
 * instancia anterior sigue sirviendo el código viejo. Con un índice da igual;
 * con una migración incompatible hacia atrás, no.
 *
 * ── Una sola fuente de verdad ─────────────────────────────────────────────
 *
 * Esto NO reimplementa las reglas: carga `validateEnv` del módulo compilado y
 * lo ejecuta. Si mañana se agrega una variable crítica a
 * `src/common/env.validation.ts`, este guardián la exige sin tocarse.
 *
 * Y si el módulo no se puede cargar, el arranque se detiene igual: no poder
 * comprobar la configuración no es permiso para migrar la base.
 */

const path = require('path');

/** Los dos sitios donde puede estar el compilado, según cómo se construyó. */
const CANDIDATOS = [
  path.join(__dirname, '..', 'dist', 'common', 'env.validation.js'),
  path.join(__dirname, '..', 'dist', 'src', 'common', 'env.validation.js'),
];

function cargarValidador() {
  const fallos = [];
  for (const ruta of CANDIDATOS) {
    try {
      const modulo = require(ruta);
      if (typeof modulo.validateEnv === 'function') return modulo.validateEnv;
      fallos.push(`${ruta}: no exporta validateEnv`);
    } catch (e) {
      fallos.push(`${ruta}: ${e.code || e.message}`);
    }
  }
  return fallos;
}

const validador = cargarValidador();

if (typeof validador !== 'function') {
  console.error(
    '═════════════════════════════════════════════\n' +
      'NO SE PUDO CARGAR LA VALIDACIÓN DE ENTORNO\n' +
      'El arranque se detiene ANTES de tocar la base de datos.\n' +
      '─────────────────────────────────────────────',
  );
  for (const fallo of validador) console.error(`  · ${fallo}`);
  console.error(
    '─────────────────────────────────────────────\n' +
      'Revisa que el build haya dejado dist/common/env.validation.js.\n' +
      '═════════════════════════════════════════════',
  );
  process.exit(1);
}

// `validateEnv` ya llama a `process.exit(1)` con el detalle de lo que falta.
validador();
console.log(
  '[validar-entorno] Configuración válida: se puede continuar con las migraciones.',
);
