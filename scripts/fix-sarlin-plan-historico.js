/**
 * Corrección única — crédito HIST-0e10f439da6f94da594bc5bbc4873c675494828a
 * (Sarlin Milan Palacios, DNI 1077437254, artículo TCL 32" código 119).
 *
 * La tarjeta física registró estos abonos: inicial $110.000 + 280.000 +
 * 280.000 + 150.000 + 200.000 + 120.000 = $1.140.000 pagados → debe $90.000.
 *
 * El sistema había dejado las 5 cuotas en $280.000 cada una (obligación
 * $1.400.000) cuando la financiada real es $1.120.000. La corrección iguala
 * el plan a la tarjeta: cada cuota conserva el abono físico que le
 * corresponde y su obligación queda en lo que realmente se pactó por fila:
 *
 *   c1 $280.000 abonado $280.000 → PAGADA
 *   c2 $280.000 abonado $280.000 → PAGADA
 *   c3 $150.000 abonado $150.000 → PAGADA
 *   c4 $200.000 abonado $200.000 → PAGADA
 *   c5 $210.000 abonado $120.000 → pendiente $90.000
 *
 * (280+280+150+200+210 = $1.120.000 financiados · abonado $1.030.000 →
 *  resta $90.000, exactamente como la tarjeta.)
 *
 * El pago real de $120.000 de oficina NO se toca: ya está aplicado a la
 * cuota 5, que es donde la tarjeta lo tiene.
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

// Valores por cuota según la tarjeta física: obligación / abonado real.
const CORRECCIONES = {
  [CUOTA_3_ID]: { monto: 150_000, montoPagado: 150_000, estado: 'PAGADA' },
  [CUOTA_4_ID]: { monto: 200_000, montoPagado: 200_000, estado: 'PAGADA' },
  [CUOTA_5_ID]: { monto: 210_000, montoPagado: 120_000, estado: 'PARCIAL' },
};

const MONTO_FINANCIADO = 1_120_000;
const CUOTAS_EN_PLAN = 5;
const TOTAL_ABONADO_CUOTAS = 1_030_000; // 280+280+150+200+120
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
    console.log('\nEl script aplicaría (valores de la tarjeta física):');
    for (const [id, corr] of Object.entries(CORRECCIONES)) {
      console.log(`  · cuota ${id}: obligación → $${corr.monto} · abonado → $${corr.montoPagado} · ${corr.estado}`);
    }
    console.log(`  · préstamo: monto → ${MONTO_FINANCIADO}, cantidadCuotas → ${CUOTAS_EN_PLAN}, saldo → ${SALDO_ESPERADO}, pagado → ${TOTAL_ABONADO_CUOTAS}`);
    console.log('  · el DetallePago de $120.000 NO se mueve: ya está en la cuota 5');
    return;
  }

  const estado = await prisma.$transaction(async (tx) => {
    // 1. Verificar que el crédito sigue siendo el esperado antes de tocar nada.
    const cuotas = await tx.cuota.findMany({
      where: { prestamoId: PRESTAMO_ID },
      orderBy: { numeroCuota: 'asc' },
    });
    const porId = new Map(cuotas.map(c => [c.id, c]));
    const c3 = porId.get(CUOTA_3_ID);
    const c4 = porId.get(CUOTA_4_ID);
    const c5 = porId.get(CUOTA_5_ID);
    if (!c3 || !c4 || !c5) {
      throw new Error('No se encontraron las cuotas esperadas: abortando.');
    }
    if (cuotas.length !== CUOTAS_EN_PLAN || c5.numeroCuota !== 5) {
      throw new Error(`Se esperaban ${CUOTAS_EN_PLAN} cuotas con la última de numeroCuota=5: abortando.`);
    }

    // El pago real de $120.000 debe seguir en la cuota 5 — es donde la
    // tarjeta lo tiene; el script no lo mueve ni lo revierte.
    const detalle = await tx.detallePago.findUnique({ where: { id: DETALLE_PAGO_C5_ID } });
    if (!detalle || detalle.cuotaId !== CUOTA_5_ID || Number(detalle.monto) !== 120_000) {
      throw new Error('El DetallePago del abono de $120.000 no está donde se espera en la cuota 5: abortando.');
    }

    const prestamo = await tx.prestamo.findUniqueOrThrow({ where: { id: PRESTAMO_ID } });
    if (!prestamo.cargaHistoricaEn || prestamo.numeroPrestamo !== 'HIST-0e10f439da6f94da594bc5bbc4873c675494828a') {
      throw new Error('El préstamo no es el histórico esperado: abortando.');
    }

    // 2. Cada cuota queda con la obligación y el abono de la tarjeta física.
    for (const [cuotaId, corr] of Object.entries(CORRECCIONES)) {
      await tx.cuota.update({
        where: { id: cuotaId },
        data: {
          monto: corr.monto,
          montoCapital: corr.monto,
          montoPagado: corr.montoPagado,
          estado: corr.estado,
        },
      });
    }

    // 3. El préstamo vuelve a la forma de la tarjeta: $1.120.000 financiados,
    //    5 filas de plan, $1.030.000 abonado en cuotas y $90.000 de saldo.
    await tx.prestamo.update({
      where: { id: PRESTAMO_ID },
      data: {
        monto: MONTO_FINANCIADO,
        cantidadCuotas: CUOTAS_EN_PLAN,
        totalPagado: TOTAL_ABONADO_CUOTAS,
        capitalPagado: TOTAL_ABONADO_CUOTAS,
        interesPagado: 0,
        saldoPendiente: SALDO_ESPERADO,
        estado: 'EN_MORA',
        fechaFin: c5.fechaVencimiento,
      },
    });

    // 4. Auditoría del ajuste manual (rastro equivalente al de la edición admin).
    await tx.registroAuditoria.create({
      data: {
        usuarioId: null,
        rolUsuario: null,
        accion: 'CORRECCION_PLAN_HISTORICO_MANUAL',
        entidad: 'Prestamo',
        entidadId: PRESTAMO_ID,
        valoresNuevos: {
          motivo: 'Plan ajustado a la tarjeta física: obligaciones 280.000/280.000/150.000/200.000/210.000 con los abonos reales 280.000/280.000/150.000/200.000/120.000; pendiente $90.000 en la cuota 5.',
          script: 'fix-sarlin-plan-historico.js',
          cuota3: CORRECCIONES[CUOTA_3_ID],
          cuota4: CORRECCIONES[CUOTA_4_ID],
          cuota5: CORRECCIONES[CUOTA_5_ID],
          detallePagoConservado: DETALLE_PAGO_C5_ID,
        },
        cambios: { diff: 'manual-script' },
      },
    });

    // 5. Estado resultante para verificar dentro de la transacción.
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
    const pend = Number(c.monto) - Number(c.montoPagado);
    console.log(`  cuota ${c.numeroCuota}: obligación $${c.monto} · abonado $${c.montoPagado} · pendiente $${pend} → ${c.estado}`);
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
