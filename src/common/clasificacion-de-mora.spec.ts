import {
  UMBRALES_DE_MORA,
  bandaDeMora,
  bandaDeNivel,
  esClaveDeMora,
  nivelDeMora,
  rangoDeDias,
} from './clasificacion-de-mora';

/**
 * Las escalas de mora: una sola, con dos granularidades que concuerdan.
 *
 * ── La pregunta que esto contesta ─────────────────────────────────────────
 *
 * «¿El alto riesgo empieza a los cinco días o a los ocho?» Las dos cifras
 * estaban en el código y las dos eran correctas:
 *
 *     días    banda fina     agrupación
 *     ────────────────────────────────────
 *     ≤ 0     mínimo         sin mora
 *     1 – 2   leve           riesgo medio
 *     3 – 4   precaución     riesgo medio
 *     5 – 7   moderado       alto riesgo
 *     ≥ 8     crítico        alto riesgo
 *
 * «Alto riesgo desde 5» es `moderado` + `crítico`. «Crítico desde 8» es la
 * banda fina. No se contradicen: la gruesa alimenta las tarjetas y la fina el
 * distintivo de cada fila.
 *
 * Lo que vigila esta prueba es que sigan concordando. Los umbrales estaban
 * escritos a mano en tres sitios —el SQL de las tarjetas, un componente del
 * frontend y el filtro— y nada impedía que uno se moviera solo.
 */
describe('la clasificacion de mora operativa', () => {
  it('cada tramo de días cae en la banda fina que le toca', () => {
    const esperado: Array<[number, string]> = [
      [-3, 'minimo'],
      [0, 'minimo'],
      [1, 'leve'],
      [2, 'leve'],
      [3, 'precaucion'],
      [4, 'precaucion'],
      [5, 'moderado'],
      [7, 'moderado'],
      [8, 'critico'],
      [200, 'critico'],
    ];

    for (const [dias, nivel] of esperado) {
      expect(nivelDeMora(dias)).toBe(nivel);
    }
  });

  it('la agrupación gruesa es exactamente la suma de las finas', () => {
    /*
     * Esto es la respuesta a la pregunta del 5 contra el 8, comprobada
     * recorriendo los doscientos primeros días en vez de confiar en la tabla.
     */
    for (let dias = 0; dias <= 200; dias += 1) {
      const nivel = nivelDeMora(dias)!;
      const banda = bandaDeMora(dias);

      if (nivel === 'minimo') expect(banda).toBe('sinMora');
      else if (nivel === 'leve' || nivel === 'precaucion') {
        expect(banda).toBe('riesgoMedio');
      } else expect(banda).toBe('altoRiesgo');

      // Y la función que las relaciona dice lo mismo que la que clasifica.
      expect(bandaDeNivel(nivel)).toBe(banda);
    }
  });

  it('«alto riesgo» empieza en 5 y «critico» en 8, y los dos son ciertos', () => {
    expect(bandaDeMora(4)).toBe('riesgoMedio');
    expect(bandaDeMora(5)).toBe('altoRiesgo');
    expect(nivelDeMora(7)).toBe('moderado');
    expect(nivelDeMora(8)).toBe('critico');
    // Un cliente de 5 días es alto riesgo SIN ser crítico.
    expect(bandaDeMora(5)).toBe('altoRiesgo');
    expect(nivelDeMora(5)).not.toBe('critico');
  });

  it('«no se sabe» no se convierte en «al dia»', () => {
    /*
     * Es la regla del proyecto, y ha costado varios incidentes: un cero en
     * mora se pinta en verde y tapa a un cliente con meses de atraso. Un dato
     * ausente tiene que seguir siendo ausente.
     */
    expect(nivelDeMora(null)).toBeNull();
    expect(nivelDeMora(undefined)).toBeNull();
    expect(nivelDeMora(NaN)).toBeNull();
    expect(bandaDeMora(null)).toBeNull();

    // Y el cero SÍ es «al día»: son dos cosas distintas.
    expect(nivelDeMora(0)).toBe('minimo');
    expect(bandaDeMora(0)).toBe('sinMora');
  });

  it('los rangos para SQL cubren los días sin huecos ni solapes', () => {
    /*
     * El piso de esta comprobación: cada día de 0 a 200 tiene que caer en
     * EXACTAMENTE una banda fina según `rangoDeDias`, y esa banda tiene que
     * ser la que devuelve `nivelDeMora`. Si los rangos y la clasificación se
     * separaran, el filtro del listado traería un conjunto distinto del que
     * cuentan las tarjetas, que es justo el defecto que se vino a arreglar.
     */
    const finas = [
      'minimo',
      'leve',
      'precaucion',
      'moderado',
      'critico',
    ] as const;

    for (let dias = 0; dias <= 200; dias += 1) {
      const encajan = finas.filter((clave) => {
        const r = rangoDeDias(clave)!;
        return dias >= r.desde && (r.hasta === null || dias <= r.hasta);
      });

      expect(encajan).toHaveLength(1);
      expect(encajan[0]).toBe(nivelDeMora(dias));
    }
  });

  it('los rangos gruesos también cubren sin huecos', () => {
    const gruesas = ['sinMora', 'riesgoMedio', 'altoRiesgo'] as const;

    for (let dias = 0; dias <= 200; dias += 1) {
      const encajan = gruesas.filter((clave) => {
        const r = rangoDeDias(clave)!;
        return dias >= r.desde && (r.hasta === null || dias <= r.hasta);
      });

      expect(encajan).toHaveLength(1);
      expect(encajan[0]).toBe(bandaDeMora(dias));
    }
  });

  it('los rangos salen de los umbrales, no de números escritos aparte', () => {
    /*
     * Comprobación cruzada: si alguien moviera `UMBRALES_DE_MORA` y dejara
     * `rangoDeDias` con los números viejos, las dos comprobaciones de arriba
     * seguirían pasando porque están escritas en términos de las funciones.
     * Esto las ancla a la constante.
     */
    expect(rangoDeDias('critico')).toEqual({
      desde: UMBRALES_DE_MORA.critico,
      hasta: null,
    });
    expect(rangoDeDias('altoRiesgo')).toEqual({
      desde: UMBRALES_DE_MORA.moderado,
      hasta: null,
    });
    expect(rangoDeDias('riesgoMedio')).toEqual({
      desde: UMBRALES_DE_MORA.leve,
      hasta: UMBRALES_DE_MORA.moderado - 1,
    });
  });

  it('solo se aceptan las claves conocidas', () => {
    for (const clave of [
      'minimo',
      'leve',
      'precaucion',
      'moderado',
      'critico',
      'sinMora',
      'riesgoMedio',
      'altoRiesgo',
    ]) {
      expect(esClaveDeMora(clave)).toBe(true);
    }

    /*
     * Importa que las de OTRAS escalas se rechacen. `ROJO` es riesgo
     * crediticio del cliente y `ALTO_RIESGO` es el riesgo operativo de una
     * ruta: aceptarlas aquí mezclaría tres escalas distintas en un filtro.
     */
    for (const ajena of [
      'ROJO',
      'VERDE',
      'LISTA_NEGRA',
      'ALTO_RIESGO',
      'AL_DIA',
      'all',
      '',
      null,
      undefined,
      5,
    ]) {
      expect(esClaveDeMora(ajena)).toBe(false);
    }
  });
});
