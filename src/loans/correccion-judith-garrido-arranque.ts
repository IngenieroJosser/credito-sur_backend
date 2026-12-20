import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { RolUsuario } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UsuarioAutenticado } from '../common/types';
import { formatCurrency } from '../utils/date-utils';
import { LoansService } from './loans.service';
import {
  ConfirmarPlanAdministrativoDto,
  EditarPlanAdministrativoDto,
} from './dto/editar-plan-administrativo.dto';

/*
 * Corrección única al arranque — crédito histórico de Judith Garrido
 * Robledo (préstamo 71322c2a-9a58-4639-9ae1-a77678106277, artículo).
 *
 * La tarjeta física registró: inicial $400.000 + 19 abonos
 * 200+150+200+50+200+100+200+100+100+100+100+100+100+50+100+100+100+50+50
 * miles = $2.150.000 en cuotas → abonado total $2.550.000, debe $1.250.000.
 * El plan correcto: 19 cuotas de $340.000 de capital, interés $0
 * (los artículos no cobran interés) y artículo de $3.800.000
 * (a financiar $3.400.000).
 *
 * En producción la corrección de cuotas se aplicó con el backend viejo,
 * que infló el precio a $6.860.000 y la deuda a $6.460.000. Con el backend
 * corregido las cuotas son calendario de cobro y no mueven la deuda: el
 * arreglo es fijar el precio pactado real, que deriva monto = precio −
 * inicial y saldo = obligación − abonado, sin generar ajustes contables.
 *
 * Pasos (solo los que falten; ambos usan el flujo normal de edición
 * administrativa: simulación → huella → motivo → confirmación → auditoría):
 *   1. correccionesCuotas si alguna cuota difiere de capital $340.000,
 *      interés $0 y el abonado de la tarjeta.
 *   2. precioPactado $3.800.000 si el precio del artículo no es ese.
 *
 * Idempotente: si las cuotas y el precio ya están correctos no escribe
 * nada; al verificar el estado final crea la auditoría
 * CORRECCION_JUDITH_GARRIDO_ARRANQUE y no vuelve a actuar. Si el crédito
 * cambió por otra vía o la verificación falla, se omite con error en el
 * log y se reintenta en el próximo arranque. Nunca lanza: un fallo aquí
 * no puede tumbar el arranque del backend.
 */
const PRESTAMO_ID = '71322c2a-9a58-4639-9ae1-a77678106277';
const PRECIO_REAL = 3_800_000;
const MONTO_ESPERADO = 3_400_000;
const SALDO_ESPERADO = 1_250_000;
const CUOTA_INICIAL = 400_000;
const CAPITAL_CUOTA = 340_000;
const ABONADO_CUOTAS = 2_150_000;
const ABONOS_CUOTAS = [
  200_000, 150_000, 200_000, 50_000, 200_000, 100_000, 200_000, 100_000,
  100_000, 100_000, 100_000, 100_000, 100_000, 50_000, 100_000, 100_000,
  100_000, 50_000, 50_000,
];
const ACCION_AUDITORIA = 'CORRECCION_JUDITH_GARRIDO_ARRANQUE';
const MOTIVO =
  'Corrección de cartera histórica Judith Garrido Robledo al arranque: 19 cuotas de $340.000 de capital sin interés con los abonos reales de la tarjeta y artículo de $3.800.000 según documento de venta.';

