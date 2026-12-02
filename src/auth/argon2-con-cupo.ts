import { Logger, ServiceUnavailableException } from '@nestjs/common';
import * as argon2 from 'argon2';

/**
 * Argon2 con un cupo de operaciones simultáneas.
 *
 * ── La causa del incidente de memoria, medida ──────────────────────────────
 *
 * Render terminaba el contenedor por superar los 512 MB. El patrón registrado
 * era siempre el mismo: el RSS subía unos 250 MB mientras el heap de V8 apenas
 * se movía (90 → 96 MB), y la memoria anónima pasaba de 151 a 422 MB. Eso
 * descarta el heap de JavaScript y apunta a asignaciones nativas.
 *
 * Argon2 es memoria-dura **por diseño**: el hash de este sistema es
 * `m=65536,t=3,p=4`, o sea **64 MiB de memoria nativa por operación**. Medido
 * en una sonda con esos parámetros exactos:
 *
 *     simultáneas   pico ANTES   pico DESPUÉS
 *     ─────────────────────────────────────────
 *      1             +64 MB        +64 MB
 *      2            +128 MB        +64 MB
 *      4            +256 MB        +64 MB
 *      8            +256 MB        +64 MB
 *     16            +257 MB        +64 MB
 *
 * El techo de 256 MB es el threadpool de libuv, que tiene cuatro hilos por
 * omisión. Esos 256 MB coinciden con el salto observado en producción
 * (+259 MB de RSS, +271 MB de anónima), y el incidente aparece «cuando el
 * usuario inicia sesión», que es justo cuando se verifica un hash.
 *
 * ── Y medido otra vez en un contenedor igual al de Render ──────────────────
 *
 * 512 MiB, 0,1 vCPU, sin swap, pool de PostgreSQL en 3. Pico del cgroup
 * (`memory.peak`) tras N inicios de sesión simultáneos, y la latencia que
 * vio quien los hizo:
 *
 *     simultáneos   pico cupo=4   pico cupo=1   p50 cupo=4   p50 cupo=1
 *     ──────────────────────────────────────────────────────────────────
 *      1              353 MB        274 MB         4,7 s        4,2 s
 *      2              374 MB        275 MB        11,3 s        9,0 s
 *      4             *503 MB*       275 MB        21,9 s       15,2 s
 *      8              504 MB        275 MB        33,3 s       21,6 s
 *     16              505 MB        275 MB        48,1 s       33,0 s
 *
 * `cupo=4` no es un invento para la comparación: reproduce exactamente el
 * comportamiento de antes, porque el threadpool de libuv tiene cuatro hilos
 * y ese era el techo real.
 *
 * Cuatro inicios de sesión a la vez dejaban el contenedor a **nueve megas**
 * del límite de 512. Con el cupo el pico se queda plano en 275 pase lo que
 * pase: 230 MB de margen en vez de 9.
 *
 * Y la fila no cuesta tiempo: **lo ahorra**. A 0,1 vCPU no hay CPU que
 * repartir, así que cuatro hashes en paralelo solo se estorban. Con el cupo
 * la mediana baja en todos los escalones.
 *
 * ── Por qué un cupo y no parámetros más baratos ────────────────────────────
 *
 * Bajar `m` o `t` abarataría el hash para un atacante igual que para el
 * servidor: es reducir la seguridad criptográfica, y eso no se toca sin una
 * evaluación aparte. El cupo no cambia ni un bit del hash; solo impide que
 * cuatro corran a la vez.
 *
 * Tampoco serviría tocar `p`: los hashes ya guardados llevan sus propios
 * parámetros dentro, así que `verify` los usa pase lo que pase.
 *
 * ── El coste, y por qué la fila tiene tope ─────────────────────────────────
 *
 * Los inicios de sesión simultáneos se ponen en fila. En Render, con 0,1 vCPU,
 * eso casi no cuesta: cuatro hashes en paralelo sobre una décima de núcleo no
 * terminan antes que cuatro en fila, solo ocupan cuatro veces más memoria al
 * mismo tiempo.
 *
 * Pero una fila SIN tope es otra forma del mismo problema: bajo un intento de
 * fuerza bruta se acumularían miles de peticiones esperando, cada una con su
 * petición HTTP viva, y el proceso se caería por otro sitio. Por eso hay tope
 * de fila y tope de espera: al pasarlos, la petición se rechaza rápido y con
 * un error claro, en vez de quedarse colgada.
 *
 * El rechazo NO distingue entre usuario que existe y usuario que no: eso
 * delataría cuentas. Es la misma respuesta para todos.
 *
 * ── Lo que este archivo NO hace ────────────────────────────────────────────
 *
 * No toca el límite de intentos ni la defensa contra enumeración por tiempo:
 * eso sigue en `auth.service`, y el cupo se aplica igual al hash señuelo que
 * al real, así que el coste sigue siendo el mismo exista o no la cuenta.
 *
 * Tampoco retiene conexiones de PostgreSQL mientras espera: se comprobó que
 * los dos `calcularHash` de `users.service` corren ANTES de abrir la
 * transacción, y el del login después de cerrar su consulta. Lo vigila
 * `argon2-no-retiene-conexiones.spec.ts`.
 */

