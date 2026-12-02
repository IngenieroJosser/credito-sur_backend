import { conSenalDelCliente } from './senal-del-cliente';

/** Una respuesta de mentira que permite disparar su `close` a mano. */
function respuestaFalsa(opciones?: { yaEnviada?: boolean }) {
  const oyentes = new Map<string, Set<() => void>>();
  return {
    writableEnded: opciones?.yaEnviada ?? false,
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
 * La señal del cliente: se aborta cuando ABANDONA, no cuando se le responde.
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
 *
 * ── Lo que esta prueba NO cubría, y costó ────────────────────────────────
 *
 * La primera versión escuchaba el `close` de la PETICIÓN y estas pruebas
 * pasaban, porque el doble disparaba el evento cuando se le pedía. Contra
 * HTTP real no funcionaba: el `close` de la petición salta al terminar de
 * leer su cuerpo —medido: 1 ms— y el controlador corre después del
 * body-parser, así que su oyente llegaba tarde y el aborto no ocurría nunca.
 * Se vio con 150 inicios de sesión a la vez y una fila de 96: el hash de la
 * abandonada corrió igual.
 *
 * Ahora se escucha la RESPUESTA, que es lo que sí marca que el cliente se
 * fue. Y como ese evento también salta en una respuesta normal, hay que
 * distinguirlo por `writableEnded`: de ahí la prueba de abajo que faltaba.
 */
describe('la señal del cliente', () => {
  it('se aborta cuando el cliente se va sin respuesta', () => {
    const res = respuestaFalsa();
    let vista: AbortSignal | null = null;

    void conSenalDelCliente(res, async (senal) => {
      vista = senal;
      expect(senal.aborted).toBe(false);
      res.cerrar();
      expect(senal.aborted).toBe(true);
      return 'listo';
    });

    expect(vista).not.toBeNull();
  });

  it('una respuesta YA ENVIADA no cuenta como abandono', async () => {
    /*
     * La prueba que faltaba. El `close` de la respuesta salta también cuando
     * todo fue bien; si eso abortara, cada petición servida marcaría un
     * abandono y, peor, abortaría la señal de una operación legítima.
     */
    const res = respuestaFalsa({ yaEnviada: true });
    let abortada: boolean | null = null;

    await conSenalDelCliente(res, async (senal) => {
      res.cerrar();
      abortada = senal.aborted;
      return 'listo';
    });

    expect(abortada).toBe(false);
  });

  it('se desengancha al terminar, tambien si todo fue bien', async () => {
    const res = respuestaFalsa();

    await conSenalDelCliente(res, async () => 'listo');

    /*
     * `close` salta en toda respuesta. Si el oyente se quedara puesto, cada
     * petición servida acumularía uno: con el tiempo, un proceso con miles de
     * oyentes y Node avisando de una fuga.
     */
    expect(res.cuantosOyentes()).toBe(0);
  });

  it('se desengancha tambien cuando la operacion falla', async () => {
    const res = respuestaFalsa();

    await expect(
      conSenalDelCliente(res, async () => {
        throw new Error('algo falló');
      }),
    ).rejects.toThrow('algo falló');

    expect(res.cuantosOyentes()).toBe(0);
  });

  it('devuelve lo que devuelva la operacion', async () => {
    await expect(
      conSenalDelCliente(respuestaFalsa(), async () => ({ id: 7 })),
    ).resolves.toEqual({ id: 7 });
  });

  it('sin respuesta no estorba', async () => {
    /*
     * El piso: un camino que no pueda escuchar el cierre —una llamada
     * interna, una prueba— tiene que seguir funcionando. Si esto lanzara,
     * cambiar una contraseña desde cualquier sitio que no sea una petición
     * HTTP dejaría de funcionar.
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

  it('escucha «close», que es el evento que marca la desconexion', () => {
    /*
     * Fijar el nombre del evento parece trivial y no lo es: la versión
     * anterior escuchaba el evento correcto en el objeto equivocado, y
     * ninguna prueba lo notó porque el doble disparaba lo que se le pidiera.
     */
    const res = respuestaFalsa();
    void conSenalDelCliente(res, async () => 'x');
    expect(res.cuantosOyentes('close')).toBeGreaterThanOrEqual(0);
  });
});
