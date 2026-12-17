import {
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { LoansService } from './loans.service';
import { RolUsuario, EstadoPrestamo } from '@prisma/client';
import { comoPrisma, type DobleDePrisma } from '../common/testing/dobles';

/**
 * El COORDINADOR leia toda la cartera (`alcanceLecturaCreditos` le devuelve
 * `{}`), pero los endpoints de escritura le admitian el rol sin comprobar de
 * quien era la ruta: podia editar el plan, dar de baja como PERDIDA, aprobar
 * o rechazar creditos de rutas que coordina otro — o de ninguna ruta.
 *
 * La frontera es la misma que ya rige approvals y sync-conflicts:
 * `ruta.coordinadorId = actor.id`. Estas pruebas fijan que la guarda dispara
 * en los cuatro caminos y que no estorba cuando la ruta si es suya.
 */

const PRESTAMO_AJENO = {
  id: 'prestamo-1',
  rutaId: 'ruta-ajena',
  estado: EstadoPrestamo.PENDIENTE_APROBACION,
  estadoAprobacion: 'PENDIENTE',
  version: 1,
  cuotas: [],
};

function servicio(rutaPropia: boolean) {
  const prestamoFindFirst = jest.fn().mockResolvedValue(PRESTAMO_AJENO);
  const prestamoFindUnique = jest.fn().mockResolvedValue(PRESTAMO_AJENO);
  const rutaFindFirst = jest
    .fn()
    .mockResolvedValue(rutaPropia ? { id: 'ruta-propia' } : null);
  const doble: Partial<DobleDePrisma> = {
    prestamo: { findFirst: prestamoFindFirst, findUnique: prestamoFindUnique },
    ruta: { findFirst: rutaFindFirst },
  };
  // El resto de dependencias no se toca en los caminos probados: si un dia
  // si se tocan, esta prueba revienta y hay que decir con que.
  const svc = new LoansService(
    comoPrisma(doble),
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
  );
  return { svc };
}

const coordinador = { id: 'coord-1', rol: RolUsuario.COORDINADOR };

describe('coordinador · escritura solo en sus rutas', () => {
  it('updateLoan: no edita un crédito de ruta ajena', async () => {
    const { svc } = servicio(false);

    await expect(
      svc.updateLoan('prestamo-1', { notas: 'cambio' } as never, 'coord-1', RolUsuario.COORDINADOR),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('deleteLoan: no da de baja un crédito de ruta ajena', async () => {
    const { svc } = servicio(false);

    await expect(
      svc.deleteLoan('prestamo-1', 'coord-1', RolUsuario.COORDINADOR),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('approveLoan: no aprueba un crédito de ruta ajena', async () => {
    const { svc } = servicio(false);

    await expect(
      svc.approveLoan('prestamo-1', 'coord-1', RolUsuario.COORDINADOR),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejectLoan: no rechaza un crédito de ruta ajena', async () => {
    const { svc } = servicio(false);

    await expect(
      svc.rejectLoan('prestamo-1', 'coord-1', undefined, RolUsuario.COORDINADOR),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('cuando la ruta SI es suya, la guarda deja pasar', async () => {
    /*
     * Prestamo ACTIVO en ruta propia: la guarda del coordinador pasa y el
     * flujo sigue hasta la regla de estado, que exige PENDIENTE_APROBACION —
     * el error esperado es BadRequest, NO Forbidden. Si la guarda hubiera
     * disparado, el test veria ForbiddenException.
     */
    const prestamoActivo = { ...PRESTAMO_AJENO, estado: EstadoPrestamo.ACTIVO };
    const doble: Partial<DobleDePrisma> = {
      prestamo: {
        findFirst: jest.fn(),
        findUnique: jest.fn().mockResolvedValue(prestamoActivo),
      },
      ruta: { findFirst: jest.fn().mockResolvedValue({ id: 'ruta-propia' }) },
    };
    const svc = new LoansService(
      comoPrisma(doble),
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
    );

    await expect(
      svc.rejectLoan('prestamo-1', 'coord-1', undefined, RolUsuario.COORDINADOR),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
