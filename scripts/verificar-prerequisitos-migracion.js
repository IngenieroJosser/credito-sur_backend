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
 * Además consulta `_prisma_migrations`: si la migración ya está aplicada
 * correctamente, las comprobaciones de permisos DDL se omiten — el despliegue
 * no vuelve a ejecutarlas. Si está pendiente (sin fila, fallida o revertida),
 * se verificán todos los permisos que el DDL necesita.
 *
 * Se conecta contra el mismo destino que `migrate-deploy.js`: si DATABASE_URL
 * usa el pooler de Neon (`-pooler` en el host) se prefiere el endpoint directo,
 * igual que hace el migrador; si no, la URL original. Nunca escribe ni expone
 * credenciales.
 */

const { Client } = require('pg');

const MIGRACION = '20261216000000_busqueda_normalizada';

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

const CONSULTA_PERMISOS = `
SELECT
  EXISTS (SELECT FROM pg_available_extensions WHERE name = 'unaccent') AS disponible,
  EXISTS (SELECT FROM pg_extension WHERE extname = 'unaccent') AS instalada,
  has_database_privilege(current_database(), 'CREATE') AS crear_extension,
  has_schema_privilege('public', 'CREATE') AS crear_funcion,
  (SELECT count(*) = ${TABLAS.length} AND bool_and(pg_has_role(tableowner, 'USAGE'))
     FROM pg_tables
    WHERE schemaname = 'public' AND tablename IN (${TABLAS.map((t) => `'${t}'`).join(',')})) AS titular_tablas
`;

/** Misma resolución que migrate-deploy.js: endpoint directo si hay pooler. */
function urlDirecta(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (!u.hostname.includes('-pooler')) return null;
    u.hostname = u.hostname.replace('-pooler', '');
    u.searchParams.delete('pgbouncer');
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Devuelve el cliente conectado al primer destino disponible (directo, luego
 * original). Las etiquetas son textos fijos: nada derivado de la URL se
 * escribe en el log, porque la URL lleva credenciales.
 */
async function conectar(destinos) {
  let ultimoError = null;
  for (const destino of destinos) {
    const cliente = new Client({ connectionString: destino.url });
    try {
      await cliente.connect();
      console.log(`[prerequisitos] Conectado a ${destino.etiqueta}.`);
      return cliente;
    } catch (error) {
      ultimoError = error;
      await cliente.end().catch(() => {});
    }
  }
  throw ultimoError || new Error('sin URL de conexión');
}

async function estadoMigracion(cliente) {
  let r;
  try {
    r = await cliente.query(
      'SELECT finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name = $1',
      [MIGRACION],
    );
  } catch (error) {
    // 42P01: la base nunca migró; _prisma_migrations la crea el primer deploy.
    if (error.code === '42P01') return 'pendiente';
    throw error;
  }
  if (r.rows.length === 0) return 'pendiente';
  const fila = r.rows[0];
  if (fila.rolled_back_at) return 'revertida';
  if (!fila.finished_at) return 'fallida';
  return 'aplicada';
}

/** La migración figura aplicada: confirmar que el esquema realmente la tiene. */
async function esquemaTieneLaMigracion(cliente) {
  const r = await cliente.query(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'busquedaNorm'`,
  );
  return r.rows[0].n === TABLAS.length;
}

/** Migración ya aplicada: verificar que el esquema la refleja y salir. */
async function confirmarMigracionAplicada(cliente) {
  if (await esquemaTieneLaMigracion(cliente)) {
    console.log(
      `[prerequisitos] La migración ${MIGRACION} ya está aplicada y el esquema la refleja. ` +
        'No se requieren comprobaciones de permisos DDL.',
    );
    return;
  }
  console.error(
    `[prerequisitos] _prisma_migrations marca ${MIGRACION} como aplicada, pero faltan ` +
      'columnas busquedaNorm. Hay que revisar el estado real de la base antes de desplegar.',
  );
  process.exit(1);
}

function textoUnaccent(permisos) {
  if (permisos.instalada) return 'instalada';
  if (permisos.disponible) return 'disponible';
  return 'NO disponible';
}

/** Permisos DDL que la migración pendiente necesita del rol de la base. */
function fallosDePermisos(permisos) {
  const fallos = [];
  if (!permisos.instalada && !permisos.disponible) {
    fallos.push('la extensión «unaccent» no está disponible en este PostgreSQL');
  }
  // CREATE EXTENSION solo hace falta si unaccent no está instalada.
  if (!permisos.instalada && !permisos.crear_extension) {
    fallos.push('el rol de la base no tiene CREATE: no puede crear la extensión «unaccent»');
  }
  // CREATE OR REPLACE FUNCTION necesita CREATE en el esquema siempre que la
  // migración esté pendiente, unaccent esté instalada o no.
  if (!permisos.crear_funcion) {
    fallos.push("el rol no tiene CREATE en el esquema «public»: no puede crear la función norm_busqueda()");
  }
  if (!permisos.titular_tablas) {
    fallos.push('el rol no es titular de las 10 tablas que reciben la columna busquedaNorm');
  }
  return fallos;
}

async function main() {
  const original = process.env.DATABASE_URL;
  if (!original) {
    console.error('[prerequisitos] Falta DATABASE_URL: no se puede comprobar la migración.');
    process.exit(1);
  }

  const directa = urlDirecta(original);
  // Mismos destinos y orden que migrate-deploy.js. Las etiquetas son textos
  // fijos: la URL nunca se escribe en el log.
  const destinos = [];
  if (directa) destinos.push({ url: directa, etiqueta: 'el endpoint directo' });
  destinos.push({ url: original, etiqueta: 'la URL configurada' });

  let cliente;
  try {
    cliente = await conectar(destinos);
  } catch {
    // Sin detalle del error ni de la URL: ambos pueden contener credenciales.
    console.error(
      `[prerequisitos] No se pudo conectar a la base de datos (${destinos
        .map((d) => d.etiqueta)
        .join(' ni ')}).`,
    );
    process.exit(1);
  }

  try {
    const estado = await estadoMigracion(cliente);

    if (estado === 'aplicada') {
      await confirmarMigracionAplicada(cliente);
      return;
    }

    if (estado !== 'pendiente') {
      console.error(
        `[prerequisitos] La migración ${MIGRACION} está ${estado} en _prisma_migrations. ` +
          '`migrate deploy` no la aplicará hasta resolverla (prisma migrate resolve).',
      );
      process.exit(1);
    }

    const r = await cliente.query(CONSULTA_PERMISOS);
    const permisos = r.rows[0];
    console.log(
      `[prerequisitos] ${MIGRACION} pendiente | unaccent ${textoUnaccent(permisos)} | ` +
        `crear_extension=${permisos.crear_extension} crear_funcion=${permisos.crear_funcion} ` +
        `titular_tablas=${permisos.titular_tablas}`,
    );

    const fallos = fallosDePermisos(permisos);

    if (fallos.length > 0) {
      console.error(
        `\n[prerequisitos] La migración ${MIGRACION} NO puede aplicarse:\n` +
          fallos.map((f) => `  - ${f}`).join('\n') +
          '\n\nAcción requerida: dar al rol de migración los permisos indicados o instalar ' +
          '«unaccent» con un rol administrador antes del despliegue. No se ejecutó ningún DDL.',
      );
      process.exit(1);
    }

    console.log('[prerequisitos] OK: la migración de búsqueda normalizada puede aplicarse.');
  } finally {
    await cliente.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`[prerequisitos] Error inesperado: ${error.message}`);
  process.exit(1);
});
