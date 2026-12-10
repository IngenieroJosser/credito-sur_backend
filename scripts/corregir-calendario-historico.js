const { parseArgs } = require('node:util');
const { Client } = require('pg');
const { leerArchivo } = require('./preparar-historicos');
const { comprobarCopiaAislada, leerCartera } = require('./correccion-historica-dry-run');
const { leerBaseFinanciera, cambiarImportes } = require('./ajuste-financiero-historico');

function validarManifiesto(m) {
  const modosValidos = [undefined, 'CALENDARIO', 'IMPORTES_ARTICULO'];
  if (!m || typeof m.lote !== 'string' || !/^[a-zA-Z0-9_-]{8,60}$/.test(m.lote) ||
      !modosValidos.includes(m.modo) || m.origen !== 'ERROR_DE_IMPORTACION' ||
      typeof m.responsableId !== 'string' || !m.responsableId ||
      typeof m.evidencia !== 'string' || !m.evidencia.trim() || m.evidencia.length > 2000 ||
      !Array.isArray(m.creditos) || m.creditos.length === 0 || m.creditos.length > 200 ||
      m.creditos.some(c => !c || typeof c.id !== 'string' || !c.id || typeof c.numero !== 'string' ||
        !c.numero || typeof c.huellaActual !== 'string' || !/^[a-f0-9]{64}$/.test(c.huellaActual) ||
        (m.modo === 'IMPORTES_ARTICULO'
          ? !c.condicionesConfirmadas
          : c.calendarioOrdinarioConfirmado !== true)) ||
      new Set(m.creditos.map(c => c.id)).size !== m.creditos.length) {
    throw new Error('Manifiesto inválido: identifique responsable, evidencia y créditos aprobados sin duplicados.');
  }
}

