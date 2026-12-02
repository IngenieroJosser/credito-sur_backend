/**
 * Una señal que se aborta cuando el cliente deja de esperar la respuesta.
 *
 * ── Para qué ──────────────────────────────────────────────────────────────
 *
 * Las operaciones de contraseña pasan por el cupo de argon2, que puede
 * hacerlas esperar en una fila. Si el cliente se va mientras esperan —cierra
 * la pestaña, pierde la red, se le agota su propio tiempo— su turno seguía en
 * la cola ocupándole el sitio a alguien que sí espera, y al llegarle el turno
 * se gastaba una operación de 64 MB cuyo resultado nadie iba a leer.
 *
 * ── Por qué se escucha la RESPUESTA y no la petición ─────────────────────
 *
 * La primera versión escuchaba `peticion.on('close')`, y NO FUNCIONABA. Se
 * vio en una prueba contra HTTP real: con 150 inicios de sesión a la vez y
 * una fila de 96 esperando, se abandonó una petición cuyo turno estaba a unos
 * quince segundos y su hash corrió igual. `abandonosEnLaFila` se quedó en 0.
 *
 * La causa, aislada con una sonda: el `close` de la PETICIÓN salta en cuanto
 * se termina de leer su cuerpo, no cuando el cliente se va. Medido:
 *
 *     cuerpo leído (38 bytes) ....... 1 ms
 *     req.close ..................... 1 ms      ← aquí, no al desconectar
 *     res.close ..................... 808 ms    ← el cliente se fue
 *
 * Y el controlador corre DESPUÉS del body-parser, así que cuando engancha su
 * oyente el evento ya pasó: no vuelve a saltar y el aborto nunca ocurre.
 *
 * El `close` de la RESPUESTA sí marca que el cliente se fue. Pero también
 * salta en una respuesta normal, así que hay que distinguirlo: si
 * `writableEnded` es `true`, la respuesta se envió y no hay nada que abortar.
 *
 * ── Lo que NO hace ────────────────────────────────────────────────────────
 *
 * No cancela una operación ya empezada. Argon2 no se puede cancelar a mitad:
 * su memoria está pedida y sigue ocupada hasta que termina. El cupo respeta
 * eso a propósito —soltarlo antes dejaría entrar a otra encima— y lo vigila
 * `argon2-peticion-abandonada.spec.ts`.
 */

/** Lo que hace falta de la respuesta: escuchar su cierre y saber si se envió. */
export type RespuestaEscuchable = {
  on?: (evento: string, fn: () => void) => unknown;
  off?: (evento: string, fn: () => void) => unknown;
  /** `true` cuando la respuesta ya se envió: entonces el cierre es normal. */
  writableEnded?: boolean;
};

/**
 * Correr algo con una señal atada a que el cliente abandone.
 *
 * El oyente se desengancha siempre al terminar, porque `close` también salta
 * en una respuesta normal y quedarse escuchando acumularía uno por petición
 * servida.
 */
export async function conSenalDelCliente<T>(
  respuesta: RespuestaEscuchable | null | undefined,
  ejecutar: (senal: AbortSignal) => Promise<T>,
): Promise<T> {
  const abortar = new AbortController();
  const alCerrarse = () => {
    /*
     * Solo es un abandono si la respuesta NO se había enviado. En una
     * respuesta normal este mismo evento salta con `writableEnded` en `true`,
     * y abortar entonces no significa nada.
     */
    if (!respuesta?.writableEnded) abortar.abort();
  };

  respuesta?.on?.('close', alCerrarse);
  try {
    return await ejecutar(abortar.signal);
  } finally {
    respuesta?.off?.('close', alCerrarse);
  }
}
