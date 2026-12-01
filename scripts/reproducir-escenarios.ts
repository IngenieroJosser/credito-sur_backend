/**
 * Reproducción controlada del incidente OOM — Fase 2.
 *
 * Ejecuta cada escenario de forma aislada y mide RSS, anon, priv_dirty,
 * heap, duración y conexiones PostgreSQL activas.
 *
 * Solo para bases de datos de prueba. Nunca contra producción.
 *
 * Uso:
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:5433/credito_sur_test \
 *   npx ts-node --project tsconfig.json --transpile-only scripts/reproducir-escenarios.ts
 */
require('dotenv').config();
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { readFileSync } from 'node:fs';

const URL = process.env.DATABASE_URL ?? '';
if (!URL.includes('credito_sur_test') && !URL.includes('fase3_pruebas')) {
  console.error('Solo para bases de prueba.'); process.exit(1);
}

const pool = new Pool({ connectionString: URL, max: 3 }); // misma config que producción
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter } as Parameters<typeof PrismaClient>[0]);

function memMB() {
  const m = process.memoryUsage();
  return {
    rss: Math.round(m.rss / 1024 / 1024),
    heap: Math.round(m.heapUsed / 1024 / 1024),
    ext: Math.round(m.external / 1024 / 1024),
  };
}

function smaps() {
  try {
    const raw = readFileSync('/proc/self/smaps_rollup', 'utf8');
    const anon = (raw.match(/^Anonymous:\s+(\d+)/m) ?? [])[1];
    const pd   = (raw.match(/^Private_Dirty:\s+(\d+)/m) ?? [])[1];
    return {
      anonMB:     anon ? Math.round(parseInt(anon) / 1024) : -1,
      privDirtyMB: pd  ? Math.round(parseInt(pd)   / 1024) : -1,
    };
  } catch { return { anonMB: -1, privDirtyMB: -1 }; }
}

async function snap(etiqueta: string) {
  const m = memMB(); const s = smaps();
  const pgConn = pool.totalCount;
  console.log(`[${etiqueta}] RSS=${m.rss}MB heap=${m.heap}MB ext=${m.ext}MB anon=${s.anonMB}MB priv_dirty=${s.privDirtyMB}MB pg.conn=${pgConn}`);
  return { ...m, ...s, pgConn };
}

async function escenario(nombre: string, fn: () => Promise<unknown>) {
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`ESCENARIO: ${nombre}`);
  const antes = await snap('antes');
  const t0 = Date.now();
  let filas = 0;
  try {
    const resultado = await fn();
    if (Array.isArray(resultado)) filas = resultado.length;
    else if (resultado && typeof resultado === 'object' && 'count' in (resultado as object)) filas = (resultado as { count: number }).count;
  } catch (e) { console.error(`  ERROR: ${(e as Error).message}`); }
  const ms = Date.now() - t0;
  const despues = await snap('despues');
  console.log(`RESULTADO: ${ms}ms filas=${filas} delta_rss=+${despues.rss - antes.rss}MB delta_anon=+${despues.anonMB - antes.anonMB}MB`);
  return { antes, despues, ms, filas };
}