// Solo se usa en una copia de pruebas apagada para el resto de la aplicación.
async function ejecutar(client, accion, manifiesto, hoyBogota) {
  const { rows: [destino] } = await client.query(`
    SELECT current_database() AS base, host(inet_server_addr()) AS host,
      inet_server_port() AS puerto
  `);
  if (destino.host !== '127.0.0.1' || !destino.puerto || destino.puerto === 5432 ||
      !/^(?:fase3_pruebas|correccion_[a-z0-9_]+)$/.test(destino.base) ||
      process.env.NODE_ENV === 'production') {
    throw new Error('La corrección solo se permite en una instancia de pruebas dedicada en loopback.');
  }
  validarManifiesto(manifiesto);
  if (!['simular', 'aplicar', 'revertir'].includes(accion)) throw new Error('Acción no admitida.');
  require('ts-node/register/transpile-only');
  const { prepararAjusteCalendario, huellaSnapshot } = require('../src/importaciones/preparacion/calendario-historico');
  const { prepararCorreccionFinanciera } = require('../src/importaciones/preparacion/ajuste-financiero-historico');
  const { getBogotaDayKey } = require('../src/utils/date-utils');
  const financiero = manifiesto.modo === 'IMPORTES_ARTICULO';
  const lectura = accion === 'simular';
  const firma = huellaSnapshot(manifiesto);
  const ids = manifiesto.creditos.map(c => c.id);
  const clave = (financiero ? 'correccion-importes:' : 'correccion-calendario:') + manifiesto.lote;
  const claveReversa = clave + ':reversa';
  await client.query(lectura
    ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
    : 'BEGIN ISOLATION LEVEL SERIALIZABLE');
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    if (!lectura) {
      // Congela escrituras de la copia para que ningún pago, abono o aprobación
      // pueda entrar entre la validación de la huella y el cambio.
      await client.query(`LOCK TABLE "Prestamo", cuotas, "Pago", detalles_pago,
        aprobaciones, extensiones_pago, referencias_expedientes_historicos, registros_auditoria
        IN SHARE ROW EXCLUSIVE MODE`);
      if (financiero) await client.query('LOCK TABLE "Transaccion", asientos_contables IN SHARE MODE');
    }
    const { rows: [responsable] } = await client.query(
      `SELECT rol FROM "Usuario" WHERE id = $1 AND estado = 'ACTIVO' AND "eliminadoEn" IS NULL
        AND rol IN ('ADMIN', 'SUPER_ADMINISTRADOR')`, [manifiesto.responsableId],
    );
    if (!responsable) throw new Error('El responsable de la autorización no es un administrador activo de la copia.');
    const { rows: auditorias } = await client.query(
      'SELECT id, accion, cambios, "valoresNuevos" AS nuevos FROM registros_auditoria WHERE id = ANY($1)',
      [[clave, claveReversa]],
    );
    const aplicado = auditorias.find(a => a.id === clave);
    const revertido = auditorias.find(a => a.id === claveReversa);
    if ((aplicado && aplicado.cambios?.firma !== firma) || (revertido && revertido.cambios?.firma !== firma)) {
      throw new Error('El lote existe con un manifiesto diferente.');
    }
    if ((accion === 'aplicar' && aplicado && !revertido) || (accion === 'revertir' && revertido)) {
      await client.query('ROLLBACK');
      return { accion, estado: 'YA_PROCESADO', lote: manifiesto.lote };
    }
    if (revertido || (accion === 'revertir' && !aplicado)) {
      throw new Error('El estado del lote no permite esta operación.');
    }
    const observados = await leerCartera(client, ids);
    const porId = new Map(observados.map(p => [p.id, p]));
    const revisiones = new Map((aplicado?.nuevos ?? []).map(p => [p.id, p]));
    const bases = new Map();
    const plan = [];
    for (const autorizado of manifiesto.creditos) {
      const actual = porId.get(autorizado.id);
      if (!actual || actual.numero !== autorizado.numero) throw new Error('Un crédito no coincide con su referencia.');
      const huella = huellaSnapshot(actual);
      const base = financiero ? await leerBaseFinanciera(client, actual.id) : null;
      if (base) bases.set(actual.id, base);
      if (accion === 'revertir') {
        const revision = revisiones.get(actual.id);
        if (!revision || huella !== revision.huellaDespues ||
            (base && huellaSnapshot(base) !== revision.huellaFinancieraDespues)) {
          throw new Error('El crédito tiene cambios posteriores al lote. La reversa no se aplicó.');
        }
        if (!financiero && revision.cambios.some(c =>
          getBogotaDayKey(new Date(c.actual)) <= hoyBogota || getBogotaDayKey(new Date(c.propuesta)) <= hoyBogota)) {
          throw new Error('No se permite una reversa automática de fechas cuyo vencimiento ya alcanzó la fecha actual.');
        }
        if (financiero && revision.cambios.some(c =>
          getBogotaDayKey(new Date(c.antes.vence.replace(' ', 'T') + 'Z')) <= hoyBogota &&
          c.antes.monto - c.antes.pagado > c.despues.monto - c.despues.pagado)) {
          throw new Error('La reversa aumentaría deuda en un período ya exigible.');
        }
        plan.push(revision);
        continue;
      }
      if (huella !== autorizado.huellaActual) throw new Error('El crédito cambió desde el diagnóstico.');
      const fila = { id: actual.id, numero: actual.numero };
      if (!base) {
        plan.push({ ...fila, ...prepararAjusteCalendario(actual, hoyBogota) });
        continue;
      }
      const propuesto = prepararCorreccionFinanciera(actual, base, autorizado.condicionesConfirmadas, hoyBogota);
      const huellaPropuesta = huellaSnapshot({ base, propuesto });
      if (!lectura && autorizado.huellaPropuesta !== huellaPropuesta) {
        throw new Error('El ajuste financiero no coincide con la simulación aprobada.');
      }
      plan.push({ ...fila, ...propuesto, huellaPropuesta });
    }
    if (lectura) {
      await client.query('ROLLBACK');
      return { accion, estado: 'SIMULADO', lote: manifiesto.lote, plan };
    }
    const deshacer = accion === 'revertir';
    for (const fila of plan) {
      if (financiero) {
        await cambiarImportes(client, fila.id, fila, deshacer);
        continue;
      }
      for (const cambio of fila.cambios) {
        const result = await client.query(`
          UPDATE cuotas SET "fechaVencimiento" = $1::timestamp, "actualizadoEn" = now() AT TIME ZONE 'UTC'
          WHERE id = $2 AND "prestamoId" = $3 AND "fechaVencimiento" = $4::timestamp
        `, [deshacer ? cambio.actual : cambio.propuesta, cambio.cuotaId, fila.id,
          deshacer ? cambio.propuesta : cambio.actual]);
        if (result.rowCount !== 1) throw new Error('Conflicto actualizando un vencimiento.');
      }
      const result = await client.query(`
        UPDATE "Prestamo" SET "fechaFin" = $1::timestamp, "actualizadoEn" = now() AT TIME ZONE 'UTC',
          version = version + 1 WHERE id = $2 AND "fechaFin" = $3::timestamp
      `, [deshacer ? fila.finAntes : fila.finDespues, fila.id, deshacer ? fila.finDespues : fila.finAntes]);
      if (result.rowCount !== 1) throw new Error('Conflicto actualizando la fecha final.');
    }
    const despuesPorId = new Map((await leerCartera(client, ids)).map(p => [p.id, p]));
    const nuevos = [];
    for (const p of plan) {
      nuevos.push({ ...p, huellaDespues: huellaSnapshot(despuesPorId.get(p.id)),
        ...(financiero ? { huellaFinancieraDespues: huellaSnapshot(await leerBaseFinanciera(client, p.id)) } : {}) });
    }
    await client.query(`
      INSERT INTO registros_auditoria (id, "usuarioId", "rolUsuario", accion, entidad, "entidadId",
        "valoresAnteriores", "valoresNuevos", cambios)
      VALUES ($1, $2, $3, $4, 'LOTE_CORRECCION_HISTORICA', $5, $6::jsonb, $7::jsonb, $8::jsonb)
    `, [deshacer ? claveReversa : clave, manifiesto.responsableId, responsable.rol,
      financiero
        ? (deshacer ? 'REVERTIR_IMPORTES_HISTORICOS' : 'CORREGIR_IMPORTES_HISTORICOS')
        : (deshacer ? 'REVERTIR_CALENDARIO_HISTORICO' : 'CORREGIR_CALENDARIO_HISTORICO'), manifiesto.lote,
      JSON.stringify(observados.map(p => bases.has(p.id) ? { ...p, financiero: bases.get(p.id) } : p)),
      JSON.stringify(nuevos), JSON.stringify({ firma, evidencia: manifiesto.evidencia })]);
    await client.query('COMMIT');
    return { accion, estado: 'CONFIRMADO', lote: manifiesto.lote, creditos: plan.length };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    accion: { type: 'string', default: 'simular' }, manifiesto: { type: 'string' },
  } });
  if (!values.manifiesto) throw new Error('Indique --manifiesto archivo.json; la acción por omisión es simular.');
  const url = comprobarCopiaAislada();
  const manifiesto = JSON.parse((await leerArchivo(values.manifiesto, 2 * 1024 * 1024)).toString('utf8').replace(/^\uFEFF/, ''));
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
  await client.connect();
  try {
    require('ts-node/register/transpile-only');
    const { getBogotaDayKey } = require('../src/utils/date-utils');
    console.log(JSON.stringify(await ejecutar(client, values.accion, manifiesto, getBogotaDayKey()), null, 2));
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { ejecutar };
