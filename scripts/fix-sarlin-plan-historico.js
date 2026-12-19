/**
 * Corrección única — crédito HIST-0e10f439da6f94da594bc5bbc4873c675494828a
 * (Sarlin Milan Palacios, DNI 1077437254, artículo TCL 32" código 119).
 *
 * La tarjeta física pactó 4 cuotas de $280.000 (financiado $1.120.000) y
 * registró estos abonos: inicial $110.000 + 280.000 + 280.000 + 150.000 +
 * 200.000 + 120.000 = $1.140.000 pagados → debe $90.000.
 *
 * El sistema fabricó una cuota 5 de $280.000 cuando oficina registró el último
 * abono de $120.000 (saldo sin cobertura → cuota automática), y con ella el
 * monto del préstamo quedó en $1.400.000. La tarjeta no tiene esa cuota: ese
 * dinero pertenece a la cuota 4.
 *
 * Estado final (idéntico a la tarjeta):
 *   c1 $280.000 pagada · c2 $280.000 pagada · c3 $280.000 pagada
 *   c4 $280.000 abonado $190.000 → pendiente $90.000
 *   préstamo: monto $1.120.000 · 4 cuotas · saldo $90.000 · EN_MORA
 *
 * Uso (contra PRODUCCIÓN, con backup reciente):
 *   DATABASE_URL="postgresql://...neon..." node scripts/fix-sarlin-plan-historico.js --dry-run
 *   DATABASE_URL="postgresql://...neon..." node scripts/fix-sarlin-plan-historico.js
 */

const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { Pool } = require('pg');

const DRY_RUN = process.argv.includes('--dry-run');

const PRESTAMO_ID = 'b4b7cb63-a3d7-42d0-9797-0ecad42b5622';
const CUOTA_3_ID = 'c7026130-43fa-4781-a2b7-b9a7926d43b0';
const CUOTA_4_ID = '3dbfcf88-92c1-44af-9f1c-09a7f5473eac';
const CUOTA_5_ID = 'f8542e99-0681-419f-baff-220180f27a2e';
const DETALLE_PAGO_C5_ID = 'c5e36602-47db-498b-993a-ca75c2fa97f9';

