const { basename } = require('node:path');
const { parseArgs } = require('node:util');
const { Client } = require('pg');
const { leerArchivo, guardarFueraDeGit } = require('./preparar-historicos');

function comprobarCopiaAislada() {
  const valor = process.env.CREDISUR_CORRECCION_TEST_URL;
  if (!valor || process.env.NODE_ENV === 'production') {
    throw new Error('Indique CREDISUR_CORRECCION_TEST_URL de una copia local autorizada.');
  }
  const url = new URL(valor);
  const parametros = [...url.searchParams.keys()];
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' ||
      !url.port || url.port === '5432' ||
      !/^\/(?:fase3_pruebas|rc_[a-z0-9_]+|correccion_[a-z0-9_]+)$/.test(url.pathname) ||
      parametros.length) {
    throw new Error('Solo se admite PostgreSQL aislado en loopback, con puerto dedicado y sin opciones de conexión.');
  }
  return url.href;
}

async function observar(url) {
  const client = new Client({
    connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 30000,
  });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return await leerCartera(client);
  } finally {
    await client.end();
  }
}

async function leerCartera(client, ids = null) {
    const { rows } = await client.query(`
      WITH historicos AS (
        SELECT * FROM "Prestamo"
        WHERE "eliminadoEn" IS NULL
          AND ($1::text[] IS NULL OR id = ANY($1::text[]))
          AND ("cargaHistoricaEn" IS NOT NULL OR "soloPruebaHistorica"
            OR ("loteImportacionId" IS NOT NULL AND "numeroPrestamo" LIKE 'IMP-%'))
      ), planes AS (
        SELECT c."prestamoId", json_agg(json_build_object(
          'id', c.id, 'numero', c."numeroCuota", 'vence', c."fechaVencimiento"::text,
          'monto', c.monto, 'pagado', c."montoPagado", 'estado', c.estado,
          'actualizadaEn', c."actualizadoEn"::text,
          'tienePago', EXISTS(SELECT 1 FROM detalles_pago d WHERE d."cuotaId" = c.id)
        ) ORDER BY c."numeroCuota") AS cuotas,
        bool_or(c."extensionId" IS NOT NULL OR c."fechaVencimientoProrroga" IS NOT NULL
          OR EXISTS (
            SELECT 1 FROM aprobaciones a WHERE a."referenciaId" = c.id
              AND a."tipoAprobacion" IN ('PRORROGA_PAGO', 'REPROGRAMACION_CUOTA')
          )) AS ajustes
        FROM cuotas c JOIN historicos h ON h.id = c."prestamoId"
        GROUP BY c."prestamoId"
      ), pagos AS (
        SELECT p."prestamoId", json_agg(json_build_object(
          'id', p.id, 'fecha', p."fechaPago", 'monto', p."montoTotal"
        ) ORDER BY p."fechaPago", p.id) AS pagos
        FROM "Pago" p JOIN historicos h ON h.id = p."prestamoId"
        GROUP BY p."prestamoId"
      ), refs AS (
        SELECT r."entidadId", array_agg(DISTINCT r.referencia ORDER BY r.referencia) AS referencias
        FROM referencias_expedientes_historicos r JOIN historicos h ON h.id = r."entidadId"
        WHERE r.entidad = 'PRESTAMO' GROUP BY r."entidadId"
      )
      SELECT h.id, h."numeroPrestamo" AS numero, h."idempotencyKey" AS "referenciaImportacion",
        coalesce(refs.referencias, '{}') AS "referenciasExpediente", h."tipoPrestamo" AS tipo,
        coalesce(prod.codigo, art."codigoOrigen", art.referencia) AS articulo,
        h."precioVentaArticulo"::float8 AS precio, h.monto::float8 AS financiado,
        h."cuotaInicial"::float8 AS inicial, h."interesTotal"::float8 AS interes,
        h."saldoPendiente"::float8 AS saldo, h."totalPagado"::float8 AS pagado,
        h."fechaInicio"::text AS "fechaInicio", h."fechaPrimerCobro"::text AS "primerCobro",
        h."fechaFin"::text AS "fechaFin", h."actualizadoEn"::text AS "actualizadoEn",
        coalesce((to_jsonb(h)->>'interesCondonado')::float8, 0) AS "interesCondonado",
        h."frecuenciaPago"::text AS frecuencia, h.estado::text AS estado,
        (coalesce(planes.ajustes, false)
          OR EXISTS(SELECT 1 FROM extensiones_pago e WHERE e."prestamoId" = h.id)
          OR EXISTS(SELECT 1 FROM aprobaciones a WHERE a."referenciaId" = h.id
            AND a."tipoAprobacion" IN ('PRORROGA_PAGO', 'REPROGRAMACION_CUOTA'))) AS "ajustesConocidos",
        h."cargaHistoricaEn"::text AS "fechaCarga",
        coalesce(planes.cuotas, '[]') AS cuotas, coalesce(pagos.pagos, '[]') AS pagos
      FROM historicos h
      LEFT JOIN "Producto" prod ON prod.id = h."productoId"
      LEFT JOIN articulos_historicos art ON art.id = h."articuloHistoricoId"
      LEFT JOIN planes ON planes."prestamoId" = h.id
      LEFT JOIN pagos ON pagos."prestamoId" = h.id
      LEFT JOIN refs ON refs."entidadId" = h.id
      ORDER BY h."numeroPrestamo"
    `, [ids]);
    return rows;
}

async function main() {
  const { values } = parseArgs({ options: {
    cartera: { type: 'string' }, inventario: { type: 'string' },
    decisiones: { type: 'string' }, salida: { type: 'string' },
    'solo-fuentes': { type: 'boolean' },
  } });
  const { cartera, inventario, decisiones, salida } = values;
  if (!cartera || !salida)
    throw new Error('Use --cartera libro.xlsx [--inventario libro.xlsx] --salida ruta-privada.json.');
  const url = values['solo-fuentes'] ? null : comprobarCopiaAislada();
  require('ts-node/register/transpile-only');
  const { prepararHistoricos } = require('../src/importaciones/preparacion/preparar-historicos');
  const { construirDryRunHistorico } = require('../src/importaciones/preparacion/correccion-historica-dry-run');
  const carteraBytes = await leerArchivo(cartera, 8 * 1024 * 1024);
  const inventarioBytes = inventario ? await leerArchivo(inventario, 8 * 1024 * 1024) : carteraBytes;
  const preparacion = await prepararHistoricos(
    { nombre: basename(cartera), bytes: carteraBytes },
    { nombre: basename(inventario ?? cartera), bytes: inventarioBytes },
    decisiones ? JSON.parse((await leerArchivo(decisiones, 2 * 1024 * 1024, '.json')).toString('utf8').replace(/^\uFEFF/, '')) : undefined,
  );
  const observados = url ? await observar(url) : [];
  const resultado = { ...construirDryRunHistorico(preparacion, observados), consultaBd: url !== null };
  await guardarFueraDeGit(salida, '.json', JSON.stringify(resultado, null, 2) + '\n');
  console.log(JSON.stringify({
    consultaBd: resultado.consultaBd,
    fuentesEvaluadas: resultado.filas.length,
    creditosObservados: observados.length,
    sinVinculoUnico: resultado.prestamosSinVinculoUnico.length,
    porEstado: resultado.filas.reduce((conteo, fila) => ({
      ...conteo, [fila.clasificacion]: (conteo[fila.clasificacion] ?? 0) + 1,
    }), {}),
  }));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'No se pudo generar el diagnóstico.');
    process.exitCode = 1;
  });
}

module.exports = { comprobarCopiaAislada, leerCartera };
