import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ClientsService } from './clients.service';
import { RolUsuario } from '@prisma/client';
import { comoPrisma, type DobleDePrisma } from '../common/testing/dobles';
import type { AuditService } from '../audit/audit.service';

/**
 * La lista negra bloquea el crédito del cliente: es una sanción, no una
 * edición. Los endpoints la admiten para COORDINADOR, pero sin alcance un
 * coordinador podía vetar —o levantar el veto de— clientes de la cartera de
 * otro coordinador. La frontera es la misma del resto del sistema:
 * `ruta.coordinadorId = actor.id`.
 */

const CLIENTE = {
  id: 'cli-1',
  nombres: 'Rosa',
  apellidos: 'Díaz',
  dni: '123',
  enListaNegra: false,
  version: 1,
};

function servicio(alcanzable: boolean) {
  const findFirst = jest
    .fn()
    // 1ª llamada: el cliente existe. 2ª: la guarda de alcance del coordinador.
    .mockResolvedValueOnce(CLIENTE)
    .mockResolvedValueOnce(alcanzable ? { id: 'cli-1' } : null);
  const update = jest.fn().mockResolvedValue({ ...CLIENTE, enListaNegra: true });
  const doble: Partial<DobleDePrisma> = {
    cliente: { findFirst },
    $transaction: jest.fn(async (cb: (tx: unknown) => unknown) =>
      cb({ cliente: { update } }),
    ),
  };
  const auditService = { create: jest.fn().mockResolvedValue({}) };
  const svc = new ClientsService(
    comoPrisma(doble),
    auditService as unknown as AuditService,
    undefined as never,
    undefined as never,
    undefined as never,
  );
  return { svc, findFirst, update };
}

describe('lista negra · alcance del coordinador', () => {
  const coordinador = { id: 'coord-1', rol: RolUsuario.COORDINADOR };
  const razon = 'Cliente reportado como problematico en ruta';

  it('un coordinador NO puede vetar un cliente fuera de sus rutas', async () => {
    const { svc, update } = servicio(false);

    await expect(
      svc.addToBlacklist('cli-1', razon, coordinador),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
  });

  it('un coordinador NO puede levantar el veto de un cliente ajeno', async () => {
    const { svc, findFirst, update } = servicio(false);
    // Para removeFromBlacklist la 1ª findFirst es el cliente y la 2ª la guarda.
    findFirst.mockReset();
    findFirst
      .mockResolvedValueOnce(CLIENTE)
      .mockResolvedValueOnce(null);

    await expect(
      svc.removeFromBlacklist('cli-1', coordinador),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
  });

  it('un coordinador SI puede vetar un cliente de su ruta', async () => {
    const { svc, update } = servicio(true);

    await expect(
      svc.addToBlacklist('cli-1', razon, coordinador),
    ).resolves.toMatchObject({ enListaNegra: true });
    expect(update).toHaveBeenCalled();
  });

  it('un ADMIN no queda acotado por rutas', async () => {
    const { svc, update } = servicio(false);

    await expect(
      svc.addToBlacklist('cli-1', razon, {
        id: 'adm-1',
        rol: RolUsuario.ADMIN,
      }),
    ).resolves.toMatchObject({ enListaNegra: true });
    expect(update).toHaveBeenCalled();
  });

  it('sin actor no se puede vetar a nadie', async () => {
    const { svc } = servicio(true);

    await expect(svc.addToBlacklist('cli-1', razon, null)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});

/**
 * Archivar o restaurar un cliente archiva también TODOS sus créditos: es la
 * misma sanción que la lista negra un piso más abajo. El coordinador solo lo
 * hace sobre clientes de rutas que coordina.
 */
describe('archivar/restaurar cliente · alcance del coordinador', () => {
  const coordinador = { id: 'coord-1', rol: RolUsuario.COORDINADOR };

  function servicioCliente(alcanzable: boolean, eliminadoEn: Date | null) {
    const findUnique = jest.fn().mockResolvedValue({
      ...CLIENTE,
      eliminadoEn,
    });
    const findFirst = jest.fn().mockResolvedValue(alcanzable ? { id: 'cli-1' } : null);
    const doble: Partial<DobleDePrisma> = {
      cliente: { findUnique, findFirst },
      $transaction: jest.fn(),
    };
    const auditService = { create: jest.fn().mockResolvedValue({}) };
    const svc = new ClientsService(
      comoPrisma(doble),
      auditService as unknown as AuditService,
      undefined as never,
      undefined as never,
      undefined as never,
    );
    return { svc, findFirst };
  }

  it('un coordinador NO puede archivar un cliente de otra ruta', async () => {
    const { svc } = servicioCliente(false, null);

    await expect(svc.remove('cli-1', coordinador)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('un coordinador NO puede restaurar un cliente archivado ajeno', async () => {
    const { svc, findFirst } = servicioCliente(false, new Date());

    await expect(svc.restore('cli-1', coordinador)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    // La guarda corre sobre el registro archivado (sin filtro eliminadoEn).
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.not.objectContaining({ eliminadoEn: null }),
      }),
    );
  });

  it('un ADMIN archiva sin que la ruta importe', async () => {
    const { svc } = servicioCliente(false, null);
    // Para ADMIN la guarda retorna antes de consultar: solo hace falta que
    // el findUnique del cliente responda y la transacción falle controlado.
    const prisma = (svc as unknown as { prisma: DobleDePrisma }).prisma;
    prisma.$transaction = jest.fn().mockRejectedValue(new Error('tx'));

    await expect(
      svc.remove('cli-1', { id: 'adm-1', rol: RolUsuario.ADMIN }),
    ).rejects.toThrow('tx');
  });
});
