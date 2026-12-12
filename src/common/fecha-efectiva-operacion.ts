import { BadRequestException } from '@nestjs/common';
import {
  formatBogotaFecha,
  getBogotaDayKey,
  getBogotaStartEndOfDayFromKey,
} from '../utils/date-utils';

/**
 * Fecha efectiva opcional para operaciones administrativas (ingresos,
 * egresos, traslados, gastos, ventas de contado, ajustes).
 *
 * Es la fecha en que el movimiento ocurrió de verdad, que puede ser
 * anterior al día en que se digita. `fechaTransaccion`/`fechaGasto` guardan
 * esa fecha efectiva y los informes ya filtran por ella; `creadoEn` sigue
 * siendo la fecha de registro.
 *
 * Reglas: formato ISO fecha-hora o AAAA-MM-DD, hora de Bogotá, nunca en el
 * futuro. Devuelve `undefined` cuando no se informa (se usa la fecha actual).
 */
export function resolverFechaEfectivaOperativa(
  raw: string | Date | null | undefined,
): Date | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;

  /*
   * Misma lectura que `fechaPago` en payments.service: una fecha sin zona se
   * interpreta en hora de Bogotá. Sin esto, `new Date('2026-12-10')` cae en
   * medianoche UTC —las 19:00 del día ANTERIOR en Bogotá— y la operación se
   * archivaba un día antes de la que se pidió.
   */
  let fecha: Date;
  if (raw instanceof Date) {
    fecha = raw;
  } else {
    const texto = String(raw).trim();
    const tieneZona = /([zZ]|[+-]\d{2}:?\d{2})$/.test(texto);
    if (!tieneZona && /^\d{4}-\d{2}-\d{2}$/.test(texto)) {
      fecha = new Date(`${texto}T00:00:00.000-05:00`);
    } else if (!tieneZona && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(texto)) {
      fecha = new Date(`${texto}-05:00`);
    } else {
      fecha = new Date(texto);
    }
  }
  if (Number.isNaN(fecha.getTime())) {
    throw new BadRequestException(
      `La fecha efectiva no se entiende: "${String(raw)}".`,
    );
  }

  const { endDate: finDeHoy } = getBogotaStartEndOfDayFromKey(
    getBogotaDayKey(new Date()),
  );
  if (fecha.getTime() > finDeHoy.getTime()) {
    throw new BadRequestException(
      `La fecha efectiva (${formatBogotaFecha(fecha)}) está en el futuro. ` +
        'Una operación se registra el día que ocurrió o después, nunca antes.',
    );
  }

  return fecha;
}
