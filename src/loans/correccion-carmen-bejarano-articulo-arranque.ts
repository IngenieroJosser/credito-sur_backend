import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { EstadoCuota, RolUsuario } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UsuarioAutenticado } from '../common/types';
import { formatCurrency } from '../utils/date-utils';
import { LoansService } from './loans.service';
import {
  ConfirmarPlanAdministrativoDto,
  EditarPlanAdministrativoDto,
} from './dto/editar-plan-administrativo.dto';

/*
 * Corrección única al arranque — crédito de artículo de Carmen Bejarano
 * (préstamo 0ef040e5-1989-43b1-848c-13f6a3174509, BATERIA NIA 12 PZS).
 *
 * El contrato real es: artículo $415.000, cuota inicial $55.000 → a
 * financiar $360.000 en 6 quincenas de $60.000. En producción el crédito
 * quedó con `monto` $480.000 y 8 cuotas, así que el saldo y el calendario
 * no cuadran con el precio pactado.
 *
 * El capital de un artículo debe cumplir `monto = precioVentaArticulo −
 * cuotaInicial` (precio $415.000 − inicial $55.000 = $360.000), pero el
 * flujo de edición del modal solo reescribe ese capital cuando cambian el
 * precio o la inicial — y aquí ambos ya están bien. La corrección reusa el
 * mismo motor de edición administrativa pasándole el capital objetivo:
 * reduce a 6 cuotas, conserva las 2 ya cobradas y reparte $60.000 en las 4
 * futuras (saldo $240.000). El motor genera el ajuste de cartera contable
 * por la reducción, exige huella + motivo + autorización y deja auditoría.
 *
 * Idempotente: si el crédito ya tiene monto $360.000 y 6 cuotas solo
 * verifica y sella la auditoría CORRECCION_CARMEN_BEJARANO_ARTICULO_ARRANQUE
 * sin volver a actuar. Si el precio, la inicial o las cuotas a retirar no
 * calzan con el patrón esperado, se omite con warn y se reintenta al
 * próximo arranque. Nunca lanza: un fallo aquí no puede tumbar el arranque.
 */
const PRESTAMO_ID = '0ef040e5-1989-43b1-848c-13f6a3174509';
const PRECIO_PACTADO = 415_000;
const CUOTA_INICIAL = 55_000;
const MONTO_ESPERADO = PRECIO_PACTADO - CUOTA_INICIAL; // 360.000
const CUOTAS_ESPERADAS = 6;
const CUOTA_REGISTRADA = 60_000;
const CUOTAS_COBRADAS = 2;
const SALDO_ESPERADO = 240_000;
const ACCION_AUDITORIA = 'CORRECCION_CARMEN_BEJARANO_ARTICULO_ARRANQUE';
const MOTIVO =
  'Corrección del crédito de artículo al arranque: el capital financiado no coincide con el precio pactado. Se fija a financiar $360.000 (precio $415.000 − inicial $55.000) en 6 cuotas de $60.000, conservando los abonos ya recibidos.';