const Log = new Logger('Argon2');

/**
 * Leer un entero de una variable de entorno, con rango.
 *
 * Avisa cuando el valor no sirve, en vez de caer al de omisión en silencio:
 * un `ARGON2_MAX_CONCURRENTE=cuatro` mal escrito dejaría el cupo en 1 sin que
 * nadie supiera por qué el sistema va despacio.
 */
function enteroDeEntorno(
  nombre: string,
  porOmision: number,
  minimo: number,
  maximo: number,
): number {
  const crudo = process.env[nombre];
  if (crudo === undefined || crudo.trim() === '') return porOmision;

  const valor = Number(crudo);
  if (!Number.isInteger(valor)) {
    Log.warn(`${nombre}="${crudo}" no es un entero; se usa ${porOmision}.`);
    return porOmision;
  }
  if (valor < minimo || valor > maximo) {
    const acotado = Math.min(maximo, Math.max(minimo, valor));
    Log.warn(
      `${nombre}=${valor} fuera del rango [${minimo}, ${maximo}]; se usa ${acotado}.`,
    );
    return acotado;
  }
  return valor;
}

/**
 * Cuántas operaciones Argon2 pueden correr a la vez.
 *
 * El máximo es 4 a propósito: por encima no se gana nada —el threadpool de
 * libuv tiene cuatro hilos— y cada unidad cuesta 64 MB de pico, que es
 * justamente lo que se vino a evitar.
 *
 * Y el 1 por omisión no es prudencia: subirlo empeora las dos cosas a la vez.
 * Medido en el contenedor de 0,1 vCPU, con cuatro simultáneas cada operación
 * pasa de 4,2 s a entre 15 y 22 s —se estorban, porque no hay más CPU que
 * repartir— y el pico sube de 275 a 503 MB. Más memoria Y más lento. En fila
 * gana siempre.
 */
const CUPO = enteroDeEntorno('ARGON2_MAX_CONCURRENTE', 1, 1, 4);

/**
 * Cuántas pueden esperar turno antes de empezar a rechazar.
 *
 * El 10 sale de que los tres números tienen que estar de acuerdo:
 *
 *   - el hash cuesta 4,2 s medidos en el contenedor de 0,1 vCPU;
 *   - la espera máxima es de 45 s, o sea unas diez operaciones;
 *   - el guardia de `rate-limit` ya corta en 10 peticiones de autenticación
 *     por minuto y por IP.
 *
 * Con la cola en 16 —que es lo que se puso antes de medir— los seis últimos
 * esperaban su turno solo para que el plazo les venciera encima. Se vio en la
 * medición: a 16 simultáneos salían `rechazosPorEspera`, con esperas de hasta
 * 43 s. Hacer esperar cuarenta segundos a alguien para después rechazarlo es
 * lo peor de las dos opciones; mejor decírselo en el momento.
 *
 * Para la oficina sobra, porque la oficina entera sale por una sola IP y el
 * guardia la corta antes. Este tope solo entra en juego en un ataque desde
 * muchas IP, que es justamente el caso en que no se quiere una fila infinita.
 */
const COLA_MAXIMA = enteroDeEntorno('ARGON2_COLA_MAXIMA', 10, 1, 1000);

