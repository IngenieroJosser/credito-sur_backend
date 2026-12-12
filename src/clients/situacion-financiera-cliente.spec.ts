import { NivelRiesgo } from '@prisma/client';
import {
  calcularSituacionFinanciera,
  type PrestamoParaSituacion,
} from './situacion-financiera-cliente';

/**
 * El caso que motivó todo esto: un cliente con muchas cuotas vencidas, sin
 * intereses moratorios cobrados (montoInteresMora = 0) y riesgo VERDE.
 *
 * Los tres números son ciertos por separado, pero juntos parecían una
 * contradicción. Estos tests fijan la separación de conceptos.
 *
 * Las fechas llevan la hora de Bogotá explícita (`-05:00`), como las guarda la
 * base: una cuota vence a medianoche de Bogotá, no a medianoche UTC.
 */
describe('calcularSituacionFinanciera', () => {
  // 2026-06-15, 15:00 en Bogotá.
  const HOY = new Date('2026-06-15T15:00:00-05:00');

  const prestamo = (
    cuotas: PrestamoParaSituacion['cuotas'],
    saldoPendiente = 0,
    frecuenciaPago = 'MENSUAL',
  ): PrestamoParaSituacion => ({ saldoPendiente, frecuenciaPago, cuotas });

  it('un cliente con cuotas vencidas no da $0 ni riesgo VERDE aunque no tenga intereses de mora cobrados', () => {
    const situacion = calcularSituacionFinanciera(
      [
        prestamo(
          [
            {
              estado: 'PENDIENTE',
              monto: 100_000,
              montoPagado: 0,
              montoInteresMora: 0,
              fechaVencimiento: '2026-06-01T00:00:00-05:00',
            },
          ],
          100_000,
        ),
      ],
      HOY,
    );

    expect(situacion.saldoVencido).toBe(100_000);
    expect(situacion.interesesMora).toBe(0);
    expect(situacion.cuotasVencidasPendientes).toBe(1);
    expect(situacion.diasAtraso).toBe(14);
    expect(situacion.nivelRiesgoPorDias).not.toBe(NivelRiesgo.VERDE);
  });

  it('separa saldo vencido de saldo no vencido sobre el mismo saldo pendiente', () => {
    const situacion = calcularSituacionFinanciera(
      [
        prestamo(
          [
            {
              estado: 'PENDIENTE',
              monto: 100_000,
              montoPagado: 0,
              fechaVencimiento: '2026-06-01T00:00:00-05:00', // vencida
            },
            {
              estado: 'PENDIENTE',
              monto: 100_000,
              montoPagado: 0,
              fechaVencimiento: '2026-07-15T00:00:00-05:00', // aún no vence
            },
          ],
          200_000,
        ),
      ],
      HOY,
    );

    expect(situacion.saldoVencido).toBe(100_000);
    expect(situacion.saldoNoVencido).toBe(100_000);
    expect(situacion.cuotasVencidasPendientes).toBe(1);
  });

  it('una cuota que vence HOY no es vencida', () => {
    const situacion = calcularSituacionFinanciera(
      [
        prestamo(
          [
            {
              estado: 'PENDIENTE',
              monto: 50_000,
              montoPagado: 0,
              fechaVencimiento: '2026-06-15T00:00:00-05:00',
            },
          ],
          50_000,
        ),
      ],
      HOY,
    );

    expect(situacion.cuotasVencidasPendientes).toBe(0);
    expect(situacion.saldoVencido).toBe(0);
    expect(situacion.diasAtraso).toBe(0);
    expect(situacion.nivelRiesgoPorDias).toBe(NivelRiesgo.VERDE);
  });

  it('la prórroga manda sobre la fecha original', () => {
    const situacion = calcularSituacionFinanciera(
      [
        prestamo([
          {
            estado: 'PRORROGADA',
            monto: 50_000,
            montoPagado: 0,
            fechaVencimiento: '2026-06-01T00:00:00-05:00',
            fechaVencimientoProrroga: '2026-07-01T00:00:00-05:00',
          },
        ]),
      ],
      HOY,
    );

    expect(situacion.cuotasVencidasPendientes).toBe(0);
    expect(situacion.saldoVencido).toBe(0);
  });

  it('cuenta aparte las cuotas que se pagaron con retraso', () => {
    const situacion = calcularSituacionFinanciera(
      [
        prestamo([
          {
            estado: 'PAGADA',
            monto: 100_000,
            montoPagado: 100_000,
            fechaVencimiento: '2026-05-01T00:00:00-05:00',
            fechaPago: '2026-05-20T10:00:00-05:00',
          },
          {
            estado: 'PAGADA',
            monto: 100_000,
            montoPagado: 100_000,
            fechaVencimiento: '2026-05-01T00:00:00-05:00',
            fechaPago: '2026-04-28T10:00:00-05:00',
          },
        ]),
      ],
      HOY,
    );

    expect(situacion.cuotasVencidasPendientes).toBe(0);
    expect(situacion.cuotasPagadasConRetraso).toBe(1);
  });

  it('una cuota cubierta no genera mora aunque tenga un estado desfasado', () => {
    const cuota = {
      estado: 'PARCIAL', monto: 100_000, montoPagado: 100_000,
      fechaVencimiento: '2026-06-01T00:00:00-05:00',
    };
    const situacion = calcularSituacionFinanciera([prestamo([cuota])], HOY);
    expect(situacion).toMatchObject({
      saldoVencido: 0, cuotasVencidasPendientes: 0, diasAtraso: 0, nivelRiesgoPorDias: 'VERDE',
    });
  });

  it('no cuenta como impaga la cuota saldada en el día y no cobra borradores', () => {
    const vence = '2026-06-01T00:00:00-05:00';
    const situacion = calcularSituacionFinanciera([
      prestamo([{ estado: 'PAGADA', monto: 100_000, montoPagado: 100_000,
        fechaVencimiento: vence, fechaPago: '2026-06-01T18:00:00-05:00' }]),
      { ...prestamo([{ monto: 200_000, fechaVencimiento: vence }], 200_000), estado: 'BORRADOR' },
    ], HOY);
    expect(situacion).toMatchObject({
      cuotasPagadasConRetraso: 0, saldoVencido: 0, saldoPendiente: 0, vencimientoPendienteMasAntiguo: null,
    });
  });

  it('suma los intereses de mora de las cuotas vencidas', () => {
    const situacion = calcularSituacionFinanciera(
      [
        prestamo(
          [
            {
              estado: 'VENCIDA',
              monto: 100_000,
              montoPagado: 20_000,
              montoInteresMora: 3_000,
              fechaVencimiento: '2026-06-01T00:00:00-05:00',
            },
            {
              estado: 'VENCIDA',
              monto: 100_000,
              montoPagado: 0,
              montoInteresMora: 5_000,
              fechaVencimiento: '2026-06-05T00:00:00-05:00',
            },
          ],
          200_000,
        ),
      ],
      HOY,
    );

    expect(situacion.interesesMora).toBe(8_000);
    expect(situacion.saldoVencido).toBe(180_000);
  });

  it('un cliente sin créditos queda en verde y sin deuda vencida', () => {
    const situacion = calcularSituacionFinanciera([], HOY);

    expect(situacion.saldoVencido).toBe(0);
    expect(situacion.interesesMora).toBe(0);
    expect(situacion.diasAtraso).toBe(0);
    expect(situacion.nivelRiesgoPorDias).toBe(NivelRiesgo.VERDE);
  });
});
