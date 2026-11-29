import { ImportacionesService } from './importaciones.service';
import type { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import type { LedgerService } from '../accounting/ledger.service';
import { comoDependencia, comoPrisma, exigir } from '../common/testing/dobles';

/**
 * El detalle de un lote de créditos antes de deshacerlo.
 *
 * Un crédito de artículo puede no tener producto comercial: la carga histórica
 * lo vincula por `articuloHistoricoId` a un artículo sin catálogo. El detalle
 * solo miraba `producto`, así que ese crédito salía sin nombre y la pantalla lo
 * pintaba como «Préstamo en efectivo», que es justo lo que no es.
 */
type CreditoDelDetalle = {
  id: string;
  tipo: string;
  articulo: string | null;
  articuloCodigo: string | null;
};

const NOMBRE_MAL_CODIFICADO = 'Credisur importaciÃ³n de producciÃ³n (1).xlsx';
const NOMBRE_BIEN_CODIFICADO = 'Credisur importación de producción (1).xlsx';

function preparar(nombreArchivo: string | null = NOMBRE_MAL_CODIFICADO) {
  const prisma = comoPrisma({
    importacionLote: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'lote-1',
        tipo: 'CLIENTES_CREDITOS',
        estado: 'CONFIRMADO',
        nombreArchivo,
        resumen: {
          creado: {
            clientes: ['cliente-1', 'cliente-2'],
            prestamos: ['prestamo-1', 'prestamo-2'],
          },
        },
      }),
    },
    prestamo: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'prestamo-1',
          numeroPrestamo: 'ART-HIST-1',
          tipoPrestamo: 'ARTICULO',
          monto: 500000,
          cuotaInicial: 0,
          totalPagado: 0,
          saldoPendiente: 500000,
          estado: 'ACTIVO',
          eliminadoEn: null,
          fechaInicio: new Date('2026-02-01'),
          articuloHistoricoId: 'articulo-historico-1',
          cliente: { dni: '123', nombres: 'Ana', apellidos: 'Díaz' },
          producto: null,
        },
        {
          id: 'prestamo-2',
          numeroPrestamo: 'PRES-1',
          tipoPrestamo: 'EFECTIVO',
          monto: 300000,
          cuotaInicial: 0,
          totalPagado: 0,
          saldoPendiente: 300000,
          estado: 'ACTIVO',
          eliminadoEn: null,
          fechaInicio: new Date('2026-02-02'),
          articuloHistoricoId: null,
          cliente: { dni: '456', nombres: 'Luis', apellidos: 'Paz' },
          producto: null,
        },
      ]),
    },
    pago: { findMany: jest.fn().mockResolvedValue([]) },
    transaccion: { findMany: jest.fn().mockResolvedValue([]) },
    caja: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ nombre: 'Caja de Oficina', saldoActual: 1000 }),
    },
    producto: { findMany: jest.fn().mockResolvedValue([]) },
  });

  return new ImportacionesService(
    prisma,
    comoDependencia<LedgerService>({}),
    comoDependencia<NotificacionesGateway>({}),
  );
}

const creditosDe = (detalle: unknown): CreditoDelDetalle[] =>
  exigir(
    (detalle as { creditos?: CreditoDelDetalle[] }).creditos,
    'los créditos del detalle',
  );

describe('Detalle de un lote de créditos', () => {
  it('nombra al crédito de artículo sin producto como artículo histórico', async () => {
    const detalle = await preparar().detalleLote('lote-1');
    const historico = exigir(
      creditosDe(detalle).find((c) => c.id === 'prestamo-1'),
      'el crédito histórico',
    );

    expect(historico.tipo).toBe('ARTICULO');
    expect(historico.articulo).toBe(
      'Crédito de artículo histórico — producto sin identificar',
    );
    expect(historico.articulo).not.toBe('Préstamo en efectivo');
  });

  it('deja sin artículo al préstamo en efectivo', async () => {
    const detalle = await preparar().detalleLote('lote-1');
    const efectivo = exigir(
      creditosDe(detalle).find((c) => c.id === 'prestamo-2'),
      'el préstamo en efectivo',
    );

    expect(efectivo.tipo).toBe('EFECTIVO');
    expect(efectivo.articulo).toBeNull();
  });

  it('no cuenta como artículo a devolver el crédito de artículo sin producto', async () => {
    const detalle = await preparar().detalleLote('lote-1');
    const totales = (detalle as { totales?: { articulosADevolver?: number } })
      .totales;

    // El crédito histórico no tiene producto en catálogo, así que no hay
    // unidades que reponer al inventario.
    expect(totales?.articulosADevolver).toBe(0);
  });

  it('repara al mostrar el nombre del archivo mal codificado', async () => {
    const detalle = await preparar().detalleLote('lote-1');

    expect((detalle as { nombreArchivo?: string }).nombreArchivo).toBe(
      NOMBRE_BIEN_CODIFICADO,
    );
  });
});
