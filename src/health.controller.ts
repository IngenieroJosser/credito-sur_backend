import { Controller, Get } from '@nestjs/common';

/**
 * El pulso del servicio, y QUE version esta corriendo.
 *
 * Lo segundo se agrego el 2026-11-24, despues de que un build fallara en
 * silencio: produccion siguio sirviendo el codigo anterior, y desde fuera no
 * habia forma de saberlo. La consola de Render es de pago, asi que la unica via
 * que queda es la API, y la API no decia nada.
 *
 * `RENDER_GIT_COMMIT` lo pone Render en el entorno. Se publica ABREVIADO -siete
 * caracteres, lo mismo que muestra `git log --oneline`- porque basta para
 * comparar contra el repo y no es un dato que haga falta completo. El endpoint
 * es publico a proposito (lo consulta el indicador de conexion del frontend),
 * asi que aqui no va nada mas del entorno.
 *
 * `arrancadoEn` dice cuando se reinicio el proceso: es como se distingue «mi
 * despliegue entro» de «el commit es el mismo porque el build fallo».
 */
const COMMIT = (
  process.env.RENDER_GIT_COMMIT ??
  process.env.GIT_COMMIT ??
  ''
).slice(0, 7);

const ARRANCADO_EN = new Date().toISOString();

// Configuración del pool: se expone en /health para diagnóstico sin reiniciar
const POOL_MAX = parseInt(process.env.DATABASE_POOL_MAX ?? '10', 10);
const POOL_ACQUIRE_MS = parseInt(process.env.DATABASE_POOL_ACQUIRE ?? '10000', 10);

@Controller('health')
export class HealthController {
  @Get()
  check() {
    const mem = process.memoryUsage();
    const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

    return {
      ok: true,
      status: 'up',
      service: 'api-credisur',
      timestamp: new Date().toISOString(),
      commit: COMMIT || null,
      arrancadoEn: ARRANCADO_EN,
      memoria: {
        rss: mb(mem.rss),
        heapUsed: mb(mem.heapUsed),
        heapTotal: mb(mem.heapTotal),
        external: mb(mem.external),
        arrayBuffers: mb(mem.arrayBuffers),
      },
      // Pool de conexiones: si poolMax es muy bajo (ej. 3) y hay procesos
      // concurrentes, las conexiones se agotan y las consultas quedan bloqueadas
      // acumulando memoria hasta que el proceso supera 512 MB.
      // Valor recomendado: 10. No usar DATABASE_POOL_MAX=3 en producción.
      pool: {
        max: POOL_MAX,
        acquireTimeoutMs: POOL_ACQUIRE_MS,
        advertencia: POOL_MAX < 5 ? `POOL_MAX=${POOL_MAX} es muy bajo para producción. Puede causar OOM por conexiones bloqueadas.` : null,
      },
    };
  }
}
