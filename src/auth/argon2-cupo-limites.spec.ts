/**
 * Los topes del cupo de argon2: fila llena, espera máxima y configuración.
 *
 * ── Por qué va en un archivo aparte ───────────────────────────────────────
 *
 * `CUPO`, `COLA_MAXIMA` y `ESPERA_MAXIMA_MS` se leen del entorno UNA VEZ, al
 * cargar el módulo. Eso es lo correcto en producción —un único limitador
 * compartido por todo el proceso— pero obliga a que cada prueba de límites
 * cargue su propia copia del módulo con su propio entorno. Por eso aquí se usa
 * `jest.isolateModulesAsync` y no un `import` normal.
 *
 * ── Qué vigila ────────────────────────────────────────────────────────────
 *
 * Que una fila sin tope no vuelva por la puerta de atrás. El cupo evita que
 * cuatro hashes de 64 MB corran a la vez, pero si la fila creciera sin
 * límite, un intento de fuerza bruta acumularía miles de peticiones
 * esperando —cada una con su petición HTTP viva— y el proceso se caería por
 * otro sitio con el mismo resultado: 512 MB superados.
 *
 * Y que el rechazo no delate cuentas: el mensaje y el código son los mismos
 * exista o no el usuario.
 */

type Modulo = typeof import('./argon2-con-cupo');

/** Cargar una copia nueva del limitador con el entorno dado. */
async function conEntornoDeLimites<T>(
  entorno: Record<string, string>,
  prueba: (modulo: Modulo) => Promise<T>,
): Promise<T> {
  const previo = { ...process.env };
  Object.assign(process.env, entorno);
  try {
    let resultado!: T;
    await jest.isolateModulesAsync(async () => {
      const modulo: Modulo = await import('./argon2-con-cupo');
      resultado = await prueba(modulo);
    });
    return resultado;
  } finally {
    process.env = previo;
  }
}

