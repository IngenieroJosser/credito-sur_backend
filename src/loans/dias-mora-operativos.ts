import { getBogotaDayKey } from '../utils/date-utils';

/**
 * El numero de dia de una clave `YYYY-MM-DD`, para restar dias con enteros.
 *
 * Vale porque Colombia **no tiene horario de verano**: la clave ya es la fecha
 * del calendario de Bogota, y convertirla asi no mete ningun desplazamiento.
 * `Date.UTC` solo se usa de calculadora; no representa un instante.
 */
function numeroDeDia(key: string): number {
  const [anio, mes, dia] = key.split('-').map(Number);
  return Math.floor(Date.UTC(anio, mes - 1, dia) / 86_400_000);
}

/**
 * El dia de la semana de una clave (0 = domingo), sin formateadores.
 *
 * `getBogotaWeekday` hace lo mismo con `Intl`, que es correcto pero cuesta;
 * aqui se necesita dentro de una cuenta que se repite por cada cliente del
 * listado. Comprobado contra el: `mora-sin-recorrer-los-dias.spec.ts`.
 */
function diaDeLaSemanaDeClave(key: string): number {
  const [anio, mes, dia] = key.split('-').map(Number);
  return new Date(Date.UTC(anio, mes - 1, dia)).getUTCDay();
}

/**
 * Días de atraso de una cuota, contados como los cuenta la operación.
 *
 *  - Frecuencia DIARIO: se cuentan días hábiles de ruta, SIN domingos. El
 *    domingo no hay jornada, así que un cliente diario no puede atrasarse ese
 *    día; contarlo lo haría subir de nivel por un cobro que nadie salió a hacer.
 *  - Resto de frecuencias: días calendario.
 *
 * Se compara por clave de día de Bogotá y se ancla cada día al mediodía
 * (`buildBogotaNoon`): así la resta de fechas nunca cae en el borde de
 * medianoche, donde el desfase con UTC cambiaría el día.
 *
 * Devuelve 0 si la cuota vence hoy o después.
 */
export function calcularDiasMoraOperativos(
  fechaVencimiento: Date,
  hoy: Date,
  frecuenciaPago?: string | null,
): number {
  const vencimientoKey = getBogotaDayKey(fechaVencimiento);
  const hoyKey = getBogotaDayKey(hoy);
  if (!vencimientoKey || !hoyKey || vencimientoKey >= hoyKey) return 0;

  /*
   * Los dias de calendario salen de restar NUMEROS DE DIA, no fechas.
   *
   * Es lo mismo que hacia antes `buildBogotaNoon` en las dos claves y restar:
   * las dos quedaban al mediodia con el mismo desplazamiento, asi que la resta
   * era exacta. Aqui se hace con enteros y sin construir ninguna fecha.
   */
  const diasCalendario = numeroDeDia(hoyKey) - numeroDeDia(vencimientoKey);

  if (String(frecuenciaPago || '').toUpperCase() !== 'DIARIO') {
    return Math.max(0, diasCalendario);
  }

  /*
   * DIARIO: los dias del rango menos los domingos, en forma cerrada.
   *
   * ── Lo que habia, y lo que costaba ─────────────────────────────────────
   *
   * Esto era un bucle DIA POR DIA desde el vencimiento hasta hoy, y cada
   * vuelta llamaba a `shiftBogotaKey` -que construye una fecha y formatea con
   * `Intl`-, otra vez a `buildBogotaNoon`, y a `getBogotaWeekday`, que formatea
   * otra vez. Dos llamadas a `Intl` por dia de atraso.
   *
   * Medido con una sonda dentro del servicio, sobre 2.000 clientes y 3.000
   * creditos: el listado de clientes tardaba **12,6-14,7 s**, de los cuales
   * **11,9-14,1 s (el 94%) estaban en el `map` que transforma cada cliente**,
   * y dentro de el en esta cuenta. Unos 6 ms por cliente, con clientes de
   * 160-264 dias de atraso: ~320 llamadas a `Intl` cada uno, 640.000 en una
   * sola peticion. Y empeora con la antiguedad de la cartera, que es justo lo
   * que crece con el tiempo.
   *
   * ── Por que la forma cerrada da LO MISMO ───────────────────────────────
   *
   * El bucle contaba los dias que NO son domingo en el rango cerrado
   * [vencimiento+1, hoy]. Ese rango tiene `diasCalendario` dias, y los domingos
   * que caen dentro se cuentan con aritmetica: se busca el primer domingo a
   * partir del inicio y se avanza de siete en siete.
   *
   * Colombia **no tiene horario de verano** -por eso todo el repo usa el
   * mediodia de Bogota, `-05:00` fijo-, asi que una clave de dia se puede
   * convertir a numero de dia y a dia de la semana con aritmetica exacta, sin
   * formateadores.
   *
   * La equivalencia no se razona, se comprueba: `mora-sin-recorrer-los-dias.
   * spec.ts` corre el bucle original como referencia y compara las dos
   * implementaciones dia a dia sobre varios años y todas las frecuencias.
   */
  if (diasCalendario <= 0) return 0;

  // Dia de la semana del PRIMER dia del rango, que es el siguiente al
  // vencimiento.
  const diaSemanaInicio = (diaDeLaSemanaDeClave(vencimientoKey) + 1) % 7;
  // Cuantos dias hay que avanzar desde el inicio para caer en domingo (0 si el
  // propio inicio ya es domingo).
  const hastaElPrimerDomingo = (7 - diaSemanaInicio) % 7;
  const domingos =
    hastaElPrimerDomingo > diasCalendario - 1
      ? 0
      : 1 + Math.floor((diasCalendario - 1 - hastaElPrimerDomingo) / 7);

  return diasCalendario - domingos;
}
