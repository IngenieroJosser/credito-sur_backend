import { SincronizarPermisosArranque } from './sincronizar-permisos-arranque';
import {
  CATALOGO_PERMISOS,
  PERMISOS_POR_ROL_DEFECTO,
} from '../prisma/catalogo-permisos';

/*
 * La sincronización de arranque es ADITIVA a propósito: en producción los
 * roles pueden tener permisos personalizados hechos desde la matriz y un
 * `deleteMany` como el del seed los borraría. Estas pruebas fijan eso:
 * crea lo que falta y nunca borra.
 */
const hacerPrisma = () => ({
  permiso: {
    upsert: jest.fn().mockResolvedValue({}),
    findMany: jest.fn().mockResolvedValue(
      CATALOGO_PERMISOS.map((p, i) => ({ id: `perm-${i}`, accion: p.accion })),
    ),
  },
  rol: {
    upsert: jest.fn().mockImplementation(({ where }) =>
      Promise.resolve({ id: `rol-${where.nombre}`, nombre: where.nombre }),
    ),
    // Sin roles en la comprobación previa: la base se considera incompleta
    // y la sincronización corre.
    findMany: jest.fn().mockResolvedValue([]),
  },
  rolPermiso: {
    findMany: jest.fn().mockResolvedValue([]),
    createMany: jest.fn().mockResolvedValue({ count: 0 }),
    // Si alguien reintroduce un borrado, este mock lo delata.
    deleteMany: jest.fn(),
  },
  usuario: {
    findMany: jest.fn().mockResolvedValue([]),
  },
  asignacionRolUsuario: {
    upsert: jest.fn().mockResolvedValue({}),
  },
});

const ejecutar = (service: SincronizarPermisosArranque) =>
  (service as unknown as { ejecutar: () => Promise<void> }).ejecutar();

describe('SincronizarPermisosArranque', () => {
  it('hace upsert de todo el catálogo de permisos', async () => {
    const prisma = hacerPrisma();
    await ejecutar(new SincronizarPermisosArranque(prisma as never));

    expect(prisma.permiso.upsert).toHaveBeenCalledTimes(CATALOGO_PERMISOS.length);
  });

  it('crea los vínculos rol-permiso que faltan sin borrar los existentes', async () => {
    const prisma = hacerPrisma();
    // El rol ADMIN ya tiene 'dashboard'; el resto debe agregarse.
    prisma.rolPermiso.findMany.mockImplementation(({ where }) =>
      Promise.resolve(
        where.permisoId.in.includes('perm-0')
          ? [{ permisoId: 'perm-0' }]
          : [],
      ),
    );
    prisma.rolPermiso.createMany.mockResolvedValue({ count: 5 });

    await ejecutar(new SincronizarPermisosArranque(prisma as never));

    expect(prisma.rolPermiso.deleteMany).not.toHaveBeenCalled();
    const llamadas = prisma.rolPermiso.createMany.mock.calls.map(
      (c) => c[0].data as { permisoId: string }[],
    );
    const todosLosIds = llamadas.flat().map((d) => d.permisoId);
    // 'perm-0' (dashboard) ya existía: no puede volver a crearse.
    expect(todosLosIds).not.toContain('perm-0');
    // Y sí se crearon vínculos para los demás permisos del rol.
    expect(todosLosIds.length).toBeGreaterThan(0);
  });

  it('SUPER_ADMINISTRADOR recibe el catálogo completo', async () => {
    const prisma = hacerPrisma();
    await ejecutar(new SincronizarPermisosArranque(prisma as never));

    const llamadaSuper = prisma.rolPermiso.createMany.mock.calls.find(
      (c) => c[0].data.length === CATALOGO_PERMISOS.length,
    );
    expect(llamadaSuper).toBeDefined();
  });

  it('con el catálogo ya completo y los roles llenos no escribe nada', async () => {
    const prisma = hacerPrisma();
    // Todos los permisos del catálogo existen y cada rol tiene los suyos.
    prisma.rol.findMany.mockResolvedValue(
      Object.keys(PERMISOS_POR_ROL_DEFECTO).map((nombre) => ({
        nombre,
        permisos: CATALOGO_PERMISOS.map((p) => ({ permiso: { accion: p.accion } })),
      })),
    );

    await ejecutar(new SincronizarPermisosArranque(prisma as never));

    expect(prisma.permiso.upsert).not.toHaveBeenCalled();
    expect(prisma.rolPermiso.createMany).not.toHaveBeenCalled();
    expect(prisma.asignacionRolUsuario.upsert).not.toHaveBeenCalled();
  });
});
