import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { EstadoCuota, EstadoPrestamo } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { formatCurrency, getBogotaDayKey } from '../utils/date-utils';
import {
  envolverArranque,
  yaFueAuditadoArranque,
  registrarAuditoriaArranque,
  type EscrituraAuditoria,
} from './correccion-arranque-compartida';

/*
 * Corrección única al arranque — plan de dos créditos históricos importados
 * el 22 dic 2026 cuya cuota real es $150.000 (capital $125.000 + interés
 * $25.000), no los $175.000 que la carga asumió.
 *
 *  - Verónica Palacios Parra (DNI 1077442315): la empresa cobra $150.000 por
 *    cuota; el abonado real es $900.000 = 6 cuotas pagadas, quedan 2
 *    pendientes ($300.000). La carga había dejado 8 cuotas de $175.000 con
 *    $1.050.000 repartidos.
 *  - Diana Patricia Perea (DNI 1003934396): misma cuota real de $150.000; el
 *    abonado real es $1.050.000 = 7 cuotas pagadas, queda 1 pendiente
 *    ($150.000). La carga había dejado $1.200.000 abonado (8 × $150.000
 *    sobre obligaciones de $175.000).
 *
 * En ambos casos el capital financiado pasa a $1.000.000 (8 × $125.000) y el
 * interés total se conserva en $200.000 (8 × $25.000): la obligación total
 * del plan queda en $1.200.000, que es lo que el cliente paga.
 *
 * Seguridad:
 *  - Idempotente: sello por auditoría REPARACION_PLAN_150K_HISTORICO y por
 *    verificación del estado final (8 cuotas de $150.000 y abonado objetivo).
 *  - Nunca adivina: la firma exige cliente + EFECTIVO + carga histórica +
 *    8 cuotas + el monto de capital que tenía la carga; si el estado no
 *    coincide exactamente se omite.
 *  - No toca dinero real: si alguna cuota tiene DetallePago, prórroga o la
 *    crédito tiene pagos o ajustes, se omite.
 *  - Nunca lanza: un fallo aquí no puede tumbar el arranque.
 */
const SCRIPT = 'correccion-plan-150k-historico-arranque.ts';
const ACCION_AUDITORIA = 'REPARACION_PLAN_150K_HISTORICO';

const MONTO_CUOTA = 150_000;
const CAPITAL_CUOTA = 125_000;
const INTERES_CUOTA = 25_000;
const CANTIDAD_CUOTAS = 8;
const CAPITAL_TOTAL = CANTIDAD_CUOTAS * CAPITAL_CUOTA; // $1.000.000

interface CasoCorreccion {
  dni: string;
  nombre: string;
  /** Capital que dejó la carga (firma del estado a corregir). */
  montoCarga: number;
  /** Abonado total que muestra la carga (firma del estado a corregir). */
  abonadoCarga: number;
  /** Cuotas pagadas en la realidad: las primeras N × $150.000. */
  cuotasPagadas: number;
}

const CASOS: CasoCorreccion[] = [
  {
    dni: '1077442315',
    nombre: 'Verónica Palacios Parra',
    montoCarga: 1_175_000,
    abonadoCarga: 1_050_000,
    cuotasPagadas: 6, // $900.000 abonado real → quedan $300.000
  },
  {
    dni: '1003934396',
    nombre: 'Diana Patricia Perea',
    montoCarga: 1_200_000,
    abonadoCarga: 1_200_000,
    cuotasPagadas: 7, // $1.050.000 abonado real → queda $150.000
  },
];

@Injectable()
export class CorreccionPlan150kHistoricoArranque implements OnApplicationBootstrap {
  private readonly logger = new Logger(CorreccionPlan150kHistoricoArranque.name);

  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap(): Promise<void> {
    await envolverArranque(
      this.logger,
      'Corrección del plan $150.000 de cartera histórica al arranque',
      () => this.ejecutar(),
    );
  }

  private async ejecutar(): Promise<void> {
    const hoy = getBogotaDayKey(new Date());
    for (const caso of CASOS) {
      await this.corregirCaso(caso, hoy);
    }
  }

