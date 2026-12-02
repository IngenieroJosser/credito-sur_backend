/**
 * Las cuatro cosas que en este sistema se llaman «riesgo», y sus escalas.
 *
 * Este archivo existe porque la pregunta «¿el alto riesgo empieza a los cinco
 * días o a los ocho?» no tenía respuesta en ningún sitio, y resulta que las
 * dos cifras eran correctas: medían cosas distintas. Mientras eso no esté
 * escrito, cada pantalla nueva vuelve a elegir un umbral.
 *
 * ── 1. Mora operativa ─────────────────────────────────────────────────────
 *
 * CUÁNTOS DÍAS LLEVA ATRASADA LA CUOTA IMPAGA MÁS ANTIGUA.
 *
 * La cuenta la hace `calcularDiasMoraOperativos` y tiene dos particularidades
 * que ninguna otra escala comparte: parte del vencimiento de la CUOTA, y en
 * los créditos DIARIOS **no cuenta los domingos**, porque el domingo no hay
 * jornada y nadie puede atrasarse por un cobro que no se salió a hacer.
 *
 * Es la escala de este archivo. Tiene cinco bandas y una agrupación de tres:
 *
 *     días    banda fina     agrupación
 *     ────────────────────────────────────
 *     ≤ 0     mínimo         sin mora
 *     1 – 2   leve           riesgo medio
 *     3 – 4   precaución     riesgo medio
 *     5 – 7   moderado       alto riesgo
 *     ≥ 8     crítico        alto riesgo
 *
 * Las dos son la MISMA escala: «alto riesgo desde 5» es `moderado` +
 * `crítico`, y «crítico desde 8» es la banda fina de arriba. No se
 * contradicen; la gruesa alimenta las tarjetas de indicadores y la fina el
 * distintivo de cada fila.
 *
 * ── 2. Riesgo crediticio del cliente ──────────────────────────────────────
 *
 * VERDE / AMARILLO / ROJO / LISTA_NEGRA. Sale del puntaje y del historial, no
 * de los días. Un cliente VERDE puede estar en mora crítica hoy, y un ROJO
 * puede estar al día. `LISTA_NEGRA` no es «rojo más fuerte»: es la decisión
 * de no prestarle.
 *
 * NO se mezcla con lo de arriba. Vive en el enum `NivelRiesgo` de Prisma.
 *
 * ── 3. Prioridad de cobranza ──────────────────────────────────────────────
 *
 * Combina los días CON el número de cuotas impagas: `riesgo-obligacion.ts` en
 * el frontend pasa a ROJO con «≥8 días O ≥3 cuotas». Un cliente con tres
 * cuotas de 2 días atrasadas no es lo mismo que uno con una de 8, aunque la
 * mora operativa de ambos sea baja. Es a quién hay que ir a ver primero.
 *
 * ── 4. Antigüedad de la cuenta vencida ────────────────────────────────────
 *
 * CUÁNTOS DÍAS LLEVA EL CRÉDITO PASADO SU `fechaFin`, o sea pasado el plazo
 * ENTERO. Se calcula con `differenceInDays(hoy, prestamo.fechaFin)`: días
 * calendario, domingos incluidos, y solo existe para créditos cuyo plazo ya
 * terminó.
 *
 * Es la cantidad que usa la pantalla de cuentas vencidas, y NO es la mora
 * operativa: un cliente puede llevar tres días de mora con dos meses de plazo
 * por delante. Su escala vive en el frontend
 * (`lib/severidad-cuenta-vencida.ts`), con los dos usos separados: la
 * severidad operativa para priorizar la gestión y la antigüedad de cartera
 * 30/60/90 para la lectura contable.
 *
 * ── Para qué sirve tenerlo aquí ───────────────────────────────────────────
 *
 * Los umbrales estaban escritos a mano en el SQL de las estadísticas y otra
 * vez dentro de un componente del frontend. Aquí están una vez, y el listado
 * de clientes devuelve la banda ya calculada para que el frontend no tenga
 * que volver a clasificar.
 */

/**
 * Los umbrales de la mora operativa, en días.
 *
 * Son el origen de todo lo demás en este archivo. Si cambian, cambian la
 * banda fina, la agrupación gruesa y el SQL de las estadísticas: lo vigila
 * `clasificacion-de-mora.spec.ts`.
 */
