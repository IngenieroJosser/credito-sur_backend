import { RolUsuario } from '@prisma/client';
import type { UsuarioAutenticado } from '../common/types';
import { CorreccionPlanesHistoricosArranque } from './correccion-planes-historicos-arranque';

/*
 * El script de arranque ya corrigió el plan histórico una vez. Si una
 * edición administrativa posterior vuelve a descuadrar el crédito (reescribe
 * montoPagado o traslada el excedente a ajustes que no descuentan del
 * saldoPendiente), el plan deja de conciliar con el abonado real y debe
 * reconstruirse en el próximo arranque en vez de quedar sellado con la deuda
 * inflada. Cuando el plan todavía concilia, basta reparar los agregados.
 */
jest.mock('./reconstruccion-plan-articulo', () => ({
  reconstruirPlanArticuloHistorico: jest
    .fn()
    .mockResolvedValue({ reconstruido: true, estado: 'EN_MORA', saldo: 613_000 }),
}));
jest.mock('./correccion-articulo-historico', () => ({
  corregirArticuloHistorico: jest.fn(),
}));
jest.mock('../payments/materializar-cuotas-plan-agotado', () => ({
  materializarCuotasPlanAgotado: jest
    .fn()
    .mockResolvedValue({ cuotasCreadas: 0, creditos: 0 }),
}));

import { reconstruirPlanArticuloHistorico } from './reconstruccion-plan-articulo';

const reconstruirMock = reconstruirPlanArticuloHistorico as unknown as jest.Mock;

// Mismas condiciones que CORRECCIONES[0]: tarjeta física de Gerlin
// Padilla Ortiz (TV Kalley 50"): 10 cuotas de $220.000, abonos $1.587.000.
const CORRECCION = {
  prestamoId: 'eb6f5c3e-fce6-4cad-b20f-f6dd76f19b06',
  nombre: 'Gerlin Padilla Ortiz',
  precio: 2_570_000,
  inicial: 370_000,
  abonos: 1_587_000,
  cantidadCuotas: 10,
  motivo: 'prueba',
};

const actor: UsuarioAutenticado = { id: 'admin-1', rol: RolUsuario.ADMIN };

const cuota = (estado: string, montoPagado: number) => ({
  estado,
  monto: 220_000,
  montoPagado,
});

function prismaDePrueba(opciones: {
  auditado: boolean;
  cuotas: ReturnType<typeof cuota>[];
  saldo: number;
  estado: string;
  capitalPagado: number;
}) {
  const tx = {
    prestamo: { update: jest.fn().mockResolvedValue({}) },
    registroAuditoria: { create: jest.fn().mockResolvedValue({}) },
  };
  return {
    registroAuditoria: {
      findFirst: jest
        .fn()
        .mockResolvedValue(opciones.auditado ? { id: 'auditoria-previa' } : null),
      create: jest.fn().mockResolvedValue({}),
    },
    usuario: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'admin-1',
        correo: 'admin@credisur.co',
        rol: RolUsuario.ADMIN,
      }),
    },
    prestamo: {
      findFirst: jest.fn().mockResolvedValue({
        id: CORRECCION.prestamoId,
        numeroPrestamo: 'HIST-4344afb0',
        tipoPrestamo: 'ARTICULO',
        cargaHistoricaEn: new Date('2026-11-29T00:00:00.000Z'),
        cantidadCuotas: 10,
        estado: opciones.estado,
        saldoPendiente: opciones.saldo,
        capitalPagado: opciones.capitalPagado,
        totalPagado: opciones.capitalPagado,
        interesPagado: 0,
        interesMoraPagado: 0,
        cliente: { nombres: 'Gerlin', apellidos: 'Padilla Ortiz' },
        cuotas: opciones.cuotas,
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
}

function servicio(prisma: object) {
  return new CorreccionPlanesHistoricosArranque(prisma as never) as unknown as {
    corregirUno: (
      c: typeof CORRECCION,
      a: UsuarioAutenticado,
    ) => Promise<void>;
  };
}

describe('CorreccionPlanesHistoricosArranque', () => {
  beforeEach(() => {
    reconstruirMock.mockClear();
  });

  it('reconstruye el plan cuando dejó de conciliar con el abonado real', async () => {
    // Estado actual de Gerlin: 6 cuotas pagadas y saldo $880.000 — sobra
    // $267.000 de excedente que no baja del saldo.
    const prisma = prismaDePrueba({
      auditado: true,
      cuotas: [
        ...[1, 2, 3, 4, 5, 6].map(() => cuota('PAGADA', 220_000)),
        ...[7, 8, 9, 10].map(() => cuota('PENDIENTE', 0)),
      ],
      saldo: 880_000,
      estado: 'EN_MORA',
      capitalPagado: 1_320_000,
    });

    await servicio(prisma).corregirUno(CORRECCION, actor);

    expect(reconstruirMock).toHaveBeenCalledTimes(1);
    expect(reconstruirMock).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        prestamoId: CORRECCION.prestamoId,
        precio: 2_570_000,
        inicial: 370_000,
        abonos: 1_587_000,
        cantidadCuotas: 10,
      }),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('solo repara agregados cuando el plan todavía concilia', async () => {
    // Plan correcto: 7 cuotas pagadas, la octava parcial con $47.000 y dos
    // pendientes → saldo $613.000. Solo los agregados están viejos.
    const prisma = prismaDePrueba({
      auditado: true,
      cuotas: [
        ...[1, 2, 3, 4, 5, 6, 7].map(() => cuota('PAGADA', 220_000)),
        cuota('PARCIAL', 47_000),
        cuota('PENDIENTE', 0),
        cuota('PENDIENTE', 0),
      ],
      saldo: 613_000,
      estado: 'EN_MORA',
      capitalPagado: 1_320_000,
    });

    await servicio(prisma).corregirUno(CORRECCION, actor);

    expect(reconstruirMock).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});
