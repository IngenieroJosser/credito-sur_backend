/**
 * Métricas del proceso para diagnóstico de OOM.
 *
 * Registra periódicamente RSS, heap, event loop delay, conexiones del pool
 * PostgreSQL, solicitudes HTTP activas y —cuando corre en Linux con cgroups v2
 * (Render)— memory.stat, procesos del contenedor y pico de memoria.
 *
 * No expone datos financieros ni credenciales.
 */
import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import type { Pool } from 'pg';
import { metricasDeArgon2 } from '../auth/argon2-con-cupo';

function leerCgroup(archivo: string): string | null {
  try { return readFileSync(archivo, 'utf8').trim(); } catch { return null; }
}

/**
 * Desglose de la memoria del proceso desde /proc.
 *
 * `smaps_rollup` da Rss, Pss, Anonymous, Private_Dirty/Clean, Shared_* de todo
 * el proceso en una sola lectura. `/proc/self/status` complementa con Threads,
 * RssAnon, RssFile y VmSize. Solo disponible en Linux (producción).
 */
function leerSmaps(): Record<string, number> | null {
  const raw = leerCgroup('/proc/self/smaps_rollup');
  if (!raw) return null;
  const out: Record<string, number> = {};
  for (const linea of raw.split('\n')) {
    const m = linea.match(/^(\w+):\s+(\d+)/);
    if (m) out[m[1]] = parseInt(m[2], 10) * 1024; // kB → bytes
  }
  return out;
}

function leerStatus(): Record<string, number> | null {
  const raw = leerCgroup('/proc/self/status');
  if (!raw) return null;
  const out: Record<string, number> = {};
  for (const linea of raw.split('\n')) {
    const m = linea.match(/^(\w+):\s+(\d+)/);
    if (m) out[m[1]] = parseInt(m[2], 10);
  }
  return out;
}

function parsearMemoryStat(): Record<string, number> {
  const raw = leerCgroup('/sys/fs/cgroup/memory.stat');
  if (!raw) return {};
  const result: Record<string, number> = {};
  for (const linea of raw.split('\n')) {
    const [k, v] = linea.trim().split(' ');
    if (k && v) result[k] = parseInt(v, 10);
  }
  return result;
}

function listarProcesos(): Array<{ pid: number; ppid: number; nombre: string; rssMB: number }> {
  const procs: Array<{ pid: number; ppid: number; nombre: string; rssMB: number }> = [];
  try {
    const entradas = readdirSync('/proc').filter((e) => /^\d+$/.test(e));
    for (const pid of entradas) {
      try {
        const status = readFileSync(`/proc/${pid}/status`, 'utf8');
        const nombre = (status.match(/^Name:\s+(.+)/m) ?? [])[1]?.trim() ?? '?';
        const ppidMatch = status.match(/^PPid:\s+(\d+)/m);
        const ppid = ppidMatch ? parseInt(ppidMatch[1], 10) : -1;
        // VmRSS en kB
        const rssMatch = status.match(/^VmRSS:\s+(\d+)/m);
        const rssMB = rssMatch ? Math.round(parseInt(rssMatch[1], 10) / 1024) : 0;
        // Excluir procesos kernel (nombre entre corchetes) y workers de bajo peso
        if (!nombre.startsWith('[') && rssMB > 1) {
          procs.push({ pid: parseInt(pid, 10), ppid, nombre, rssMB });
        }
      } catch { /* pid ya terminó */ }
    }
  } catch { /* /proc no disponible (Windows local) */ }
  return procs.sort((a, b) => b.rssMB - a.rssMB);
}

