import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { EstadoCuota, EstadoPrestamo } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/*
 * Corrección única al arranque — plan histórico de Sarlin Milan Palacios
 * (crédito HIST-0e10f439da6f94da594bc5bbc4873c675494828a, artículo TCL 32").
 *
 * La tarjeta física registró: inicial $110.000 + abonos 280.000 + 280.000 +
 * 150.000 + 200.000 + 120.000 = $1.140.000 pagados → debe $90.000.
 * El sistema había dejado las 5 cuotas en $280.000 (obligación $1.400.000).
 *
 * Estado final (idéntico a la tarjeta):
 *   c1 $280.000/280.000 PAGADA · c2 $280.000/280.000 PAGADA
 *   c3 $150.000/150.000 PAGADA · c4 $200.000/200.000 PAGADA
 *   c5 $210.000/120.000 PARCIAL → pendiente $90.000
 *   préstamo: $1.120.000 · 5 cuotas · saldo $90.000 · EN_MORA
 *
 * El pago real de $120.000 de oficina NO se toca: ya está aplicado a la
 * cuota 5, que es donde la tarjeta lo tiene.
 *
 * Idempotente: solo corre si el crédito sigue exactamente en el estado
 * esperado Y no existe ya la auditoría CORRECCION_PLAN_HISTORICO_MANUAL.
 * Si el crédito cambió por otra vía (o ya se corrigió a mano), se omite.
 * Nunca lanza: un fallo aquí no puede tumbar el arranque del backend.
 */
const NUMERO_PRESTAMO = 'HIST-0e10f439da6f94da594bc5bbc4873c675494828a';
const PRESTAMO_ID = 'b4b7cb63-a3d7-42d0-9797-0ecad42b5622';
const CUOTA_3_ID = 'c7026130-43fa-4781-a2b7-b9a7926d43b0';
const CUOTA_4_ID = '3dbfcf88-92c1-44af-9f1c-09a7f5473eac';
const CUOTA_5_ID = 'f8542e99-0681-419f-baff-220180f27a2e';
const DETALLE_PAGO_C5_ID = 'c5e36602-47db-498b-993a-ca75c2fa97f9';

const CORRECCIONES: Record<string, { monto: number; montoPagado: number; estado: EstadoCuota }> = {
  [CUOTA_3_ID]: { monto: 150_000, montoPagado: 150_000, estado: EstadoCuota.PAGADA },
  [CUOTA_4_ID]: { monto: 200_000, montoPagado: 200_000, estado: EstadoCuota.PAGADA },
  [CUOTA_5_ID]: { monto: 210_000, montoPagado: 120_000, estado: EstadoCuota.PARCIAL },
};

const MONTO_FINANCIADO = 1_120_000;
const TOTAL_ABONADO_CUOTAS = 1_030_000;
const SALDO_ESPERADO = 90_000;

@Injectable()
export class CorreccionPlanHistoricoSarlinArranque implements OnApplicationBootstrap {
  private readonly logger = new Logger(CorreccionPlanHistoricoSarlinArranque.name);

  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    try {
      await this.ejecutar();
    } catch (error) {
      this.logger.error(
        `Corrección del plan histórico de Sarlin falló: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  private async ejecutar(): Promise<void> {
    const yaAuditado = await this.prisma.registroAuditoria.findFirst({
      where: {
        accion: 'CORRECCION_PLAN_HISTORICO_MANUAL',
        entidad: 'Prestamo',
        entidadId: PRESTAMO_ID,
      },
      select: { id: true },
    });
    if (yaAuditado) return;

    const prestamo = await this.prisma.prestamo.findFirst({
      where: { id: PRESTAMO_ID, numeroPrestamo: NUMERO_PRESTAMO, eliminadoEn: null },
      select: {
        id: true,
        cargaHistoricaEn: true,
        cuotas: {
          orderBy: { numeroCuota: 'asc' },
          select: { id: true, numeroCuota: true, fechaVencimiento: true },
        },
      },
    });
    if (!prestamo?.cargaHistoricaEn) return;

    const porId = new Map(prestamo.cuotas.map((c) => [c.id, c]));
    const c3 = porId.get(CUOTA_3_ID);
    const c4 = porId.get(CUOTA_4_ID);
    const c5 = porId.get(CUOTA_5_ID);
    if (
      prestamo.cuotas.length !== 5 ||
      !c3 || !c4 || !c5 ||
      c5.numeroCuota !== 5
    ) {
      this.logger.warn('Plan de Sarlin no coincide con el estado esperado: se omite la corrección.');
      return;
    }

    const detalle = await this.prisma.detallePago.findUnique({
      where: { id: DETALLE_PAGO_C5_ID },
      select: { cuotaId: true, monto: true },
    });
    if (!detalle || detalle.cuotaId !== CUOTA_5_ID || Number(detalle.monto) !== 120_000) {
      this.logger.warn('El DetallePago de $120.000 de Sarlin no está en la cuota 5: se omite la corrección.');
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      for (const [cuotaId, corr] of Object.entries(CORRECCIONES)) {
        await tx.cuota.update({
          where: { id: cuotaId },
          data: {
            monto: corr.monto,
            montoCapital: corr.monto,
            montoPagado: corr.montoPagado,
            estado: corr.estado,
          },
        });
      }

      await tx.prestamo.update({
        where: { id: PRESTAMO_ID },
        data: {
          monto: MONTO_FINANCIADO,
          cantidadCuotas: 5,
          totalPagado: TOTAL_ABONADO_CUOTAS,
          capitalPagado: TOTAL_ABONADO_CUOTAS,
          interesPagado: 0,
          saldoPendiente: SALDO_ESPERADO,
          estado: EstadoPrestamo.EN_MORA,
          fechaFin: c5.fechaVencimiento,
        },
      });

      await tx.registroAuditoria.create({
        data: {
          usuarioId: null,
          rolUsuario: null,
          accion: 'CORRECCION_PLAN_HISTORICO_MANUAL',
          entidad: 'Prestamo',
          entidadId: PRESTAMO_ID,
          valoresNuevos: {
            motivo: 'Plan ajustado a la tarjeta física al arranque: obligaciones 280.000/280.000/150.000/200.000/210.000 con los abonos reales 280.000/280.000/150.000/200.000/120.000; pendiente $90.000 en la cuota 5.',
            script: 'correccion-plan-historico-sarlin-arranque.ts',
            cuota3: CORRECCIONES[CUOTA_3_ID],
            cuota4: CORRECCIONES[CUOTA_4_ID],
            cuota5: CORRECCIONES[CUOTA_5_ID],
            detallePagoConservado: DETALLE_PAGO_C5_ID,
          },
          cambios: { diff: 'auto-arranque' },
        },
      });
    }, { timeout: 30000 });

    const despues = await this.prisma.prestamo.findUniqueOrThrow({
      where: { id: PRESTAMO_ID },
      select: { saldoPendiente: true },
    });
    if (Number(despues.saldoPendiente) !== SALDO_ESPERADO) {
      this.logger.error('La corrección de Sarlin no dejó el saldo en $90.000.');
      return;
    }
    this.logger.log('Plan histórico de Sarlin corregido al estado de la tarjeta física (saldo $90.000).');
  }
}
