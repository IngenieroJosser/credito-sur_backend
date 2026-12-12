import { NivelRiesgo } from '@prisma/client';
import {
  calcularDiasMoraOperativos,
  nivelRiesgoPorDias,
} from '../loans/mora.service';
import { getBogotaDayKey } from '../utils/date-utils';

/**
 * La situación financiera de un cliente, con los conceptos SEPARADOS.
 *
 * Existe porque «mora acumulada» se estaba mostrando como la suma de
 * `Prestamo.interesMoraPagado` —o sea, los intereses de mora ya COBRADOS—, y eso
 * puede ser $0 en un cliente con veinte cuotas vencidas. Los dos números son
 * ciertos, pero miden cosas distintas y juntos parecían una contradicción.
 *
 * Aquí quedan una vez los tres conceptos que el expediente debe poder
 * distinguir:
 *
 *  - `saldoPendiente`: todo lo que falta por pagar (vencido o no).
 *  - `saldoVencido`: lo que ya venció y sigue sin pagarse. Es la deuda exigible.
 *  - `interesesMora`: la parte que corresponde a intereses moratorios.
 *
 * Y `diasAtraso`/`nivelRiesgoPorDias`, calculados con la misma cuenta que usa el
 * proceso de mora (`calcularDiasMoraOperativos`), para que el riesgo por días
 * que se muestra no dependa de que el proceso diario ya haya corrido.
 */

/** Un número que puede llegar de Prisma como `Decimal`, `string` o `number`. */
type Numerico = number | string | { toString(): string } | null;

/** Fecha tal como la devuelve Prisma: `Date`, ISO en texto o nada. */
type FechaColumna = Date | string | null;

function aNumero(valor: Numerico | undefined): number {
  if (valor === null || valor === undefined) return 0;
  const n = Number(valor);
  return Number.isFinite(n) ? n : 0;
}

export interface CuotaParaSituacion {
  estado?: string | null;
  monto?: Numerico;
  montoInteresMora?: Numerico;
  montoPagado?: Numerico;
  fechaVencimiento?: FechaColumna;
  fechaVencimientoProrroga?: FechaColumna;
  fechaPago?: FechaColumna;
}

export interface PrestamoParaSituacion {
  estado?: string | null;
  saldoPendiente?: Numerico;
  frecuenciaPago?: string | null;
  cuotas?: CuotaParaSituacion[] | null;
}

/** Estados de cuota que ya no representan una obligación viva. */
const ESTADOS_SALDADOS = new Set([
  'PAGADA',
  'PAGADO',
  'ANULADA',
  'ANULADO',
  'CANCELADA',
  'CANCELADO',
]);

/** El vencimiento efectivo de la cuota: la prórroga manda sobre la fecha original. */
export function fechaEfectivaDeCuota(cuota: CuotaParaSituacion): Date | null {
  const cruda = cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento;
  if (!cruda) return null;
  const fecha = cruda instanceof Date ? cruda : new Date(cruda);
  return Number.isFinite(fecha.getTime()) ? fecha : null;
}

/** Lo que todavía se debe del importe ordinario de la cuota. */
export function saldoImpagoDeCuota(cuota: CuotaParaSituacion): number {
  const pendiente = aNumero(cuota.monto) - aNumero(cuota.montoPagado);
  return Math.max(0, pendiente);
}

/**
 * Una cuota vencida y todavía pendiente de pago.
 *
 * Se mira la FECHA efectiva (prórroga incluida), no el estado guardado: una
 * cuota que venció ayer ya está vencida aunque el proceso de mora todavía no la
 * haya marcado como `VENCIDA`. Así el riesgo no depende de que el cron haya
 * corrido.
 */
export function esCuotaVencidaPendiente(
  cuota: CuotaParaSituacion,
  hoyKey: string,
): boolean {
  if (ESTADOS_SALDADOS.has(String(cuota.estado || '').toUpperCase())) return false;
  const fecha = fechaEfectivaDeCuota(cuota);
  if (!fecha) return false;
  const clave = getBogotaDayKey(fecha);
  return Boolean(clave) && clave < hoyKey && saldoImpagoDeCuota(cuota) > 0;
}

