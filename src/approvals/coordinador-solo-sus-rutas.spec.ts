import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { EstadoAprobacion, RolUsuario, TipoAprobacion } from '@prisma/client';
import { ApprovalsService } from './approvals.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * El COORDINADOR resuelve aprobaciones (aprobar/rechazar/contexto) solo de las
 * rutas que coordina — la misma frontera que ya aplica a la escritura de
 * préstamos. Antes `assertSupervisorPuedeResolverAprobacion` filtraba unicamente
 * al SUPERVISOR: un coordinador podia aprobar un NUEVO_PRESTAMO, un gasto o una
 * baja por perdida de la ruta de OTRO coordinador.
 *
 * La prueba usa `estado: APROBADO` a proposito: si el actor supera la guarda de
 * ambito, el siguiente paso es el chequeo de estado y falla con
 * BadRequestException. Asi el resultado distingue "paso la guarda" de "cayo en
 * la guarda" sin tener que montar todo el efecto de la aprobacion.
 */
function makeService(prisma: unknown) {
  return new ApprovalsService(
    prisma as PrismaService,
    {} as never,
    {} as never,
    {} as never,
  );
}

function aprobacionDeRuta(rutaId: string) {
  return {
    id: 'aprobacion-1',
    tipoAprobacion: TipoAprobacion.NUEVO_PRESTAMO,
    referenciaId: 'prestamo-1',
    tablaReferencia: 'Prestamo',
    solicitadoPorId: 'solicitante-1',
    datosSolicitud: { rutaId, prestamoId: 'prestamo-1' },
    estado: EstadoAprobacion.APROBADO,
  };
}

function prismaConRutaDelActor(ruta: { id: string } | null) {
  return {
    aprobacion: {
      findUnique: jest.fn().mockResolvedValue(aprobacionDeRuta('ruta-1')),
    },
    prestamo: { findUnique: jest.fn() },
    ruta: { findFirst: jest.fn().mockResolvedValue(ruta) },
    usuario: { findUnique: jest.fn() },
  };
}

describe('ApprovalsService — coordinador solo resuelve sus rutas', () => {
  const coordinador = { id: 'coord-1', rol: RolUsuario.COORDINADOR };

  it('approveItem niega al coordinador una solicitud de ruta ajena', async () => {
    const prisma = prismaConRutaDelActor(null);
    await expect(
      makeService(prisma).approveItem(
        'aprobacion-1',
        TipoAprobacion.NUEVO_PRESTAMO,
        coordinador.id,
        undefined,
        undefined,
        coordinador.rol,
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(prisma.ruta.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ coordinadorId: 'coord-1' }),
      }),
    );
  });

  it('approveItem deja pasar al coordinador cuando la ruta es suya', async () => {
    const prisma = prismaConRutaDelActor({ id: 'ruta-1' });
    // Estado APROBADO: supera la guarda de ambito y cae en el chequeo de estado.
    await expect(
      makeService(prisma).approveItem(
        'aprobacion-1',
        TipoAprobacion.NUEVO_PRESTAMO,
        coordinador.id,
        undefined,
        undefined,
        coordinador.rol,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejectItem niega al coordinador una solicitud de ruta ajena', async () => {
    const prisma = prismaConRutaDelActor(null);
    await expect(
      makeService(prisma).rejectItem(
        'aprobacion-1',
        TipoAprobacion.NUEVO_PRESTAMO,
        coordinador.id,
        'motivo',
        undefined,
        coordinador.rol,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('getApprovalContext niega al coordinador una solicitud de ruta ajena', async () => {
    const prisma = prismaConRutaDelActor(null);
    await expect(
      makeService(prisma).getApprovalContext('aprobacion-1', coordinador),
    ).rejects.toThrow(ForbiddenException);
  });

  it('un ADMIN no queda acotado por ruta', async () => {
    const prisma = prismaConRutaDelActor(null);
    await expect(
      makeService(prisma).approveItem(
        'aprobacion-1',
        TipoAprobacion.NUEVO_PRESTAMO,
        'admin-1',
        undefined,
        undefined,
        RolUsuario.ADMIN,
      ),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.ruta.findFirst).not.toHaveBeenCalled();
  });
});
