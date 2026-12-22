import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { EstadoCuota, FrecuenciaPago } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UsuarioAutenticado } from '../common/types';
import { formatCurrency, getBogotaDayKey } from '../utils/date-utils';
import { calcularFechaVencimiento } from './utils/amortizacion.utils';
import { corregirArticuloHistorico } from './correccion-articulo-historico';
import {
  ConfirmarCorreccionArticuloHistoricoDto,
  SimularCorreccionArticuloHistoricoDto,
} from './dto/corregir-articulo-historico.dto';
import {
  envolverArranque,
  yaFueAuditadoArranque,
  registrarAuditoriaArranque,
  actorSistemaArranque,
} from './correccion-arranque-compartida';

/*
 * Corrección única al arranque — planes ficticios de la importación en dos
 * créditos históricos de artículo. La tarjeta física manda:
 *
 *   Gerlin Padilla Ortiz (HIST-4344afb0…): TV Kalley 50", 220×10 cuotas
 *   quincenales, precio $2.570.000, inicial $370.000. Abonos en cuotas:
 *   220+220+267+400+260+220 = $1.587.000 → debe $613.000, no $880.000.
 *   La importación inventó 6 cuotas de $220.000 y dejó el crédito PAGADO
 *   con saldo fantasma: el cobrador no tenía nada que cobrarle.
 *
 *   Teobaldo Josè Lopez (HIST-9d28837e…): Lavadora, 200×8 cuotas
 *   quincenales, precio $1.900.000, inicial $300.000. Abonos en cuotas:
 *   200+200+400 = $800.000 → debe $800.000, no $1.000.000.
 *
 * El plan correcto lo calcula el flujo normal de corrección de artículo
 * histórico (prepararCorreccionFinanciera): reparte el abonado en cascada
 * sobre las cuotas nuevas y recalcula monto, saldo, totalPagado y estado.
 *
 *   Gerlin: 10 cuotas de $220.000 → c1-c7 pagadas, c8 parcial, c9-c10
 *   pendientes → estado vigente para el cobrador.
 *   Teobaldo: 8 cuotas de $200.000 → c1-c4 pagadas, c5-c8 pendientes.
 *
 * Idempotente: si el crédito ya tiene la cantidad de cuotas del plan
 * correcto solo sella la auditoría. Si algo no calza, se omite con warn y
 * se reintenta al próximo arranque. Nunca lanza.
 */
interface CorreccionPlan {
  prestamoId: string;
  nombre: string;
  precio: number;
  inicial: number;
  abonos: number;
  cantidadCuotas: number;
  motivo: string;
}

const CORRECCIONES: CorreccionPlan[] = [
  {
    prestamoId: 'eb6f5c3e-fce6-4cad-b20f-f6dd76f19b06',
    nombre: 'Gerlin Padilla Ortiz',
    precio: 2_570_000,
    inicial: 370_000,
    abonos: 1_587_000,
    cantidadCuotas: 10,
    motivo:
      'Reconstrucción del plan de Gerlin Padilla Ortiz según tarjeta física: 10 cuotas quincenales de $220.000 con los abonos reales de $1.587.000.',
  },
  {
    prestamoId: '70449d57-c3b6-4f2c-a0e0-e2c235a5c7d2',
    nombre: 'Teobaldo Josè Lopez',
    precio: 1_900_000,
    inicial: 300_000,
    abonos: 800_000,
    cantidadCuotas: 8,
    motivo:
      'Reconstrucción del plan de Teobaldo Josè Lopez según tarjeta física: 8 cuotas quincenales de $200.000 con los abonos reales de $800.000.',
  },
];
const ACCION_AUDITORIA = 'CORRECCION_PLANES_HISTORICOS_ARRANQUE';

@Injectable()
export class CorreccionPlanesHistoricosArranque implements OnApplicationBootstrap {
  private readonly logger = new Logger(CorreccionPlanesHistoricosArranque.name);

  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap(): Promise<void> {
    await envolverArranque(
      this.logger,
      'Corrección de planes históricos al arranque',
      () => this.ejecutar(),
    );
  }

