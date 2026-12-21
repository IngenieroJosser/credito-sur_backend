/**
 * Un abono extraordinario no adelanta las proximas cuotas.
 *
 * ── El defecto ──────────────────────────────────────────────────────────────
 *
 * Reproducido contra la API del entorno aislado antes de tocar codigo: un abono
 * de $300.000 sobre un credito con cuotas de $40.000 dejaba SIETE cuotas
 * futuras en PAGADA y la octava en PARCIAL. El cliente quedaba «al dia» hasta
 * febrero del año siguiente, desaparecia de la ruta y la jornada daba por
 * cumplidas obligaciones que todavia no habian nacido.
 *
 * ── La regla aprobada ───────────────────────────────────────────────────────
 *
 * El abono cubre primero lo EXIGIBLE -lo que vence ese dia o antes- y lo que
 * sobra prepaga capital de las cuotas futuras en orden ascendente (empezando
 * por la siguiente cuota): el interes no corrido de las cuotas adelantadas se
 * condona (el interes de Credisur es plano, se calcula una vez al abrir el
 * credito).
 *
 * ── Que vigila esta prueba ──────────────────────────────────────────────────
 *
 * Las tres invariantes de dinero, que son las que harian daño si se rompieran:
 * que la suma de los detalles sea exactamente el dinero recibido, que las
 * cuotas no digan que cobraron mas de lo que entro, y que lo que falta por
 * cobrar siga cuadrando con el saldo del credito.
 */
import { EstadoCuota } from '@prisma/client';

import { PaymentsService } from './payments.service';
import { dependenciaSinUsar } from '../common/testing/dobles';

type Cuota = {
  id: string;
  numeroCuota: number;
  fechaVencimiento: Date;
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoInteresMora: number;
  montoPagado: number;
  estado: EstadoCuota;
};

/**
 * `calcularAplicacionAbono` es `protected` a proposito: esta prueba lo ejercita
 * directo porque es donde se decide a que cuota entra cada peso, y un doble de
 * Prisma completo para llegar por `create` no haria mas visible el reparto.
 */
class ServicioExpuesto extends PaymentsService {
  calcularAbono(prestamo: unknown, monto: number, fecha: Date) {
    return this.calcularAplicacionAbono(
      prestamo as Parameters<ServicioExpuesto['calcularAplicacionAbono']>[0],
      monto,
      fecha,
    );
  }
}

const servicio = () =>
  new ServicioExpuesto(
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
  );

/** Cronograma con capital e interes repartidos por cuota, como los crea el sistema. */
const cronograma = (opciones: {
  cuotas: number;
  capital: number;
  interes: number;
  primerVencimiento: Date;
  diasEntreCuotas: number;
}): Cuota[] =>
  Array.from({ length: opciones.cuotas }, (_, i) => ({
    id: `c${i + 1}`,
    numeroCuota: i + 1,
    fechaVencimiento: new Date(
      opciones.primerVencimiento.getTime() +
        i * opciones.diasEntreCuotas * 86_400_000,
    ),
    monto: opciones.capital + opciones.interes,
    montoCapital: opciones.capital,
    montoInteres: opciones.interes,
    montoInteresMora: 0,
    montoPagado: 0,
    estado: EstadoCuota.PENDIENTE,
  }));

const HOY = new Date('2026-12-09T15:00:00.000-05:00');

