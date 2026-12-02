import { MetricasService } from './metricas.service';

/**
 * `/health` dice cómo va el cupo de argon2, y no filtra nada.
 *
 * ── Por qué hace falta verlo desde fuera ──────────────────────────────────
 *
 * El cupo pone los inicios de sesión en fila. Si algún día la fila se
 * convirtiera en el cuello de botella —porque la concurrencia real es mayor
 * de lo medido, o porque alguien subió `ARGON2_MAX_CONCURRENTE` sin medir—
 * la única señal sería que la gente dice que «entrar tarda». Con esto se ve
 * el dato: espera máxima, rechazos y si hay operaciones en cola.
 *
 * Y se mira que no se filtre nada: las métricas son recuentos y tiempos, no
 * contraseñas ni hashes. `/health` es un endpoint de diagnóstico y conviene
 * que siga siendo seguro de exponer.
 */
describe('el cupo de argon2 se ve en /health', () => {
  it('el snapshot trae los números del cupo', () => {
    const servicio = new MetricasService();
    const snap = servicio.snapshot();

    expect(snap.argon2).toBeDefined();
    expect(snap.argon2.cupo).toBeGreaterThanOrEqual(1);
    expect(typeof snap.argon2.enEspera).toBe('number');
    expect(typeof snap.argon2.rechazosPorColaLlena).toBe('number');
    expect(typeof snap.argon2.rechazosPorEspera).toBe('number');
    expect(typeof snap.argon2.esperaMasLargaVistaMs).toBe('number');
  });

  it('nada de lo que expone puede ser un dato sensible', () => {
    const servicio = new MetricasService();
    const snap = servicio.snapshot();

    /*
     * Todos los valores son números. Esto es lo que impide que mañana se
     * cuele un campo con el último usuario que entró o el hash que falló:
     * no es una lista de nombres prohibidos, es que no cabe nada que no sea
     * una cifra.
     */
    for (const [clave, valor] of Object.entries(snap.argon2)) {
      expect(typeof valor).toBe(`number`);
      expect(clave).not.toMatch(/contrasena|password|hash|token|usuario/i);
    }
  });
});
