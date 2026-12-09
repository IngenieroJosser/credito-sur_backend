/**
 * seed-accounting.ts — Script auxiliar para poblar el catálogo contable.
 *
 * Este seed ya está integrado en el seed principal (seed.ts).
 * Úsalo SOLO si necesitas repoblar las cuentas contables de forma aislada.
 *
 * Ejecución:
 *   npx ts-node -r tsconfig-paths/register src/prisma/seed-accounting.ts
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { sembrarCatalogoContable } from './catalogo-contable';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

// La lista es la de `catalogo-contable.ts`: aquí no se copia (eran dos listas
// y no decían lo mismo).

async function main() {
  console.log('🌱 Iniciando seed del catálogo contable...');

  const sembradas = await sembrarCatalogoContable(prisma);

  console.log(`✅ Catálogo contable poblado: ${sembradas} cuentas.`);
}

main()
  .catch((e) => {
    console.error('❌ Error en el seed contable:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
