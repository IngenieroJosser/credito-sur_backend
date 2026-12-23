import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UsuarioAutenticado } from '../common/types';
import { formatCurrency } from '../utils/date-utils';
import { corregirArticuloHistorico } from './correccion-articulo-historico';
import { reconstruirPlanArticuloHistorico } from './reconstruccion-plan-articulo';
import { materializarCuotasPlanAgotado } from '../payments/materializar-cuotas-plan-agotado';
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
const ACCION_REPARACION_AGREGADOS = 'REPARACION_AGREGADOS_PLAN_ARTICULO';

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
    if (actor) {
      for (const correccion of CORRECCIONES) {
        try {
          await this.corregirUno(correccion, actor);
        } catch (error) {
          this.logger.error(
            `Corrección del plan de ${correccion.nombre} falló: ${error instanceof Error ? error.message : error}`,
          );
        }
      }
    } else {
      this.logger.warn('Sin administrador activo: se omiten las correcciones de planes históricos.');
    }

    /*
     * Materialización de cuotas por saldo descubierto, además del Paso 0 de
     * la mora diaria: este script corre en TODO arranque (no depende de
     * NODE_ENV como el proceso de mora), así que un crédito cuyo plan no
     * cubre la deuda aparece en la ruta desde el próximo deploy, sin
     * esperar a las 6 a. m. Va DESPUÉS de las correcciones para que un plan
     * recién reconstruido que aún deje saldo descubierto se cubra en el
     * mismo arranque. Idempotente: si el plan ya cubre el saldo no crea
     * nada. El resultado se registra siempre en el log para poder verificar
     * en Render si encontró candidatos.
     */
    try {
      const mat = await materializarCuotasPlanAgotado(this.prisma);
      this.logger.log(
        `[MATERIALIZAR-CUOTAS] Arranque: ${mat.cuotasCreadas} cuotas nuevas en ${mat.creditos} créditos.`,
      );
    } catch (error) {
      this.logger.error(
        `Materialización de cuotas al arranque falló: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  private async corregirUno(
    correccion: CorreccionPlan,
    actor: UsuarioAutenticado,
  ): Promise<void> {
    const yaAuditado = await yaFueAuditadoArranque(this.prisma, ACCION_AUDITORIA, correccion.prestamoId);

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
        capitalPagado: true,
        totalPagado: true,
        interesPagado: true,
        interesMoraPagado: true,
        cliente: { select: { nombres: true, apellidos: true } },
        cuotas: {
          select: { estado: true, monto: true, montoPagado: true },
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
     * Conciliación del plan persistido con la tarjeta física: valor de cuota
     * = (precio − inicial) / cuotas, y las cuotas PAGADA/PARCIAL que deja el
     * abonado repartido en cascada. Es la única definición de "plan
     * correcto" que usa este script, así que sirve para las dos decisiones:
     * sellar cuando ya está bien y rehacer cuando dejó de estarlo.
     *
     * La materialización de cuotas por saldo descubierto puede dejar el
     * crédito con la misma cantidadCuotas objetivo pero SIN los abonos
     * repartidos (las cuotas pagadas no coinciden con la tarjeta); esa es la
     * primera forma de no-conciliación que cubre esta guardia.
     */
    const valorCuota =
      (correccion.precio - correccion.inicial) / correccion.cantidadCuotas;
    const esperadasPagadas = Math.floor(correccion.abonos / valorCuota);
    const esperadasParciales =
      correccion.abonos - esperadasPagadas * valorCuota > 0 ? 1 : 0;
    const pagadas = prestamo.cuotas.filter((c) => c.estado === 'PAGADA').length;
    const parciales = prestamo.cuotas.filter((c) => c.estado === 'PARCIAL').length;
    const planConciliado =
      prestamo.cantidadCuotas === correccion.cantidadCuotas &&
      pagadas === esperadasPagadas &&
      parciales === esperadasParciales &&
      (Number(prestamo.saldoPendiente) <= 0 || prestamo.estado !== 'PAGADO');

    if (yaAuditado) {
      if (planConciliado) {
        /*
         * Crédito ya corregido y todavía conciliado: la reconstrucción
         * inicial no recalculaba capitalPagado/totalPagado y el "Resumen de
         * la Cuenta" del artículo mostraba el saldo viejo. Se repara una vez.
         */
        await this.repararAgregados(correccion, prestamo, correccion.nombre);
        return;
      }
      /*
       * El plan dejó de conciliar después de la corrección: una edición
       * administrativa posterior de la cuota reescribió montoPagado o
       * trasladó el excedente a ajustes que no descuentan del saldoPendiente
       * (Gerlin quedó en $880.000 cuando debe $613.000). El crédito volvió a
       * mostrar una deuda inflada y no se sanea solo. Como las cuotas son
       * abonado asumido de la importación —sin pagos de caja ni prórroga—,
       * se reconstruye el plan desde la tarjeta física; la reconstrucción
       * audita y vuelve a dejar el plan conciliado, así que en el próximo
       * arranque ya no entra aquí.
       */
      this.logger.warn(
        `${prestamo.numeroPrestamo}: el plan de ${correccion.nombre} no concilia con el abonado real (${formatCurrency(correccion.abonos)}); se reconstruye para sanearlo.`,
      );
      await this.reconstruir(correccion, prestamo.numeroPrestamo);
      return;
    }

    if (planConciliado) {
      await this.sellarAuditoria(
        correccion.prestamoId,
        correccion.nombre,
        'plan ya correcto',
      );
      return;
    }

    /*
     * Vía principal: la corrección de histórico (simular → huella →
     * confirmar) para créditos ACTIVO/EN_MORA. Si el plan persistido no
     * concilia con el capital (p. ej. Teobaldo: 3 cuotas por $600.000 contra
     * $1.600.000 financiados — el caso de saldo descubierto que la
     * materialización también cubre), la corrección se niega a reinterpretar
     * y se cae a la reconstrucción directa, que sí admite ese punto de
     * partida porque no hay pagos reales de caja detrás. Un crédito PAGADO
     * no pasa ni por la vía principal: va directo a reconstrucción.
     */
    if (prestamo.estado !== 'PAGADO') {
      try {
        await this.corregirPorFlujoHistorico(correccion, prestamo, actor);
        return;
      } catch (error) {
        this.logger.warn(
          `${prestamo.numeroPrestamo}: la corrección de histórico no aplicó (${error instanceof Error ? error.message : error}); se intenta reconstrucción directa del plan.`,
        );
      }
    }
    await this.reconstruir(correccion, prestamo.numeroPrestamo);
  }

  private async reconstruir(
    correccion: CorreccionPlan,
    numeroPrestamo: string,
  ): Promise<void> {
    const resultado = await reconstruirPlanArticuloHistorico(this.prisma, {
      prestamoId: correccion.prestamoId,
      precio: correccion.precio,
      inicial: correccion.inicial,
      abonos: correccion.abonos,
      cantidadCuotas: correccion.cantidadCuotas,
      motivo: correccion.motivo,
      script: 'correccion-planes-historicos-arranque.ts',
      accionAuditoria: ACCION_AUDITORIA,
    });
    if (resultado.reconstruido) {
      this.logger.log(
        `${numeroPrestamo}: plan de ${correccion.nombre} reconstruido (${correccion.cantidadCuotas} cuotas, saldo ${formatCurrency(resultado.saldo ?? 0)}, estado ${resultado.estado}). No volverá a corregirse.`,
      );
    } else {
      this.logger.warn(
        `${numeroPrestamo}: reconstrucción omitida — ${resultado.motivo ?? 'sin motivo'}.`,
      );
    }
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


  private async repararAgregados(
    correccion: CorreccionPlan,
    prestamo: {
      id: string;
      numeroPrestamo: string;
      capitalPagado: unknown;
      totalPagado: unknown;
      interesPagado: unknown;
      interesMoraPagado: unknown;
      cuotas: { montoPagado: unknown }[];
    },
    nombreCliente: string,
  ): Promise<void> {
    const abonado = prestamo.cuotas.reduce(
      (s, c) => s + Number(c.montoPagado ?? 0),
      0,
    );
    const anteriores = {
      capitalPagado: Number(prestamo.capitalPagado ?? 0),
      totalPagado: Number(prestamo.totalPagado ?? 0),
      interesPagado: Number(prestamo.interesPagado ?? 0),
      interesMoraPagado: Number(prestamo.interesMoraPagado ?? 0),
    };
    const descuadrado =
      anteriores.capitalPagado !== abonado ||
      anteriores.totalPagado !== abonado ||
      anteriores.interesPagado !== 0 ||
      anteriores.interesMoraPagado !== 0;
    if (!descuadrado) return;

    await this.prisma.$transaction(async (tx) => {
      await tx.prestamo.update({
        where: { id: prestamo.id },
        data: {
          capitalPagado: abonado,
          totalPagado: abonado,
          interesPagado: 0,
          interesMoraPagado: 0,
          estadoSincronizacion: 'PENDIENTE',
          version: { increment: 1 },
        },
      });
      await registrarAuditoriaArranque(tx, {
        accion: ACCION_REPARACION_AGREGADOS,
        prestamoId: prestamo.id,
        motivo: `Agregados de pago recalculados desde las cuotas del plan corregido de ${correccion.nombre}.`,
        script: 'correccion-planes-historicos-arranque.ts',
        cliente: nombreCliente,
        valoresAnteriores: anteriores,
        valoresNuevos: {
          capitalPagado: abonado,
          totalPagado: abonado,
          interesPagado: 0,
          interesMoraPagado: 0,
        },
      });
    });
    this.logger.log(
      `${prestamo.numeroPrestamo}: agregados de pago de ${correccion.nombre} reparados (abonado en cuotas ${formatCurrency(abonado)}).`,
    );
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
