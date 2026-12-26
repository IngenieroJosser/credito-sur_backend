import type { TransaccionPrisma } from '../prisma/prisma.service';

/** Un detalle administrativo no acredita un cobro. Solo cuentan los recibos vigentes con movimiento de caja. */
export async function cobrosVigentesPorCuota(
  db: Pick<TransaccionPrisma, 'detallePago' | 'transaccion'>,
  ids: string[],
) {
  const totales = new Map<string, number>();
  if (!ids.length) return totales;
  const detalles = await db.detallePago.findMany({
    where: { cuotaId: { in: ids }, pago: { reversion: null } },
    select: { cuotaId: true, monto: true, pago: { select: { numeroPago: true } } },
  });
  if (!detalles.length) return totales;
  const movimientos = await db.transaccion.findMany({
    where: { tipoReferencia: 'PAGO', referenciaId: { in: [...new Set(detalles.map(d => d.pago.numeroPago))] } },
    select: { referenciaId: true },
  });
  const recibos = new Set(movimientos.map(t => t.referenciaId));
  for (const d of detalles) {
    if (recibos.has(d.pago.numeroPago)) {
      totales.set(d.cuotaId, (totales.get(d.cuotaId) ?? 0) + Number(d.monto));
    }
  }
  return totales;
}