describe('un abono extraordinario prepaga capital desde la siguiente cuota futura', () => {
  it('el caso reproducido: 300.000 sobre cuotas de 40.000 sin interes', () => {
    const cuotas = cronograma({
      cuotas: 20,
      capital: 40_000,
      interes: 0,
      primerVencimiento: new Date('2026-12-17T12:00:00.000-05:00'),
      diasEntreCuotas: 7,
    });

    const plan = servicio().calcularAbono({ cuotas }, 300_000, HOY);
    const porId = new Map(plan.cuotasActualizar.map((c) => [c.id, c]));

    // Prepaga desde la primera cuota futura hacia adelante (c1..c7 pagadas, c8 parcial).
    for (const n of [1, 2, 3, 4, 5, 6, 7]) {
      expect(porId.get(`c${n}`)?.estado).toBe(EstadoCuota.PAGADA);
    }
    expect(porId.get('c8')?.estado).toBe(EstadoCuota.PARCIAL);
    expect(porId.get('c8')?.montoPagado).toBe(20_000);

    // Las cuotas restantes del cronograma siguen intactas.
    for (const n of [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]) {
      expect(porId.has(`c${n}`)).toBe(false);
    }

    // Sin interes pactado no hay nada que condonar.
    expect(plan.interesCondonado).toBe(0);
  });

  it('condona el interes no corrido de las cuotas que cancela', () => {
    const cuotas = cronograma({
      cuotas: 20,
      capital: 30_000,
      interes: 6_000,
      primerVencimiento: new Date('2026-12-10T12:00:00.000-05:00'),
      diasEntreCuotas: 1,
    });

    const plan = servicio().calcularAbono({ cuotas }, 300_000, HOY);

    // 300.000 / 30.000 de capital = 10 cuotas canceladas, de la 1 a la 10.
    expect(plan.cuotasActualizar).toHaveLength(10);
    expect(plan.interesCondonado).toBe(60_000);

    for (const cuota of plan.cuotasActualizar) {
      expect(cuota.estado).toBe(EstadoCuota.PAGADA);
      // El nominal de la cuota baja a su capital: el interes se condono, no se
      // cobro. Si en vez de esto se dejara el nominal en 36.000 y se marcara
      // pagada, la cuota diria que entraron 36.000 que nadie entrego.
      expect(cuota.monto).toBe(30_000);
      expect(cuota.montoInteres).toBe(0);
      expect(cuota.montoPagado).toBe(30_000);
    }
  });

  it('cubre primero lo exigible y solo despues prepaga desde la siguiente cuota futura', () => {
    const cuotas = cronograma({
      cuotas: 10,
      capital: 30_000,
      interes: 6_000,
      // Las dos primeras ya vencieron, la tercera vence hoy.
      primerVencimiento: new Date('2026-12-07T12:00:00.000-05:00'),
      diasEntreCuotas: 1,
    });

    const plan = servicio().calcularAbono({ cuotas }, 150_000, HOY);
    const porId = new Map(plan.cuotasActualizar.map((c) => [c.id, c]));

    // Las tres exigibles se cobran completas, con su interes: 3 x 36.000.
    for (const n of [1, 2, 3]) {
      expect(porId.get(`c${n}`)?.estado).toBe(EstadoCuota.PAGADA);
      expect(porId.get(`c${n}`)?.monto).toBeUndefined();
    }
    expect(plan.interesTotal).toBe(18_000);

    // Quedan 42.000 de excedente: la siguiente cuota futura (30.000 de capital)
    // y 12.000 sobre la quinta.
    expect(porId.get('c4')?.estado).toBe(EstadoCuota.PAGADA);
    expect(porId.get('c5')?.estado).toBe(EstadoCuota.PARCIAL);
    expect(porId.get('c5')?.montoPagado).toBe(12_000);

    // Las cuotas 6 a 10 siguen intactas.
    for (const n of [6, 7, 8, 9, 10]) {
      expect(porId.has(`c${n}`)).toBe(false);
    }
  });

  it('el dinero cuadra: detalles, cuotas y saldo', () => {
    const capital = 30_000;
    const interes = 6_000;
    const cuotas = cronograma({
      cuotas: 20,
      capital,
      interes,
      primerVencimiento: new Date('2026-12-10T12:00:00.000-05:00'),
      diasEntreCuotas: 1,
    });
    const saldoAntes = cuotas.reduce((s, c) => s + c.monto, 0);

    const abono = 300_000;
    const plan = servicio().calcularAbono({ cuotas }, abono, HOY);

    // 1. La suma de los detalles es exactamente el dinero recibido.
    expect(plan.detallesPago.reduce((s, d) => s + d.monto, 0)).toBe(abono);

    // 2. Las cuotas no dicen que cobraron mas de lo que entro.
    const cobradoEnCuotas = plan.cuotasActualizar.reduce(
      (s, c) => s + c.montoPagado,
      0,
    );
    expect(cobradoEnCuotas).toBe(abono);

    // 3. Lo que falta por cobrar cuadra con el saldo nuevo.
    const porId = new Map(plan.cuotasActualizar.map((c) => [c.id, c]));
    const faltaPorCobrar = cuotas.reduce((suma, cuota) => {
      const upd = porId.get(cuota.id);
      const nominal = upd?.monto ?? cuota.monto;
      const pagado = upd?.montoPagado ?? cuota.montoPagado;
      return suma + (nominal - pagado);
    }, 0);
    expect(faltaPorCobrar).toBe(saldoAntes - abono - plan.interesCondonado);
  });

  it('rechaza el abono que supera lo que falta por cobrar', () => {
    const cuotas = cronograma({
      cuotas: 3,
      capital: 30_000,
      interes: 6_000,
      primerVencimiento: new Date('2026-12-10T12:00:00.000-05:00'),
      diasEntreCuotas: 1,
    });

    expect(() => servicio().calcularAbono({ cuotas }, 500_000, HOY)).toThrow(
      /supera lo que falta por cobrar/,
    );
  });
});
