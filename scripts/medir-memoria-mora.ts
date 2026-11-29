/**
 * Mide consumo de memoria del proceso de mora sobre la base de prueba.
 * DATABASE_URL=postgresql://postgres@127.0.0.1:5433/credito_sur_test npx ts-node --transpile-only scripts/medir-memoria-mora.ts
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('dotenv').config();
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

async function main() {
  const url = process.env.DATABASE_URL ?? '';
  if (!url.includes('credito_sur_test') && !url.includes('fase3_pruebas')) {
    console.error('Solo para bases de prueba.'); process.exit(1);
  }

  const pool = new Pool({ connectionString: url, max: 5 });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter } as Parameters<typeof PrismaClient>[0]);

  function memMB() {
    const m = process.memoryUsage();
    return { rss: Math.round(m.rss / 1024 / 1024), heap: Math.round(m.heapUsed / 1024 / 1024) };
  }

  const hoy = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
  const LOTE = 50;

  console.log('=== MEDICIÓN PROCESO DE MORA ===');
  const m0 = memMB();
  console.log(`Inicio: RSS=${m0.rss}MB heap=${m0.heap}MB`);

  // Paso 1 — updateMany cuotas
  const t1 = Date.now();
  const r1 = await prisma.cuota.updateMany({
    where: {
      estado: { in: ['PENDIENTE', 'PARCIAL'] },
      fechaVencimiento: { lt: hoy },
      prestamo: { estado: { in: ['ACTIVO', 'EN_MORA'] }, eliminadoEn: null, estadoAprobacion: 'APROBADO', soloPruebaHistorica: false },
    },
    data: { estado: 'VENCIDA' },
  });
  console.log(`Paso1 ${Date.now() - t1}ms — ${r1.count} cuotas → VENCIDA | RSS=${memMB().rss}MB`);

  // Paso 2 — updateMany préstamos
  const t2 = Date.now();
  const r2 = await prisma.prestamo.updateMany({
    where: {
      estado: 'ACTIVO', eliminadoEn: null, estadoAprobacion: 'APROBADO', soloPruebaHistorica: false,
      cuotas: { some: { estado: 'VENCIDA' } },
    },
    data: { estado: 'EN_MORA' },
  });
  console.log(`Paso2 ${Date.now() - t2}ms — ${r2.count} préstamos → EN_MORA | RSS=${memMB().rss}MB`);

  // Paso 4 sin cursor — carga toda la tabla en RAM (patrón anterior)
  const t4a = Date.now();
  const todosClientes = await prisma.cliente.findMany({
    where: {
      enListaNegra: false,
      prestamos: { some: { estado: { in: ['ACTIVO', 'EN_MORA'] }, eliminadoEn: null, estadoAprobacion: 'APROBADO', soloPruebaHistorica: false } },
    },
    select: { id: true, nivelRiesgo: true, nivelMoraNotificado: true },
  });
  const mTodos = memMB();
  console.log(`Paso4 SIN cursor ${Date.now() - t4a}ms — ${todosClientes.length} clientes en RAM | RSS=${mTodos.rss}MB heap=${mTodos.heap}MB`);

  // Forzar liberación antes del cursor
  (todosClientes as unknown[]).length = 0;

  // Paso 4 con cursor — lotes de 50
  const t4b = Date.now();
  let cursor: string | undefined;
  let totalProcessed = 0;
  let lotes = 0;
  while (true) {
    const lote = await prisma.cliente.findMany({
      where: {
        enListaNegra: false,
        prestamos: { some: { estado: { in: ['ACTIVO', 'EN_MORA'] }, eliminadoEn: null, estadoAprobacion: 'APROBADO', soloPruebaHistorica: false } },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: LOTE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (!lote.length) break;
    lotes++;
    totalProcessed += lote.length;
    cursor = lote[lote.length - 1].id;
    if (lote.length < LOTE) break;
  }
  const mCursor = memMB();
  console.log(`Paso4 CON cursor ${Date.now() - t4b}ms — ${totalProcessed} clientes en ${lotes} lotes | RSS=${mCursor.rss}MB heap=${mCursor.heap}MB`);

  console.log('\n=== RESUMEN ===');
  console.log(`RSS inicio:          ${m0.rss}MB`);
  console.log(`RSS tras findMany:   ${mTodos.rss}MB  delta=+${mTodos.rss - m0.rss}MB`);
  console.log(`RSS tras cursor:     ${mCursor.rss}MB  delta=+${mCursor.rss - m0.rss}MB`);
  console.log(`Delta heap cursor vs sin cursor: ${mCursor.heap - mTodos.heap}MB`);

  await prisma.$disconnect();
  await pool.end();
}

main().catch(e => { console.error(e); process.exit(1); });
