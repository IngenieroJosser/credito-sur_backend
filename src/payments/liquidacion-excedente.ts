import { EstadoCuota, type Prisma } from '@prisma/client';
import { getBogotaDayKey } from '../utils/date-utils';
import type { TransaccionPrisma } from '../prisma/prisma.service';
import type { LedgerService } from '../accounting/ledger.service';
import { aplicacionVigente, partesPendientes } from './aplicacion-de-cobro';

const truncCop = (n: number) => Math.trunc(n + 0.0000001);

function estadoCuotaProyectada(isOverdue: boolean, extensionId: unknown) {
  if (isOverdue) return EstadoCuota.VENCIDA;
  return extensionId ? EstadoCuota.PRORROGADA : EstadoCuota.PENDIENTE;
}

/**
 * Saldo a favor vigente del cliente: lo que quedó en el pasivo 2.4 —
 * `detalles_pago.montoExcedente` de pagos no revertidos más los
 * `ajustes_cuota` `SALDO_FAVOR` de correcciones— menos lo que ya se
 * liquidó contra las cuotas del final del plan.
 */
async function excedentePorAplicar(
  tx: TransaccionPrisma,
  prestamoId: string,
  excedenteLiquidado: number,
): Promise<number> {
  const [agregado, ajustes] = await Promise.all([
    tx.detallePago.aggregate({
      _sum: { montoExcedente: true },
      where: {
        montoExcedente: { gt: 0 },
        cuota: { prestamoId },
        pago: { reversion: null },
      },
    }),
    // El excedente de una corrección de cuota también es saldo a favor:
    // nació como ajuste SALDO_FAVOR sobre la cuota origen y vive en 2.4.
    tx.ajusteCuota.aggregate({
      _sum: { monto: true },
      where: { prestamoId, tratamiento: 'SALDO_FAVOR' },
    }),
  ]);
  return truncCop(
    Number(agregado._sum.montoExcedente ?? 0) +
      Number(ajustes._sum.monto ?? 0) -
      Number(excedenteLiquidado),
  );
}

type CuotaConAplicacion = Prisma.CuotaGetPayload<{
  include: typeof aplicacionVigente;
}>;

/** Misma regla que `estadoCuotaTrasPago` del motor de cobro. */
function estadoCuotaTrasLiquidacion(
  cuota: CuotaConAplicacion,
  montoPagado: number,
): EstadoCuota {
  const monto = Number(cuota.monto);
  if (truncCop(montoPagado) >= truncCop(monto)) return EstadoCuota.PAGADA;
  return cuota.estado === EstadoCuota.PENDIENTE
    ? EstadoCuota.PARCIAL
    : cuota.estado;
}

/** Misma regla que `getCuotaStateAfterRevert` de la reversión de pagos. */
function estadoCuotaTrasDevolucion(
  cuota: CuotaConAplicacion,
  montoPagado: number,
): EstadoCuota {
  const monto = Number(cuota.monto);
  if (truncCop(montoPagado) >= truncCop(monto)) return EstadoCuota.PAGADA;
  if (montoPagado > 0) return EstadoCuota.PARCIAL;
  const due = cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento;
  const isOverdue = getBogotaDayKey(due) < getBogotaDayKey(new Date());
  return estadoCuotaProyectada(isOverdue, cuota.extensionId);
}

/**
 * Cuando el crédito queda PAGADO, el saldo a favor acumulado en 2.4 se
 * liquida contra las cuotas del final que quedaron cortas —la última
 * cuota cobra solo lo que reste, como en la tarjeta física—.
 *
 * Cada aplicación queda en `ajustes_cuota` (tratamiento 'EXCEDENTE') con el
 * asiento 2.4 → 1.3.1/3.1/3.2 que la respalda; si el crédito reabre por una
 * reversión, `devolverExcedenteLiquidado` deshace todo por el mismo camino.
 *
 * Devuelve el total liquidado (0 si no había nada que aplicar).
 */