/**
 * Cuánto puede esperar una operación antes de rendirse.
 *
 * ── De dónde sale el 45 ───────────────────────────────────────────────────
 *
 * Medido: un hash cuesta **250 ms de CPU** (muro de 62 ms repartido en los
 * cuatro hilos de `p=4`). El tiempo de CPU no depende de cuántos núcleos
 * haya, así que dividirlo por el cupo del contenedor da lo que tarda allí:
 *
 *     0,10 vCPU (Render) → 2,50 s por hash
 *     0,25 vCPU          → 1,00 s
 *     0,50 vCPU          → 0,50 s
 *
 * Y medido DENTRO del contenedor de 0,1 vCPU, no calculado: **4,2 s** por
 * operación (`ejecucionMediaMs` con el cupo en 1). O sea que el cálculo de
 * arriba iba en el orden correcto pero era optimista por casi el doble: a la
 * CPU del contenedor hay que sumarle lo que cuesta el propio reparto.
 *
 * Con el cupo en 1, el enésimo de la fila espera N × 4,2 s. El primer valor
 * que se puso aquí fue 10 s, y con el dato delante resulta que habría
 * rechazado al tercero de la cola mientras el navegador estaba dispuesto a
 * esperar 65 s (el `timeout` del login en `app/login/page.tsx`). Rechazar a
 * alguien que iba a esperar de todas formas es gratis para el servidor y
 * caro para quien quería entrar.
 *
 * 45 s es lo que cabe por debajo de esos 65 s del cliente dejando margen
 * para la red y el arranque en frío. Quien recibe el 503 es siempre alguien
 * a quien de verdad no se iba a poder atender.
 */
const ESPERA_MAXIMA_MS = enteroDeEntorno(
  'ARGON2_ESPERA_MAXIMA_MS',
  45_000,
  100,
  120_000,
);

Log.log(
  `[Cupo] concurrencia=${CUPO} colaMaxima=${COLA_MAXIMA} esperaMaxima=${ESPERA_MAXIMA_MS}ms`,
);

type Turno = {
  continuar: () => void;
  /** Salir de la fila sin despertar a nadie más. */
  rendirse: (motivo: Error) => void;
};

let enCurso = 0;
const enEspera: Turno[] = [];

/**
 * Las métricas, sin un solo dato sensible.
 *
 * No hay contraseñas, ni hashes, ni identificadores de usuario: solo
 * recuentos y tiempos. Lo justo para saber si el cupo está estorbando, no
 * quién inició sesión.
 */
const metricas = {
  totalOperaciones: 0,
  rechazosPorColaLlena: 0,
  rechazosPorEspera: 0,
  /** Peticiones que el cliente abandonó mientras hacían fila. */
  abandonosEnLaFila: 0,
  maxConcurrenciaVista: 0,
  maxEnEsperaVisto: 0,
  /*
   * Las esperas de las SERVIDAS y las de las RECHAZADAS van aparte.
   *
   * Mezcladas no sirven de nada: una espera media de 20 s puede ser «la gente
   * tarda 20 s en entrar» o «a la mitad la rechazamos a los 45 s y la otra
   * mitad entró al instante». Son dos problemas distintos y se arreglan de
   * forma distinta.
   */
  esperaTotalMs: 0,
  esperaMaximaMs: 0,
  esperaDeRechazadasTotalMs: 0,
  esperaDeRechazadasMaximaMs: 0,
  ejecucionTotalMs: 0,
  ejecucionMaximaMs: 0,
};

/**
 * Cuánto conviene esperar antes de reintentar, en segundos.
 *
 * La fila que hay delante por lo que ha costado de media una operación. No es
 * un número fijo a propósito: en el contenedor de Render un hash cuesta unos
 * 4 s medidos y en una máquina de desarrollo unos 60 ms, así que un valor
 * escrito a mano sería inútil en uno de los dos sitios.
 *
 * Sin ninguna operación medida todavía —el primer rechazo tras arrancar— se
 * usa un segundo por puesto: conservador en una máquina rápida, optimista en
 * Render, y se corrige en cuanto hay una medición real.
 */
function segundosParaReintentar(): number {
  const mediaMs =
    metricas.totalOperaciones > 0
      ? metricas.ejecucionTotalMs / metricas.totalOperaciones
      : 1_000;
  const delante = enEspera.length + enCurso;
  return Math.max(1, Math.ceil((delante * mediaMs) / 1000));
}

/**
 * El 503 de saturación, con `retryAfterSeconds`.
 *
 * El dato va en el cuerpo y la cabecera `Retry-After` la pone el filtro de
 * errores: sin él, un cliente que recibe 503 reintenta a ciegas y empeora
 * justo lo que causó el rechazo.
 */
const saturado = () =>
  new ServiceUnavailableException({
    statusCode: 503,
    error: 'Service Unavailable',
    message:
      'El servidor está procesando otros inicios de sesión. Vuelve a intentarlo en unos segundos.',
    retryAfterSeconds: segundosParaReintentar(),
  });

