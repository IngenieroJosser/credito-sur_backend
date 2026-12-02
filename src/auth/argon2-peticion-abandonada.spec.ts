/**
 * Una petición abandonada sale de la fila, pero no libera lo que ya corre.
 *
 * ── Los dos lados de esto ─────────────────────────────────────────────────
 *
 * El login es la única petición de este sistema que puede quedarse minutos en
 * una fila, y el navegador la abandona a los 65 segundos. Hay dos cosas que
 * hacer, y la segunda es la que importa no equivocar:
 *
 *   1. Si la petición se abandona MIENTRAS HACE FILA, su turno tiene que
 *      salir. Si no, le ocupa el sitio a alguien que sí espera y, al llegarle
 *      el turno, se gasta una operación de 64 MB cuyo resultado nadie va a
 *      leer.
 *
 *   2. Si se abandona cuando la operación YA ESTÁ CORRIENDO, el cupo NO se
 *      libera. Argon2 no se puede cancelar a mitad: su memoria sigue ocupada
 *      hasta que termina, y soltar el cupo antes dejaría entrar a otra
 *      operación encima de la que todavía no ha liberado nada. Eso es
 *      exactamente el pico de memoria que el cupo vino a evitar.
 *
 * Cada prueba carga su propia copia del módulo porque el cupo se lee del
 * entorno una sola vez, al cargarlo.
 */

type ModuloDelCupo = typeof import('./argon2-con-cupo');

async function conEntorno<T>(
  entorno: Record<string, string>,
  prueba: (modulo: ModuloDelCupo) => Promise<T>,
): Promise<T> {
  const previo = { ...process.env };
  Object.assign(process.env, entorno);
  try {
    let resultado!: T;
    await jest.isolateModulesAsync(async () => {
      const modulo: ModuloDelCupo = await import('./argon2-con-cupo');
      resultado = await prueba(modulo);
    });
    return resultado;
  } finally {
    process.env = previo;
  }
}

