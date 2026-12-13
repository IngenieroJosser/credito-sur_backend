import { DashboardService } from './dashboard.service';
import type { PrismaService } from '../prisma/prisma.service';

describe('Meta de cobranza y calendario de Bogotá', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('conserva el cobro del domingo y exige la cuota desde el lunes, también en el año', async () => {
    // Ya es lunes UTC, pero aún es domingo en Bogotá.
    const domingo = new Date('2026-12-14T02:00:00Z');
    jest.useFakeTimers().setSystemTime(domingo);
    const servicio = new DashboardService({
      pago: { findMany: async () => [] },
      journalLine: { findMany: async () => [{
        debitAmount: 12500,
        journalEntry: { fechaContable: domingo },
      }] },
      $queryRaw: async () => [{
        prestamoId: 'a', estado: 'PENDIENTE', fechaVencimiento: domingo,
        monto: 90000, montoPagado: 0, fechaPago: null,
      }],
    } as unknown as PrismaService);
    const hoy = await servicio.getTrendData('today');
    expect(hoy).toEqual([{
      label: expect.stringMatching(/^Dom 13/), value: 12500, target: 0, diaNoLaboral: true,
    }]);
    const semana = await servicio.getTrendData('week');
    expect(semana[0]).toEqual(hoy[0]);
    expect(semana[1].target).toBe(90000);
    const mes = await servicio.getTrendData('month');
    expect(mes[12]).toEqual(hoy[0]);
    expect(mes[19].target).toBe(0);
    const anual = await servicio.getTrendData('year');
    expect(anual).toHaveLength(12);
    expect(anual[11]).toMatchObject({ value: 12500, target: 16 * 90000 });
  });
});