describe('los topes del cupo de argon2', () => {
  it('lee la configuración del entorno', async () => {
    const estado = await conEntornoDeLimites(
      {
        ARGON2_MAX_CONCURRENTE: '2',
        ARGON2_COLA_MAXIMA: '7',
        ARGON2_ESPERA_MAXIMA_MS: '2500',
      },
      async ({ estadoDelCupo }) => estadoDelCupo(),
    );

    expect(estado.cupo).toBe(2);
    expect(estado.colaMaxima).toBe(7);
    expect(estado.esperaMaximaConfiguradaMs).toBe(2500);
  });

  it('por omisión la concurrencia es 1', async () => {
    const estado = await conEntornoDeLimites({}, async ({ estadoDelCupo }) => {
      delete process.env.ARGON2_MAX_CONCURRENTE;
      return estadoDelCupo();
    });

    /*
     * Esto importa más de lo que parece: 1 es lo que mantiene el pico en
     * +64 MB. Con 2 ya son +128 MB, que sobre la línea base de Render deja
     * el máximo en unos 378 MB de 512.
     */
    expect(estado.cupo).toBe(1);
  });

  it('un valor que no es entero no deja el cupo en algo raro', async () => {
    const estado = await conEntornoDeLimites(
      { ARGON2_MAX_CONCURRENTE: 'cuatro' },
      async ({ estadoDelCupo }) => estadoDelCupo(),
    );

    // Cae al de omisión, avisando por el log, en vez de a NaN.
    expect(estado.cupo).toBe(1);
  });

  it('un valor fuera de rango se acota en vez de aplicarse', async () => {
    /*
     * 64 simultáneas serían 4 GB de pico si libuv lo permitiera. El tope de 4
     * no es cosmético: por encima de 4 no se gana nada —el threadpool tiene
     * cuatro hilos— y cada unidad cuesta 64 MB.
     */
    const arriba = await conEntornoDeLimites(
      { ARGON2_MAX_CONCURRENTE: '64' },
      async ({ estadoDelCupo }) => estadoDelCupo(),
    );
    expect(arriba.cupo).toBe(4);

    const abajo = await conEntornoDeLimites(
      { ARGON2_MAX_CONCURRENTE: '0' },
      async ({ estadoDelCupo }) => estadoDelCupo(),
    );
    expect(abajo.cupo).toBe(1);
  });

  it('rechaza cuando la fila está llena, en vez de dejarla crecer', async () => {
    const resultado = await conEntornoDeLimites(
      {
        ARGON2_MAX_CONCURRENTE: '1',
        ARGON2_COLA_MAXIMA: '1',
        ARGON2_ESPERA_MAXIMA_MS: '60000',
      },
      async ({ calcularHash, metricasDeArgon2 }) => {
        /*
         * Una en curso + una esperando = la fila llena. La tercera no tiene
         * sitio y se rechaza de inmediato.
         */
        const tandas = await Promise.allSettled(
          Array.from({ length: 3 }, () => calcularHash('clave-de-prueba')),
        );
        return { tandas, metricas: metricasDeArgon2() };
      },
    );

    const rechazadas = resultado.tandas.filter((t) => t.status === 'rejected');
    const cumplidas = resultado.tandas.filter((t) => t.status === 'fulfilled');

    expect(cumplidas).toHaveLength(2);
    expect(rechazadas).toHaveLength(1);
    expect(resultado.metricas.rechazosPorColaLlena).toBe(1);

    // 503, no 401: es el servidor el que no puede, no la contraseña.
    const motivo = rechazadas[0].reason;
    expect(motivo).toHaveProperty('status', 503);
  }, 60_000);

  it('rechaza al pasar la espera máxima, y se saca de la fila', async () => {
    const medido = await conEntornoDeLimites(
      {
        ARGON2_MAX_CONCURRENTE: '1',
        ARGON2_COLA_MAXIMA: '16',
        // Un hash real de 64 MiB tarda bastante más que esto.
        ARGON2_ESPERA_MAXIMA_MS: '100',
      },
      async ({ calcularHash, estadoDelCupo, metricasDeArgon2 }) => {
        /*
         * Diez de golpe, no dos. Un hash cuesta unos 60 ms en esta máquina, y
         * el tope de espera que admite el limitador no baja de 100 ms: con
         * solo dos, la primera terminaba ANTES de que venciera el plazo de la
         * segunda, que entonces era atendida en vez de rechazada. La prueba
         * pasaba o fallaba según lo cargada que estuviera la máquina.
         *
         * Con diez en fila el trabajo dura ~600 ms, así que a los 100 ms hay
         * siempre algo corriendo y los plazos vencen de verdad.
         */
        const tandas = Array.from({ length: 10 }, () =>
          calcularHash('clave-de-prueba').catch((error: unknown) => error),
        );

        // Esperar a que se registre el primer rechazo por plazo vencido.
        await new Promise<void>((listo) => {
          const vigilante = setInterval(() => {
            if (metricasDeArgon2().rechazosPorEspera > 0) {
              clearInterval(vigilante);
              listo();
            }
          }, 5);
        });

        /*
         * Hay que mirar la fila AQUÍ, en el instante del rechazo y con una
         * operación todavía en curso. Si se mirara al final, el
         * `enEspera.shift()` del `finally` ya habría sacado los turnos
         * muertos y la comprobación pasaría igual con el defecto puesto: eso
         * fue exactamente lo que pasó al comprobar esta prueba al revés.
         */
        const enElInstante = estadoDelCupo();

        const resultados = await Promise.all(tandas);
        return { resultados, enElInstante, metricas: metricasDeArgon2() };
      },
    );

    const rechazos = medido.resultados.filter(
      (r) => typeof r === 'object' && r !== null && 'status' in r,
    );
    expect(rechazos.length).toBeGreaterThanOrEqual(1);
    expect(rechazos[0]).toHaveProperty('status', 503);
    expect(medido.metricas.rechazosPorEspera).toBeGreaterThanOrEqual(1);

    /*
     * El piso de la medición: si en ese instante no hubiera nada corriendo,
     * no habría fila que mirar y la comprobación de abajo pasaría sin ver
     * nada.
     */
    expect(medido.enElInstante.enCurso).toBe(1);

    /*
     * Lo que de verdad se vigila: que al rendirse se salga de la fila. Si
     * siguieran dentro, cada final de operación gastaría su turno despertando
     * a un `resolve` que ya nadie escucha, y el siguiente que esperase de
     * verdad se quedaría parado. El margen de 2 es por si algún plazo aún no
     * ha vencido en ese milisegundo; con el defecto puesto se ven ocho.
     */
    expect(medido.enElInstante.enEspera).toBeLessThanOrEqual(2);
  }, 60_000);

  it('las métricas no llevan ni contraseñas ni hashes', async () => {
    const metricas = await conEntornoDeLimites(
      {},
      async ({ calcularHash, metricasDeArgon2 }) => {
        await calcularHash('una-contrasena-muy-reconocible-12345');
        return metricasDeArgon2();
      },
    );

    const serializado = JSON.stringify(metricas);
    expect(serializado).not.toContain('una-contrasena');
    expect(serializado).not.toContain('$argon2');

    /*
     * Y todo valor expuesto es un número. Si alguien añadiera un campo con
     * el último usuario o el último hash, esto cae.
     */
    for (const valor of Object.values(metricas)) {
      expect(typeof valor).toBe('number');
    }

    expect(metricas.totalOperaciones).toBeGreaterThanOrEqual(1);
  }, 60_000);
});
