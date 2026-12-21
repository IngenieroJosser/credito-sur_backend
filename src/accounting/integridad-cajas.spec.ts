import { LedgerService } from './ledger.service';
import { comoPrisma } from '../common/testing/dobles';

/**
 * La verificación de cajas suma dos clases de líneas del libro:
 *
 * - Las nuevas, que traen `cajaDelta` explícito (cuánto movieron la caja).
 * - Las históricas, anteriores a esa columna, con `cajaDelta` NULL, para las
 *   que solo se puede inferir débito - crédito.
 *
 * Antes bastaba una sola línea histórica para que todo el libro de la caja se
 * recalculara como débito - crédito, descartando el delta explícito de las
 * líneas nuevas. Estas pruebas fijan la suma mixta.
 */
function servicio(opciones: {
  saldoActual: number;
  deltaExplicito: number | null;
  legadoDebitos?: number;
  legadoCreditos?: number;
}) {
  const prisma = {
    caja: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'caja-1',
          nombre: 'Caja Ruta 1',
          saldoActual: opciones.saldoActual,
        },
      ]),
    },
    journalLine: {
      aggregate: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { cajaDelta?: { not?: null } | null } }) => {
            if (where.cajaDelta?.not === null) {
              return Promise.resolve({
                _sum: { cajaDelta: opciones.deltaExplicito },
              });
            }
            return Promise.resolve({
              _sum: {
                debitAmount: opciones.legadoDebitos ?? null,
                creditAmount: opciones.legadoCreditos ?? null,
              },
            });
          },
        ),
    },
  };

  return { service: new LedgerService(comoPrisma(prisma)), prisma };
}

describe('verificarIntegridadCajas', () => {
  it('suma el cajaDelta explicito con las lineas historicas', async () => {
    // Explicitas: +900. Historicas: débito 100 - crédito 30 = +70. Libro: 970.
    const { service, prisma } = servicio({
      saldoActual: 970,
      deltaExplicito: 900,
      legadoDebitos: 100,
      legadoCreditos: 30,
    });

    const [reporte] = await service.verificarIntegridadCajas();

    expect(reporte.saldoLibro).toBe(970);
    expect(reporte.correct).toBe(true);
    // Una consulta por clase de línea, no `count` más `aggregate`.
    expect(prisma.journalLine.aggregate).toHaveBeenCalledTimes(2);
    expect(prisma.journalLine.aggregate).toHaveBeenCalledWith({
      where: { cajaId: 'caja-1', cajaDelta: { not: null } },
      _sum: { cajaDelta: true },
    });
    expect(prisma.journalLine.aggregate).toHaveBeenCalledWith({
      where: { cajaId: 'caja-1', cajaDelta: null },
      _sum: { debitAmount: true, creditAmount: true },
    });
  });

  it('reporta descuadre cuando el saldo de caja no coincide con el libro', async () => {
    const { service } = servicio({
      saldoActual: 1000,
      deltaExplicito: 900,
      legadoDebitos: 100,
      legadoCreditos: 30,
    });

    const [reporte] = await service.verificarIntegridadCajas();

    expect(reporte.saldoLibro).toBe(970);
    expect(reporte.diferencia).toBe(30);
    expect(reporte.correct).toBe(false);
  });

  it('una caja sin lineas tiene libro cero', async () => {
    const { service } = servicio({
      saldoActual: 0,
      deltaExplicito: null,
    });

    const [reporte] = await service.verificarIntegridadCajas();

    expect(reporte.saldoLibro).toBe(0);
    expect(reporte.correct).toBe(true);
  });
});