/** Una cuota pagada después de su vencimiento. */
export function esCuotaPagadaConRetraso(cuota: CuotaParaSituacion): boolean {
  const estado = String(cuota.estado || '').toUpperCase();
  if (estado !== 'PAGADA' && estado !== 'PAGADO') return false;
  const vencimiento = fechaEfectivaDeCuota(cuota);
  if (!vencimiento || !cuota.fechaPago) return false;
  const pago =
    cuota.fechaPago instanceof Date ? cuota.fechaPago : new Date(cuota.fechaPago);
  if (!Number.isFinite(pago.getTime())) return false;
  return getBogotaDayKey(pago) > getBogotaDayKey(vencimiento);
}

export interface SituacionFinancieraCliente {
  saldoPendiente: number;
  saldoVencido: number;
  saldoNoVencido: number;
  interesesMora: number;
  cuotasVencidasPendientes: number;
  cuotasPagadasConRetraso: number;
  diasAtraso: number;
  vencimientoPendienteMasAntiguo: string | null;
  /**
   * Riesgo DERIVADO de los días de atraso, no el `Cliente.nivelRiesgo` guardado
   * (que sale del puntaje y del historial). Se llama así a propósito para no
   * confundir las dos cosas.
   */
  nivelRiesgoPorDias: NivelRiesgo;
}

/**
 * Calcula la situación financiera consolidada de los créditos de un cliente.
 *
 * `saldoPendiente` sale del importe que trae cada crédito; `saldoVencido` se
 * reconstruye cuota por cuota, porque es lo único que distingue lo exigible de
 * lo que aún no vence.
 */
interface AcumuladoSituacion {
  saldoVencido: number;
  interesesMora: number;
  cuotasVencidasPendientes: number;
  cuotasPagadasConRetraso: number;
  diasAtraso: number;
  vencimientoPendienteMasAntiguo: string | null;
}

function acumularCuota(
  cuota: CuotaParaSituacion,
  vigente: boolean,
  frecuenciaPago: string | null | undefined,
  hoy: Date,
  hoyKey: string,
  acc: AcumuladoSituacion,
): void {
  if (vigente && esCuotaVencidaPendiente(cuota, hoyKey)) {
    acc.cuotasVencidasPendientes += 1;
    acc.saldoVencido += saldoImpagoDeCuota(cuota);
    acc.interesesMora += aNumero(cuota.montoInteresMora);
    const fecha = fechaEfectivaDeCuota(cuota);
    if (!fecha) return;
    const clave = getBogotaDayKey(fecha);
    if (clave && (!acc.vencimientoPendienteMasAntiguo || clave < acc.vencimientoPendienteMasAntiguo)) {
      acc.vencimientoPendienteMasAntiguo = clave;
    }
    const dias = calcularDiasMoraOperativos(fecha, hoy, frecuenciaPago);
    if (dias > acc.diasAtraso) acc.diasAtraso = dias;
    return;
  }
  if (esCuotaPagadaConRetraso(cuota)) acc.cuotasPagadasConRetraso += 1;
}

export function calcularSituacionFinanciera(
  prestamos?: PrestamoParaSituacion[] | null,
  hoy: Date = new Date(),
): SituacionFinancieraCliente {
  const hoyKey = getBogotaDayKey(hoy);
  const acc: AcumuladoSituacion = {
    saldoVencido: 0,
    interesesMora: 0,
    cuotasVencidasPendientes: 0,
    cuotasPagadasConRetraso: 0,
    diasAtraso: 0,
    vencimientoPendienteMasAntiguo: null,
  };
  let saldoPendiente = 0;

  for (const prestamo of prestamos ?? []) {
    const vigente = !prestamo.estado || ['ACTIVO', 'EN_MORA', 'INCUMPLIDO'].includes(prestamo.estado);
    if (vigente) saldoPendiente += aNumero(prestamo.saldoPendiente);
    for (const cuota of prestamo.cuotas ?? []) {
      acumularCuota(cuota, vigente, prestamo.frecuenciaPago, hoy, hoyKey, acc);
    }
  }

  return {
    saldoPendiente,
    saldoVencido: acc.saldoVencido,
    saldoNoVencido: Math.max(0, saldoPendiente - acc.saldoVencido),
    interesesMora: acc.interesesMora,
    cuotasVencidasPendientes: acc.cuotasVencidasPendientes,
    cuotasPagadasConRetraso: acc.cuotasPagadasConRetraso,
    diasAtraso: acc.diasAtraso,
    vencimientoPendienteMasAntiguo: acc.vencimientoPendienteMasAntiguo,
    nivelRiesgoPorDias:
      acc.diasAtraso > 0 ? nivelRiesgoPorDias(acc.diasAtraso) : NivelRiesgo.VERDE,
  };
}