@Injectable()
export class MetricasService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Métricas');
  private intervalo?: ReturnType<typeof setInterval>;
  private monitorEL?: ReturnType<typeof monitorEventLoopDelay>;
  private pool?: Pool;
  private httpActivas = 0;

  /** Solicitudes HTTP activas — lo lee el proceso de mora para contrapresión. */
  get httpActuales() { return this.httpActivas; }

  /** Registrar el pool pg para leer sus contadores. */
  registrarPool(pool: Pool) {
    this.pool = pool;
  }

  /** Llamar al entrar en un handler HTTP y al salir. */
  httpEntra() { this.httpActivas++; }
  httpSale()  { this.httpActivas = Math.max(0, this.httpActivas - 1); }

  onModuleInit() {
    this.monitorEL = monitorEventLoopDelay({ resolution: 20 });
    this.monitorEL.enable();
    // 1 segundo durante los primeros 2 minutos (diagnóstico del arranque y picos pre-OOM),
    // luego cada 15 segundos para operación normal.
    let ticks = 0;
    this.intervalo = setInterval(() => {
      ticks++;
      this.logMetricas(ticks <= 120 ? 'arranque' : 'periódico');
      if (ticks === 120) {
        clearInterval(this.intervalo);
        this.intervalo = setInterval(() => this.logMetricas('periódico'), 15_000);
      }
    }, 1_000);
    this.logMetricas('inicio');
  }

  onModuleDestroy() {
    clearInterval(this.intervalo);
    this.monitorEL?.disable();
  }

  logMetricas(etiqueta = 'periódico') {
    const mem = process.memoryUsage();
    const mb = (b: number) => Math.round(b / 1024 / 1024);

    const elDelay = this.monitorEL
      ? Math.round(this.monitorEL.mean / 1_000_000)
      : -1;

    // ── cgroups v2 ──────────────────────────────────────────────────────────
    const cgCurrent = leerCgroup('/sys/fs/cgroup/memory.current');
    const cgMax     = leerCgroup('/sys/fs/cgroup/memory.max');
    const cgPeak    = leerCgroup('/sys/fs/cgroup/memory.peak');
    const cgEvents  = leerCgroup('/sys/fs/cgroup/memory.events');

    const cgCurrentMB = cgCurrent ? mb(parseInt(cgCurrent, 10)) : null;
    const cgMaxMB     = cgMax && cgMax !== 'max' ? mb(parseInt(cgMax, 10)) : null;
    const cgPeakMB    = cgPeak ? mb(parseInt(cgPeak, 10)) : null;

    // ── pool pg ─────────────────────────────────────────────────────────────
    const pool = this.pool as unknown as {
      totalCount?: number; idleCount?: number; waitingCount?: number;
      options?: { max?: number };
    } | undefined;
    const poolMax     = pool?.options?.max ?? parseInt(process.env.DATABASE_POOL_MAX ?? '10', 10);
    const poolTotal   = pool?.totalCount ?? -1;
    const poolIdle    = pool?.idleCount ?? -1;
    const poolWaiting = pool?.waitingCount ?? -1;

    // ── argon2 ──────────────────────────────────────────────────────────────
    // Solo se imprime cuando hay algo que contar: en reposo no aporta nada y
    // esta línea sale cada segundo durante los dos primeros minutos.
    const ar = metricasDeArgon2();
    const segmentoArgon2 =
      ar.totalOperaciones > 0 || ar.enCurso > 0 || ar.enEspera > 0
        ? ` argon2.cupo=${ar.cupo} argon2.curso=${ar.enCurso}` +
          ` argon2.espera=${ar.enEspera} argon2.total=${ar.totalOperaciones}` +
          ` argon2.maxEspera=${ar.esperaMasLargaVistaMs}ms` +
          ` argon2.rechazos=${ar.rechazosPorColaLlena + ar.rechazosPorEspera}`
        : '';

    // ── línea principal ──────────────────────────────────────────────────────
    this.logger.log(
      `[${etiqueta}]` +
      ` rss=${mb(mem.rss)}MB heap=${mb(mem.heapUsed)}/${mb(mem.heapTotal)}MB ext=${mb(mem.external)}MB` +
      ` el=${elDelay}ms http=${this.httpActivas}` +
      ` pool.max=${poolMax} pool.total=${poolTotal} pool.idle=${poolIdle} pool.wait=${poolWaiting}` +
      (cgCurrentMB !== null ? ` cgroup=${cgCurrentMB}/${cgMaxMB ?? '?'}MB peak=${cgPeakMB ?? '?'}MB` : '') +
      segmentoArgon2,
    );

    // ── desglose memory.stat (solo cuando cgroup disponible) ─────────────────
    if (cgCurrent) {
      const stat = parsearMemoryStat();
      const anonMB    = mb(stat['anon']          ?? 0);
      const fileMB    = mb(stat['file']          ?? 0);
      const inactFile = mb(stat['inactive_file'] ?? 0);
      const actFile   = mb(stat['active_file']   ?? 0);
      const kernelMB  = mb((stat['kernel'] ?? stat['kernel_stack'] ?? 0));
      const slabMB    = mb(stat['slab']          ?? 0);
      const shmemMB   = mb(stat['shmem']         ?? 0);
      this.logger.log(
        `[mem.stat] anon=${anonMB}MB file=${fileMB}MB(act=${actFile}MB inact=${inactFile}MB)` +
        ` kernel=${kernelMB}MB slab=${slabMB}MB shmem=${shmemMB}MB`,
      );
      // La diferencia entre cgroup y RSS del proceso principal es en su mayoría
      // inactive_file (caché de páginas recuperable) y procesos secundarios.
      if (cgCurrentMB !== null) {
        const diff = cgCurrentMB - mb(mem.rss);
        this.logger.log(
          `[mem.diff] cgroup-rss_proceso=+${diff}MB` +
          ` (inact_file=${inactFile}MB recuperable, procesos_secundarios≈${Math.max(0, diff - inactFile)}MB)`,
        );
      }
    }

    // ── eventos OOM del kernel ───────────────────────────────────────────────
    if (cgEvents) {
      const oomKill = (cgEvents.match(/oom_kill\s+(\d+)/) ?? [])[1];
      if (oomKill && oomKill !== '0') {
        this.logger.warn(`[OOM] oom_kill=${oomKill} según memory.events del contenedor`);
      }
    }

    // ── smaps_rollup: desglose de RSS del proceso (anon vs file, private vs shared) ──
    // Clave para determinar si el incremento de RSS viene de WASM/nativo
    // (Private_Dirty anónimo), de caché de archivos (Shared_Clean) o de heap JIT.
    const smaps = leerSmaps();
    const procStatus = leerStatus();
    if (smaps) {
      this.logger.log(
        `[smaps] Rss=${mb(smaps['Rss'] ?? 0)}MB Pss=${mb(smaps['Pss'] ?? 0)}MB` +
        ` Anon=${mb(smaps['Anonymous'] ?? 0)}MB` +
        ` Priv_Dirty=${mb(smaps['Private_Dirty'] ?? 0)}MB` +
        ` Priv_Clean=${mb(smaps['Private_Clean'] ?? 0)}MB` +
        ` Shared_Clean=${mb(smaps['Shared_Clean'] ?? 0)}MB`,
      );
    }
    if (procStatus) {
      this.logger.log(
        `[status] RssAnon=${Math.round((procStatus['RssAnon'] ?? 0)/1024)}MB` +
        ` RssFile=${Math.round((procStatus['RssFile'] ?? 0)/1024)}MB` +
        ` VmSize=${Math.round((procStatus['VmSize'] ?? 0)/1024)}MB` +
        ` Threads=${procStatus['Threads'] ?? '?'}`,
      );
    }

    // ── procesos (solo en arranque para no saturar logs) ─────────────────────
    if (etiqueta === 'inicio' || etiqueta === 'arranque') {
      const procs = listarProcesos().slice(0, 8);
      if (procs.length > 0) {
        this.logger.log(
          `[procs] ` + procs.map((p) => `${p.nombre}(${p.pid})=${p.rssMB}MB`).join(' '),
        );
      }
    }
  }

  /**
   * Snapshot de RSS + smaps para correlacionar cada paso del proceso de mora
   * con el incremento real de memoria. Se llama antes y después de cada paso.
   */
  snapRss(etiqueta: string): { rss: number; heap: number; rssAnon: number; privDirty: number } {
    const mem = process.memoryUsage();
    const mb = (b: number) => Math.round(b / 1024 / 1024);
    const smaps = leerSmaps();
    const rssAnon   = smaps ? mb(smaps['Anonymous']    ?? 0) : -1;
    const privDirty = smaps ? mb(smaps['Private_Dirty'] ?? 0) : -1;
    this.logger.log(
      `[snap:${etiqueta}] rss=${mb(mem.rss)}MB heap=${mb(mem.heapUsed)}MB` +
      ` anon=${rssAnon}MB priv_dirty=${privDirty}MB`,
    );
    return { rss: mb(mem.rss), heap: mb(mem.heapUsed), rssAnon, privDirty };
  }

  /** Mide el tiempo de adquisición de una conexión del pool. */
  async medirAdquisicion(): Promise<{ ms: number; total: number; idle: number; waiting: number }> {
    if (!this.pool) return { ms: -1, total: -1, idle: -1, waiting: -1 };
    const pool = this.pool as unknown as {
      totalCount?: number; idleCount?: number; waitingCount?: number;
      connect(): Promise<{ release(): void }>;
    };
    const t0 = Date.now();
    const cliente = await pool.connect();
    const ms = Date.now() - t0;
    cliente.release();
    return { ms, total: pool.totalCount ?? -1, idle: pool.idleCount ?? -1, waiting: pool.waitingCount ?? -1 };
  }

  /** Snapshot para /health. */
  snapshot() {
    const mem = process.memoryUsage();
    const mb = (b: number) => Math.round(b / 1024 / 1024);

    const pool = this.pool as unknown as {
      totalCount?: number; idleCount?: number; waitingCount?: number;
      options?: { max?: number };
    } | undefined;
    const poolMax = pool?.options?.max ?? parseInt(process.env.DATABASE_POOL_MAX ?? '10', 10);

    const cgCurrent = leerCgroup('/sys/fs/cgroup/memory.current');
    const cgMax     = leerCgroup('/sys/fs/cgroup/memory.max');
    const cgPeak    = leerCgroup('/sys/fs/cgroup/memory.peak');
    const stat      = parsearMemoryStat();

    return {
      memoria: {
        rss: mb(mem.rss),
        heapUsed: mb(mem.heapUsed),
        heapTotal: mb(mem.heapTotal),
        external: mb(mem.external),
        arrayBuffers: mb(mem.arrayBuffers),
        contenedor: cgCurrent ? {
          usadaMB:     mb(parseInt(cgCurrent, 10)),
          limiteMB:    cgMax && cgMax !== 'max' ? mb(parseInt(cgMax, 10)) : null,
          picaMB:      cgPeak ? mb(parseInt(cgPeak, 10)) : null,
        } : null,
        stat: Object.keys(stat).length > 0 ? {
          anonMB:        mb(stat['anon']          ?? 0),
          fileMB:        mb(stat['file']          ?? 0),
          inactiveFileMB:mb(stat['inactive_file'] ?? 0),
          activeFileMB:  mb(stat['active_file']   ?? 0),
          kernelMB:      mb(stat['kernel']        ?? stat['kernel_stack'] ?? 0),
          slabMB:        mb(stat['slab']          ?? 0),
          shmemMB:       mb(stat['shmem']         ?? 0),
        } : null,
      },
      pool: {
        max:          poolMax,
        total:        pool?.totalCount  ?? -1,
        idle:         pool?.idleCount   ?? -1,
        waiting:      pool?.waitingCount ?? -1,
        acquireMs:    parseInt(process.env.DATABASE_POOL_ACQUIRE ?? '10000', 10),
        advertencia:  poolMax < 5
          ? `pool.max=${poolMax} puede causar contención con procesos concurrentes`
          : null,
      },
      eventLoopDelayMs: this.monitorEL ? Math.round(this.monitorEL.mean / 1_000_000) : -1,
      httpActivas: this.httpActivas,
      /*
       * El cupo de argon2: la causa medida del pico de 256 MB. Aquí se ve si
       * está estorbando (espera y rechazos) sin tener que reiniciar nada.
       *
       * Solo recuentos y tiempos. Ni contraseñas, ni hashes, ni identificadores
       * de usuario: lo vigila `argon2-cupo-limites.spec.ts`.
       */
      argon2: metricasDeArgon2(),
    };
  }
}
