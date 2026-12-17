import { SyncConflictsService } from './sync-conflicts.service';
import { UnauthorizedException, BadRequestException } from '@nestjs/common';

/**
 * `resolveConflict` no comprobaba el ámbito del coordinador: `findOne` sí, así
 * que por el PATCH se podía DESCARTAR la operación offline fallida de un
 * cobrador de otra coordinadora — pérdida de datos ajena que el listado nunca
 * muestra. Estas pruebas fijan que resolver exige el mismo alcance que leer.
 */
describe('SyncConflictsService · resolveConflict y el ámbito del coordinador', () => {
  const conflictoAjeno = {
    id: 'conflicto-1',
    estadoResolucion: 'PENDIENTE',
    creadoPorId: 'cobrador-ajeno',
    entidad: 'Pago',
    operacion: 'POST',
    endpoint: '/payments',
    errorMotivo: 'fallo',
  };

  const hacerServicio = (conflicto: unknown, cobradoresDelCoordinador: string[]) => {
    const prisma = {
      syncConflict: {
        findUnique: jest.fn().mockResolvedValue(conflicto),
        update: jest.fn().mockImplementation(({ data }) => ({
          ...(conflicto as Record<string, unknown>),
          ...data,
        })),
        // El reclamo atomico PENDIENTE->RESOLVIENDO: count=1 = esta peticion
        // gano la carrera; count=0 = otro la gano primero.
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      ruta: {
        findMany: jest
          .fn()
          .mockResolvedValue(
            cobradoresDelCoordinador.map((cobradorId) => ({ cobradorId })),
          ),
      },
    };
    const auditService = { create: jest.fn().mockResolvedValue({}) };
    const servicio = new SyncConflictsService(
      prisma as never,
      {} as never,
      { sign: jest.fn().mockReturnValue('token') } as never,
      auditService as never,
    );
    return { servicio, prisma, auditService };
  };

  const coordinador = { id: 'coord-1', rol: 'COORDINADOR' };

  it('un coordinador no puede descartar el conflicto de un cobrador ajeno', async () => {
    const { servicio, prisma } = hacerServicio(conflictoAjeno, ['cobrador-propio']);

    await expect(
      servicio.resolveConflict('conflicto-1', 'DESCARTAR', coordinador as never),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(prisma.syncConflict.update).not.toHaveBeenCalled();
    expect(prisma.syncConflict.updateMany).not.toHaveBeenCalled();
  });

  it('un coordinador sí puede descartar el conflicto de su propio cobrador', async () => {
    const { servicio, prisma } = hacerServicio(conflictoAjeno, [
      'cobrador-propio',
      'cobrador-ajeno',
    ]);

    const resuelto = await servicio.resolveConflict(
      'conflicto-1',
      'DESCARTAR',
      coordinador as never,
    );

    expect(resuelto.estadoResolucion).toBe('DESCARTADO');
    expect(prisma.syncConflict.update).toHaveBeenCalled();
  });

  it('un coordinador puede descartar su propio conflicto aunque no tenga rutas', async () => {
    const propio = { ...conflictoAjeno, creadoPorId: 'coord-1' };
    const { servicio } = hacerServicio(propio, []);

    const resuelto = await servicio.resolveConflict(
      'conflicto-1',
      'DESCARTAR',
      coordinador as never,
    );

    expect(resuelto.estadoResolucion).toBe('DESCARTADO');
  });

  it('rechaza una acción de resolución que no es RESOLVER ni DESCARTAR', async () => {
    const { servicio, prisma } = hacerServicio(conflictoAjeno, [
      'cobrador-ajeno',
    ]);

    await expect(
      servicio.resolveConflict(
        'conflicto-1',
        'LOQUESEA',
        { id: 'admin-1', rol: 'ADMIN' } as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.syncConflict.update).not.toHaveBeenCalled();
    expect(prisma.syncConflict.updateMany).not.toHaveBeenCalled();
  });

  it('un RESOLVIENDO rancio (más de 1 min) puede retomarse: no queda atascado', async () => {
    // Si el proceso murio a mitad del replay, el conflicto quedaba en
    // RESOLVIENDO y el chequeo temprano lo rechazaba siempre: «ya fue
    // resuelto» sin haberse resuelto, sin salida.
    const rancio = {
      ...conflictoAjeno,
      estadoResolucion: 'RESOLVIENDO',
      actualizadoEn: new Date(Date.now() - 5 * 60_000),
    };
    const { servicio, prisma } = hacerServicio(rancio, ['cobrador-ajeno']);

    const resuelto = await servicio.resolveConflict(
      'conflicto-1',
      'DESCARTAR',
      { id: 'admin-1', rol: 'ADMIN' } as never,
    );

    expect(resuelto.estadoResolucion).toBe('DESCARTADO');
    expect(prisma.syncConflict.updateMany).toHaveBeenCalled();
  });

  it('un RESOLVIENDO fresco (menos de 1 min) sigue bloqueado', async () => {
    const fresco = {
      ...conflictoAjeno,
      estadoResolucion: 'RESOLVIENDO',
      actualizadoEn: new Date(),
    };
    const { servicio, prisma } = hacerServicio(fresco, ['cobrador-ajeno']);

    await expect(
      servicio.resolveConflict(
        'conflicto-1',
        'DESCARTAR',
        { id: 'admin-1', rol: 'ADMIN' } as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.syncConflict.updateMany).not.toHaveBeenCalled();
    expect(prisma.syncConflict.update).not.toHaveBeenCalled();
  });

  it('si otro proceso gano la carrera del reclamo, no reprocesa ni actualiza', async () => {
    const { servicio, prisma } = hacerServicio(conflictoAjeno, [
      'cobrador-ajeno',
    ]);
    // count=0: el updateMany condicional no encontro un PENDIENTE que tomar.
    prisma.syncConflict.updateMany.mockResolvedValue({ count: 0 });
    const jwt = { sign: jest.fn() };
    const audit = { create: jest.fn() };
    const servicio2 = new SyncConflictsService(
      prisma as never,
      {} as never,
      jwt as never,
      audit as never,
    );

    await expect(
      servicio2.resolveConflict(
        'conflicto-1',
        'DESCARTAR',
        { id: 'admin-1', rol: 'ADMIN' } as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.syncConflict.update).not.toHaveBeenCalled();
    // No se firmo token de replay ni se audito una resolucion que no ocurrio.
    expect(jwt.sign).not.toHaveBeenCalled();
  });
});
