/**
 * Script de medición de rendimiento real del proceso de mora y consultas clave.
 *
 * ⚠️ SOLO PARA BASES DE DATOS DE PRUEBA O STAGING. No ejecutar contra producción.
 *
 * Mide:
 *   - RSS y heap antes y después del proceso de mora
 *   - Tiempo de ejecución de cada paso
 *   - Número de registros procesados
 *   - Tiempo de respuesta de las consultas del dashboard
 *   - Tiempo del findMany de clientes sin y con cursor
 *
 * Uso:
 *   DATABASE_URL=postgresql://...test npx ts-node --transpile-only scripts/medir-rendimiento.ts
 *
 * Salida: JSON con métricas para comparar antes/después de las optimizaciones.
 */

import 'dotenv/config';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter } as Parameters<typeof PrismaClient>[0]);

function memMB() {
  const m = process.memoryUsage();
  return {
    rss: Math.round(m.rss / 1024 / 1024),
    heap: Math.round(m.heapUsed / 1024 / 1024),
    heapTotal: Math.round(m.heapTotal / 1024 / 1024),
  };
}

async function medir<T>(nombre: string, fn: () => Promise<T>): Promise<{ resultado: T; ms: number }> {
  const t0 = Date.now();
  const resultado = await fn();
  const ms = Date.now() - t0;
  console.log(`  ${nombre}: ${ms}ms`);
  return { resultado, ms };
}

async function main() {
  const url = process.env.DATABASE_URL ?? '';
  const esBdProduccion = url.includes('neon.tech') && !url.includes('test') && !url.includes('prueba');
  if (esBdProduccion) {
    console.error('⛔ Detectada posible base de PRODUCCIÓN. Use una base de test.');
    process.exit(1);
  }

  const hoyKey = new Date().toISOString().slice(0, 10);
  const hoy = new Date(`${hoyKey}T00:00:00.000Z`);

  console.log('=== DIAGNÓSTICO PRE-MEDICIÓN ===');
  const memInicio = memMB();
  console.log(`Memoria inicial: RSS=${memInicio.rss}MB heap=${memInicio.heap}MB`);

  // 1. Conteos base
  const { resultado: conteos } = await medir('conteos base', async () => {
    const [tp, tc, tcu, pact, pmora, cvenc] = await Promise.all([
      prisma.prestamo.count({ where: { eliminadoEn: null } }),
      prisma.cliente.count({ where: { eliminadoEn: null } }),
      prisma.cuota.count(),
      prisma.prestamo.count({ where: { estado: 'ACTIVO', eliminadoEn: null } }),
      prisma.prestamo.count({ where: { estado: 'EN_MORA', eliminadoEn: null } }),
      prisma.cuota.count({ where: { estado: 'VENCIDA' } }),
    ]);
    return { totalPrestamos: tp, totalClientes: tc, totalCuotas: tcu, activos: pact, enMora: pmora, vencidas: cvenc };
  });
  console.log('  Conteos:', JSON.stringify(conteos));

  // 2. Paso 1 de mora (simulado con DRY RUN — sin writes)
  const { ms: msPaso1 } = await medir('PLAN Paso 1 (cuotas vencidas pendientes)', async () => {
    return prisma.cuota.count({
      where: {
        estado: { in: ['PENDIENTE', 'PARCIAL'] },
        fechaVencimiento: { lt: hoy },
        prestamo: { estado: { in: ['ACTIVO', 'EN_MORA'] }, eliminadoEn: null, estadoAprobacion: 'APROBADO', soloPruebaHistorica: false },
      },
    });
  });

  // 3. findMany sin cursor (problema anterior)
  const { ms: msFindManySinCursor } = await medir('findMany clientes SIN cursor (carga total)', async () => {
    return prisma.cliente.findMany({
      where: {
        enListaNegra: false,
        prestamos: { some: { estado: { in: ['ACTIVO', 'EN_MORA'] }, eliminadoEn: null, estadoAprobacion: 'APROBADO', soloPruebaHistorica: false } },
      },
      select: { id: true, nivelRiesgo: true, nivelMoraNotificado: true, prestamos: { where: { estado: { in: ['ACTIVO','EN_MORA'] }, eliminadoEn: null, estadoAprobacion: 'APROBADO', soloPruebaHistorica: false }, select: { frecuenciaPago: true, cuotas: { where: { estado: 'VENCIDA' }, take: 1, select: { fechaVencimiento: true } } } } },
    });
  });

  // 4. findMany primer lote con cursor (optimización)
  const { ms: msPrimerLote } = await medir('findMany clientes primer lote (cursor, take=50)', async () => {
    return prisma.cliente.findMany({
      where: {
        enListaNegra: false,
        prestamos: { some: { estado: { in: ['ACTIVO', 'EN_MORA'] }, eliminadoEn: null, estadoAprobacion: 'APROBADO', soloPruebaHistorica: false } },
      },
      select: { id: true, nivelRiesgo: true, nivelMoraNotificado: true, prestamos: { where: { estado: { in: ['ACTIVO','EN_MORA'] }, eliminadoEn: null, estadoAprobacion: 'APROBADO', soloPruebaHistorica: false }, select: { frecuenciaPago: true, cuotas: { where: { estado: 'VENCIDA' }, take: 1, select: { fechaVencimiento: true } } } } },
      orderBy: { id: 'asc' },
      take: 50,
    });
  });

  // 5. updateMany para préstamos a EN_MORA (Paso 2 optimizado)
  const { ms: msPaso2Plan } = await medir('PLAN Paso 2 (préstamos a EN_MORA)', async () => {
    return prisma.prestamo.count({
      where: { estado: 'ACTIVO', eliminadoEn: null, estadoAprobacion: 'APROBADO', soloPruebaHistorica: false, cuotas: { some: { estado: 'VENCIDA' } } },
    });
  });

  // 6. Dashboard queries
  const { ms: msDashboard } = await medir('dashboard: todas las consultas', async () => {
    const start = new Date(new Date().getTime() - 30 * 86_400_000);
    const end = new Date();
    return Promise.all([
      prisma.aprobacion.count({ where: { estado: 'PENDIENTE' } }),
      prisma.prestamo.aggregate({ where: { creadoEn: { gte: start, lte: end }, estado: { in: ['ACTIVO','PAGADO','EN_MORA'] }, eliminadoEn: null }, _sum: { monto: true } }),
      prisma.prestamo.aggregate({ where: { eliminadoEn: null, estado: { in: ['ACTIVO','EN_MORA'] } }, _sum: { saldoPendiente: true } }),
    ]);
  });

  const memFin = memMB();
  console.log(`\n=== RESUMEN MEDICIÓN ===`);
  console.log(JSON.stringify({
    base: { ...conteos },
    tiempos_ms: {
      paso1_plan: msPaso1,
      paso2_plan: msPaso2Plan,
      findMany_sin_cursor: msFindManySinCursor,
      findMany_primer_lote_50: msPrimerLote,
      dashboard: msDashboard,
    },
    mejora_paso4: `${((msFindManySinCursor / msPrimerLote) || 0).toFixed(1)}x más lento sin cursor`,
    memoria: { inicio: memInicio, fin: memFin, deltaRSS: memFin.rss - memInicio.rss },
  }, null, 2));

  await prisma.$disconnect();
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
