import { calcularHash, estadoDelCupo, verificarHash } from './argon2-con-cupo';

/**
 * Argon2 nunca corre más veces a la vez de las que caben en memoria.
 *
 * ── Por qué existe ────────────────────────────────────────────────────────
 *
 * Render terminaba el contenedor por superar los 512 MB. El patrón registrado
 * era: el RSS subía unos 250 MB mientras el heap de V8 apenas se movía
 * (90 → 96 MB). Eso descarta el heap de JavaScript y apunta a asignaciones
 * nativas, y el incidente aparecía «cuando el usuario inicia sesión».
 *
 * Medido con los parámetros reales del sistema (`m=65536,t=3,p=4`, o sea
 * 64 MiB por operación):
 *
 *     simultáneas   pico ANTES   pico DESPUÉS
 *     ─────────────────────────────────────────
 *      1             +64 MB        +64 MB
 *      2            +128 MB        +64 MB
 *      4            +256 MB        +64 MB
 *      8            +256 MB        +64 MB
 *     16            +257 MB        +64 MB
 *
 * El techo de 256 MB venía del threadpool de libuv, que tiene cuatro hilos
 * por omisión. Esos 256 MB coinciden con el salto de producción: +259 MB de
 * RSS y +271 MB de memoria anónima.
 *
 * ── Lo que vigila ─────────────────────────────────────────────────────────
 *
 * Que el cupo se respete de verdad y que la fila no se quede colgada. Lo
 * segundo importa tanto como lo primero: si una operación que lanza no
 * liberara su turno, nadie más podría volver a entrar al sistema —un bloqueo
 * total de la autenticación, peor que el consumo de memoria que esto evita—.
 *
 * Usa argon2 de verdad, no un doble: lo que se mide es el comportamiento bajo
 * la biblioteca real, que es donde está el coste.
 */
describe('el cupo de argon2', () => {
  it('nunca deja más operaciones en curso que el cupo', async () => {
    const { cupo } = estadoDelCupo();
    expect(cupo).toBeGreaterThanOrEqual(1);

    let maximoVisto = 0;
    const vigilante = setInterval(() => {
      const { enCurso } = estadoDelCupo();
      if (enCurso > maximoVisto) maximoVisto = enCurso;
    }, 2);

    await Promise.all(
      Array.from({ length: 6 }, () => calcularHash('una-contrasena-de-prueba')),
    );
    clearInterval(vigilante);

    /*
     * El piso importa: si el vigilante no llegara a ver ninguna en curso,
     * la comprobación de arriba pasaría sin haber mirado nada.
     */
    expect(maximoVisto).toBeGreaterThanOrEqual(1);
    expect(maximoVisto).toBeLessThanOrEqual(cupo);
  }, 60_000);

  it('la fila se vacía al terminar', async () => {
    await Promise.all(
      Array.from({ length: 4 }, () => calcularHash('otra-contrasena')),
    );

    const { enCurso, enEspera } = estadoDelCupo();
    expect(enCurso).toBe(0);
    expect(enEspera).toBe(0);
  }, 60_000);

  it('una operación que falla libera su turno', async () => {
    /*
     * `verify` contra un hash inválido lanza. Si el turno no se liberara en
     * el `finally`, la siguiente llamada se quedaría esperando para siempre y
     * el login dejaría de funcionar para todo el mundo.
     */
    await expect(
      verificarHash('esto-no-es-un-hash', 'x'),
    ).rejects.toBeDefined();

    const despuesDelFallo = estadoDelCupo();
    expect(despuesDelFallo.enCurso).toBe(0);
    expect(despuesDelFallo.enEspera).toBe(0);

    // Y el sistema sigue sirviendo.
    const hash = await calcularHash('sigo-funcionando');
    await expect(verificarHash(hash, 'sigo-funcionando')).resolves.toBe(true);
  }, 60_000);

  it('verifica correctamente: el cupo no cambia el resultado', async () => {
    const hash = await calcularHash('clave-correcta');

    await expect(verificarHash(hash, 'clave-correcta')).resolves.toBe(true);
    await expect(verificarHash(hash, 'clave-incorrecta')).resolves.toBe(false);
  }, 60_000);
});
