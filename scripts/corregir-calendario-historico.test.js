const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { comprobarCopiaAislada, leerCartera } = require('./correccion-historica-dry-run');
const { ejecutar } = require('./corregir-calendario-historico');
require('ts-node/register/transpile-only');
const { compararCalendarioHistorico, huellaSnapshot } = require('../src/importaciones/preparacion/calendario-historico');

test('16 cuotas separadas por 14 días desde el primer cobro del caso de referencia', () => {
  const cuotas = Array.from({ length: 16 }, (_, i) => ({
    numero: i + 1, vence: new Date(Date.UTC(2026, 3, 25 + 15 * i, 17)).toISOString(),
  }));
  const plan = compararCalendarioHistorico('QUINCENAL', cuotas, false);
  assert.equal(plan.patron, 'HEREDADO_15');
  assert.equal(plan.diferencias.at(-1).propuesta, '2026-11-21T17:00:00.000Z');
  assert.equal(compararCalendarioHistorico('MENSUAL', cuotas, false), null);
});

test('simula, aplica y revierte sin tocar un pago y un abono posteriores', {
  skip: !process.env.CREDISUR_CORRECCION_TEST_URL,
}, async () => {
  const client = new Client({ connectionString: comprobarCopiaAislada() });
  const [usuario, cliente, prestamo, lote, pago, abono, cuota1, cuota2, cuota3, cuota4] =
    Array.from({ length: 10 }, () => randomUUID());
  const numero = 'PRUEBA-' + lote;
  await client.connect();
  try {
    await client.query(`INSERT INTO "Usuario"
      (id,correo,"hashContrasena",nombres,apellidos,rol,"actualizadoEn")
      VALUES ($1,$2,'sin-acceso','Prueba','Calendario','SUPER_ADMINISTRADOR',now())`, [usuario, usuario + '@example.invalid']);
    await client.query(`INSERT INTO "Cliente"
      (id,codigo,nombres,apellidos,telefono,"creadoPorId","actualizadoEn")
      VALUES ($1,$2,'Prueba','Calendario','0000000000',$3,now())`, [cliente, cliente.slice(0, 20), usuario]);
    await client.query(`INSERT INTO "Prestamo"
      (id,"numeroPrestamo","clienteId","creadoPorId","tipoPrestamo",monto,"cuotaInicial","tasaInteres",
      "tasaInteresMora","plazoMeses","frecuenciaPago","cantidadCuotas","fechaInicio","fechaPrimerCobro",
      "fechaFin","actualizadoEn","cargaHistoricaEn","totalPagado","saldoPendiente",estado)
      VALUES ($1,$2,$3,$4,'ARTICULO',360000,240000,0,0,2,'QUINCENAL',4,
      '2028-01-01 17:00','2028-04-25 17:00','2028-06-09 17:00',now(),'2028-02-01 17:00',100000,260000,'ACTIVO')`,
    [prestamo, numero, cliente, usuario]);
    await client.query('UPDATE "Prestamo" SET "capitalPagado" = 100000 WHERE id = $1', [prestamo]);
    await client.query(`INSERT INTO cuotas
      (id,"prestamoId","numeroCuota","fechaVencimiento",monto,"montoCapital","montoInteres","montoPagado",estado,"actualizadoEn")
      VALUES ($1,$5,1,'2028-04-25 17:00',90000,90000,0,90000,'PAGADA',now()),
             ($2,$5,2,'2028-05-10 17:00',90000,90000,0,10000,'PARCIAL',now()),
             ($3,$5,3,'2028-05-25 17:00',90000,90000,0,0,'PENDIENTE',now()),
             ($4,$5,4,'2028-06-09 17:00',90000,90000,0,0,'PENDIENTE',now())`,
    [cuota1, cuota2, cuota3, cuota4, prestamo]);
    await client.query(`INSERT INTO "Pago"
      (id,"numeroPago","clienteId","prestamoId","cobradorId","montoTotal","metodoPago","tipoRegistro","fechaPago","actualizadoEn")
      VALUES ($1::text,$1::text,$3,$4,$5,90000,'EFECTIVO','PAGO','2028-04-25 17:00',now()),
             ($2::text,$2::text,$3,$4,$5,10000,'EFECTIVO','ABONO','2028-05-10 17:00',now())`,
    [pago, abono, cliente, prestamo, usuario]);
    await client.query(`INSERT INTO detalles_pago
      (id,"pagoId","cuotaId",monto,"montoCapital","montoInteres","montoInteresMora")
      VALUES ($1,$1,$3,90000,90000,0,0),($2,$2,$4,10000,10000,0,0)`,
    [pago, abono, cuota1, cuota2]);
    const leer = async () => (await leerCartera(client, [prestamo]))[0];
    const antes = await leer();
    const manifiesto = {
      lote, responsableId: usuario, origen: 'ERROR_DE_IMPORTACION',
      evidencia: 'Regla de quincena verificada en prueba sintética',
      creditos: [{ id: prestamo, numero, huellaActual: huellaSnapshot(antes), calendarioOrdinarioConfirmado: true }],
    };
    const ejecutarEnCorte = (accion, m = manifiesto) => ejecutar(client, accion, m, '2028-05-11');
    const simulacion = await ejecutarEnCorte('simular');
    assert.deepEqual(simulacion.plan[0].cambios.map(c => c.cuotaId), [cuota3, cuota4]);
    assert.deepEqual(await leer(), antes);
    await assert.rejects(ejecutarEnCorte('aplicar', { ...manifiesto, creditos: [
      ...manifiesto.creditos, { ...manifiesto.creditos[0], id: randomUUID() },
    ] }), /no coincide/);
    assert.deepEqual(await leer(), antes);
    assert.equal((await ejecutarEnCorte('aplicar')).estado, 'CONFIRMADO');
    assert.equal((await ejecutarEnCorte('aplicar')).estado, 'YA_PROCESADO');
    const despues = await leer();
    assert.deepEqual(despues.pagos, antes.pagos);
    assert.deepEqual(despues.cuotas.slice(0, 2), antes.cuotas.slice(0, 2));
    assert.equal(despues.saldo, antes.saldo);
    assert.equal(despues.fechaFin, '2028-06-06 17:00:00');
    assert.equal((await ejecutarEnCorte('revertir')).estado, 'CONFIRMADO');
    assert.equal((await ejecutarEnCorte('revertir')).estado, 'YA_PROCESADO');
    const restaurado = await leer();
    assert.deepEqual(restaurado.pagos, antes.pagos);
    assert.deepEqual(restaurado.cuotas.map(c => c.vence), antes.cuotas.map(c => c.vence));
    assert.equal(restaurado.fechaFin, antes.fechaFin);
    const manifiestoFinanciero = {
      ...manifiesto, lote: lote + '-finanzas', modo: 'IMPORTES_ARTICULO', creditos: [{
        id: prestamo, numero, huellaActual: huellaSnapshot(restaurado),
        condicionesConfirmadas: { precio: 620003, inicial: 260000, abonosPosterioresALaInicial: 0 },
      }],
    };
    const { plan } = await ejecutarEnCorte('simular', manifiestoFinanciero);
    assert.equal(plan[0].pagosPosterioresConservados, 100000);
    assert.equal(plan[0].despues.monto, 360003);
    assert.equal(plan[0].despues.saldo, 260003);
    assert.deepEqual(await leer(), restaurado);
    await assert.rejects(ejecutarEnCorte('aplicar', manifiestoFinanciero), /simulación aprobada/);
    const firmado = {
      ...manifiestoFinanciero,
      creditos: [{ ...manifiestoFinanciero.creditos[0], huellaPropuesta: plan[0].huellaPropuesta }],
    };
    assert.equal((await ejecutarEnCorte('aplicar', firmado)).estado, 'CONFIRMADO');
    assert.equal((await ejecutarEnCorte('aplicar', firmado)).estado, 'YA_PROCESADO');
    const financiero = await leer();
    assert.equal(financiero.financiado, 360003);
    assert.deepEqual(financiero.pagos, antes.pagos);
    assert.deepEqual(financiero.cuotas.map(c => c.vence), antes.cuotas.map(c => c.vence));
    assert.equal(financiero.cuotas[0].pagado, 90000);
    assert.equal(financiero.cuotas[1].pagado, 10000);
    assert.equal((await ejecutarEnCorte('revertir', firmado)).estado, 'CONFIRMADO');
    assert.equal((await leer()).financiado, 360000);
    assert.deepEqual((await leer()).pagos, antes.pagos);
  } finally {
    await client.query('DELETE FROM registros_auditoria WHERE "entidadId" = ANY($1) AND "usuarioId" = $2', [[lote, lote + '-finanzas'], usuario]);
    await client.query('DELETE FROM detalles_pago WHERE "pagoId" = ANY($1)', [[pago, abono]]);
    await client.query('DELETE FROM "Pago" WHERE id = ANY($1)', [[pago, abono]]);
    await client.query('DELETE FROM cuotas WHERE "prestamoId" = $1', [prestamo]);
    await client.query('DELETE FROM "Prestamo" WHERE id = $1', [prestamo]);
    await client.query('DELETE FROM "Cliente" WHERE id = $1', [cliente]);
    await client.query('DELETE FROM "Usuario" WHERE id = $1', [usuario]);
    await client.end();
  }
});
