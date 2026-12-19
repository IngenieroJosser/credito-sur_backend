/**
 * Siembra SOLO roles, permisos y su vinculación con usuarios existentes.
 *
 * Existe porque la base de producción quedó sin las tablas `roles`,
 * `permisos`, `roles_permisos` y `asignaciones_roles_usuarios` pobladas:
 * todo usuario iniciaba sesión con `permisos: []` y `sidebar: []`. El menú
 * se salvaba por el fallback estático del frontend, pero los permisos
 * granulares (backup, importaciones, archivados) no protegían nada.
 *
 * Es idempotente: hace upsert de permisos y roles, recrea `roles_permisos`
 * y vincula cada usuario por su enum `rol`. No toca usuarios, clientes,
 * créditos ni contabilidad — para eso está `npm run seed` completo.
 *
 * Uso:
 *   DATABASE_URL="postgresql://.../credito_sur" npx ts-node -r tsconfig-paths/register scripts/seed-roles-permisos.ts
 */
import 'dotenv/config';
import { seedRolesYPermisos, prisma, pool } from '../src/prisma/seed';

async function main() {
  console.log('[seed-roles] Sincronizando permisos, roles y asignaciones...');
  await seedRolesYPermisos();

  const [permisos, roles, rolesPermisos, asignaciones] = await Promise.all([
    prisma.permiso.count(),
    prisma.rol.count(),
    prisma.rolPermiso.count(),
    prisma.asignacionRolUsuario.count(),
  ]);
  console.log(
    `[seed-roles] Listo: ${permisos} permisos, ${roles} roles, ` +
      `${rolesPermisos} roles_permisos, ${asignaciones} asignaciones de usuario.`,
  );
}

main()
  .catch((error) => {
    console.error('[seed-roles] Error:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