  private async corregirCaso(caso: CasoCorreccion, hoy: string): Promise<void> {
    const candidatos = await this.prisma.prestamo.findMany({
      where: {
        eliminadoEn: null,
        tipoPrestamo: 'EFECTIVO',
        cargaHistoricaEn: { not: null },
        cantidadCuotas: CANTIDAD_CUOTAS,
        cliente: { dni: caso.dni },
      },
      select: {
        id: true,
        numeroPrestamo: true,
        estado: true,
        monto: true,
        totalPagado: true,
        pagos: { select: { id: true }, take: 1 },
        ajustesCuota: { select: { id: true }, take: 1 },
        cuotas: {
          orderBy: { numeroCuota: 'asc' },
          select: {
            id: true,
            numeroCuota: true,
            monto: true,
            montoPagado: true,
            estado: true,
            fechaVencimiento: true,
            fechaVencimientoProrroga: true,
            fechaPago: true,
            extensionId: true,
            montoInteresMora: true,
            detallesPago: { select: { id: true }, take: 1 },
          },
        },
      },
    });

    if (candidatos.length === 0) {
      this.logger.warn(
        `${caso.nombre}: no se encontró crédito EFECTIVO histórico de 8 cuotas; se omite.`,
      );
      return;
    }
    if (candidatos.length > 1) {
      this.logger.warn(
        `${caso.nombre}: ${candidatos.length} créditos coinciden con la firma ` +
          `(${candidatos.map((c) => c.numeroPrestamo).join(', ')}); ` +
          'se omite para no adivinar sobre dinero. Revisar duplicados.',
      );
      return;
    }

    const prestamo = candidatos[0];
    const abonadoActual = prestamo.cuotas.reduce(
      (s, c) => s + Number(c.montoPagado ?? 0),
      0,
    );
    const abonadoObjetivo = caso.cuotasPagadas * MONTO_CUOTA;

    const planCorrecto =
      Number(prestamo.monto) === CAPITAL_TOTAL &&
      prestamo.cuotas.length === CANTIDAD_CUOTAS &&
      prestamo.cuotas.every((c) => Number(c.monto) === MONTO_CUOTA) &&
      abonadoActual === abonadoObjetivo;
    if (planCorrecto) {
      if (!(await yaFueAuditadoArranque(this.prisma, ACCION_AUDITORIA, prestamo.id))) {
        await registrarAuditoriaArranque(this.prisma, {
          accion: ACCION_AUDITORIA,
          prestamoId: prestamo.id,
          motivo: 'Verificación al arranque: el plan ya estaba correcto.',
          script: SCRIPT,
          cliente: caso.nombre,
          estado: 'plan ya correcto',
        });
      }
      return;
    }
    if (await yaFueAuditadoArranque(this.prisma, ACCION_AUDITORIA, prestamo.id)) return;

    // La firma solo acepta el estado exacto que dejó la carga: otro monto u
    // otro abonado significa que el crédito se movió por otra vía.
    const estadoCoincide =
      Number(prestamo.monto) === caso.montoCarga &&
      abonadoActual === caso.abonadoCarga &&
      prestamo.cuotas.length === CANTIDAD_CUOTAS;
    if (!estadoCoincide) {
      this.logger.warn(
        `${caso.nombre} (${prestamo.numeroPrestamo}): el estado no coincide con la ` +
          `firma esperada (capital ${formatCurrency(Number(prestamo.monto))}, ` +
          `abonado ${formatCurrency(abonadoActual)}); se omite.`,
      );
      return;
    }

    // Dinero real o condiciones que la cuota real no contempla = no se toca:
    // pagos, ajustes, prórrogas, mora cobrada ni cuotas prórrogadas.
    const conDineroReal =
      prestamo.pagos.length > 0 ||
      prestamo.ajustesCuota.length > 0 ||
      prestamo.cuotas.some(
        (c) =>
          c.detallesPago.length > 0 ||
          c.extensionId !== null ||
          c.estado === EstadoCuota.PRORROGADA ||
          Number(c.montoInteresMora ?? 0) > 0,
      );
    if (conDineroReal) {
      this.logger.warn(
        `${caso.nombre} (${prestamo.numeroPrestamo}): tiene pagos, ajustes, ` +
          'prórrogas o mora real; se omite la corrección.',
      );
      return;
    }

    this.logger.log(
      `${caso.nombre} (${prestamo.numeroPrestamo}): corrigiendo plan ` +
        `(${CANTIDAD_CUOTAS} cuotas de $175.000 → ${CANTIDAD_CUOTAS} × ` +
        `${formatCurrency(MONTO_CUOTA)}, abonado ${formatCurrency(caso.abonadoCarga)} → ` +
        `${formatCurrency(abonadoObjetivo)}).`,
    );

    await this.prisma.$transaction(async (tx) => {
      for (const cuota of prestamo.cuotas) {
        const pagada = cuota.numeroCuota <= caso.cuotasPagadas;
        const vencida =
          getBogotaDayKey(cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento) < hoy;
        await tx.cuota.update({
          where: { id: cuota.id },
          data: {
            monto: MONTO_CUOTA,
            montoCapital: CAPITAL_CUOTA,
            montoInteres: INTERES_CUOTA,
            montoPagado: pagada ? MONTO_CUOTA : 0,
            estado: pagada
              ? EstadoCuota.PAGADA
              : vencida
                ? EstadoCuota.VENCIDA
                : EstadoCuota.PENDIENTE,
            // La fecha de pago supuesta de la carga no existe en la realidad:
            // la cuota que queda sin abono la pierde.
            fechaPago: pagada ? cuota.fechaPago : null,
          },
        });
      }

      const hayVencida = prestamo.cuotas.some(
        (c) =>
          c.numeroCuota > caso.cuotasPagadas &&
          getBogotaDayKey(c.fechaVencimientoProrroga ?? c.fechaVencimiento) < hoy,
      );

      await tx.prestamo.update({
        where: { id: prestamo.id },
        data: {
          monto: CAPITAL_TOTAL,
          totalPagado: abonadoObjetivo,
          capitalPagado: caso.cuotasPagadas * CAPITAL_CUOTA,
          interesPagado: caso.cuotasPagadas * INTERES_CUOTA,
          saldoPendiente: (CANTIDAD_CUOTAS - caso.cuotasPagadas) * MONTO_CUOTA,
          estado: hayVencida ? EstadoPrestamo.EN_MORA : EstadoPrestamo.ACTIVO,
          estadoSincronizacion: 'PENDIENTE',
        },
      });

      await registrarAuditoriaArranque(tx as unknown as EscrituraAuditoria, {
        accion: ACCION_AUDITORIA,
        prestamoId: prestamo.id,
        cliente: caso.nombre,
        motivo:
          'Plan corregido a la cuota real de $150.000 (capital $125.000 + interés $25.000): ' +
          `${caso.cuotasPagadas} cuotas pagadas con el abonado real ` +
          `${formatCurrency(abonadoObjetivo)}.`,
        script: SCRIPT,
        estado: 'corregido',
        valoresAnteriores: {
          monto: Number(prestamo.monto),
          totalPagado: Number(prestamo.totalPagado),
          abonadoCuotas: caso.abonadoCarga,
        },
        valoresNuevos: {
          monto: CAPITAL_TOTAL,
          cuota: MONTO_CUOTA,
          capitalCuota: CAPITAL_CUOTA,
          interesCuota: INTERES_CUOTA,
          cuotasPagadas: caso.cuotasPagadas,
          totalPagado: abonadoObjetivo,
          saldoPendiente: (CANTIDAD_CUOTAS - caso.cuotasPagadas) * MONTO_CUOTA,
        },
      });
    }, { timeout: 30000 });

    const despues = await this.prisma.prestamo.findUniqueOrThrow({
      where: { id: prestamo.id },
      select: { saldoPendiente: true, estado: true },
    });
    const saldoEsperado = (CANTIDAD_CUOTAS - caso.cuotasPagadas) * MONTO_CUOTA;
    if (Number(despues.saldoPendiente) !== saldoEsperado) {
      this.logger.error(
        `${caso.nombre}: la corrección no dejó el saldo en ${formatCurrency(saldoEsperado)}.`,
      );
      return;
    }
    this.logger.log(
      `${caso.nombre}: plan corregido (${CANTIDAD_CUOTAS} × ${formatCurrency(MONTO_CUOTA)}, ` +
        `saldo ${formatCurrency(saldoEsperado)}, estado ${despues.estado}). No volverá a corregirse.`,
    );
  }
}
