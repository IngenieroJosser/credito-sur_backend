import { AccountingService } from './accounting.service';
import { comoPrisma, dependenciaSinUsar } from '../common/testing/dobles';

/**
 * Un asiento que reconoce ingreso Y costo tiene que entregar los dos.
 *
 * ── Qué estaba mal ───────────────────────────────────────────────────────
 *
 * Cada movimiento salía con un solo `impactoResultado` —un neto— y una sola
 * `accountCode`, elegida con esta preferencia: la primera 3.x, luego 4.x,
 * luego 5.x. Así que en la venta de un artículo, que reconoce la venta (3.4) y
 * su costo (5.1) en el MISMO asiento, el movimiento llegaba rotulado como 3.4
 * y el costo no aparecía por ningún lado: ni en la etiqueta, ni en una cifra
 * propia. No faltaba de la utilidad —el neto lo lleva restado— pero no había
 * dónde leerlo.
 *
 * Y por el otro camino pasaba lo contrario: un asiento de costo SIN línea de
 * ingreso llegaba como 5.1, y el clasificador del frontend, que exigía
 * `startsWith('4.')` para contar un egreso, lo descartaba. El mismo costo
 * aparecía o no según cómo estuviera armado el asiento.
 *
 * ── Qué se comprueba aquí ────────────────────────────────────────────────
 *
 * Que el movimiento trae `resultado.ingresos`, `resultado.costoDeVentas` y
 * `resultado.gastosOperativos` por separado, y que el neto de siempre sigue
 * siendo exactamente la resta de los tres. Esa identidad es la que permite
 * añadir el desglose sin mover el suelo a las tarjetas ni a los reportes, que
 * leen `impactoResultado`.
 */

type Linea = {
  accountCode: string;
  debitAmount?: number;
  creditAmount?: number;
  cajaId?: string | null;
};

type Movimiento = {
  impactoResultado: number;
  accountCode: string | null;
  resultado: {
    ingresos: number;
    costoDeVentas: number;
    gastosOperativos: number;
  };
};

/** Un asiento con las líneas que se le pasen, lo demás en lo mínimo. */
function asiento(id: string, lines: Linea[]) {
  return {
    id,
    referenceType: 'VENTA_ARTICULO',
    referenceId: `ref-${id}`,
    description: `asiento ${id}`,
    createdBy: 'u1',
    createdAt: new Date('2026-06-04T15:00:00Z'),
    lines: lines.map((l, i) => ({
      id: `${id}-l${i}`,
      accountCode: l.accountCode,
      account: { name: l.accountCode },
      debitAmount: l.debitAmount ?? 0,
      creditAmount: l.creditAmount ?? 0,
      cajaId: l.cajaId ?? null,
      caja: null,
    })),
  };
}

async function movimientosDe(asientos: ReturnType<typeof asiento>[]) {
  const prisma = comoPrisma({
    journalEntry: {
      findMany: jest.fn().mockResolvedValue(asientos),
      count: jest.fn().mockResolvedValue(asientos.length),
    },
    pago: { findMany: jest.fn().mockResolvedValue([]) },
  });

  const servicio = new AccountingService(
    prisma,
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
  );

  const respuesta = (await servicio.getMovimientosLedger({})) as {
    data: Movimiento[];
  };
  return respuesta.data;
}

describe('un asiento mixto entrega ingreso y costo, no solo el neto', () => {
  it('la venta de un articulo trae los dos componentes', async () => {
    /*
     * El asiento tal como lo arma `ledger.service`: caja recibe, se reconoce
     * la venta en 3.4, y el costo de la mercancía en 5.1 contra inventario.
     */
    const [movimiento] = await movimientosDe([
      asiento('venta', [
        { accountCode: '1.1', debitAmount: 500_000, cajaId: 'c1' },
        { accountCode: '3.4', creditAmount: 500_000 },
        { accountCode: '5.1', debitAmount: 350_000 },
        { accountCode: '1.4', creditAmount: 350_000 },
      ]),
    ]);

    expect(movimiento.resultado.ingresos).toBe(500_000);
    expect(movimiento.resultado.costoDeVentas).toBe(350_000);
    expect(movimiento.resultado.gastosOperativos).toBe(0);

    // El margen sigue siendo el neto, y ahora se ve de qué está hecho.
    expect(movimiento.impactoResultado).toBe(150_000);
  });

  it('un costo sin linea de ingreso tampoco se pierde', async () => {
    /*
     * Este es el otro camino del mismo defecto: sin línea 3.x, la cuenta
     * principal caía a 5.1 y el clasificador del frontend lo descartaba por no
     * empezar por «4.». El componente va aparte justamente para no depender de
     * cuál cuenta quedó como principal.
     */
    const [movimiento] = await movimientosDe([
      asiento('solo-costo', [
        { accountCode: '5.1', debitAmount: 350_000 },
        { accountCode: '1.4', creditAmount: 350_000 },
      ]),
    ]);

    expect(movimiento.accountCode).toBe('5.1');
    expect(movimiento.resultado.costoDeVentas).toBe(350_000);
    expect(movimiento.impactoResultado).toBe(-350_000);
  });

  it('gasto operativo y costo de ventas no se confunden', async () => {
    const [movimiento] = await movimientosDe([
      asiento('mezcla', [
        { accountCode: '4.1', debitAmount: 80_000 },
        { accountCode: '5.1', debitAmount: 350_000 },
        { accountCode: '1.1', creditAmount: 430_000, cajaId: 'c1' },
      ]),
    ]);

    expect(movimiento.resultado.gastosOperativos).toBe(80_000);
    expect(movimiento.resultado.costoDeVentas).toBe(350_000);
    expect(movimiento.impactoResultado).toBe(-430_000);
  });

  it('el neto es SIEMPRE la resta de los tres componentes', async () => {
    /*
     * El piso de todo lo demás. Mientras esta identidad se cumpla, el desglose
     * se puede añadir sin tocar lo que ya lee `impactoResultado`: las
     * tarjetas, `direction` y los reportes. Si alguien cambia una de las dos
     * cuentas y no la otra, esta prueba lo caza.
     */
    const movimientos = await movimientosDe([
      asiento('a', [
        { accountCode: '3.1', creditAmount: 1_000_000 },
        { accountCode: '4.2', debitAmount: 100_000 },
      ]),
      asiento('b', [
        { accountCode: '3.4', creditAmount: 500_000 },
        { accountCode: '5.1', debitAmount: 350_000 },
      ]),
      asiento('c', [
        // Una reversa: el ingreso al debe y el costo al haber.
        { accountCode: '3.4', debitAmount: 500_000 },
        { accountCode: '5.1', creditAmount: 350_000 },
      ]),
      asiento('d', [{ accountCode: '1.1', debitAmount: 10, cajaId: 'c1' }]),
    ]);

    for (const m of movimientos) {
      expect(m.impactoResultado).toBe(
        m.resultado.ingresos -
          m.resultado.costoDeVentas -
          m.resultado.gastosOperativos,
      );
    }

    // Y la reversa invierte los dos componentes, no sólo uno.
    const reversa = movimientos[2];
    expect(reversa.resultado.ingresos).toBe(-500_000);
    expect(reversa.resultado.costoDeVentas).toBe(-350_000);
    expect(reversa.impactoResultado).toBe(-150_000);
  });
});