@Injectable()
export class CorreccionCarmenBejaranoArticuloArranque
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(
    CorreccionCarmenBejaranoArticuloArranque.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly loans: LoansService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    try {
      await this.ejecutar();
    } catch (error) {
      this.logger.error(
        `Corrección del artículo de Carmen Bejarano falló: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  private async ejecutar(): Promise<void> {
    const yaAuditado = await this.prisma.registroAuditoria.findFirst({
      where: { accion: ACCION_AUDITORIA, entidad: 'Prestamo', entidadId: PRESTAMO_ID },
      select: { id: true },
    });
    if (yaAuditado) return;

    const prestamo = await this.prisma.prestamo.findFirst({
      where: { id: PRESTAMO_ID, eliminadoEn: null },
      select: {
        id: true,
        numeroPrestamo: true,
        version: true,
        tipoPrestamo: true,
        monto: true,
        saldoPendiente: true,
        precioVentaArticulo: true,
        cuotaInicial: true,
        cantidadCuotas: true,
        cliente: { select: { nombres: true, apellidos: true } },
        cuotas: {
          orderBy: { numeroCuota: 'asc' },
          select: {
            id: true,
            numeroCuota: true,
            monto: true,
            montoCapital: true,
            montoInteres: true,
            montoPagado: true,
            montoInteresMora: true,
            estado: true,
            extensionId: true,
            fechaPago: true,
            fechaVencimientoProrroga: true,
            detallesPago: { select: { id: true } },
          },
        },
      },
    });
    if (!prestamo) return;
    if (prestamo.tipoPrestamo !== 'ARTICULO') {
      this.logger.warn(
        `El crédito ${prestamo.numeroPrestamo} no es de artículo: se omite la corrección del artículo de Carmen Bejarano.`,
      );
      return;
    }

    // Guarda de identidad: solo se toca el préstamo de Carmen Bejarano.
    const nombreCliente =
      `${prestamo.cliente?.nombres ?? ''} ${prestamo.cliente?.apellidos ?? ''}`.toLowerCase();
    if (!nombreCliente.includes('carmen') || !nombreCliente.includes('bejarano')) {
      this.logger.warn(
        `El préstamo ${prestamo.numeroPrestamo} no corresponde a Carmen Bejarano (cliente: "${nombreCliente.trim()}"): se omite.`,
      );
      return;
    }

    // Precio e inicial ya están correctos; si no lo están, no es el patrón
    // auditado y la corrección requiere revisión humana.
    const precioActual = Number(prestamo.precioVentaArticulo);
    const inicialActual = Number(prestamo.cuotaInicial);
    if (precioActual !== PRECIO_PACTADO || inicialActual !== CUOTA_INICIAL) {
      this.logger.warn(
        `El artículo de Carmen Bejarano tiene precio ${precioActual} e inicial ${inicialActual} (se esperaban ${PRECIO_PACTADO} y ${CUOTA_INICIAL}): se omite la corrección del capital.`,
      );
      return;
    }

    // Solo se retiran cuotas sin dinero ni historial de pago.
    const aRetirar = prestamo.cuotas.filter(
      (c) => c.numeroCuota > CUOTAS_ESPERADAS,
    );
    const sucia = aRetirar.find(
      (c) =>
        c.detallesPago.length > 0 ||
        Number(c.montoPagado) > 0 ||
        Number(c.montoInteresMora) > 0 ||
        c.estado !== EstadoCuota.PENDIENTE ||
        c.extensionId ||
        c.fechaVencimientoProrroga ||
        c.fechaPago,
    );
    if (sucia) {
      this.logger.warn(
        `La cuota ${sucia.numeroCuota} de ${prestamo.numeroPrestamo} tiene pagos o historial: se omite la corrección del artículo de Carmen Bejarano.`,
      );
      return;
    }

    const yaCorrecto =
      Number(prestamo.monto) === MONTO_ESPERADO &&
      prestamo.cantidadCuotas === CUOTAS_ESPERADAS;
    if (yaCorrecto) {
      await this.verificarYSellar(prestamo.numeroPrestamo);
      return;
    }

    const actor = await this.actorSistema();
    if (!actor) {
      this.logger.warn(
        'Sin administrador activo: se omite la corrección del artículo de Carmen Bejarano.',
      );
      return;
    }

    const payload: EditarPlanAdministrativoDto = {
      version: prestamo.version,
      monto: MONTO_ESPERADO,
      cantidadCuotas: CUOTAS_ESPERADAS,
    };
    await this.aplicarEdicion(payload, actor);
    this.logger.log(
      `${prestamo.numeroPrestamo}: capital fijado a ${formatCurrency(MONTO_ESPERADO)} en ${CUOTAS_ESPERADAS} cuotas de ${formatCurrency(CUOTA_REGISTRADA)}.`,
    );

    await this.verificarYSellar(prestamo.numeroPrestamo);
  }

  /**
   * Simula y confirma la edición del plan con el flujo normal (huella →
   * motivo → autorización → auditoría). Si la simulación genera excedente
   * a favor del cliente se aborta: ese tratamiento (saldo a favor vs
   * devolución) requiere decisión humana.
   */
  private async aplicarEdicion(
    payload: EditarPlanAdministrativoDto,
    actor: UsuarioAutenticado,
  ): Promise<void> {
    const simulacion = await this.loans.editarPlanAdministrativo(
      PRESTAMO_ID,
      payload,
      actor,
    );
    const excedente = (simulacion as { excedente?: { total?: number } }).excedente;
    if (excedente && Number(excedente.total) > 0) {
      throw new Error(
        'La corrección generaría excedente a favor del cliente: requiere tratamiento manual.',
      );
    }
    const huella = (simulacion as { huella?: string }).huella;
    if (!huella) throw new Error('La simulación no devolvió huella.');
    const confirmacion = {
      ...payload,
      huella,
      autorizaAjusteCartera: true,
      motivo: MOTIVO,
      tipoCambio: 'CORRECCION',
    } as ConfirmarPlanAdministrativoDto;
    await this.loans.editarPlanAdministrativo(
      PRESTAMO_ID,
      confirmacion,
      actor,
      confirmacion,
    );
  }

  /** Verifica el estado final y, si es correcto, sella la auditoría una vez. */
  private async verificarYSellar(numeroPrestamo: string): Promise<void> {
    const despues = await this.prisma.prestamo.findFirst({
      where: { id: PRESTAMO_ID },
      select: {
        monto: true,
        saldoPendiente: true,
        precioVentaArticulo: true,
        cuotaInicial: true,
        cantidadCuotas: true,
        cuotas: {
          orderBy: { numeroCuota: 'asc' },
          select: {
            numeroCuota: true,
            montoCapital: true,
            montoInteres: true,
            montoPagado: true,
          },
        },
      },
    });
    if (!despues) {
      this.logger.error('El artículo de Carmen Bejarano no existe tras la corrección.');
      return;
    }

    const fallos: string[] = [];
    if (Number(despues.precioVentaArticulo) !== PRECIO_PACTADO) {
      fallos.push(`precio ${despues.precioVentaArticulo} ≠ ${PRECIO_PACTADO}`);
    }
    if (Number(despues.cuotaInicial) !== CUOTA_INICIAL) {
      fallos.push(`inicial ${despues.cuotaInicial} ≠ ${CUOTA_INICIAL}`);
    }
    if (Number(despues.monto) !== MONTO_ESPERADO) {
      fallos.push(`monto ${despues.monto} ≠ ${MONTO_ESPERADO}`);
    }
    if (despues.cantidadCuotas !== CUOTAS_ESPERADAS) {
      fallos.push(`cuotas ${despues.cantidadCuotas} ≠ ${CUOTAS_ESPERADAS}`);
    }
    if (Number(despues.saldoPendiente) !== SALDO_ESPERADO) {
      fallos.push(`saldo ${despues.saldoPendiente} ≠ ${SALDO_ESPERADO}`);
    }
    if (!this.cuotasEnPlan(despues.cuotas)) {
      fallos.push(
        `las cuotas no quedaron en ${CUOTAS_ESPERADAS} × ${CUOTA_REGISTRADA} con las ${CUOTAS_COBRADAS} primeras cobradas`,
      );
    }
    if (fallos.length) {
      this.logger.error(
        `La corrección del artículo de Carmen Bejarano no dejó el estado esperado: ${fallos.join('; ')}. Se reintentará en el próximo arranque.`,
      );
      return;
    }

    await this.prisma.registroAuditoria.create({
      data: {
        usuarioId: null,
        rolUsuario: null,
        accion: ACCION_AUDITORIA,
        entidad: 'Prestamo',
        entidadId: PRESTAMO_ID,
        valoresNuevos: {
          motivo:
            'Estado final verificado al arranque: artículo de $415.000, a financiar $360.000, 6 cuotas de $60.000, saldo $240.000.',
          script: 'correccion-carmen-bejarano-articulo-arranque.ts',
          precio: PRECIO_PACTADO,
          inicial: CUOTA_INICIAL,
          monto: MONTO_ESPERADO,
          saldo: SALDO_ESPERADO,
          cuotas: CUOTAS_ESPERADAS,
        },
        cambios: { diff: 'auto-arranque' },
      },
    });
    this.logger.log(
      `${numeroPrestamo}: artículo de Carmen Bejarano verificado (${formatCurrency(MONTO_ESPERADO)} en ${CUOTAS_ESPERADAS} cuotas, saldo ${formatCurrency(SALDO_ESPERADO)}). No volverá a corregirse.`,
    );
  }

  private cuotasEnPlan(
    cuotas: ReadonlyArray<{
      numeroCuota: number;
      montoCapital: unknown;
      montoInteres: unknown;
      montoPagado: unknown;
    }>,
  ): boolean {
    if (cuotas.length !== CUOTAS_ESPERADAS) return false;
    return cuotas.every((c, i) => {
      const capitalOk =
        Math.round(Number(c.montoCapital)) === CUOTA_REGISTRADA &&
        Math.round(Number(c.montoInteres)) === 0;
      const cobroOk =
        i < CUOTAS_COBRADAS ? Math.round(Number(c.montoPagado)) === CUOTA_REGISTRADA : true;
      return capitalOk && cobroOk;
    });
  }

  private async actorSistema(): Promise<UsuarioAutenticado | null> {
    return this.prisma.usuario.findFirst({
      where: {
        estado: 'ACTIVO',
        eliminadoEn: null,
        rol: { in: [RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR] },
      },
      orderBy: { creadoEn: 'asc' },
      select: { id: true, correo: true, rol: true },
    });
  }
}