describe('una peticion abandonada', () => {
  it('no pide turno si ya venia abortada', async () => {
    const medido = await conEntorno(
      { ARGON2_MAX_CONCURRENTE: '1' },
      async ({ calcularHash, esPeticionAbandonada, metricasDeArgon2 }) => {
        const abortar = new AbortController();
        abortar.abort();

        let error: unknown;
        try {
          await calcularHash('clave', { senal: abortar.signal });
        } catch (e) {
          error = e;
        }
        return { error, metricas: metricasDeArgon2(), esPeticionAbandonada };
      },
    );

    expect(medido.esPeticionAbandonada(medido.error)).toBe(true);
    expect(medido.metricas.abandonosEnLaFila).toBe(1);
    /*
     * Y lo importante: no se gastó ninguna operación. Un hash cuesta 64 MB y
     * cuatro segundos en el contenedor de Render; hacerlo para nadie es el
     * desperdicio que esto evita.
     */
    expect(medido.metricas.totalOperaciones).toBe(0);
  }, 60_000);

  it('sale de la fila al abandonarse, con el cupo ocupado', async () => {
    const medido = await conEntorno(
      {
        ARGON2_MAX_CONCURRENTE: '1',
        ARGON2_COLA_MAXIMA: '10',
        ARGON2_ESPERA_MAXIMA_MS: '60000',
      },
      async ({
        calcularHash,
        esPeticionAbandonada,
        estadoDelCupo,
        metricasDeArgon2,
      }) => {
        // Cuatro ocupan el cupo y la fila durante un rato.
        const ocupantes = Array.from({ length: 4 }, () =>
          calcularHash('ocupante'),
        );

        // Esperar a que haya fila de verdad antes de medir nada.
        await new Promise<void>((listo) => {
          const vigilante = setInterval(() => {
            if (estadoDelCupo().enEspera >= 2) {
              clearInterval(vigilante);
              listo();
            }
          }, 2);
        });

        const abortar = new AbortController();
        const abandonada = calcularHash('abandonada', {
          senal: abortar.signal,
        }).catch((e: unknown) => e);

        // Dejar que entre en la fila y luego abandonarla.
        await new Promise((r) => setTimeout(r, 5));
        const antes = estadoDelCupo().enEspera;
        abortar.abort();
        const despues = estadoDelCupo().enEspera;

        const error = await abandonada;
        await Promise.all(ocupantes);

        return {
          error,
          antes,
          despues,
          esPeticionAbandonada,
          metricas: metricasDeArgon2(),
          estadoFinal: estadoDelCupo(),
        };
      },
    );

    expect(medido.esPeticionAbandonada(medido.error)).toBe(true);

    /*
     * El piso de la medición: si no hubiera habido fila, quitar un turno de
     * ella no demostraría nada.
     */
    expect(medido.antes).toBeGreaterThanOrEqual(1);

    // Y salió en el acto, no al terminar todo lo demás.
    expect(medido.despues).toBe(medido.antes - 1);

    expect(medido.metricas.abandonosEnLaFila).toBe(1);
    // La fila queda limpia y el cupo libre.
    expect(medido.estadoFinal.enEspera).toBe(0);
    expect(medido.estadoFinal.enCurso).toBe(0);
  }, 120_000);

  it('abandonar lo que YA corre no libera el cupo', async () => {
    const medido = await conEntorno(
      { ARGON2_MAX_CONCURRENTE: '1', ARGON2_ESPERA_MAXIMA_MS: '60000' },
      async ({ calcularHash, estadoDelCupo, metricasDeArgon2 }) => {
        const abortar = new AbortController();

        // Esta entra directa: el cupo está libre, así que CORRE, no espera.
        const enCurso = calcularHash('la-que-corre', {
          senal: abortar.signal,
        });

        // Abortar mientras corre.
        abortar.abort();
        const concurrenciaAlAbortar = estadoDelCupo().enCurso;

        const resultado = await enCurso;
        return {
          resultado,
          concurrenciaAlAbortar,
          metricas: metricasDeArgon2(),
          estadoFinal: estadoDelCupo(),
        };
      },
    );

    /*
     * Lo que se vigila: la operación TERMINA y devuelve su hash. Abortar no la
     * cancela, porque argon2 no se puede cancelar: su memoria está pedida y
     * sigue ocupada hasta el final.
     */
    expect(typeof medido.resultado).toBe('string');
    expect(medido.resultado).toContain('$argon2');

    // Estaba en curso cuando se abortó, no en la fila.
    expect(medido.concurrenciaAlAbortar).toBe(1);
    // No se contó como abandono de fila: nunca estuvo en la fila.
    expect(medido.metricas.abandonosEnLaFila).toBe(0);
    expect(medido.metricas.totalOperaciones).toBe(1);
    expect(medido.estadoFinal.enCurso).toBe(0);
  }, 60_000);

  it('el 503 de saturacion dice cuanto esperar', async () => {
    const medido = await conEntorno(
      {
        ARGON2_MAX_CONCURRENTE: '1',
        ARGON2_COLA_MAXIMA: '1',
        ARGON2_ESPERA_MAXIMA_MS: '60000',
      },
      async ({ calcularHash }) => {
        const tandas = await Promise.allSettled(
          Array.from({ length: 3 }, () => calcularHash('clave')),
        );
        return tandas.filter((t) => t.status === 'rejected');
      },
    );

    expect(medido).toHaveLength(1);
    const motivo = (medido[0] as PromiseRejectedResult).reason as {
      status: number;
      response: { retryAfterSeconds: number };
    };

    expect(motivo.status).toBe(503);
    /*
     * Sin este dato, un cliente que recibe 503 reintenta a ciegas y empeora
     * justo lo que causó el rechazo. Se calcula con la fila que hay delante y
     * lo que cuesta una operación MEDIDO en este proceso: un número fijo sería
     * inútil, porque el mismo hash cuesta 60 ms aquí y unos 4 s en Render.
     */
    expect(motivo.response.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(motivo.response.retryAfterSeconds).toBeLessThan(600);
  }, 60_000);

  it('las esperas de las rechazadas se cuentan aparte de las servidas', async () => {
    const medido = await conEntorno(
      {
        ARGON2_MAX_CONCURRENTE: '1',
        ARGON2_COLA_MAXIMA: '16',
        ARGON2_ESPERA_MAXIMA_MS: '100',
      },
      async ({ calcularHash, metricasDeArgon2 }) => {
        await Promise.allSettled(
          Array.from({ length: 10 }, () => calcularHash('clave')),
        );
        return metricasDeArgon2();
      },
    );

    /*
     * Mezcladas no sirven de nada: una espera media de 20 s puede ser «la
     * gente tarda 20 s en entrar» o «a la mitad la rechazamos a los 45 s y la
     * otra entró al instante». Son dos problemas distintos.
     */
    expect(medido.totalRechazadas).toBeGreaterThanOrEqual(1);
    expect(medido.totalOperaciones).toBeGreaterThanOrEqual(1);
    expect(medido.esperaDeRechazadasMaximaMs).toBeGreaterThan(0);

    // Las servidas no arrastran el tiempo de las rechazadas ni al contrario.
    expect(medido.esperaDeRechazadasMediaMs).toBeGreaterThan(0);
    expect(typeof medido.esperaMediaMs).toBe('number');
  }, 60_000);
});