/**
 * El error de una petición que el cliente ya no espera.
 *
 * No es un fallo del servidor ni una credencial mala: no hay nadie al otro
 * lado. Se distingue para que no se cuente como ninguna de las dos cosas.
 */
export class PeticionAbandonada extends Error {
  constructor() {
    super('La petición se canceló antes de poder procesarla.');
    this.name = 'PeticionAbandonada';
  }
}

/**
 * Opciones de una operación con cupo.
 *
 * `senal` cubre el caso de una petición HTTP que el cliente abandona —cierra
 * la pestaña, pierde la red, se cansa de esperar— mientras hace fila. Sin
 * esto su turno seguía en la cola ocupándole el sitio a alguien que sí
 * espera, y al llegarle el turno se gastaba una operación de 64 MB cuyo
 * resultado nadie iba a leer.
 *
 * ── Lo que NO hace, y es deliberado ──────────────────────────────────────
 *
 * Si el aborto llega cuando la operación ya está CORRIENDO, el cupo no se
 * libera. Argon2 no se puede cancelar a mitad: su memoria sigue ocupada hasta
 * que termina, y soltar el cupo antes dejaría entrar a otra operación encima
 * de la que todavía no ha liberado nada. Eso es exactamente el pico de
 * memoria que el cupo vino a evitar.
 */
export type OpcionesDeCupo = {
  /** Se aborta cuando el cliente ya no espera la respuesta. */
  senal?: AbortSignal;
};

async function conCupo<T>(
  operacion: () => Promise<T>,
  opciones?: OpcionesDeCupo,
): Promise<T> {
  const t0 = Date.now();
  const senal = opciones?.senal;

  // Abandonada antes incluso de pedir turno: no se gasta nada.
  if (senal?.aborted) {
    metricas.abandonosEnLaFila += 1;
    throw new PeticionAbandonada();
  }

  if (enCurso >= CUPO) {
    if (enEspera.length >= COLA_MAXIMA) {
      metricas.rechazosPorColaLlena += 1;
      throw saturado();
    }

    await new Promise<void>((resolve, reject) => {
      const salirDeLaFila = () => {
        /*
         * Sin esto, su turno llegaría más tarde y despertaría a un `resolve`
         * que ya nadie escucha: el cupo se quedaría ocupado por una operación
         * que nunca va a correr.
         */
        const i = enEspera.indexOf(turno);
        if (i >= 0) enEspera.splice(i, 1);
      };

      const turno: Turno = {
        continuar: () => {
          clearTimeout(reloj);
          senal?.removeEventListener('abort', alAbortar);
          resolve();
        },
        rendirse: (motivo: Error) => {
          clearTimeout(reloj);
          senal?.removeEventListener('abort', alAbortar);
          salirDeLaFila();
          reject(motivo);
        },
      };

      const alAbortar = () => {
        metricas.abandonosEnLaFila += 1;
        turno.rendirse(new PeticionAbandonada());
      };

      const reloj = setTimeout(() => {
        const esperado = Date.now() - t0;
        metricas.rechazosPorEspera += 1;
        metricas.esperaDeRechazadasTotalMs += esperado;
        if (esperado > metricas.esperaDeRechazadasMaximaMs) {
          metricas.esperaDeRechazadasMaximaMs = esperado;
        }
        turno.rendirse(saturado());
      }, ESPERA_MAXIMA_MS);

      senal?.addEventListener('abort', alAbortar, { once: true });

      enEspera.push(turno);
      if (enEspera.length > metricas.maxEnEsperaVisto) {
        metricas.maxEnEsperaVisto = enEspera.length;
      }
    });
  }

  const espera = Date.now() - t0;
  metricas.esperaTotalMs += espera;
  if (espera > metricas.esperaMaximaMs) metricas.esperaMaximaMs = espera;

  enCurso += 1;
  if (enCurso > metricas.maxConcurrenciaVista) {
    metricas.maxConcurrenciaVista = enCurso;
  }

  const t1 = Date.now();
  try {
    return await operacion();
  } finally {
    const duracion = Date.now() - t1;
    metricas.totalOperaciones += 1;
    metricas.ejecucionTotalMs += duracion;
    if (duracion > metricas.ejecucionMaximaMs) {
      metricas.ejecucionMaximaMs = duracion;
    }

    enCurso -= 1;
    /*
     * El siguiente se despierta SIEMPRE, también cuando la operación falló.
     * Sin esto, una contraseña que lanza dejaría la fila colgada y nadie más
     * podría entrar al sistema: un bloqueo total de la autenticación, peor
     * que el consumo de memoria que esto evita.
     */
    enEspera.shift()?.continuar();
  }
}