  private async ejecutar(): Promise<void> {
    const actor = await actorSistemaArranque(this.prisma);
    if (!actor) {
      this.logger.warn('Sin administrador activo: se omiten las correcciones de planes históricos.');
      return;
    }
    for (const correccion of CORRECCIONES) {
      try {
        await this.corregirUno(correccion, actor);
      } catch (error) {
        this.logger.error(
          `Corrección del plan de ${correccion.nombre} falló: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
  }

  private async corregirUno(
    correccion: CorreccionPlan,
    actor: UsuarioAutenticado,
  ): Promise<void> {
    if (await yaFueAuditadoArranque(this.prisma, ACCION_AUDITORIA, correccion.prestamoId)) return;

    const prestamo = await this.prisma.prestamo.findFirst({
      where: { id: correccion.prestamoId, eliminadoEn: null },
      select: {
        id: true,
        numeroPrestamo: true,
        tipoPrestamo: true,
        cargaHistoricaEn: true,
        cantidadCuotas: true,
        estado: true,
        saldoPendiente: true,
        cliente: { select: { nombres: true, apellidos: true } },
        frecuenciaPago: true,
        fechaPrimerCobro: true,
        precioVentaArticulo: true,
        cuotaInicial: true,
        monto: true,
        interesCondonado: true,
        cuotas: {
          select: {
            id: true,
            numeroCuota: true,
            estado: true,
            monto: true,
            montoPagado: true,
            fechaVencimiento: true,
            fechaVencimientoProrroga: true,
            extensionId: true,
            montoInteresMora: true,
            fechaPago: true,
            _count: { select: { detallesPago: true } },
          },
        },
      },
    });
    if (!prestamo) return;

    const nombre = `${prestamo.cliente?.nombres ?? ''} ${prestamo.cliente?.apellidos ?? ''}`
      .toLowerCase();
    if (!nombre.includes(correccion.nombre.split(' ')[0].toLowerCase())) {
      this.logger.warn(
        `El préstamo ${prestamo.numeroPrestamo} no corresponde a ${correccion.nombre}: se omite.`,
      );
      return;
    }
    if (
      prestamo.tipoPrestamo !== 'ARTICULO' ||
      !prestamo.cargaHistoricaEn
    ) {
      this.logger.warn(
        `El crédito ${prestamo.numeroPrestamo} de ${correccion.nombre} no es artículo histórico: se omite.`,
      );
      return;
    }
    /*
     * Guardia contra el orden de arranque: la materialización de cuotas por
     * saldo descubierto puede dejar el crédito con la misma cantidadCuotas
     * objetivo pero SIN los abonos repartidos en cascada (las cuotas pagadas
     * no coinciden con la tarjeta). Solo se sella si el plan ya refleja los
     * pagos reales: valor de cuota = (precio − inicial) / cuotas y las
     * cuotas PAGADA/PARCIAL esperadas por el abonado.
     */
    const valorCuota =
      (correccion.precio - correccion.inicial) / correccion.cantidadCuotas;
    const esperadasPagadas = Math.floor(correccion.abonos / valorCuota);
    const esperadasParciales =
      correccion.abonos - esperadasPagadas * valorCuota > 0 ? 1 : 0;
    const pagadas = prestamo.cuotas.filter((c) => c.estado === 'PAGADA').length;
    const parciales = prestamo.cuotas.filter((c) => c.estado === 'PARCIAL').length;
    if (
      prestamo.cantidadCuotas === correccion.cantidadCuotas &&
      pagadas === esperadasPagadas &&
      parciales === esperadasParciales &&
      (Number(prestamo.saldoPendiente) <= 0 || prestamo.estado !== 'PAGADO')
    ) {
      await this.sellarAuditoria(correccion.prestamoId, correccion.nombre, 'plan ya correcto');
      return;
    }

    /*
     * Vía principal: la corrección de histórico (simular → huella →
     * confirmar) para créditos ACTIVO/EN_MORA. Si el plan persistido no
     * concilia con el capital (p. ej. Teobaldo: 3 cuotas por $600.000 contra
     * $1.600.000 financiados — el caso de saldo descubierto que la
     * materialización también cubre), la corrección se niega a reinterpretar
     * y se cae a la reconstrucción directa, que sí admite ese punto de
     * partida porque no hay pagos reales de caja detrás.
     */
    try {
      await this.corregirPorFlujoHistorico(correccion, prestamo, actor);
      return;
    } catch (error) {
      this.logger.warn(
        `${prestamo.numeroPrestamo}: la corrección de histórico no aplicó (${error instanceof Error ? error.message : error}); se intenta reconstrucción directa del plan.`,
      );
    }
    await this.reconstruirPlan(correccion, prestamo);
  }

  private async corregirPorFlujoHistorico(
    correccion: CorreccionPlan,
    prestamo: { numeroPrestamo: string },
    actor: UsuarioAutenticado,
  ): Promise<void> {
    const condiciones: SimularCorreccionArticuloHistoricoDto = {
      precio: correccion.precio,
      inicial: correccion.inicial,
      abonosPosterioresALaInicial: correccion.abonos,
      calendario: { cantidadCuotas: correccion.cantidadCuotas },
    };
    const revision = await corregirArticuloHistorico(
      this.prisma,
      correccion.prestamoId,
      actor,
      condiciones,
    );
    const huella = (revision as { huella?: string }).huella;
    if (!huella) throw new Error('La simulación no devolvió huella.');

    const confirmar: ConfirmarCorreccionArticuloHistoricoDto = {
      ...condiciones,
      huella,
      motivo: correccion.motivo,
      tipoCambio: 'CORRECCION',
    };
    await corregirArticuloHistorico(
      this.prisma,
      correccion.prestamoId,
      actor,
      condiciones,
      confirmar,
    );

    // Verificación final antes de sellar con la auditoría propia.
    const despues = await this.prisma.prestamo.findUniqueOrThrow({
      where: { id: correccion.prestamoId },
      select: {
        cantidadCuotas: true,
        estado: true,
        saldoPendiente: true,
        cuotas: {
          orderBy: { numeroCuota: 'asc' },
          select: { numeroCuota: true, monto: true, montoPagado: true, estado: true },
        },
      },
    });
    const ok =
      despues.cantidadCuotas === correccion.cantidadCuotas &&
      despues.cuotas.length === correccion.cantidadCuotas;
    if (!ok) {
      this.logger.error(
        `La corrección del plan de ${correccion.nombre} no dejó ${correccion.cantidadCuotas} cuotas: se reintentará en el próximo arranque.`,
      );
      return;
    }

    await registrarAuditoriaArranque(this.prisma, {
      accion: ACCION_AUDITORIA,
      prestamoId: correccion.prestamoId,
      motivo: correccion.motivo,
      script: 'correccion-planes-historicos-arranque.ts',
      valoresNuevos: {
        cantidadCuotas: despues.cantidadCuotas,
        estado: despues.estado,
        saldo: Number(despues.saldoPendiente),
        cuotas: despues.cuotas.map((c) => ({
          cuota: c.numeroCuota,
          monto: Number(c.monto),
          pagado: Number(c.montoPagado),
          estado: c.estado,
        })),
      },
    });
    this.logger.log(
      `${prestamo.numeroPrestamo}: plan de ${correccion.nombre} reconstruido (${correccion.cantidadCuotas} cuotas, saldo ${formatCurrency(Number(despues.saldoPendiente))}, estado ${despues.estado}). No volverá a corregirse.`,
    );
  }

  /*
   * Reconstrucción directa del plan cuando ninguna vía existente lo admite:
   * crédito PAGADO con plan que no cubre la deuda (Gerlin), o plan
   * persistido que no concilia con el capital (Teobaldo). Solo aplica
   * cuando TODAS las cuotas son abonado asumido de la importación: sin
   * DetallePago de caja real, prórroga, cargo de mora ni interés
   * condonado. En una transacción: borra las cuotas ficticias, crea las
   * del plan de la tarjeta con el abonado en cascada, recalcula saldo y
   * estado, y audita.
   */
  private async reconstruirPlan(
    correccion: CorreccionPlan,
    prestamo: {
      id: string;
      numeroPrestamo: string;
      estado: string;
      frecuenciaPago: FrecuenciaPago;
      fechaPrimerCobro: Date | null;
      precioVentaArticulo: unknown;
      cuotaInicial: unknown;
      monto: unknown;
      interesCondonado: unknown;
      cuotas: Array<{
        id: string;
        numeroCuota: number;
        estado: EstadoCuota;
        monto: unknown;
        montoPagado: unknown;
        fechaVencimiento: Date;
        fechaVencimientoProrroga: Date | null;
        extensionId: string | null;
        montoInteresMora: unknown;
        fechaPago: Date | null;
        _count: { detallesPago: number };
      }>;
    },
  ): Promise<void> {
    const financiado = correccion.precio - correccion.inicial;
    const valorCuota = Math.round(financiado / correccion.cantidadCuotas);
    if (valorCuota < 1 || correccion.abonos > financiado) {
      this.logger.warn(
        `${prestamo.numeroPrestamo}: condiciones de ${correccion.nombre} no forman un plan válido: se omite.`,
      );
      return;
    }

    const resultado = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${prestamo.id} FOR UPDATE`;

      // Guardas: ninguna cuota puede tener dinero real detrás.
      const conDinero = prestamo.cuotas.find(
        (c) =>
          c.extensionId ||
          c.fechaVencimientoProrroga ||
          c.estado === EstadoCuota.PRORROGADA ||
          Number(c.montoInteresMora) > 0,
      );
      if (conDinero) {
        this.logger.warn(
          `${prestamo.numeroPrestamo}: la cuota ${conDinero.numeroCuota} tiene prórroga o mora: se omite la reconstrucción.`,
        );
        return null;
      }
      if (Number(prestamo.interesCondonado) > 0) {
        this.logger.warn(
          `${prestamo.numeroPrestamo}: tiene interés condonado: se omite la reconstrucción.`,
        );
        return null;
      }
      const conDetalles = prestamo.cuotas.filter((c) => c._count.detallesPago > 0);
      if (conDetalles.length > 0) {
        const pagos = await tx.detallePago.findMany({
          where: { cuotaId: { in: conDetalles.map((c) => c.id) } },
          select: { pago: { select: { numeroPago: true } } },
        });
        const numeros = pagos.map((d) => d.pago.numeroPago);
        const trxReales = numeros.length
          ? await tx.transaccion.count({
              where: { referenciaId: { in: numeros }, tipoReferencia: 'PAGO' },
            })
          : 0;
        if (trxReales > 0) {
          this.logger.warn(
            `${prestamo.numeroPrestamo}: tiene pagos reales de caja: se omite la reconstrucción.`,
          );
          return null;
        }
      }

      // Plan nuevo: N cuotas del valor financiado, cascada del abonado.
      const baseFecha =
        prestamo.fechaPrimerCobro ??
        [...prestamo.cuotas].sort((a, b) => a.numeroCuota - b.numeroCuota)[0]
          ?.fechaVencimiento;
      if (!baseFecha) return null;
      const frecuencia = prestamo.frecuenciaPago;
      let restanteAbono = correccion.abonos;
      const nuevas: Array<{
        numeroCuota: number;
        fechaVencimiento: Date;
        monto: number;
        montoPagado: number;
        estado: EstadoCuota;
      }> = [];
      for (let i = 1; i <= correccion.cantidadCuotas; i++) {
        const monto =
          i === correccion.cantidadCuotas
            ? financiado - valorCuota * (correccion.cantidadCuotas - 1)
            : valorCuota;
        const pagado = Math.min(monto, Math.max(0, restanteAbono));
        restanteAbono -= pagado;
        nuevas.push({
          numeroCuota: i,
          fechaVencimiento: calcularFechaVencimiento(baseFecha, i, frecuencia),
          monto,
          montoPagado: pagado,
          estado:
            pagado >= monto
              ? EstadoCuota.PAGADA
              : pagado > 0
                ? EstadoCuota.PARCIAL
                : EstadoCuota.PENDIENTE,
        });
      }

      const hoy = getBogotaDayKey(new Date());
      const saldoNuevo = correccion.precio - correccion.inicial - correccion.abonos;
      const estadoNuevo = nuevas.some(
        (c) =>
          c.montoPagado < c.monto &&
          getBogotaDayKey(c.fechaVencimiento) < hoy,
      )
        ? 'EN_MORA'
        : 'ACTIVO';

      const cuotasViejas = prestamo.cuotas.map((c) => ({
        numeroCuota: c.numeroCuota,
        estado: c.estado,
        monto: Number(c.monto),
        montoPagado: Number(c.montoPagado),
        fechaVencimiento: c.fechaVencimiento,
      }));
      await tx.cuota.deleteMany({ where: { prestamoId: prestamo.id } });
      await tx.cuota.createMany({
        data: nuevas.map((c) => ({
          prestamoId: prestamo.id,
          numeroCuota: c.numeroCuota,
          fechaVencimiento: c.fechaVencimiento,
          monto: c.monto,
          montoCapital: c.monto,
          montoInteres: 0,
          montoInteresMora: 0,
          estado: c.estado,
          montoPagado: c.montoPagado,
          fechaPago:
            c.montoPagado > 0 ? c.fechaVencimiento : null,
        })),
      });
      await tx.prestamo.update({
        where: { id: prestamo.id },
        data: {
          cantidadCuotas: correccion.cantidadCuotas,
          saldoPendiente: saldoNuevo,
          estado: estadoNuevo,
          fechaFin: nuevas[nuevas.length - 1].fechaVencimiento,
          estadoSincronizacion: 'PENDIENTE',
          version: { increment: 1 },
        },
      });
      await registrarAuditoriaArranque(tx, {
        accion: ACCION_AUDITORIA,
        prestamoId: prestamo.id,
        motivo: correccion.motivo,
        script: 'correccion-planes-historicos-arranque.ts',
        valoresAnteriores: {
          cuotas: cuotasViejas,
          estado: prestamo.estado ?? 'DESCONOCIDO',
        },
        valoresNuevos: {
          cantidadCuotas: correccion.cantidadCuotas,
          estado: estadoNuevo,
          saldo: saldoNuevo,
          cuotas: nuevas.map((c) => ({
            cuota: c.numeroCuota,
            monto: c.monto,
            pagado: c.montoPagado,
            estado: c.estado,
          })),
        },
      });
      return { estado: estadoNuevo, saldo: saldoNuevo };
    });

    if (resultado) {
      this.logger.log(
        `${prestamo.numeroPrestamo}: plan de ${correccion.nombre} reconstruido desde PAGADO (${correccion.cantidadCuotas} cuotas, saldo ${formatCurrency(resultado.saldo)}, estado ${resultado.estado}). No volverá a corregirse.`,
      );
    }
  }

  private async sellarAuditoria(
    prestamoId: string,
    nombre: string,
    estado: string,
  ): Promise<void> {
    await registrarAuditoriaArranque(this.prisma, {
      accion: ACCION_AUDITORIA,
      prestamoId,
      motivo: 'Verificación al arranque: el plan ya estaba correcto.',
      script: 'correccion-planes-historicos-arranque.ts',
      cliente: nombre,
      estado,
    });
  }
}
