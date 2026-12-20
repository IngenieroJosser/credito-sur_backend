import 'dotenv/config';
import { PrismaClient, RolUsuario, EstadoUsuario } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import * as argon2 from 'argon2';
import { sembrarCatalogoContable } from './catalogo-contable';
import { CATALOGO_PERMISOS, PERMISOS_POR_ROL_DEFECTO } from './catalogo-permisos';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

const adapter = new PrismaPg(pool);

const prisma = new PrismaClient({
  adapter,
});

//  FUNCIONES DE CREACIÓN
async function crearSuperadministradorInicial() {
  const correo = 'superadmin@creditosur.com';

  const usuarioExistente = await prisma.usuario.findUnique({
    where: { correo },
  });

  if (usuarioExistente) {
    console.log(
      `[SEED] Superadministrador ya existe - manteniendo contraseña actual`,
    );
    await prisma.usuario.update({
      where: { correo },
      data: {
        nombres: 'Super',
        apellidos: 'Administrador',
        // NO actualizar hashContrasena para mantener la contraseña existente
        rol: RolUsuario.SUPER_ADMINISTRADOR,
        estado: EstadoUsuario.ACTIVO,
      },
    });
    console.log(
      `[SEED] Superadministrador actualizado - contraseña sin cambios`,
    );
    return usuarioExistente;
  }

  const hashContrasena = await argon2.hash('SuperAdmin123!');
  const superadministrador = await prisma.usuario.create({
    data: {
      correo,
      hashContrasena,
      nombres: 'Super',
      apellidos: 'Administrador',
      rol: RolUsuario.SUPER_ADMINISTRADOR,
      estado: EstadoUsuario.ACTIVO,
    },
  });
  console.log(
    `[SEED] Superadministrador creado con id: ${superadministrador.id}`,
  );

  return superadministrador;
}

async function crearAdministradorInicial() {
  const correo = 'admin@creditosur.com';

  const usuarioExistente = await prisma.usuario.findUnique({
    where: { correo },
  });

  if (usuarioExistente) {
    console.log(
      `[SEED] Administrador ya existe - manteniendo contraseña actual`,
    );
    const administradorActualizado = await prisma.usuario.update({
      where: { correo },
      data: {
        nombres: 'Admin',
        apellidos: 'General',
        // NO actualizar hashContrasena para mantener la contraseña existente
        rol: RolUsuario.ADMIN,
        estado: EstadoUsuario.ACTIVO,
      },
    });
    console.log(`[SEED] Administrador actualizado - contraseña sin cambios`);
    return administradorActualizado;
  }

  const hashContrasena = await argon2.hash('Admin123!');
  const administrador = await prisma.usuario.create({
    data: {
      correo,
      hashContrasena,
      nombres: 'Admin',
      apellidos: 'General',
      rol: RolUsuario.ADMIN,
      estado: EstadoUsuario.ACTIVO,
    },
  });
  console.log(`[SEED] Administrador creado con id: ${administrador.id}`);

  return administrador;
}

async function crearUsuarioPorRol(
  correo: string,
  nombres: string,
  apellidos: string,
  rol: RolUsuario,
  password?: string,
) {
  const existente = await prisma.usuario.findUnique({
    where: { correo },
  });

  const hashContrasena = await argon2.hash(password ?? `${rol}_1234`);

  if (existente) {
    console.log(
      `[SEED] Usuario ${rol} ya existe (${correo}) - manteniendo contraseña actual`,
    );
    const usuarioActualizado = await prisma.usuario.update({
      where: { correo },
      data: {
        nombres,
        apellidos,
        rol,
        estado: EstadoUsuario.ACTIVO,
        // NO actualizar hashContrasena para mantener la contraseña existente
      },
    });
    console.log(
      `[SEED] Usuario ${rol} actualizado (${correo}) - contraseña sin cambios`,
    );

    return usuarioActualizado;
  }

  const usuario = await prisma.usuario.create({
    data: {
      correo,
      hashContrasena,
      nombres,
      apellidos,
      rol,
      estado: EstadoUsuario.ACTIVO,
    },
  });
  console.log(`[SEED] Usuario ${rol} creado (${correo})`);

  return usuario;
}

async function crearCatalogoContable() {
  console.log('[SEED] Iniciando seed del catálogo contable...');

  /*
   * La lista vive en `catalogo-contable.ts` y aquí NO se copia.
   *
   * Estaba copiada, y la copia se quedó con 26 cuentas de 32: faltaban `1.5`,
   * `3.4` y `5.1` —las de la venta de artículo con costo— y `1.6.1`, y
   * `JournalLine.accountCode` es clave ajena contra `Account.code`, así que en
   * una instalación nueva esa venta fallaba por clave ajena.
   */
  const sembradas = await sembrarCatalogoContable(prisma);

  console.log(`[SEED] Catálogo contable poblado: ${sembradas} cuentas.`);
}

