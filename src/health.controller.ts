import { Controller, Get } from '@nestjs/common';
import { MetricasService } from './common/metricas.service';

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
      ...snap,
    };
  }
}
