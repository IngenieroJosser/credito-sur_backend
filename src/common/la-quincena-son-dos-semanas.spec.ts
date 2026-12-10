import { FrecuenciaPago } from '@prisma/client';
import { calcularFechaVencimiento } from '../loans/utils/amortizacion.utils';
import { DIAS_ENTRE_CUOTAS, diasEntreCuotas } from './frecuencia-comercial';

const dia = (d: Date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);

/*
 * La regla comercial de Credisur, dicha por el negocio:
 *
 *     1 semana = 7 dias | 1 quincena = 2 semanas = 14 dias
 *     1 mes = 4 semanas = 2 quincenas
 *     16 semanas = 8 quincenas = 4 meses
 *     20 semanas = 10 quincenas = 5 meses
 *     32 semanas = 16 quincenas = 8 meses
 *
 * La quincena estaba escrita como 15 dias en tres sitios y ninguno citaba la
 * regla.
 */
describe('la quincena comercial son dos semanas', () => {
  it('la tabla dice 14 dias, no 15', () => {
    expect(DIAS_ENTRE_CUOTAS.QUINCENAL).toBe(14);
    expect(DIAS_ENTRE_CUOTAS.QUINCENAL).toBe(2 * DIAS_ENTRE_CUOTAS.SEMANAL);
  });

  it('MENSUAL no se espacia por dias fijos: manda el calendario', () => {
    expect(diasEntreCuotas('MENSUAL')).toBeNull();
    expect(diasEntreCuotas('TRIMESTRAL')).toBeNull();
    expect(diasEntreCuotas(null)).toBeNull();
  });

  it('las equivalencias del negocio cuadran en dias', () => {
    expect(16 * DIAS_ENTRE_CUOTAS.SEMANAL).toBe(
      8 * DIAS_ENTRE_CUOTAS.QUINCENAL,
    );
    expect(20 * DIAS_ENTRE_CUOTAS.SEMANAL).toBe(
      10 * DIAS_ENTRE_CUOTAS.QUINCENAL,
    );
    expect(32 * DIAS_ENTRE_CUOTAS.SEMANAL).toBe(
      16 * DIAS_ENTRE_CUOTAS.QUINCENAL,
    );
  });
});

/*
 * El caso de referencia: IMP-11811948-1, televisor a 8 meses quincenal, 16
 * cuotas, primer cobro 25/04/2026. Con 15 dias la ultima cuota caia el
 * 06/12/2026; con la regla cae el 21/11/2026.
 */
describe('el cronograma de IMP-11811948-1 cierra el 21 de noviembre', () => {
  const primerCobro = new Date('2026-04-25T12:00:00-05:00');

  // `calcularFechaVencimiento` recibe el NUMERO de cuota, 1 para la primera,
  // asi que la cuota 16 son quince saltos desde el primer cobro.
  const vencimiento = (numeroCuota: number) =>
    calcularFechaVencimiento(
      primerCobro,
      numeroCuota,
      FrecuenciaPago.QUINCENAL,
    );

  it('la cuota 1 vence el dia del primer cobro', () => {
    expect(dia(vencimiento(1))).toBe('2026-04-25');
  });

  it('la cuota 16 vence el 21/11/2026', () => {
    expect(dia(vencimiento(16))).toBe('2026-11-21');
  });

  it('no cierra el 06/12/2026, que era el corrimiento de los 15 dias', () => {
    expect(dia(vencimiento(16))).not.toBe('2026-12-06');
  });

  it('las 16 cuotas van de catorce en catorce', () => {
    const fechas = Array.from({ length: 16 }, (_, i) => vencimiento(i + 1));

    const saltos = fechas
      .slice(1)
      .map((f, i) =>
        Math.round((f.getTime() - fechas[i].getTime()) / 86_400_000),
      );

    expect(saltos).toHaveLength(15);
    expect(new Set(saltos)).toEqual(new Set([14]));
  });

  it('el dia de la semana del cobro no se mueve, que es lo que la ruta necesita', () => {
    const dias = Array.from({ length: 16 }, (_, i) =>
      vencimiento(i + 1).getDay(),
    );

    expect(new Set(dias).size).toBe(1);
  });
});