//  SEED PRINCIPAL
async function main() {
  console.log('Iniciando seed de usuarios...');

  await crearSuperadministradorInicial();
  await crearAdministradorInicial();

  await crearUsuarioPorRol(
    'coordinador@credisur.com',
    'Coordinador',
    'General',
    RolUsuario.COORDINADOR,
  );

  await crearUsuarioPorRol(
    'supervisor@credisur.com',
    'Supervisor',
    'Operativo',
    RolUsuario.SUPERVISOR,
    'Supervisor123!',
  );

  await crearUsuarioPorRol(
    'cobrador@credisur.com',
    'Cobrador',
    'Principal',
    RolUsuario.COBRADOR,
    'Cobrador123!',
  );

  await crearUsuarioPorRol(
    'ventas@credisur.com',
    'Vendedor',
    'Principal',
    RolUsuario.PUNTO_DE_VENTA,
    'Ventas123!',
  );

  await crearUsuarioPorRol(
    'contador@credisur.com',
    'Contador',
    'General',
    RolUsuario.CONTADOR,
    'Contador123!',
  );

  console.log('Iniciando seed de Roles y Permisos...');
  await seedRolesYPermisos();

  await crearCatalogoContable();

  console.log('Seed de usuarios y contabilidad finalizado correctamente');
}

export async function seedRolesYPermisos() {
  const permisos = CATALOGO_PERMISOS;

  // Upsert Permisos
  for (const p of permisos) {
    await prisma.permiso.upsert({
      where: { modulo_accion: { modulo: p.modulo, accion: p.accion } },
      update: p,
      create: p,
    });
  }
  console.log('Permisos sincronizados.');

  // 2. Definir Roles Base con permisos mapeados
  const roles = [
    {
      nombre: 'SUPER_ADMINISTRADOR',
      descripcion: 'Control total del sistema',
      esSistema: true,
      rutaDefault: '/admin',
      
    },
    {
      nombre: 'ADMIN',
      descripcion: 'Administrador General',
      esSistema: true,
      rutaDefault: '/admin',
      
    },
    {
      nombre: 'COORDINADOR',
      descripcion: 'Gesti\u00f3n operativa',
      esSistema: true,
      rutaDefault: '/coordinador',
      
    },
    {
      nombre: 'SUPERVISOR',
      descripcion: 'Supervisi\u00f3n de campo',
      esSistema: true,
      rutaDefault: '/supervisor',
      
    },
    {
      nombre: 'COBRADOR',
      descripcion: 'Operaciones de campo',
      esSistema: true,
      rutaDefault: '/cobranzas',
      
    },
    {
      nombre: 'CONTADOR',
      descripcion: 'Gesti\u00f3n financiera',
      esSistema: true,
      rutaDefault: '/contable',
      
    },
    {
      nombre: 'PUNTO_DE_VENTA',
      descripcion: 'Ventas de artículos (crédito y contado)',
      esSistema: true,
      rutaDefault: '/punto-de-venta',
      
    },
  ];

  // Upsert Roles y Asignar Permisos
  const allPermisos = await prisma.permiso.findMany();

  for (const r of roles) {
    const rol = await prisma.rol.upsert({
      where: { nombre: r.nombre },
      update: {
        descripcion: r.descripcion,
        esSistema: r.esSistema,
        rutaDefault: r.rutaDefault,
      },
      create: {
        nombre: r.nombre,
        descripcion: r.descripcion,
        esSistema: r.esSistema,
        rutaDefault: r.rutaDefault,
      },
    });

    const accionesRol = PERMISOS_POR_ROL_DEFECTO[r.nombre] ?? [];
    let permisosIds: string[] = [];
    if (accionesRol.includes('all')) {
      permisosIds = allPermisos.map((p) => p.id);
    } else {
      permisosIds = allPermisos
        .filter((p) => accionesRol.includes(p.accion))
        .map((p) => p.id);
    }

    // Limpiar permisos existentes
    await prisma.rolPermiso.deleteMany({ where: { rolId: rol.id } });

    // Asignar nuevos
    if (permisosIds.length > 0) {
      await prisma.rolPermiso.createMany({
        data: permisosIds.map((pid) => ({ rolId: rol.id, permisoId: pid })),
      });
    }

    // VINCULAR USUARIOS CON ROLES DINÁMICOS
    const usuariosConRol = await prisma.usuario.findMany({
      where: { rol: r.nombre as RolUsuario },
    });

    for (const usuario of usuariosConRol) {
      await prisma.asignacionRolUsuario.upsert({
        where: {
          usuarioId_rolId: {
            usuarioId: usuario.id,
            rolId: rol.id,
          },
        },
        create: {
          usuarioId: usuario.id,
          rolId: rol.id,
        },
        update: {},
      });
    }
  }
  console.log('Roles y permisos asignados y vinculados a usuarios.');
}

//  EJECUCIÓN

// Solo corre cuando se invoca directamente (`npm run seed` / ts-node seed.ts);
// los scripts que importan `seedRolesYPermisos` no disparan el seed completo.
if (require.main === module) {
  main()
    .catch((error) => {
      console.error('Error ejecutando el seed:', error);
      process.exit(1);
    })
    .finally(async () => {
      await prisma.$disconnect();
      await pool.end();
    });
}

export { prisma, pool };
