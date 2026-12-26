import { EstadoCuota } from '@prisma/client';
import type { partesPendientes } from './aplicacion-de-cobro';

const num = (v: unknown) => Number(v ?? 0);

type CuotaDelPlan = Parameters<typeof partesPendientes>[0] & {
  numeroCuota: number;
};

type CuotaConPendiente = {
  monto?: unknown;
  montoPagado?: unknown;
  estado?: string;
};

export function pendienteDeCuotas(prestamo: {
  cuotas: readonly CuotaConPendiente[];
}): number {
  return (
    (prestamo.cuotas || []).reduce(
      (total, cuota) =>
        cuota.estado === EstadoCuota.PAGADA
          ? total
          : total +
            Math.max(
              0,
              Math.round((num(cuota.monto) - num(cuota.montoPagado)) * 100),
            ),
      0,
    ) / 100
  );
}

/**
 * Saldo que ninguna cuota pendiente puede absorber. 0 o negativo significa
 * que el plan cubre la deuda y no hay nada que ampliar.
 */
export function saldoSinCuotaQueLoCubra(prestamo: {
  saldoPendiente: unknown;
  cuotas: readonly CuotaConPendiente[];
}): number {
  return (
    Math.round(
      (num(prestamo.saldoPendiente) - pendienteDeCuotas(prestamo)) * 100,
    ) / 100
  );
}

/**
 * El pago necesita una cuota nueva cuando el plan no tiene dónde poner el
 * dinero: o no queda ninguna cuota pendiente, o el monto supera lo que las
 * pendientes pueden absorber. Solo en ese caso tiene sentido ampliar — si la
 * deuda descubierta existe pero el pago cabe en las cuotas vigentes, éstas
 * se pagan primero y la ampliación llega cuando haga falta.
 */
export function elPagoNecesitaCuotaNueva(
  prestamo: { saldoPendiente: unknown; cuotas: CuotaDelPlan[] },
  montoPago: number,
): boolean {
  return (
    saldoSinCuotaQueLoCubra(prestamo) > 0 &&
    montoPago > pendienteDeCuotas(prestamo)
  );
}

export type CuotaAmpliada = {
  numeroCuota: number;
  monto: number;
};
