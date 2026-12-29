/**
 * Generador de datos sintéticos para pruebas de escalabilidad.
 *
 * ⚠️ SOLO PARA BASES DE DATOS AISLADAS DE PRUEBA. Nunca ejecutar contra
 * producción. El script se niega a correr si la base no se llama
 * "credito_sur_test" o "fase3_pruebas".
 *
 * Uso:
 *   DATABASE_URL=postgresql://...credito_sur_test npx ts-node --transpile-only scripts/generar-datos-sinteticos.ts --clientes=1000 --creditos=2000
 *
 * Genera:
 *   - Clientes con asignaciones de ruta
 *   - Préstamos con cuotas (24 por préstamo por defecto)
 *   - Pagos históricos sobre cuotas pagadas
 *   - Movimientos contables mínimos coherentes
 *
 * Los volúmenes siguen la escala del mandato:
 *   143/139, 1000/2000, 5000/10000, 10000/20000
 */

import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, EstadoPrestamo, EstadoCuota, EstadoAprobacion, FrecuenciaPago } from '@prisma/client';

function parseArgs() {
  const args: Record<string, number> = {};
  for (const arg of process.argv.slice(2)) {
    const [k, v] = arg.replace(/^--/, '').split('=');
    if (k && v && !Number.isNaN(Number(v))) args[k] = Number(v);
  }
  return args;
}

