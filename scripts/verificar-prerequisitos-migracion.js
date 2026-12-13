#!/usr/bin/env node
/**
 * Verifica los prerrequisitos de la migración `20261216000000_busqueda_normalizada`
 * ANTES de que `migrate deploy` intente aplicarla en producción.
 *
 * La migración crea la extensión `unaccent`, la función `norm_busqueda()` y una
 * columna generada en diez tablas. Si el rol de la base no puede crear la
 * extensión o no es dueño de las tablas, `migrate deploy` falla a mitad de
 * camino con un error críptico de Prisma. Este script consulta los permisos
 * de solo lectura y aborta el arranque con un mensaje claro en español.
 *
 * Es idempotente y no escribe nada: si la migración ya está aplicada o el rol
 * tiene los permisos, pasa en milisegundos.
 */

const { Client } = require('pg');

const TABLAS = [
  'Cliente',
  'Usuario',
  'Producto',
  'Prestamo',
  'Pago',
  'rutas',
  'Gasto',
  'alertas_clientes',
  'categorias',
  'articulos_historicos',
];

const CONSULTA = `
SELECT
  EXISTS (SELECT FROM pg_available_extensions WHERE name = 'unaccent') AS disponible,
  EXISTS (SELECT FROM pg_extension WHERE extname = 'unaccent') AS instalada,
  has_database_privilege(current_database(), 'CREATE') AS crear_extension,
  has_schema_privilege('public', 'CREATE') AS crear_funcion,
  (SELECT count(*) = ${TABLAS.length} AND bool_and(pg_has_role(tableowner, 'USAGE'))
     FROM pg_tables
    WHERE schemaname = 'public' AND tablename IN (${TABLAS.map((t) => `'${t}'`).join(',')})) AS titular_tablas
`;

function hostDe(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '(url invalida)';
  }
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('[prerequisitos] Falta DATABASE_URL: no se puede comprobar la migración.');
    process.exit(1);
  }

  const cliente = new Client({ connectionString: url });
  let fila;
  try {
    await cliente.connect();
    const r = await cliente.query(CONSULTA);
    fila = r.rows[0];
  } catch (error) {
    console.error(
      `[prerequisitos] No se pudo consultar los permisos en ${hostDe(url)}: ${error.message}`,
    );
    process.exit(1);
  } finally {
    await cliente.end().catch(() => {});
  }

  const { disponible, instalada, crear_extension, crear_funcion, titular_tablas } = fila;
  console.log(
    `[prerequisitos] unaccent ${instalada ? 'instalada' : disponible ? 'disponible' : 'NO disponible'} | ` +
      `crear_extension=${crear_extension} crear_funcion=${crear_funcion} titular_tablas=${titular_tablas}`,
  );

  const fallos = [];
  if (!instalada && !disponible) {
    fallos.push('la extensión «unaccent» no está disponible en este PostgreSQL');
  }
  if (!instalada && !crear_extension) {
    fallos.push('el rol de la base no tiene CREATE: no puede crear la extensión «unaccent»');
  }
  if (!instalada && !crear_funcion) {
    fallos.push("el rol no tiene CREATE en el esquema «public»: no puede crear la función norm_busqueda()");
  }
  if (!titular_tablas) {
    fallos.push('el rol no es titular de las 10 tablas que reciben la columna busquedaNorm');
  }

  if (fallos.length > 0) {
    console.error(
      '\n[prerequisitos] La migración 20261216000000_busqueda_normalizada NO puede aplicarse:\n' +
        fallos.map((f) => `  - ${f}`).join('\n') +
        '\n\nAcción requerida: dar al rol de migración los permisos indicados o instalar ' +
        '«unaccent» con un rol administrador antes del despliegue. No se ejecutó ningún DDL.',
    );
    process.exit(1);
  }

  console.log('[prerequisitos] OK: la migración de búsqueda normalizada puede aplicarse.');
}

main().catch((error) => {
  console.error(`[prerequisitos] Error inesperado: ${error.message}`);
  process.exit(1);
});