export async function liquidarExcedenteSiCierra(
  tx: TransaccionPrisma,
  prestamo: Prisma.PrestamoGetPayload<{}>,
  actorId: string,
  ledger: Pick<LedgerService, 'registrarAsiento'>,
  fechaEfectiva: Date,
): Promise<number> {
  const porAplicar = await excedentePorAplicar(
    tx,
    prestamo.id,
    Number(prestamo.excedenteLiquidado || 0),
  );
  if (porAplicar <= 0) return 0;

  const cuotas = await tx.cuota.findMany({
    where: { prestamoId: prestamo.id },
    include: aplicacionVigente,
    orderBy: { numeroCuota: 'desc' },
  });

  let restante = porAplicar;
  const aplicaciones: {
    cuota: CuotaConAplicacion;
    aplicado: number;
    mora: number;
    interes: number;
    capital: number;
  }[] = [];
  for (const cuota of cuotas) {
    if (restante <= 0) break;
    const pendiente = truncCop(
      Number(cuota.monto) - Number(cuota.montoPagado),
    );
    if (pendiente <= 0) continue;
    const { faltaMora, faltaInteres, faltaCapital } = partesPendientes(cuota);
    const mora = Math.min(restante, faltaMora);
    const interes = Math.min(restante - mora, faltaInteres);
    const capital = Math.min(restante - mora - interes, faltaCapital);
    const aplicado = truncCop(mora + interes + capital);
    if (aplicado <= 0) continue;
    restante -= aplicado;
    aplicaciones.push({ cuota, aplicado, mora, interes, capital });
  }

  const total = truncCop(porAplicar - restante);
  if (restante !== 0 || total <= 0 || !aplicaciones.length) {
    throw new Error('El saldo a favor no concilia con las obligaciones pendientes al liquidar el crédito.');
  }

  const capitalTotal = truncCop(
    aplicaciones.reduce((s, a) => s + a.capital, 0),
  );
  const interesTotal = truncCop(
    aplicaciones.reduce((s, a) => s + a.interes, 0),
  );
  const moraTotal = truncCop(aplicaciones.reduce((s, a) => s + a.mora, 0));

  const asiento = await ledger.registrarAsiento(
    {
      referenceType: 'AJUSTE',
      referenceId: prestamo.id,
      fechaEfectiva,
      description: `Liquidación de saldo a favor del cliente — crédito #${prestamo.numeroPrestamo}`,
      createdBy: actorId,
      lines: [
        { accountCode: '2.4', debitAmount: total },
        ...(capitalTotal > 0
          ? [{ accountCode: '1.3.1', creditAmount: capitalTotal }]
          : []),
        ...(interesTotal > 0
          ? [{ accountCode: '3.1', creditAmount: interesTotal }]
          : []),
        ...(moraTotal > 0
          ? [{ accountCode: '3.2', creditAmount: moraTotal }]
          : []),
      ],
    },
    tx,
  );

  for (const app of aplicaciones) {
    const nuevoPagado = Number(app.cuota.montoPagado) + app.aplicado;
    const nuevoEstado = estadoCuotaTrasLiquidacion(app.cuota, nuevoPagado);
    await tx.ajusteCuota.create({
      data: {
        prestamoId: prestamo.id,
        cuotaDestinoId: app.cuota.id,
        monto: app.aplicado,
        montoCapital: app.capital,
        montoInteres: app.interes,
        montoInteresMora: app.mora,
        tratamiento: 'EXCEDENTE',
        journalEntryId: asiento.id,
        creadoPorId: actorId,
      },
    });
    await tx.cuota.update({
      where: { id: app.cuota.id },
      data: {
        montoPagado: nuevoPagado,
        estado: nuevoEstado,
        ...(nuevoEstado === EstadoCuota.PAGADA && !app.cuota.fechaPago
          ? { fechaPago: fechaEfectiva }
          : {}),
      },
    });
  }

  await tx.prestamo.update({
    where: { id: prestamo.id },
    data: {
      capitalPagado: { increment: capitalTotal },
      interesPagado: { increment: interesTotal },
      interesMoraPagado: { increment: moraTotal },
      excedenteLiquidado: { increment: total },
      excedenteLiquidadoEntryId: asiento.id,
      estadoSincronizacion: 'PENDIENTE',
    },
  });

  return total;
}

/**
 * Reversa la liquidación: la cuota vuelve a quedar corta, los ajustes y el
 * asiento se deshacen y el saldo a favor regresa al pasivo 2.4. Se llama
 * cuando una reversión reabre un crédito que ya había cerrado.
 */