@Injectable()
export class CorreccionJudithGarridoArranque implements OnApplicationBootstrap {
  private readonly logger = new Logger(CorreccionJudithGarridoArranque.name);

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
        `Corrección del crédito de Judith Garrido falló: ${error instanceof Error ? error.message : error}`,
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
        cargaHistoricaEn: true,
        tipoPrestamo: true,
        precioVentaArticulo: true,
        cuotaInicial: true,
        cliente: { select: { nombres: true, apellidos: true } },
        cuotas: {
          orderBy: { numeroCuota: 'asc' },
          select: { id: true, numeroCuota: true, montoCapital: true, montoInteres: true, montoPagado: true },
        },
      },
    });
    if (!prestamo) return;
    if (!prestamo.cargaHistoricaEn || prestamo.tipoPrestamo !== 'ARTICULO') {
      this.logger.warn('El crédito de Judith Garrido no es un artículo histórico: se omite la corrección.');
      return;
    }

    // Guarda de identidad: solo se toca el préstamo de Judith Garrido.
    const nombreCliente = `${prestamo.cliente?.nombres ?? ''} ${prestamo.cliente?.apellidos ?? ''}`.toLowerCase();
    if (!nombreCliente.includes('judith') || !nombreCliente.includes('garrido')) {
      this.logger.warn(
        `El préstamo ${prestamo.numeroPrestamo} no corresponde a Judith Garrido (cliente: "${nombreCliente.trim()}"): se omite.`,
      );
      return;
    }
    if (prestamo.cuotas.length !== ABONOS_CUOTAS.length) {
      this.logger.warn(
        `El plan de Judith Garrido tiene ${prestamo.cuotas.length} cuotas y se esperaban ${ABONOS_CUOTAS.length}: se omite.`,
      );
      return;
    }

    const actor = await this.actorSistema();
    if (!actor) {
      this.logger.warn('Sin administrador activo: se omite la corrección de Judith Garrido.');
      return;
    }

    let version = prestamo.version;
    const cuotas = prestamo.cuotas;

    // 1) Cuotas: solo si alguna difiere del plan de la tarjeta. Corregir la
    //    obligación en artículo no mueve la deuda (el precio del bien manda).
    if (!this.cuotasCorrectas(cuotas)) {
      const payload: EditarPlanAdministrativoDto = {
        version,
        correccionesCuotas: cuotas.map((c, i) => ({
          cuotaId: c.id,
          montoCapital: CAPITAL_CUOTA,
          montoInteres: 0,
          montoPagado: ABONOS_CUOTAS[i],
        })),
      };
      await this.aplicarEdicion(payload, actor);
      const actual = await this.prisma.prestamo.findUniqueOrThrow({
        where: { id: PRESTAMO_ID },
        select: { version: true },
      });
      version = actual.version;
      this.logger.log(`${prestamo.numeroPrestamo}: cuotas corregidas al plan de la tarjeta (19 × $340.000).`);
    }

    // 2) Precio del artículo: fija la deuda (monto = precio − inicial).
    const precioActual = Number(prestamo.precioVentaArticulo);
    if (precioActual !== PRECIO_REAL) {
      const payload: EditarPlanAdministrativoDto = { version, precioPactado: String(PRECIO_REAL) };
      await this.aplicarEdicion(payload, actor);
      this.logger.log(`${prestamo.numeroPrestamo}: precio ${precioActual} → ${PRECIO_REAL}.`);
    }

    // 3) Verificación final completa antes de sellar con la auditoría.
    const despues = await this.prisma.prestamo.findFirst({
      where: { id: PRESTAMO_ID },
      select: {
        monto: true, saldoPendiente: true, totalPagado: true,
        cuotaInicial: true, precioVentaArticulo: true,
        cuotas: {
          orderBy: { numeroCuota: 'asc' },
          select: { montoCapital: true, montoInteres: true, montoPagado: true },
        },
      },
    });
    if (!despues) {
      this.logger.error('El crédito de Judith Garrido no existe tras la corrección.');
      return;
    }
    const abonadoCuotas = despues.cuotas.reduce((s, c) => s + Number(c.montoPagado), 0);
    const fallos: string[] = [];
    if (Number(despues.precioVentaArticulo) !== PRECIO_REAL) {
      fallos.push(`precio ${despues.precioVentaArticulo} ≠ ${PRECIO_REAL}`);
    }
    if (Number(despues.monto) !== MONTO_ESPERADO) fallos.push(`monto ${despues.monto} ≠ ${MONTO_ESPERADO}`);
    if (Number(despues.saldoPendiente) !== SALDO_ESPERADO) {
      fallos.push(`saldo ${despues.saldoPendiente} ≠ ${SALDO_ESPERADO}`);
    }
    if (Number(despues.cuotaInicial) !== CUOTA_INICIAL) {
      fallos.push(`cuotaInicial ${despues.cuotaInicial} ≠ ${CUOTA_INICIAL}`);
    }
    if (!this.cuotasCorrectas(despues.cuotas)) {
      fallos.push('las 19 cuotas no quedaron en capital $340.000 / interés $0 / abonos de la tarjeta');
    }
    if (Math.round(abonadoCuotas) !== ABONADO_CUOTAS) {
      fallos.push(`abonado en cuotas ${abonadoCuotas} ≠ ${ABONADO_CUOTAS}`);
    }
    const abonadoTotal = abonadoCuotas + Number(despues.cuotaInicial);
    if (Math.round(abonadoTotal) !== ABONADO_CUOTAS + CUOTA_INICIAL) {
      fallos.push(`abonado total ${abonadoTotal} ≠ ${ABONADO_CUOTAS + CUOTA_INICIAL}`);
    }
    if (fallos.length) {
      this.logger.error(
        `La corrección de Judith Garrido no dejó el estado esperado: ${fallos.join('; ')}. Se reintentará en el próximo arranque.`,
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
          motivo: 'Estado final verificado al arranque: artículo $3.800.000, a financiar $3.400.000, saldo $1.250.000, 19 cuotas de $340.000 con abonos de la tarjeta, abonado total $2.550.000.',
          script: 'correccion-judith-garrido-arranque.ts',
          precio: PRECIO_REAL,
          monto: MONTO_ESPERADO,
          saldo: SALDO_ESPERADO,
          abonadoTotal,
        },
        cambios: { diff: 'auto-arranque' },
      },
    });
    this.logger.log(
      `${prestamo.numeroPrestamo}: crédito de Judith Garrido verificado (artículo ${formatCurrency(PRECIO_REAL)}, saldo ${formatCurrency(SALDO_ESPERADO)}). No volverá a corregirse.`,
    );
  }

  /**
   * Simula y confirma una edición del plan administrativo con el flujo
   * normal (huella → motivo → autorización → auditoría). Si la simulación
   * genera excedente a favor del cliente se aborta: ese tratamiento
   * (saldo a favor vs devolución) requiere decisión humana.
   */
  private async aplicarEdicion(
    payload: EditarPlanAdministrativoDto,
    actor: UsuarioAutenticado,
  ): Promise<void> {
    const simulacion = await this.loans.editarPlanAdministrativo(PRESTAMO_ID, payload, actor);
    const excedente = (simulacion as { excedente?: { total?: number } }).excedente;
    if (excedente && Number(excedente.total) > 0) {
      throw new Error('La corrección generaría excedente a favor del cliente: requiere tratamiento manual.');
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
    await this.loans.editarPlanAdministrativo(PRESTAMO_ID, confirmacion, actor, confirmacion);
  }

  private cuotasCorrectas(
    cuotas: ReadonlyArray<{ montoCapital: unknown; montoInteres: unknown; montoPagado: unknown }>,
  ): boolean {
    return cuotas.length === ABONOS_CUOTAS.length && cuotas.every((c, i) =>
      Number(c.montoCapital) === CAPITAL_CUOTA &&
      Number(c.montoInteres) === 0 &&
      Math.round(Number(c.montoPagado) / 1000) === ABONOS_CUOTAS[i] / 1000,
    );
  }

  private async actorSistema(): Promise<UsuarioAutenticado | null> {
    const actor = await this.prisma.usuario.findFirst({
      where: {
        estado: 'ACTIVO',
        eliminadoEn: null,
        rol: { in: [RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR] },
      },
      orderBy: { creadoEn: 'asc' },
      select: { id: true, correo: true, rol: true },
    });
    return actor;
  }
}