// Abonados reales según la tarjeta física.
const ABONADO_C3 = 280_000; // pagos de 150.000 + 200.000 la cubrieron y sobraron 70.000
const ABONADO_C4 = 190_000; // 70.000 sobrante de la 3 + 120.000 del último abono
const TOTAL_ABONADO_CUOTAS = 1_030_000; // 280+280+280+190
const MONTO_FINANCIADO = 1_120_000;
const CUOTAS_PACTADAS = 4;
const SALDO_ESPERADO = 90_000;

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  console.log(DRY_RUN ? '=== DRY RUN (no escribe) ===' : '=== APLICANDO CORRECCIÓN ===');

  if (DRY_RUN) {
    const cuotas = await prisma.cuota.findMany({
      where: { prestamoId: PRESTAMO_ID },
      orderBy: { numeroCuota: 'asc' },
      select: { id: true, numeroCuota: true, monto: true, montoPagado: true, estado: true, fechaVencimiento: true },
    });
    const prestamo = await prisma.prestamo.findUniqueOrThrow({
      where: { id: PRESTAMO_ID },
      select: {
        saldoPendiente: true, totalPagado: true, capitalPagado: true, estado: true,
        cantidadCuotas: true, monto: true, fechaFin: true, numeroPrestamo: true,
      },
    });
    const detalle = await prisma.detallePago.findUnique({
      where: { id: DETALLE_PAGO_C5_ID },
      select: { cuotaId: true, monto: true, pagoId: true },
    });
    console.log('\nEstado actual:');
    for (const c of cuotas) {
      console.log(`  cuota ${c.numeroCuota} (${c.id}): $${c.monto} abonado $${c.montoPagado} → ${c.estado} · vence ${c.fechaVencimiento?.toISOString?.().slice(0, 10)}`);
    }
    console.log(`  préstamo ${prestamo.numeroPrestamo}: monto $${prestamo.monto} · cuotas pactadas ${prestamo.cantidadCuotas} · saldo $${prestamo.saldoPendiente} · pagado $${prestamo.totalPagado} · ${prestamo.estado} · fechaFin ${prestamo.fechaFin?.toISOString?.().slice(0, 10)}`);
    console.log(`  DetallePago ${DETALLE_PAGO_C5_ID}: $${detalle?.monto} en cuota ${detalle?.cuotaId}`);
    console.log('\nEl script aplicaría:');
    console.log(`  · DetallePago → cuota ${CUOTA_4_ID}`);
    console.log(`  · DELETE cuota ${CUOTA_5_ID}`);
    console.log(`  · cuota3 abonado → ${ABONADO_C3} PAGADA · cuota4 abonado → ${ABONADO_C4} VENCIDA`);
    console.log(`  · préstamo: monto → ${MONTO_FINANCIADO}, cantidadCuotas → ${CUOTAS_PACTADAS}, saldo → ${SALDO_ESPERADO}, pagado → ${TOTAL_ABONADO_CUOTAS}`);
    return;
  }

  const estado = await prisma.$transaction(async (tx) => {
    // 1. Verificar que el crédito sigue siendo el esperado antes de tocar nada.
    const cuotas = await tx.cuota.findMany({
      where: { prestamoId: PRESTAMO_ID },
      orderBy: { numeroCuota: 'asc' },
    });
    const c3 = cuotas.find(c => c.id === CUOTA_3_ID);
    const c4 = cuotas.find(c => c.id === CUOTA_4_ID);
    const c5 = cuotas.find(c => c.id === CUOTA_5_ID);
    if (!c3 || !c4 || !c5) {
      throw new Error('No se encontraron las cuotas esperadas: abortando.');
    }
    if (c5.numeroCuota !== 5) {
      throw new Error(`La cuota "5" tiene numeroCuota=${c5.numeroCuota}: abortando.`);
    }
    if (cuotas.filter(c => c.id !== CUOTA_5_ID).length !== CUOTAS_PACTADAS) {
      throw new Error(`Se esperaban ${CUOTAS_PACTADAS} cuotas reales + la fabricada: abortando.`);
    }

    const detalle = await tx.detallePago.findUnique({ where: { id: DETALLE_PAGO_C5_ID } });
    if (!detalle || detalle.cuotaId !== CUOTA_5_ID || Number(detalle.monto) !== 120_000) {
      throw new Error('El DetallePago del abono de $120.000 no coincide con lo esperado: abortando.');
    }

    const prestamo = await tx.prestamo.findUniqueOrThrow({ where: { id: PRESTAMO_ID } });
    if (!prestamo.cargaHistoricaEn || prestamo.numeroPrestamo !== 'HIST-0e10f439da6f94da594bc5bbc4873c675494828a') {
      throw new Error('El préstamo no es el histórico esperado: abortando.');
    }

    // 2. El pago real de $120.000 pasa a la cuota 4.
    await tx.detallePago.update({
      where: { id: DETALLE_PAGO_C5_ID },
      data: { cuotaId: CUOTA_4_ID },
    });

    // 3. Se elimina la cuota fabricada por la cuota automática.
    await tx.cuota.delete({ where: { id: CUOTA_5_ID } });

    // 4. Abonados reales por cuota (la 3 absorbe el excedente de sus pagos).
    await tx.cuota.update({
      where: { id: CUOTA_3_ID },
      data: { montoPagado: ABONADO_C3, estado: 'PAGADA' },
    });
    await tx.cuota.update({
      where: { id: CUOTA_4_ID },
      data: { montoPagado: ABONADO_C4, estado: 'VENCIDA' },
    });

    // 5. El préstamo vuelve a la forma de la tarjeta: 4 cuotas, $1.120.000,
    //    $1.030.000 abonado en cuotas y $90.000 de saldo.
    await tx.prestamo.update({
      where: { id: PRESTAMO_ID },
      data: {
        monto: MONTO_FINANCIADO,
        cantidadCuotas: CUOTAS_PACTADAS,
        totalPagado: TOTAL_ABONADO_CUOTAS,
        capitalPagado: TOTAL_ABONADO_CUOTAS,
        interesPagado: 0,
        saldoPendiente: SALDO_ESPERADO,
        estado: 'EN_MORA',
        fechaFin: c4.fechaVencimiento,
      },
    });

    // 6. Auditoría del ajuste manual (rastro equivalente al de la edición admin).
    await tx.registroAuditoria.create({
      data: {
        usuarioId: null,
        rolUsuario: null,
        accion: 'CORRECCION_PLAN_HISTORICO_MANUAL',
        entidad: 'Prestamo',
        entidadId: PRESTAMO_ID,
        valoresNuevos: {
          motivo: 'Plan ajustado a la tarjeta física: 4 cuotas de $280.000; el abono de $120.000 pertenece a la cuota 4 y la cuota automática N.°5 se eliminó.',
          script: 'fix-sarlin-plan-historico.js',
          cuota3Abonado: ABONADO_C3,
          cuota4Abonado: ABONADO_C4,
          cuota5Eliminada: CUOTA_5_ID,
          detallePagoReasignado: DETALLE_PAGO_C5_ID,
        },
        cambios: { diff: 'manual-script' },
      },
    });

    // 7. Estado resultante para verificar dentro de la transacción.
    const despues = await tx.cuota.findMany({
      where: { prestamoId: PRESTAMO_ID },
      orderBy: { numeroCuota: 'asc' },
      select: { numeroCuota: true, monto: true, montoPagado: true, estado: true },
    });
    const prestamoDespues = await tx.prestamo.findUniqueOrThrow({
      where: { id: PRESTAMO_ID },
      select: { saldoPendiente: true, totalPagado: true, estado: true, monto: true, cantidadCuotas: true },
    });
    return { cuotas: despues, prestamo: prestamoDespues };
  }, { timeout: 30000 });

  console.log('\nResultado:');
  for (const c of estado.cuotas) {
    console.log(`  cuota ${c.numeroCuota}: $${c.monto} abonado $${c.montoPagado} → ${c.estado}`);
  }
  console.log(`  préstamo: monto $${estado.prestamo.monto} · ${estado.prestamo.cantidadCuotas} cuotas · saldo $${estado.prestamo.saldoPendiente} · pagado $${estado.prestamo.totalPagado} · ${estado.prestamo.estado}`);

  if (Number(estado.prestamo.saldoPendiente) !== SALDO_ESPERADO) {
    console.error('\n¡ALERTA! El saldo no quedó en $90.000 — revisa antes de seguir.');
    process.exitCode = 2;
  } else {
    console.log('\nListo: saldo $90.000 como en la tarjeta física.');
  }
}

main()
  .catch((e) => { console.error('ERROR:', e.message); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); await pool.end(); });