async function main() {
  console.log('=== REPRODUCCIÓN DE ESCENARIOS OOM — Credisur ===');
  await snap('baseline');

  // ── 1. Reposo ─────────────────────────────────────────────────────────────
  await escenario('1. Backend en reposo (1s)', () =>
    new Promise(r => setTimeout(r, 1000)),
  );

  // ── 2. Sincronización incremental clientes ────────────────────────────────
  const desdeFecha = new Date(Date.now() - 86400000); // hace 24h
  await escenario('2. Incremental clientes (?desde=)', async () => {
    return prisma.cliente.findMany({
      where: {
        eliminadoEn: null,
        OR: [
          { actualizadoEn: { gt: desdeFecha } },
          { eliminadoEn: { gt: desdeFecha } },
        ],
      },
      select: { id: true, codigo: true, dni: true, nombres: true, apellidos: true,
                telefono: true, direccion: true, correo: true, nivelRiesgo: true,
                eliminadoEn: true, actualizadoEn: true },
      orderBy: { actualizadoEn: 'asc' },
      take: 100,
    });
  });

  // ── 3. Sincronización incremental créditos ────────────────────────────────
  await escenario('3. Incremental créditos (?desde=)', async () => {
    const [prestamos, total] = await Promise.all([
      prisma.prestamo.findMany({
        where: { actualizadoEn: { gt: desdeFecha } },
        include: {
          ruta: { select: { id: true, nombre: true, codigo: true } },
          cliente: { select: { id: true, nombres: true, apellidos: true, dni: true,
                               telefono: true, direccion: true, nivelRiesgo: true } },
          producto: { select: { id: true, nombre: true, categoria: true } },
          articuloHistorico: { select: { descripcion: true, codigoOrigen: true } },
          precioProducto: { select: { id: true, meses: true, precio: true } },
          cuotas: { select: { id: true, numeroCuota: true, estado: true,
                              fechaVencimiento: true, fechaVencimientoProrroga: true,
                              monto: true, montoPagado: true, montoInteresMora: true } },
          creadoPor: { select: { id: true, nombres: true, apellidos: true, rol: true } },
        },
        take: 100,
        orderBy: { creadoEn: 'desc' },
      }),
      prisma.prestamo.count({ where: { actualizadoEn: { gt: desdeFecha } } }),
    ]);
    return prestamos;
  });

  // ── 4. Listado normal de créditos (modo completo, 8 por página) ────────────
  const hoy = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
  await escenario('4. GET /loans modo normal (8 créditos + 8 estadísticas)', async () => {
    const [prestamos, total] = await Promise.all([
      prisma.prestamo.findMany({
        where: { eliminadoEn: null },
        include: {
          ruta: { select: { id: true, nombre: true, codigo: true } },
          cliente: { select: { id: true, nombres: true, apellidos: true, dni: true,
                               telefono: true, direccion: true, nivelRiesgo: true } },
          producto: { select: { id: true, nombre: true, categoria: true } },
          articuloHistorico: { select: { descripcion: true, codigoOrigen: true } },
          precioProducto: { select: { id: true, meses: true, precio: true } },
          cuotas: { select: { id: true, numeroCuota: true, estado: true,
                              fechaVencimiento: true, fechaVencimientoProrroga: true,
                              monto: true, montoPagado: true, montoInteresMora: true } },
          creadoPor: { select: { id: true, nombres: true, apellidos: true, rol: true } },
        },
        take: 8, skip: 0,
        orderBy: { creadoEn: 'desc' },
      }),
      prisma.prestamo.count({ where: { eliminadoEn: null } }),
    ]);
    // 8 estadísticas globales
    const whereStats = { eliminadoEn: null, estado: { notIn: ['BORRADOR', 'PENDIENTE_APROBACION'] as const } };
    await Promise.all([
      prisma.prestamo.count({ where: whereStats }),
      prisma.prestamo.count({ where: { ...whereStats, estado: 'ACTIVO' as const } }),
      prisma.prestamo.count({ where: { ...whereStats, estado: 'EN_MORA' as const } }),
      prisma.prestamo.count({ where: { ...whereStats, estado: 'INCUMPLIDO' as const } }),
      prisma.prestamo.count({ where: { ...whereStats, estado: 'PERDIDA' as const } }),
      prisma.prestamo.count({ where: { ...whereStats, estado: 'PAGADO' as const } }),
      prisma.prestamo.aggregate({ where: whereStats, _sum: { monto: true, interesTotal: true, saldoPendiente: true } }),
      prisma.prestamo.aggregate({ where: { ...whereStats, saldoPendiente: { gt: 0 }, estado: 'EN_MORA' as const }, _sum: { saldoPendiente: true } }),
    ]);
    return prestamos;
  });

  // ── 5. Proceso de mora completo ───────────────────────────────────────────
  await escenario('5. Proceso de mora — Pasos 1-3 (sin notificaciones)', async () => {
    const r1 = await prisma.cuota.updateMany({
      where: {
        estado: { in: ['PENDIENTE', 'PARCIAL'] },
        fechaVencimiento: { lt: hoy },
        prestamo: { estado: { in: ['ACTIVO', 'EN_MORA'] }, eliminadoEn: null,
                    estadoAprobacion: 'APROBADO', soloPruebaHistorica: false },
      },
      data: { estado: 'VENCIDA' },
    });
    const r2 = await prisma.prestamo.updateMany({
      where: { estado: 'ACTIVO', eliminadoEn: null, estadoAprobacion: 'APROBADO',
               soloPruebaHistorica: false, cuotas: { some: { estado: 'VENCIDA' } } },
      data: { estado: 'EN_MORA' },
    });
    return { count: r1.count + r2.count };
  });

  // ── 6. Paso 4 de mora — cursor de clientes ────────────────────────────────
  await escenario('6. Paso 4 mora — cursor clientes (50 por lote, todos los lotes)', async () => {
    let cursor: string | undefined;
    let total = 0;
    while (true) {
      const lote = await prisma.cliente.findMany({
        where: {
          enListaNegra: false,
          prestamos: { some: { estado: { in: ['ACTIVO', 'EN_MORA'] },
                               eliminadoEn: null, estadoAprobacion: 'APROBADO',
                               soloPruebaHistorica: false } },
        },
        select: {
          id: true, nivelRiesgo: true, nivelMoraNotificado: true,
          asignacionesRuta: { where: { activa: true }, take: 1,
            select: { ruta: { select: { id: true, nombre: true, zona: true,
              cobrador: { select: { id: true, nombres: true, apellidos: true } } } } } },
          prestamos: { where: { estado: { in: ['ACTIVO', 'EN_MORA'] },
                                eliminadoEn: null, estadoAprobacion: 'APROBADO',
                                soloPruebaHistorica: false },
            select: { frecuenciaPago: true, saldoPendiente: true,
              cuotas: { where: { estado: 'VENCIDA' }, orderBy: { fechaVencimiento: 'asc' },
                        take: 1, select: { fechaVencimiento: true, monto: true } } } },
        },
        orderBy: { id: 'asc' },
        take: 50,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (!lote.length) break;
      total += lote.length;
      cursor = lote[lote.length - 1].id;
      if (lote.length < 50) break;
    }
    return { count: total };
  });

  // ── 7. notifyApprovers — con y sin límite ─────────────────────────────────
  await escenario('7. notifyApprovers.findMany con take:50 (nuevo)', async () => {
    return prisma.usuario.findMany({
      where: { rol: { in: ['SUPER_ADMINISTRADOR', 'ADMIN', 'COORDINADOR', 'SUPERVISOR'] },
               estado: 'ACTIVO' },
      take: 50, select: { id: true },
    });
  });
  await escenario('7b. notifyApprovers.findMany SIN take (patrón anterior)', async () => {
    return prisma.usuario.findMany({
      where: { rol: { in: ['SUPER_ADMINISTRADOR', 'ADMIN', 'COORDINADOR', 'SUPERVISOR'] },
               estado: 'ACTIVO' },
    });
  });

  // ── 8. Concurrente: incremental créditos × 5 simultáneas ─────────────────
  await escenario('8. 5 incrementales de créditos simultáneas', async () => {
    const queries = Array.from({ length: 5 }, () =>
      prisma.prestamo.findMany({
        where: { actualizadoEn: { gt: desdeFecha } },
        include: {
          ruta: { select: { id: true, nombre: true, codigo: true } },
          cliente: { select: { id: true, nombres: true, apellidos: true, dni: true,
                               telefono: true, direccion: true, nivelRiesgo: true } },
          cuotas: { select: { id: true, numeroCuota: true, estado: true,
                              fechaVencimiento: true, monto: true, montoPagado: true } },
        },
        take: 100,
        orderBy: { creadoEn: 'desc' },
      })
    );
    const resultados = await Promise.all(queries);
    return { count: resultados.reduce((s, r) => s + r.length, 0) };
  });

  // ── 9. MALLOC_ARENA_MAX — verificar si está activo ────────────────────────
  const mallocArena = process.env.MALLOC_ARENA_MAX;
  console.log(`\nMALLOC_ARENA_MAX=${mallocArena ?? '(no definida, glibc usará default=8×CPU)'}`);
  console.log('Para prueba A/B: MALLOC_ARENA_MAX=2 node dist/main.js\n');

  await snap('final');
  await prisma.$disconnect();
  await pool.end();
}

main().catch(e => { console.error(e); process.exit(1); });