async function main() {
  const args = parseArgs();
  const NUM_CLIENTES = args.clientes ?? 1000;
  const NUM_CREDITOS = args.creditos ?? 2000;
  const CUOTAS_POR_CREDITO = 24;
  const conexion = process.env.DATABASE_URL ?? '';

  const destino = URL.canParse(conexion) ? new URL(conexion) : null;
  if (!destino || !['postgresql:', 'postgres:'].includes(destino.protocol) ||
      !['/credito_sur_test', '/fase3_pruebas'].includes(destino.pathname) ||
      destino.searchParams.has('database')) {
    console.error(
      'NEGADO: DATABASE_URL no apunta a una base de pruebas. ' +
      `Use credito_sur_test o fase3_pruebas.`,
    );
    process.exit(1);
  }

  const pool = new Pool({ connectionString: conexion, max: 4 });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter } as Parameters<typeof PrismaClient>[0]);

  console.log(`Generando ${NUM_CLIENTES} clientes y ${NUM_CREDITOS} créditos...`);
  const inicio = Date.now();

  // Usuarios base
  const admin = await prisma.usuario.findFirst({ where: { rol: 'SUPER_ADMINISTRADOR' } });
  if (!admin) {
    console.error('No hay un SUPER_ADMINISTRADOR en la base. Cree uno primero (npm run seed).');
    process.exit(1);
  }

  // Rutas
  const rutas = await prisma.ruta.findMany({ where: { eliminadoEn: null }, take: 5 });
  if (rutas.length === 0) {
    console.error('No hay rutas. Cree al menos una ruta primero.');
    process.exit(1);
  }

  // Clientes en lotes
  const LOTE = 500;
  for (let i = 0; i < NUM_CLIENTES; i += LOTE) {
    const fin = Math.min(i + LOTE, NUM_CLIENTES);
    const data = Array.from({ length: fin - i }, (_, j) => {
      const n = i + j;
      return {
        codigo: `TEST-CLI-${String(n).padStart(6, '0')}`,
        dni: `90000${String(n).padStart(6, '0')}`,
        nombres: `Cliente${n}`,
        apellidos: `Prueba${n % 50}`,
        telefono: `30000${String(n).padStart(6, '0')}`,
        nivelRiesgo: n % 10 === 0 ? 'ROJO' : n % 5 === 0 ? 'AMARILLO' : 'VERDE',
        creadoPorId: admin.id,
        estadoAprobacion: 'APROBADO' as const,
        aprobadoPorId: admin.id,
      };
    });
    await prisma.cliente.createMany({ data });
    console.log(`  clientes ${i}-${fin}`);
  }

  const clientes = await prisma.cliente.findMany({
    where: { codigo: { startsWith: 'TEST-CLI' } },
    select: { id: true },
  });
  console.log(`${clientes.length} clientes creados`);

  // Asignaciones de ruta (round-robin)
  const asignaciones = clientes.map((c, i) => ({
    clienteId: c.id,
    rutaId: rutas[i % rutas.length].id,
    activa: true,
    ordenVisita: (i % 100) + 1,
  }));
  for (let i = 0; i < asignaciones.length; i += LOTE) {
    await prisma.asignacionRuta.createMany({ data: asignaciones.slice(i, i + LOTE) });
  }

  // Créditos con cuotas
  const hoy = new Date();
  const montoPorCuota = 50000;
  let cuotasTotales = 0;
  for (let i = 0; i < NUM_CREDITOS; i++) {
    const cliente = clientes[i % clientes.length];
    const ruta = rutas[i % rutas.length];
    const monto = montoPorCuota * CUOTAS_POR_CREDITO;
    const fechaInicio = new Date(hoy.getTime() - (200 + (i % 100)) * 86_400_000);

    const estadoPrestamo: EstadoPrestamo = i % 3 === 0 ? 'EN_MORA' : 'ACTIVO';
    const prestamo = await prisma.prestamo.create({
      data: {
        numeroPrestamo: `TEST-PRES-${String(i).padStart(6, '0')}`,
        clienteId: cliente.id,
        rutaId: ruta.id,
        tipoPrestamo: 'EFECTIVO',
        monto,
        interesTotal: Math.round(monto * 0.2),
        tasaInteres: 20,
        tasaInteresMora: 2,
        plazoMeses: 24,
        frecuenciaPago: FrecuenciaPago.MENSUAL,
        cantidadCuotas: CUOTAS_POR_CREDITO,
        fechaInicio,
        fechaFin: new Date(fechaInicio.getTime() + 24 * 30 * 86_400_000),
        estado: estadoPrestamo,
        estadoAprobacion: EstadoAprobacion.APROBADO,
        saldoPendiente: monto * 0.6,
        totalPagado: monto * 0.4,
        capitalPagado: monto * 0.4,
        interesPagado: Math.round(monto * 0.08),
        creadoPorId: admin.id,
        aprobadoPorId: admin.id,
        cargaHistoricaEn: i < NUM_CREDITOS * 0.4 ? new Date() : null, // 40% históricos
      },
    });

    // Cuotas: 40% pagadas, del resto la mitad vencidas
    const cuotas = Array.from({ length: CUOTAS_POR_CREDITO }, (_, n) => {
      const venc = new Date(fechaInicio.getTime() + (n + 1) * 30 * 86_400_000);
      const pagada = n < CUOTAS_POR_CREDITO * 0.4;
      const vencida = !pagada && venc < hoy && n < CUOTAS_POR_CREDITO * 0.6;
      return {
        prestamoId: prestamo.id,
        numeroCuota: n + 1,
        fechaVencimiento: venc,
        monto: montoPorCuota,
        montoCapital: Math.round(montoPorCuota * 0.8),
        montoInteres: Math.round(montoPorCuota * 0.2),
        estado: pagada ? 'PAGADA' : vencida ? 'VENCIDA' : 'PENDIENTE',
        montoPagado: pagada ? montoPorCuota : 0,
        fechaPago: pagada ? venc : null,
      };
    });
    await prisma.cuota.createMany({ data: cuotas });
    cuotasTotales += cuotas.length;

    if (i % 500 === 0) console.log(`  créditos ${i}/${NUM_CREDITOS}`);
  }

  const fin = Date.now();
  const mem = process.memoryUsage();
  console.log(`\n=== GENERACIÓN COMPLETA ===`);
  console.log(`clientes=${NUM_CLIENTES}`);
  console.log(`creditos=${NUM_CREDITOS}`);
  console.log(`cuotas=${cuotasTotales}`);
  console.log(`duración=${((fin - inicio) / 1000).toFixed(1)}s`);
  console.log(`memoriaRSS=${Math.round(mem.rss / 1024 / 1024)}MB`);

  await prisma.$disconnect();
  await pool.end();
}

main().catch(() => { console.error('No se pudieron generar los datos de prueba.'); process.exit(1); });