export const UMBRALES_DE_MORA = {
  leve: 1,
  precaucion: 3,
  moderado: 5,
  critico: 8,
} as const;

/** Las cinco bandas finas, de la más leve a la más grave. */
export type NivelDeMora =
  'minimo' | 'leve' | 'precaucion' | 'moderado' | 'critico';

/** La agrupación de tres que alimenta las tarjetas de indicadores. */
export type BandaDeMora = 'sinMora' | 'riesgoMedio' | 'altoRiesgo';

/**
 * La banda fina de unos días de mora.
 *
 * `null` entra y sale como `null`: «no se sabe» NO es lo mismo que «está al
 * día». Devolver `'minimo'` ante un dato ausente lo pintaría en verde, que es
 * la clase de cero que este proyecto ya ha tenido que corregir varias veces.
 */
export function nivelDeMora(
  dias: number | null | undefined,
): NivelDeMora | null {
  if (dias === null || dias === undefined) return null;
  const d = Number(dias);
  if (Number.isNaN(d)) return null;

  if (d >= UMBRALES_DE_MORA.critico) return 'critico';
  if (d >= UMBRALES_DE_MORA.moderado) return 'moderado';
  if (d >= UMBRALES_DE_MORA.precaucion) return 'precaucion';
  if (d >= UMBRALES_DE_MORA.leve) return 'leve';
  return 'minimo';
}

/** De qué grupo de las tarjetas es una banda fina. */
export function bandaDeNivel(nivel: NivelDeMora): BandaDeMora {
  if (nivel === 'critico' || nivel === 'moderado') return 'altoRiesgo';
  if (nivel === 'precaucion' || nivel === 'leve') return 'riesgoMedio';
  return 'sinMora';
}

/** La agrupación gruesa de unos días de mora. */
export function bandaDeMora(
  dias: number | null | undefined,
): BandaDeMora | null {
  const nivel = nivelDeMora(dias);
  return nivel ? bandaDeNivel(nivel) : null;
}

/**
 * El rango de días de una banda o nivel, para construir filtros en SQL.
 *
 * Devuelve `desde` inclusivo y `hasta` inclusivo (`null` = sin tope). Se usa
 * para que el filtro del listado y el conteo de las tarjetas salgan de los
 * mismos números: antes el conteo era global y el filtro se aplicaba sobre la
 * página cargada, así que la tarjeta decía 40 y la lista mostraba 7.
 */
export function rangoDeDias(
  clave: NivelDeMora | BandaDeMora,
): { desde: number; hasta: number | null } | null {
  switch (clave) {
    // Bandas finas.
    case 'minimo':
      return { desde: 0, hasta: 0 };
    case 'leve':
      return {
        desde: UMBRALES_DE_MORA.leve,
        hasta: UMBRALES_DE_MORA.precaucion - 1,
      };
    case 'precaucion':
      return {
        desde: UMBRALES_DE_MORA.precaucion,
        hasta: UMBRALES_DE_MORA.moderado - 1,
      };
    case 'moderado':
      return {
        desde: UMBRALES_DE_MORA.moderado,
        hasta: UMBRALES_DE_MORA.critico - 1,
      };
    case 'critico':
      return { desde: UMBRALES_DE_MORA.critico, hasta: null };
    // Agrupación gruesa.
    case 'sinMora':
      return { desde: 0, hasta: 0 };
    case 'riesgoMedio':
      return {
        desde: UMBRALES_DE_MORA.leve,
        hasta: UMBRALES_DE_MORA.moderado - 1,
      };
    case 'altoRiesgo':
      return { desde: UMBRALES_DE_MORA.moderado, hasta: null };
    default:
      return null;
  }
}

/** Las claves que un filtro puede aceptar, para validar lo que llega por query. */
export const CLAVES_DE_MORA: Array<NivelDeMora | BandaDeMora> = [
  'minimo',
  'leve',
  'precaucion',
  'moderado',
  'critico',
  'sinMora',
  'riesgoMedio',
  'altoRiesgo',
];

/** Si un texto cualquiera es una clave de mora conocida. */
export function esClaveDeMora(
  valor: unknown,
): valor is NivelDeMora | BandaDeMora {
  return (
    typeof valor === 'string' && (CLAVES_DE_MORA as string[]).includes(valor)
  );
}
