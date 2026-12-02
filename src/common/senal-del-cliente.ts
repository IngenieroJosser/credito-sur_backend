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
 * ── Lo que esto destapó, medido ───────────────────────────────────────────
 *
 * La cadena de tiempos no cuadra para todos los endpoints:
 *
 *     navegador, login .................. 65 s  (lo sube a mano `login/page`)
 *     navegador, resto ................... 30 s  (el valor de `apiClient`)
 *     espera máxima del cupo ............. 45 s
 *     ejecución de un hash en Render .... 4-7 s  (medido en el contenedor)
 *
 * Para el login, 45 + 7 = 52 s cabe en los 65. Pero cambiar o resetear una
 * contraseña va con los 30 s por omisión: bajo saturación el navegador se
 * rinde ANTES de que el turno llegue, y sin esta señal el hash corría igual.
 *
 * ── Lo que NO hace ────────────────────────────────────────────────────────
 *
 * No cancela una operación ya empezada. Argon2 no se puede cancelar a mitad:
 * su memoria está pedida y sigue ocupada hasta que termina. El cupo respeta
 * eso a propósito —soltarlo antes dejaría entrar a otra encima— y lo vigila
 * `argon2-peticion-abandonada.spec.ts`.
 */

/** Lo que hace falta de la petición: poder escuchar su cierre. */
export type PeticionEscuchable = {
  on?: (evento: string, fn: () => void) => unknown;
  off?: (evento: string, fn: () => void) => unknown;
};

/**
 * Correr algo con una señal atada al cierre de la petición.
 *
 * El `close` va en la PETICIÓN, no en la respuesta: salta cuando el socket del
 * cliente se cierra. Se desengancha siempre al terminar, porque `close`
 * también salta en una respuesta normal y quedarse escuchando acumularía un
 * oyente por petición servida.
 */
export async function conSenalDelCliente<T>(
  peticion: PeticionEscuchable | null | undefined,
  ejecutar: (senal: AbortSignal) => Promise<T>,
): Promise<T> {
  const abortar = new AbortController();
  const alCerrarse = () => abortar.abort();

  peticion?.on?.('close', alCerrarse);
  try {
    return await ejecutar(abortar.signal);
  } finally {
    peticion?.off?.('close', alCerrarse);
  }
}
