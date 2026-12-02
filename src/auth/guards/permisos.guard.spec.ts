import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolUsuario } from '@prisma/client';
import { PermisosGuard } from './permisos.guard';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Frontera de seguridad: decide quién entra a un módulo según la matriz de
 * permisos. Se prueba explícitamente porque un fallo aquí abre módulos enteros
 * a quien no debería verlos: `archivados` (recuperar clientes y créditos
 * borrados), `importaciones` (carga masiva) y `backup`, que descarga la base
 * entera.
 *
 * ── Qué cambió, y por qué estas pruebas se reescribieron ──────────────────
 *
 * El guardia comparaba contra `usuario.permisos`, que venía del TOKEN. El
 * token se firma al iniciar sesión y vive ocho horas, así que era una caché de
 * permisos sin forma de invalidarla: revocarle un permiso a alguien no surtía
 * efecto hasta que su sesión caducara. Un permiso de respaldo revocado seguía
 * sirviendo para bajarse la base durante esas horas.
 *
 * Ahora los permisos se leen de la base. Las pruebas que pasaban la lista en
 * la petición ya no describen nada real —el guardia ni la mira— y se
 * reescribieron para montar lo que la base devuelve.
 */
describe('PermisosGuard', () => {
  type UsuarioDeLaPeticion = {
    id?: string;
    rol?: RolUsuario;
    permisos?: unknown;
  };

  const contexto = (
    // `undefined` entra a propósito: una prueba comprueba el caso sin usuario.
    user: UsuarioDeLaPeticion | undefined,
  ): ExecutionContext =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
      getHandler: () => 'handler',
      getClass: () => 'class',
    }) as unknown as ExecutionContext;

  /**
   * Un guardia con sus dependencias de mentira.
   *
   * `enLaBase` son las acciones que la consulta devolverá, y `falla` simula
   * que la base no responde.
   */
  const guardCon = (
    permisosRequeridos: string[] | undefined,
    enLaBase: string[] = [],
    falla = false,
  ) => {
    const reflector = {
      getAllAndOverride: () => permisosRequeridos,
    } as unknown as Reflector;

    const consulta = jest.fn(() => {
      if (falla) return Promise.reject(new Error('base caída'));
      return Promise.resolve([]);
    });

    const prisma = {
      asignacionRolUsuario: {
        findMany: jest.fn(() =>
          falla
            ? Promise.reject(new Error('base caída'))
            : Promise.resolve([{ rolId: 'rol-1' }]),
        ),
      },
      asignacionPermisoUsuario: { findMany: consulta },
      rolPermiso: {
        findMany: jest.fn(() =>
          falla
            ? Promise.reject(new Error('base caída'))
            : Promise.resolve(
                enLaBase.map((accion, i) => ({
                  permiso: { id: `p-${i}`, accion },
                })),
              ),
        ),
      },
    } as unknown as PrismaService;

    return {
      guard: new PermisosGuard(reflector, prisma),
      prisma: prisma as unknown as {
        rolPermiso: { findMany: jest.Mock };
      },
    };
  };

  it('deja pasar cuando el endpoint no exige permisos, SIN tocar la base', async () => {
    const sinDeclarar = guardCon(undefined);
    await expect(
      sinDeclarar.guard.canActivate(contexto({ rol: RolUsuario.COBRADOR })),
    ).resolves.toBe(true);

    const vacio = guardCon([]);
    await expect(
      vacio.guard.canActivate(contexto({ rol: RolUsuario.COBRADOR })),
    ).resolves.toBe(true);

    /*
     * Importa que NO consulte. Este guardia corre en cada petición de los
     * módulos que lo montan; si consultara siempre, cada endpoint pagaría una
     * consulta extra para nada.
     */
    expect(sinDeclarar.prisma.rolPermiso.findMany).not.toHaveBeenCalled();
    expect(vacio.prisma.rolPermiso.findMany).not.toHaveBeenCalled();
  });

  it('bloquea cuando no hay usuario o no trae rol', async () => {
    const { guard } = guardCon(['importaciones'], ['importaciones']);
    await expect(guard.canActivate(contexto(undefined))).resolves.toBe(false);
    await expect(guard.canActivate(contexto({}))).resolves.toBe(false);
  });

  it('el superadministrador siempre pasa, y no se consulta la base', async () => {
    const { guard, prisma } = guardCon(['importaciones']);
    await expect(
      guard.canActivate(
        contexto({ id: 'u-1', rol: RolUsuario.SUPER_ADMINISTRADOR }),
      ),
    ).resolves.toBe(true);
    expect(prisma.rolPermiso.findMany).not.toHaveBeenCalled();
  });

  it('un ADMIN sin el permiso concedido NO pasa', async () => {
    const { guard } = guardCon(['importaciones'], ['clientes']);
    await expect(
      guard.canActivate(contexto({ id: 'u-1', rol: RolUsuario.ADMIN })),
    ).resolves.toBe(false);
  });

  it('deja pasar a cualquier rol que SI tenga el permiso en la base', async () => {
    const { guard } = guardCon(
      ['importaciones'],
      ['clientes', 'importaciones'],
    );
    await expect(
      guard.canActivate(contexto({ id: 'u-1', rol: RolUsuario.COORDINADOR })),
    ).resolves.toBe(true);
  });

  it('si se exigen varios permisos, hacen falta TODOS', async () => {
    const soloUno = guardCon(['importaciones', 'contable'], ['importaciones']);
    await expect(
      soloUno.guard.canActivate(contexto({ id: 'u-1', rol: RolUsuario.ADMIN })),
    ).resolves.toBe(false);

    const losDos = guardCon(
      ['importaciones', 'contable'],
      ['importaciones', 'contable'],
    );
    await expect(
      losDos.guard.canActivate(contexto({ id: 'u-1', rol: RolUsuario.ADMIN })),
    ).resolves.toBe(true);
  });

  it('la lista del TOKEN ya no sirve para entrar', async () => {
    /*
     * El caso que motivó el cambio. La petición trae el permiso en su token
     * —porque lo tenía al iniciar sesión— y en la base ya no está: se le
     * revocó. Antes pasaba; ahora no.
     */
    const { guard } = guardCon(['backups'], []);
    await expect(
      guard.canActivate(
        contexto({ id: 'u-1', rol: RolUsuario.ADMIN, permisos: ['backups'] }),
      ),
    ).resolves.toBe(false);
  });

  it('un permiso CONCEDIDO despues de iniciar sesion ya vale', async () => {
    /*
     * El otro lado de lo mismo: el token no lo trae y la base sí. Antes había
     * que cerrar sesión y volver a entrar.
     */
    const { guard } = guardCon(['backups'], ['backups']);
    await expect(
      guard.canActivate(
        contexto({ id: 'u-1', rol: RolUsuario.ADMIN, permisos: [] }),
      ),
    ).resolves.toBe(true);
  });

  it('sin id de usuario NIEGA, en vez de caer al token', async () => {
    const { guard } = guardCon(['backups'], ['backups']);
    await expect(
      guard.canActivate(
        contexto({ rol: RolUsuario.ADMIN, permisos: ['backups'] }),
      ),
    ).resolves.toBe(false);
  });

  it('si la base falla NIEGA, no deja pasar ni cae al token', async () => {
    /*
     * Caer al token sería dejar abierta justo la puerta que esto cierra, y
     * dejar pasar sin comprobar sería peor. Ante la duda, no se entra.
     */
    const { guard } = guardCon(['backups'], ['backups'], true);
    await expect(
      guard.canActivate(
        contexto({ id: 'u-1', rol: RolUsuario.ADMIN, permisos: ['backups'] }),
      ),
    ).resolves.toBe(false);
  });
});
