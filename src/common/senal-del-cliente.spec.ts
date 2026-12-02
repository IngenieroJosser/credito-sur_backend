import { conSenalDelCliente } from './senal-del-cliente';

/** Una petición de mentira que permite disparar su `close` a mano. */
function peticionFalsa() {
  const oyentes = new Map<string, Set<() => void>>();
  return {
    on(evento: string, fn: () => void) {
      if (!oyentes.has(evento)) oyentes.set(evento, new Set());
      oyentes.get(evento)!.add(fn);
    },
    off(evento: string, fn: () => void) {
      oyentes.get(evento)?.delete(fn);
    },
    cerrar() {
      for (const fn of oyentes.get('close') ?? []) fn();
    },
    cuantosOyentes(evento = 'close') {
      return oyentes.get(evento)?.size ?? 0;
    },
  };
}

/**
 * La señal del cliente: se aborta al cerrarse la petición y se desengancha.
 *
 * ── Por qué hace falta ───────────────────────────────────────────────────
 *
 * Las operaciones de contraseña pasan por el cupo de argon2 y pueden quedarse
 * en una fila. Si el cliente se va mientras esperan, su turno seguía en la
 * cola ocupándole el sitio a alguien que sí espera, y al llegarle el turno se
 * gastaba una operación de 64 MB cuyo resultado nadie iba a leer.
 *
 * Y la cadena de tiempos lo hace probable, medido: el cliente por omisión se
 * rinde a los 30 s y el tope de espera del cupo es de 45 s, así que para
 * cambiar o resetear una contraseña bajo saturación el cliente se va ANTES de
 * que llegue el turno.
 */
describe('la señal del cliente', () => {
  it('se aborta cuando la peticion se cierra', async () => {
    const peticion = peticionFalsa();
    let vista: AbortSignal | null = null;

    await conSenalDelCliente(peticion, async (senal) => {
      vista = senal;
      expect(senal.aborted).toBe(false);
      peticion.cerrar();
      expect(senal.aborted).toBe(true);
      return 'listo';
    });

    expect(vista).not.toBeNull();
  });

  it('se desengancha al terminar, tambien si todo fue bien', async () => {
    const peticion = peticionFalsa();

    await conSenalDelCliente(peticion, async () => 'listo');

    /*
     * `close` también salta en una respuesta normal. Si el oyente se quedara
     * puesto, cada petición servida acumularía uno: con el tiempo, un proceso
     * con miles de oyentes y Node avisando de una fuga.
     */
    expect(peticion.cuantosOyentes()).toBe(0);
  });

  it('se desengancha tambien cuando la operacion falla', async () => {
    const peticion = peticionFalsa();

    await expect(
      conSenalDelCliente(peticion, async () => {
        throw new Error('algo falló');
      }),
    ).rejects.toThrow('algo falló');

    expect(peticion.cuantosOyentes()).toBe(0);
  });

  it('devuelve lo que devuelva la operacion', async () => {
    const peticion = peticionFalsa();
    await expect(
      conSenalDelCliente(peticion, async () => ({ id: 7 })),
    ).resolves.toEqual({ id: 7 });
  });

  it('sin peticion no estorba', async () => {
    /*
     * El piso: un camino que no pueda escuchar el cierre —una llamada interna,
     * una prueba— tiene que seguir funcionando. Si esto lanzara, cambiar una
     * contraseña desde cualquier sitio que no sea una petición HTTP dejaría de
     * funcionar.
     */
    await expect(
      conSenalDelCliente(null, async (senal) => senal.aborted),
    ).resolves.toBe(false);
    await expect(
      conSenalDelCliente(undefined, async () => 'bien'),
    ).resolves.toBe('bien');
    await expect(conSenalDelCliente({}, async () => 'bien')).resolves.toBe(
      'bien',
    );
  });
});
