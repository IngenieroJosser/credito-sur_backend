import { createHash } from 'node:crypto';
import { DIAS_POR_QUINCENA } from '../../common/frecuencia-comercial';
import { getBogotaDayKey } from '../../utils/date-utils';

export const instanteHistorico = (valor: string) =>
  new Date(valor.includes(' ') ? valor.replace(' ', 'T') + 'Z' : valor);

export const huellaSnapshot = (datos: unknown) =>
  createHash('sha256').update(JSON.stringify(datos)).digest('hex');

export function compararCalendarioHistorico(
  frecuencia: string,
  cuotas: readonly { numero: number; vence: string }[],
  ajustesConocidos: boolean,
) {
  if (frecuencia !== 'QUINCENAL' || cuotas.length < 2) return null;
  const fechas = cuotas.map(c => instanteHistorico(c.vence));
  if (!fechas.every((f, i) => Number.isFinite(f.getTime()) && cuotas[i].numero === i + 1)) return null;
  const dias = fechas.map(getBogotaDayKey);
  const origen = Date.parse(dias[0] + 'T00:00:00Z');
  const intervalo = dias.slice(1).map((dia, i) =>
    (Date.parse(dia + 'T00:00:00Z') - Date.parse(dias[i] + 'T00:00:00Z')) / 86_400_000,
  );
  let patron = 'IRREGULAR';
  if (intervalo.every(d => d === DIAS_POR_QUINCENA)) patron = 'ORDINARIO_14';
  else if (intervalo.every(d => d === 15)) patron = 'HEREDADO_15';
  return {
    patron,
    ajustesConocidos,
    diferencias: fechas.flatMap((fecha, i) => {
      const propuesta = new Date(fechas[0]);
      propuesta.setUTCDate(propuesta.getUTCDate() + i * DIAS_POR_QUINCENA);
      const diaPropuesto = getBogotaDayKey(propuesta);
      if (diaPropuesto === dias[i]) return [];
      return [{
        numero: cuotas[i].numero,
        actual: fecha.toISOString(),
        propuesta: propuesta.toISOString(),
        diasDesdePrimerCobro: (Date.parse(dias[i] + 'T00:00:00Z') - origen) / 86_400_000,
        ajusteDias: (Date.parse(diaPropuesto) - Date.parse(dias[i])) / 86_400_000,
      }];
    }),
  };
}

export interface CuotaConProtecciones {
  id: string;
  numero: number;
  vence: string;
  pagado: number;
  estado: string;
  tienePago: boolean;
}

export function prepararAjusteCalendario(
  actual: {
    frecuencia: string; cuotas: CuotaConProtecciones[];
    ajustesConocidos: boolean; fechaCarga: string | null;
    fechaFin: string; estado: string;
  },
  hoyBogota: string,
) {
  const calendario = compararCalendarioHistorico(actual.frecuencia, actual.cuotas, actual.ajustesConocidos);
  if (!actual.fechaCarga || actual.ajustesConocidos || calendario?.patron !== 'HEREDADO_15' ||
      !['ACTIVO', 'EN_MORA', 'BORRADOR'].includes(actual.estado)) {
    throw new Error('El crédito no tiene un calendario histórico ordinario de 15 días sin excepciones.');
  }
  const finAntes = instanteHistorico(actual.fechaFin).toISOString();
  const ultima = calendario.diferencias.at(-1);
  if (ultima?.actual !== finAntes) {
    throw new Error('La fecha contractual de finalización no coincide con el vencimiento ordinario.');
  }
  const cambios = calendario.diferencias.flatMap(d => {
    const c = actual.cuotas[d.numero - 1];
    return !c.tienePago && c.pagado === 0 && c.estado === 'PENDIENTE' &&
      getBogotaDayKey(new Date(d.actual)) > hoyBogota &&
      getBogotaDayKey(new Date(d.propuesta)) > hoyBogota
      ? [{ cuotaId: c.id, ...d }] : [];
  });
  const propuestoPorCuota = new Map(cambios.map(c => [c.numero, c.propuesta]));
  const fechasFinales = actual.cuotas.map(c =>
    propuestoPorCuota.get(c.numero) ?? instanteHistorico(c.vence).toISOString(),
  );
  if (!cambios.length || fechasFinales.some((f, i) => i > 0 && f <= fechasFinales[i - 1])) {
    throw new Error('No hay un ajuste futuro que preserve el orden y las cuotas ya gestionadas.');
  }
  return { cambios, finAntes, finDespues: fechasFinales.at(-1)! };
}
