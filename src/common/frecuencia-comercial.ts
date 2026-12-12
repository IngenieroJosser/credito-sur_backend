/**
 * La regla comercial de Credisur para convertir plazos y espaciar cuotas.
 *
 * ── La regla, dicha por el negocio ──────────────────────────────────────────
 *
 *     1 semana   = 7 dias
 *     1 quincena = 2 semanas = 14 dias
 *     1 mes      = 4 semanas = 2 quincenas
 *
 *     16 semanas = 8 quincenas  = 4 meses
 *     20 semanas = 10 quincenas = 5 meses
 *     32 semanas = 16 quincenas = 8 meses
 *
 * ── Por que existe este archivo ─────────────────────────────────────────────
 *
 * La quincena estaba escrita como 15 dias en TRES sitios distintos
 * (`calcularFechaVencimiento`, el cronograma del importador y la preparacion
 * de historicos), y ninguno citaba la regla. Con 15 dias, 16 cuotas desde el
 * 25/04/2026 terminan el 06/12/2026; con la regla terminan el 21/11/2026. Son
 * 15 dias de corrimiento acumulado, y el dia de la semana del cobro se va
 * moviendo, que es justo lo que una ruta no puede permitirse.
 *
 * El conteo de cuotas por mes ya seguia la regla (`CUOTAS_POR_MES`); lo que no
 * la seguia era el ESPACIADO.
 *
 * MENSUAL no esta aqui a proposito: sus vencimientos van por mes de calendario
 * (el 15 de cada mes sigue siendo el 15), no por ciclos de 28 dias. La regla de
 * «1 mes = 4 semanas» se usa para CONTAR cuotas, no para fechar un credito
 * mensual.
 */

/** Dias entre dos cuotas consecutivas, cuando la frecuencia es de dias fijos. */
export const DIAS_ENTRE_CUOTAS = {
  DIARIO: 1,
  SEMANAL: 7,
  QUINCENAL: 14,
} as const;

/** Dias de una quincena comercial. Dos semanas, no medio mes. */
export const DIAS_POR_QUINCENA = DIAS_ENTRE_CUOTAS.QUINCENAL;

/** Dias de una semana comercial. */
export const DIAS_POR_SEMANA = DIAS_ENTRE_CUOTAS.SEMANAL;

/**
 * Dias que hay que sumar para pasar de una cuota a la siguiente.
 *
 * Devuelve `null` para MENSUAL y para cualquier frecuencia que no se espacie
 * por dias fijos: ahi manda el calendario y el llamador debe sumar meses.
 */
export function diasEntreCuotas(frecuencia: unknown): number | null {
  // `unknown` y no un enum porque esto lo llaman tres sitios con lo que el
  // Excel o Prisma traigan. Solo una cadena puede nombrar una frecuencia.
  if (typeof frecuencia !== 'string') return null;
  const clave = frecuencia.toUpperCase();
  if (clave in DIAS_ENTRE_CUOTAS) {
    return DIAS_ENTRE_CUOTAS[clave as keyof typeof DIAS_ENTRE_CUOTAS];
  }
  return null;
}