/** Verificar una contraseña contra su hash, respetando el cupo. */
export const verificarHash = (
  hash: string,
  texto: string,
  opciones?: OpcionesDeCupo,
): Promise<boolean> => conCupo(() => argon2.verify(hash, texto), opciones);

/** Calcular el hash de una contraseña, respetando el cupo. */
export const calcularHash = (
  texto: string,
  opciones?: OpcionesDeCupo,
): Promise<string> => conCupo(() => argon2.hash(texto), opciones);

/** Si un error es una petición que el cliente abandonó. */
export const esPeticionAbandonada = (error: unknown): boolean =>
  error instanceof PeticionAbandonada;

/**
 * El estado de la fila, para las pruebas y para `/health`.
 *
 * `esperaMaximaConfiguradaMs` es el TOPE, no una medición.
 *
 * Se llamaba `esperaMaximaMs`, igual que la espera observada más larga de las
 * métricas, y como `metricasDeArgon2` extiende este objeto antes de añadir las
 * suyas, la medición TAPABA al tope. En `/health` de un proceso recién
 * arrancado se leía `esperaMaximaMs: 0`, que parece «no se permite esperar»
 * cuando el tope real son 45 segundos. Es la clase de dato que engaña justo
 * cuando se está mirando por un incidente.
 */
export const estadoDelCupo = () => ({
  cupo: CUPO,
  colaMaxima: COLA_MAXIMA,
  esperaMaximaConfiguradaMs: ESPERA_MAXIMA_MS,
  enCurso,
  enEspera: enEspera.length,
});

/** Las métricas acumuladas, con los promedios ya calculados. */
export const metricasDeArgon2 = () => {
  const n = metricas.totalOperaciones || 1;
  return {
    ...estadoDelCupo(),
    totalOperaciones: metricas.totalOperaciones,
    rechazosPorColaLlena: metricas.rechazosPorColaLlena,
    rechazosPorEspera: metricas.rechazosPorEspera,
    abandonosEnLaFila: metricas.abandonosEnLaFila,
    /*
     * Rechazadas y servidas se cuentan y se cronometran APARTE.
     *
     * Una espera media de 20 s mezclando las dos no dice nada: puede ser «la
     * gente tarda 20 s en entrar» o «a la mitad la rechazamos a los 45 s y la
     * otra entró al instante». Son dos problemas y se arreglan distinto.
     */
    totalRechazadas: metricas.rechazosPorColaLlena + metricas.rechazosPorEspera,
    esperaDeRechazadasMediaMs:
      metricas.rechazosPorEspera > 0
        ? Math.round(
            metricas.esperaDeRechazadasTotalMs / metricas.rechazosPorEspera,
          )
        : 0,
    esperaDeRechazadasMaximaMs: metricas.esperaDeRechazadasMaximaMs,
    maxConcurrenciaVista: metricas.maxConcurrenciaVista,
    maxEnEsperaVisto: metricas.maxEnEsperaVisto,
    esperaMediaMs: Math.round(metricas.esperaTotalMs / n),
    /** La espera más larga OBSERVADA, no el tope. */
    esperaMasLargaVistaMs: metricas.esperaMaximaMs,
    ejecucionMediaMs: Math.round(metricas.ejecucionTotalMs / n),
    ejecucionMaximaMs: metricas.ejecucionMaximaMs,
  };
};

/** Solo para las pruebas: volver a empezar la cuenta. */
export const reiniciarMetricasDeArgon2 = () => {
  metricas.totalOperaciones = 0;
  metricas.rechazosPorColaLlena = 0;
  metricas.rechazosPorEspera = 0;
  metricas.abandonosEnLaFila = 0;
  metricas.esperaDeRechazadasTotalMs = 0;
  metricas.esperaDeRechazadasMaximaMs = 0;
  metricas.maxConcurrenciaVista = 0;
  metricas.maxEnEsperaVisto = 0;
  metricas.esperaTotalMs = 0;
  metricas.esperaMaximaMs = 0;
  metricas.ejecucionTotalMs = 0;
  metricas.ejecucionMaximaMs = 0;
};
