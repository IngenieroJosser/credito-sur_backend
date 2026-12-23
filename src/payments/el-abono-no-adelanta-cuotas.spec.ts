/**
 * Un abono extraordinario no adelanta las proximas cuotas.
 *
 * ── La regla ────────────────────────────────────────────────────────────────
 *
 * El abono cubre la cuota ORIGEN -la que el cobrador tiene en la mano ese dia
 * (o, sin cuota elegida, la primera exigible sin abono-) con la cascada normal
 * (mora -> interes -> capital). El dinero que sobra NO se reparte a las cuotas
 * siguientes, NO prepaga capital ajeno ni condona interes: queda anotado en la
 * MISMA cuota como excedente y se reconoce como saldo a favor del cliente
 * (pasivo 2.4), igual que se anota en la tarjeta fisica. Las cuotas siguientes
 * siguen su curso normal a su valor pactado; el excedente solo achica lo que
 * queda por cobrar del credito y se liquida contra las cuotas del final cuando
 * el plan se agota.
 *
 * ── Que vigila esta prueba ──────────────────────────────────────────────────
 *
 * Que el abono no toque cuotas futuras, que el excedente quede en la cuota
 * origen y que el dinero cuadre: lo aplicado a obligaciones mas lo excedido es
 * exactamente lo recibido.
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

describe('un abono extraordinario deja el excedente en la cuota origen', () => {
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

    // Solo la cuota origen (c1) recibe el dinero; el sobrante queda como
    // excedente anotado en esa misma cuota.
    expect(plan.cuotasActualizar).toHaveLength(1);
    expect(porId.get('c1')?.estado).toBe(EstadoCuota.PAGADA);
    expect(porId.get('c1')?.montoPagado).toBe(40_000);
    expect(plan.detallesPago[0]).toMatchObject({
      cuotaId: 'c1',
      monto: 40_000,
      montoExcedente: 260_000,
    });

    // Las cuotas siguientes del cronograma siguen intactas.
    for (const n of [
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
    ]) {
      expect(porId.has(`c${n}`)).toBe(false);
    }

    // Sin interes pactado no hay nada que condonar.
    expect(plan.interesCondonado).toBe(0);
  });

  it('cobra la cuota origen con su interes completo, sin condonar nada', () => {
    const cuotas = cronograma({
      cuotas: 20,
      capital: 30_000,
      interes: 6_000,
      primerVencimiento: new Date('2026-12-10T12:00:00.000-05:00'),
      diasEntreCuotas: 1,
    });

    const plan = servicio().calcularAbono({ cuotas }, 300_000, HOY);

    // Solo c1 se cobra, con su interes completo; el resto es excedente.
    expect(plan.cuotasActualizar).toHaveLength(1);
    expect(plan.cuotasActualizar[0]).toMatchObject({
      id: 'c1',
      estado: EstadoCuota.PAGADA,
      montoPagado: 36_000,
    });
    expect(plan.interesTotal).toBe(6_000);
    expect(plan.interesCondonado).toBe(0);
  });

  it('no reparte el dinero entre las cuotas vencidas: todo va a la cuota origen', () => {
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

    // La cuota origen (c1) se cobra completa, con su interes.
    expect(porId.get('c1')?.estado).toBe(EstadoCuota.PAGADA);
    expect(plan.interesTotal).toBe(6_000);

    // El sobrante queda como excedente en c1; las demas no se tocan.
    expect(plan.cuotasActualizar).toHaveLength(1);
    expect(plan.detallesPago[0]).toMatchObject({
      cuotaId: 'c1',
      monto: 36_000,
      montoExcedente: 114_000,
    });
    for (const n of [2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      expect(porId.has(`c${n}`)).toBe(false);
    }
  });

  it('el dinero cuadra: lo aplicado más el excedente es lo recibido', () => {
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

    // 1. La suma de los detalles (aplicado + excedente) es el dinero recibido.
    expect(
      plan.detallesPago.reduce(
        (s, d) => s + d.monto + (d.montoExcedente ?? 0),
        0,
      ),
    ).toBe(abono);

    // 2. Las cuotas solo dicen que cobraron lo aplicado a obligaciones; el
    //    excedente nunca se suma como si alguien lo hubiera pagado.
    const cobradoEnCuotas = plan.cuotasActualizar.reduce(
      (s, c) => s + c.montoPagado,
      0,
    );
    expect(cobradoEnCuotas).toBe(abono - plan.excedenteTotal);

    // 3. Lo que falta por cobrar, menos el excedente que lo cubrirá, cuadra
    //    con el saldo nuevo del crédito.
    const porId = new Map(plan.cuotasActualizar.map((c) => [c.id, c]));
    const faltaPorCobrar = cuotas.reduce((suma, cuota) => {
      const upd = porId.get(cuota.id);
      const nominal = upd?.monto ?? cuota.monto;
      const pagado = upd?.montoPagado ?? cuota.montoPagado;
      return suma + (nominal - pagado);
    }, 0);
    expect(faltaPorCobrar - plan.excedenteTotal).toBe(saldoAntes - abono);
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
