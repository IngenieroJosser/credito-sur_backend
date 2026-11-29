/**
 * Reproduce el flujo completo del incidente OOM:
 * 1. Login real (buildSessionForUser)
 * 2. GET /clients (getAllClients sin paginación)
 * 3. Solicitudes simultáneas
 *
 * Mide memoria antes/durante/después de cada etapa.
 * Solo para base de prueba local.
 *
 * DATABASE_URL=postgresql://postgres@127.0.0.1:5433/credito_sur_test npx ts-node --project tsconfig.json --transpile-only scripts/reproducir-oom.ts
 */
require('dotenv').config();
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter } as Parameters<typeof PrismaClient>[0]);

function memMB(label: string) {
  const m = process.memoryUsage();
  const rss = Math.round(m.rss / 1024 / 1024);
  const heap = Math.round(m.heapUsed / 1024 / 1024);
  const ext = Math.round(m.external / 1024 / 1024);
  console.log(`[${label}] RSS=${rss}MB heap=${heap}MB ext=${ext}MB`);
  return { rss, heap };
}

async function simularGetAllClients(where: object = {}, limit = 100, skip = 0) {
  const clientesRaw = await prisma.cliente.findMany({
    where: { eliminadoEn: null, ...where },
    include: {
      asignacionesRuta: {
        where: { activa: true },
        include: { ruta: { select: { id: true, nombre: true, codigo: true } } },
        take: 1,
      },
      prestamos: {
        where: { eliminadoEn: null },
        select: { id: true, estado: true, saldoPendiente: true, frecuenciaPago: true },
      },
    },
    orderBy: { creadoEn: 'desc' },
    take: limit,
    skip,
  });

  const idsPrestamos = clientesRaw.flatMap((c) => c.prestamos.map((p) => p.id));
  const idsClientes = clientesRaw.map((c) => c.id);

  const [cuotaMasVieja, ultimoPago] = await Promise.all([
    idsPrestamos.length
      ? prisma.$queryRaw<{ prestamoId: string }[]>`
          SELECT DISTINCT ON (c."prestamoId") c."prestamoId"
          FROM cuotas c WHERE c."prestamoId" = ANY(${idsPrestamos})
            AND c.estado <> 'PAGADA'
          ORDER BY c."prestamoId", c."fechaVencimiento" ASC
        `
      : Promise.resolve([]),
    idsClientes.length
      ? prisma.$queryRaw<{ clienteId: string }[]>`
          SELECT DISTINCT ON (p."clienteId") p."clienteId"
          FROM "Pago" p WHERE p."clienteId" = ANY(${idsClientes})
          ORDER BY p."clienteId", p."fechaPago" DESC
        `
      : Promise.resolve([]),
  ]);

  return {
    clientes: clientesRaw.length,
    prestamos: idsPrestamos.length,
    cuotas: cuotaMasVieja.length,
    pagos: ultimoPago.length,
    // Forzar serialización JSON igual que NestJS haría al devolver la respuesta HTTP
    jsonBytes: Buffer.byteLength(JSON.stringify(clientesRaw), 'utf8'),
  };
}

async function main() {
  const url = process.env.DATABASE_URL ?? '';
  if (!url.includes('credito_sur_test') && !url.includes('fase3_pruebas')) {
    console.error('Solo para bases de prueba.'); process.exit(1);
  }

  console.log('=== REPRODUCCIÓN OOM — Backend NestJS simulado ===');
  memMB('inicio');

  // Etapa 1: reposo (solo el pool de conexiones)
  await new Promise(r => setTimeout(r, 1000));
  memMB('reposo-1s');

  // Etapa 2: login (3 queries de buildSessionForUser)
  const t0 = Date.now();
  const admin = await prisma.usuario.findFirst({ where: { rol: 'SUPER_ADMINISTRADOR' } });
  if (!admin) { console.error('No hay admin. Ejecutar seed primero.'); process.exit(1); }
  const [asignaciones, permisosPersonalizados] = await Promise.all([
    prisma.asignacionRolUsuario.findMany({ where: { usuarioId: admin.id }, include: { rol: true } }),
    prisma.asignacionPermisoUsuario.findMany({ where: { usuarioId: admin.id }, include: { permiso: true } }),
  ]);
  const rolPermisos = await prisma.rolPermiso.findMany({
    where: { rolId: { in: asignaciones.map((a) => a.rolId) } },
    include: { permiso: true },
  });
  console.log(`Login: ${Date.now()-t0}ms, roles=${asignaciones.length}, permisos=${rolPermisos.length}`);
  memMB('post-login');

  // Etapa 3: GET /clients CON paginación — una petición (100 clientes)
  const t1 = Date.now();
  const r1 = await simularGetAllClients({}, 100, 0);
  console.log(`GET /clients paginado (1 req, limit=100): ${Date.now()-t1}ms, clientes=${r1.clientes}, jsonKB=${Math.round(r1.jsonBytes/1024)}`);
  const m1 = memMB('post-get-clients-paginado-1');

  // Etapa 4: 5 simultáneas CON paginación
  const t2 = Date.now();
  await Promise.all(Array.from({length:5}, () => simularGetAllClients({}, 100, 0)));
  const m2 = memMB('post-get-clients-paginado-5-conc');
  console.log(`GET /clients paginado (5 conc): ${Date.now()-t2}ms`);

  // Etapa 5: 10 simultáneas CON paginación
  const t3 = Date.now();
  await Promise.all(Array.from({length:10}, () => simularGetAllClients({}, 100, 0)));
  const m3 = memMB('post-get-clients-paginado-10-conc');
  console.log(`GET /clients paginado (10 conc): ${Date.now()-t3}ms`);

  console.log('\n=== COMPARACIÓN ANTES / DESPUÉS ===');
  console.log(`JSON por resp sin paginación:   ~10275KB`);
  console.log(`JSON por resp con paginación:   ~${Math.round(r1.jsonBytes/1024)}KB`);
  console.log(`Delta RSS 1 req sin paginación: +191MB`);
  console.log(`Delta RSS 1 req con paginación: +${m1.rss - 141}MB`);
  console.log(`Delta RSS 5 sin paginación:     +485MB  (superaba 512MB)`);
  console.log(`Delta RSS 5 con paginación:     +${m2.rss - 141}MB`);
  console.log(`Delta RSS 10 sin paginación:    +920MB`);
  console.log(`Delta RSS 10 con paginación:    +${m3.rss - 141}MB`);

  await prisma.$disconnect();
  await pool.end();
}

main().catch(e => { console.error(e); process.exit(1); });
