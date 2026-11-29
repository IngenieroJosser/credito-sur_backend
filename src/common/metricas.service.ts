/**
 * Métricas del proceso para diagnóstico de OOM.
 *
 * Registra periódicamente RSS, heap, event loop delay, conexiones del pool
 * PostgreSQL y solicitudes HTTP activas. Diseñado para identificar
 * qué operación específica produce el crecimiento de memoria en Render.
 *
 * No expone datos financieros ni credenciales.
 */
import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Pool } from 'pg';

@Injectable()
export class MetricasService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Métricas');
  private intervalo?: ReturnType<typeof setInterval>;
  private monitorEL?: ReturnType<typeof monitorEventLoopDelay>;
  private pool?: Pool;
  private httpActivas = 0;

  /** Registrar el pool pg para leer sus contadores. */
  registrarPool(pool: Pool) {
    this.pool = pool;
  }

  /** Llamar al entrar en un handler HTTP y al salir. */
  httpEntra() { this.httpActivas++; }
  httpSale()  { this.httpActivas = Math.max(0, this.httpActivas - 1); }

  onModuleInit() {
    // Monitor de event loop delay (resolución 20 ms)
    this.monitorEL = monitorEventLoopDelay({ resolution: 20 });
    this.monitorEL.enable();

    // Log periódico cada 15 segundos
    this.intervalo = setInterval(() => this.logMetricas(), 15_000);
    // Primera lectura al arrancar para tener baseline
    this.logMetricas();
  }

  onModuleDestroy() {
    clearInterval(this.intervalo);
    this.monitorEL?.disable();
  }

  logMetricas(etiqueta = 'periódico') {
    const mem = process.memoryUsage();
    const mb = (b: number) => Math.round(b / 1024 / 1024);

    const elDelay = this.monitorEL
      ? Math.round(this.monitorEL.mean / 1_000_000) // nanosegundos → ms
      : -1;

    // Leer cgroups v2 si está disponible (Render usa contenedores Linux)
    let memoriaContenedor: { usadaMB: number; limiteMB: number } | null = null;
    try {
      const { readFileSync } = require('node:fs') as typeof import('node:fs');
      const usada = parseInt(readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim(), 10);
      const limite = parseInt(readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim(), 10);
      memoriaContenedor = {
        usadaMB: mb(usada),
        limiteMB: Number.isFinite(limite) ? mb(limite) : -1,
      };
    } catch {
      // No estamos en un contenedor con cgroups v2 (entorno local)
    }

    const pool = this.pool as unknown as {
      totalCount?: number;
      idleCount?: number;
      waitingCount?: number;
    } | undefined;

    this.logger.log(
      `[${etiqueta}] RSS=${mb(mem.rss)}MB heap=${mb(mem.heapUsed)}/${mb(mem.heapTotal)}MB ext=${mb(mem.external)}MB` +
      ` el=${elDelay}ms http=${this.httpActivas}` +
      (pool
        ? ` pool.total=${pool.totalCount ?? '?'} pool.idle=${pool.idleCount ?? '?'} pool.wait=${pool.waitingCount ?? '?'}`
        : '') +
      (memoriaContenedor
        ? ` cgroup=${memoriaContenedor.usadaMB}/${memoriaContenedor.limiteMB}MB`
        : ''),
    );
  }

  /** Mide el tiempo que tarda en adquirirse una conexión del pool. */
  async medirAdquisicion(): Promise<{ ms: number; totalCount: number; idleCount: number; waitingCount: number }> {
    if (!this.pool) return { ms: -1, totalCount: -1, idleCount: -1, waitingCount: -1 };
    const pool = this.pool as unknown as {
      totalCount?: number; idleCount?: number; waitingCount?: number;
      connect(): Promise<{ release(): void }>;
    };
    const t0 = Date.now();
    const cliente = await pool.connect();
    const ms = Date.now() - t0;
    cliente.release();
    return {
      ms,
      totalCount: pool.totalCount ?? -1,
      idleCount: pool.idleCount ?? -1,
      waitingCount: pool.waitingCount ?? -1,
    };
  }

  /** Snapshot puntual para incluir en la respuesta de /health. */
  snapshot() {
    const mem = process.memoryUsage();
    const mb = (b: number) => Math.round(b / 1024 / 1024);
    const pool = this.pool as unknown as {
      totalCount?: number; idleCount?: number; waitingCount?: number;
    } | undefined;

    let cgroup: { usadaMB: number; limiteMB: number } | null = null;
    try {
      const { readFileSync } = require('node:fs') as typeof import('node:fs');
      const usada = parseInt(readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim(), 10);
      const limite = parseInt(readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim(), 10);
      cgroup = { usadaMB: mb(usada), limiteMB: Number.isFinite(limite) ? mb(limite) : -1 };
    } catch { /* no cgroups v2 */ }

    return {
      memoria: {
        rss: mb(mem.rss),
        heapUsed: mb(mem.heapUsed),
        heapTotal: mb(mem.heapTotal),
        external: mb(mem.external),
        arrayBuffers: mb(mem.arrayBuffers),
        contenedor: cgroup,
      },
      pool: pool
        ? {
            max: parseInt(process.env.DATABASE_POOL_MAX ?? '10', 10),
            total: pool.totalCount ?? -1,
            idle: pool.idleCount ?? -1,
            waiting: pool.waitingCount ?? -1,
            acquireTimeoutMs: parseInt(process.env.DATABASE_POOL_ACQUIRE ?? '10000', 10),
            advertencia: (pool.totalCount ?? 10) < 5
              ? `pool.max=${pool.totalCount} puede causar contención con procesos concurrentes`
              : null,
          }
        : null,
      eventLoopDelayMs: this.monitorEL ? Math.round(this.monitorEL.mean / 1_000_000) : -1,
      httpActivas: this.httpActivas,
    };
  }
}
