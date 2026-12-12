#!/usr/bin/env node
/**
 * Ejecuta un archivo .sql contra la base configurada en DATABASE_URL.
 *
 * Para el saneamiento de producción desde Render Shell (o cualquier shell
 * del servicio, donde DATABASE_URL ya está inyectada):
 *
 *   node scripts/saneamiento/ejecutar-sql.js scripts/saneamiento/saneamiento-fechas-ficticias.sql
 *
 * - Un solo cliente, una sola llamada `query`: el archivo trae su propio
 *   BEGIN/COMMIT, así que todo el script es una transacción.
 * - Imprime el comando y las filas afectadas de cada sentencia (auditoría).
 * - Nunca imprime DATABASE_URL ni credenciales.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

// Nunca construir la ruta del archivo a partir de argumentos del operador.
function archivoAutorizado(nombre) {
  switch (nombre) {
    case 'saneamiento-fechas-ficticias.sql':
    case 'scripts/saneamiento/saneamiento-fechas-ficticias.sql':
      return path.join(__dirname, 'saneamiento-fechas-ficticias.sql');
    case 'reversion-fechas-ficticias.sql':
    case 'scripts/saneamiento/reversion-fechas-ficticias.sql':
      return path.join(__dirname, 'reversion-fechas-ficticias.sql');
    default:
      return null;
  }
}

async function main() {
  const ruta = archivoAutorizado(process.argv[2]?.replaceAll('\\', '/'));
  if (!ruta || process.argv.length !== 3 || !fs.lstatSync(ruta).isFile()) {
    console.error('Use saneamiento-fechas-ficticias.sql o reversion-fechas-ficticias.sql.');
    process.exit(2);
  }
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL no está definida en el entorno.');
    process.exit(2);
  }

  const sql = fs.readFileSync(ruta, 'utf8');
  const cliente = new Client({ connectionString: process.env.DATABASE_URL });
  await cliente.connect();
  try {
    // query() simple acepta varias sentencias en un solo texto; el driver
    // devuelve un resultado por sentencia.
    const resultados = await cliente.query(sql);
    const lista = Array.isArray(resultados) ? resultados : [resultados];
    lista.forEach((r, i) => {
      const etiqueta = r.command || `sentencia ${i + 1}`;
      const filas = Array.isArray(r.rowCount) ? '' : ` (${r.rowCount ?? 0} filas)`;
      console.log(`${etiqueta}${filas}`);
    });
    console.log('OK — transacción confirmada.');
  } finally {
    await cliente.end();
  }
}

main().catch((e) => {
  console.error('FALLO — la transacción se revirtió o no llegó a confirmar:', e.message);
  process.exit(1);
});
