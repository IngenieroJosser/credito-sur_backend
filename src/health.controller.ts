import { Controller, Get } from '@nestjs/common';
import { MetricasService } from './common/metricas.service';

const COMMIT = (
  process.env.RENDER_GIT_COMMIT ??
  process.env.GIT_COMMIT ??
  ''
).slice(0, 7);

const ARRANCADO_EN = new Date().toISOString();

/*
 * La configuración del pool SÍ sale en /health, pero no desde aquí: viene
 * dentro de `snapshot()` de MetricasService, que además lee el valor real del
 * pool y no solo la variable de entorno. Aquí había dos constantes copiando
 * esas mismas variables, sin usarse, con un comentario que decía que se
 * exponían. Quitadas: lo que no se usa no puede quedar como documentación.
 */

/*
 * ── Marcador de entorno: para que las pruebas E2E puedan COMPROBARLO ──────
 *
 * Las pruebas de extremo a extremo registran pagos, cierran rutas y recolectan
 * dinero contra la API de verdad. Hasta ahora lo único que las separaba de
 * producción era el aspecto de la URL, y una dirección de aspecto local no
 * demuestra nada: la LAN de la oficina también aloja el servidor de
 * contingencia, que habla con la base de verdad.
 *
 * Así que el entorno se identifica a sí mismo, y sólo si alguien lo declaró a
 * mano: `CREDISUR_ENTORNO=pruebas`. En producción esa variable no existe, el
 * campo sale `null`, y las pruebas se niegan a correr. No es una lista de
 * hosts que haya que mantener al día: es el propio servidor diciendo quién es.
 *
 * El nombre de la base se expone SÓLO cuando el marcador está puesto, o sea
 * nunca en producción. Sirve para que la prueba pueda enseñar contra qué base
 * trabajó, que es la mitad de lo que hace falta para confiar en un resultado.
 */
const ENTORNO =
  (process.env.CREDISUR_ENTORNO ?? '').trim().toLowerCase() || null;

/** El nombre de la base, sin credenciales ni host. Vacío si no se puede leer. */
function nombreDeLaBase(): string | null {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  try {
    const camino = new URL(url).pathname.replace(/^\//, '');
    return camino || null;
  } catch {
    return null;
  }
}

@Controller('health')
export class HealthController {
  constructor(private readonly metricas: MetricasService) {}

  @Get()
  check() {
    const snap = this.metricas.snapshot();

    return {
      ok: true,
      status: 'up',
      service: 'api-credisur',
      timestamp: new Date().toISOString(),
      commit: COMMIT || null,
      arrancadoEn: ARRANCADO_EN,
      // `null` en producción: ver el comentario de ENTORNO.
      entorno: ENTORNO,
      baseDeDatos: ENTORNO ? nombreDeLaBase() : null,
      ...snap,
    };
  }
}