export async function devolverExcedenteLiquidado(
  tx: TransaccionPrisma,
  prestamo: Prisma.PrestamoGetPayload<{}>,
  actorId: string,
  ledger: Pick<LedgerService, 'registrarAsiento'>,
): Promise<void> {
  const liquidado = Number(prestamo.excedenteLiquidado || 0);
  const entryId = prestamo.excedenteLiquidadoEntryId;
  if (liquidado <= 0 || !entryId) return;

  /*
   * Los ajustes de liquidación son los únicos con tratamiento 'EXCEDENTE'
   * (las correcciones usan VENCIDAS/CAPITAL/SALDO_FAVOR/DEVOLUCION). Se
   * buscan todos —no solo los del último asiento— porque `excedenteLiquidado`
   * acumula el total histórico y cada liquidación pudo tener su asiento.
   */
  const ajustes = await tx.ajusteCuota.findMany({
    where: { prestamoId: prestamo.id, tratamiento: 'EXCEDENTE' },
  });
  const capitalTotal = truncCop(
    ajustes.reduce((s, a) => s + Number(a.montoCapital), 0),
  );
  const interesTotal = truncCop(
    ajustes.reduce((s, a) => s + Number(a.montoInteres), 0),
  );
  const moraTotal = truncCop(
    ajustes.reduce((s, a) => s + Number(a.montoInteresMora), 0),
  );
  const total = truncCop(ajustes.reduce((s, a) => s + Number(a.monto), 0));
  if (total !== liquidado || capitalTotal + interesTotal + moraTotal !== total) {
    throw new Error('La liquidación anterior no concilia; no se puede reversar.');
  }

  for (const ajuste of ajustes) {
    const cuota = await tx.cuota.findUnique({
      where: { id: ajuste.cuotaDestinoId! },
      include: aplicacionVigente,
    });
    if (!cuota || Number(cuota.montoPagado) < Number(ajuste.monto)) {
      throw new Error('La cuota de liquidación no concilia; no se puede reversar.');
    }
    const nuevoPagado = Number(cuota.montoPagado) - Number(ajuste.monto);
    const nuevoEstado = estadoCuotaTrasDevolucion(cuota, nuevoPagado);
    await tx.cuota.update({
      where: { id: cuota.id },
      data: {
        montoPagado: nuevoPagado,
        estado: nuevoEstado,
        ...(nuevoEstado !== EstadoCuota.PAGADA ? { fechaPago: null } : {}),
      },
    });
  }
  await tx.ajusteCuota.deleteMany({
    where: { prestamoId: prestamo.id, tratamiento: 'EXCEDENTE' },
  });

  const reversa = await ledger.registrarAsiento(
    {
      referenceType: 'AJUSTE',
      referenceId: `REVERSA:${entryId}`,
      description: `Reversión de liquidación de saldo a favor — crédito #${prestamo.numeroPrestamo}`,
      createdBy: actorId,
      lines: [
        ...(capitalTotal > 0
          ? [{ accountCode: '1.3.1', debitAmount: capitalTotal }]
          : []),
        ...(interesTotal > 0
          ? [{ accountCode: '3.1', debitAmount: interesTotal }]
          : []),
        ...(moraTotal > 0
          ? [{ accountCode: '3.2', debitAmount: moraTotal }]
          : []),
        { accountCode: '2.4', creditAmount: total },
      ],
    },
    tx,
  );

  await tx.registroAuditoria.create({
    data: {
      usuarioId: actorId, entidad: 'Prestamo', entidadId: prestamo.id,
      accion: 'REVERSAR_LIQUIDACION_EXCEDENTE',
      cambios: { asientoReversaId: reversa.id, ajustes: ajustes.map(a => ({
        id: a.id, cuotaDestinoId: a.cuotaDestinoId, asientoId: a.journalEntryId,
        monto: Number(a.monto), capital: Number(a.montoCapital),
        interes: Number(a.montoInteres), mora: Number(a.montoInteresMora),
      })) },
    },
  });
  await tx.prestamo.update({
    where: { id: prestamo.id },
    data: {
      capitalPagado: { decrement: capitalTotal },
      interesPagado: { decrement: interesTotal },
      interesMoraPagado: { decrement: moraTotal },
      excedenteLiquidado: { decrement: liquidado },
      excedenteLiquidadoEntryId: null,
      estadoSincronizacion: 'PENDIENTE',
    },
  });
}
