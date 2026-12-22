import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { formatCurrency } from '../utils/date-utils';
import { reconstruirPlanArticuloHistorico } from './reconstruccion-plan-articulo';
import {
  envolverArranque,
  yaFueAuditadoArranque,
  registrarAuditoriaArranque,
} from './correccion-arranque-compartida';

/*
 * Corrección única al arranque — plan del colchón de Diana Patricia Cuesta
 * (documento 1077448596, COLCHON SEMIORTOPEDICO 1.20, código 093).
 *
 * La tarjeta física manda: producto $754.000, inicial $100.000, cuota
 * $54.500 × 12 quincenales → financiado $654.000. En producción el plan
 * quedó corrupto tras las correcciones de cuotas (la regla historiaAsumida
 * liberaba y regeneraba las cuotas sin rastro real): solo 6 cuotas de
 * $54.500 todas "Pagada", con abonado y saldo que no cuadran con la
 * tarjeta ("se están repartiendo los pagos de excedente mal").
 *
 * El script localiza el crédito por firma (cliente + producto + precio +
 * inicial + carga histórica) y lo reconstruye con la misma maquinaria de
 * los planes de Gerlin/Teobaldo: 12 cuotas de $54.500 con el abonado en
 * cascada, agregados recalculados y auditoría propia.
 *
 * Abonado real según la tarjeta física: pagos de $54.000 + $54.000 +
 * $31.000 + $100.000 + $55.000 + $50.000 = $344.000. El sistema muestra
 * $461.000/327.000 porque las correcciones anteriores regeneraron el
 * plan y repartieron mal los excedentes; por eso el total va fijado
 * aquí y no se deriva del estado corrupto.
 *
 * Seguridad:
 *  - Idempotente: sello por auditoría REPARACION_PLAN_DIANA_CUESTA y por
 *    verificación del estado final (12 cuotas de $54.500).
 *  - Nunca adivina: si la firma encuentra 0 o más de un crédito vivo, o
 *    el candidato ya tiene el plan correcto, no escribe nada.
 *  - reconstruirPlanArticuloHistorico se niega a tocar créditos con pagos
 *    reales de caja, prórrogas, mora o interés condonado.
 *  - Nunca lanza: un fallo aquí no puede tumbar el arranque.
 */
const DOCUMENTO_CLIENTE = '1077448596';
const PRECIO_ARTICULO = 754_000;
const CUOTA_INICIAL = 100_000;
const CANTIDAD_CUOTAS = 12;
const ACCION_AUDITORIA = 'REPARACION_PLAN_DIANA_CUESTA';
const SCRIPT = 'correccion-diana-cuesta-arranque.ts';

/* Total abonado en cuotas según la tarjeta física ($344.000). */
const ABONOS_CUOTAS: number | null = 344_000;

const MOTIVO =
  'Reconstrucción del plan del colchón de Diana Patricia Cuesta según tarjeta física: 12 cuotas quincenales de $54.500 con el abonado real repartido en cascada.';

@Injectable()
export class CorreccionDianaCuestaArranque implements OnApplicationBootstrap {
  private readonly logger = new Logger(CorreccionDianaCuestaArranque.name);

  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap(): Promise<void> {
    await envolverArranque(
      this.logger,
      'Corrección del plan de Diana Cuesta al arranque',
      () => this.ejecutar(),
    );
  }

  private async ejecutar(): Promise<void> {
    const candidatos = await this.prisma.prestamo.findMany({
      where: {
        eliminadoEn: null,
        tipoPrestamo: 'ARTICULO',
        cargaHistoricaEn: { not: null },
        precioVentaArticulo: PRECIO_ARTICULO,
        cuotaInicial: CUOTA_INICIAL,
        cliente: { dni: DOCUMENTO_CLIENTE },
      },
      select: {
        id: true,
        numeroPrestamo: true,
        estado: true,
        cantidadCuotas: true,
        saldoPendiente: true,
        cuotas: { select: { monto: true, montoPagado: true, estado: true } },
      },
    });

    if (candidatos.length === 0) {
      this.logger.warn(
        'Diana Cuesta: no se encontró crédito de colchón histórico; se omite.',
      );
      return;
    }
    if (candidatos.length > 1) {
      this.logger.warn(
        `Diana Cuesta: ${candidatos.length} créditos coinciden con la firma ` +
          `(${candidatos.map((c) => c.numeroPrestamo).join(', ')}); ` +
          'se omite para no adivinar sobre dinero. Revisar duplicados.',
      );
      return;
    }

    const prestamo = candidatos[0];
    const yaAuditado = await yaFueAuditadoArranque(
      this.prisma,
      ACCION_AUDITORIA,
      prestamo.id,
    );

    const abonadoActual = prestamo.cuotas.reduce(
      (s, c) => s + Number(c.montoPagado ?? 0),
      0,
    );
    const planCorrecto =
      prestamo.cantidadCuotas === CANTIDAD_CUOTAS &&
      prestamo.cuotas.length === CANTIDAD_CUOTAS &&
      prestamo.cuotas.every((c) => Number(c.monto) === 54_500) &&
      (ABONOS_CUOTAS === null || abonadoActual === ABONOS_CUOTAS);
    if (planCorrecto) {
      if (!yaAuditado) {
        await registrarAuditoriaArranque(this.prisma, {
          accion: ACCION_AUDITORIA,
          prestamoId: prestamo.id,
          motivo: 'Verificación al arranque: el plan ya estaba correcto.',
          script: SCRIPT,
          estado: 'plan ya correcto',
        });
      }
      return;
    }
    if (yaAuditado) return;

    const abonos =
      ABONOS_CUOTAS ??
      prestamo.cuotas.reduce((s, c) => s + Number(c.montoPagado ?? 0), 0);
    this.logger.log(
      `${prestamo.numeroPrestamo}: reconstruyendo plan del colchón ` +
        `(${prestamo.cuotas.length} cuotas → ${CANTIDAD_CUOTAS} × $54.500, ` +
        `abonado ${formatCurrency(abonos)}).`,
    );

    const resultado = await reconstruirPlanArticuloHistorico(this.prisma, {
      prestamoId: prestamo.id,
      precio: PRECIO_ARTICULO,
      inicial: CUOTA_INICIAL,
      abonos,
      cantidadCuotas: CANTIDAD_CUOTAS,
      motivo: MOTIVO,
      script: SCRIPT,
      accionAuditoria: ACCION_AUDITORIA,
    });

    if (resultado.reconstruido) {
      this.logger.log(
        `${prestamo.numeroPrestamo}: plan reconstruido (${CANTIDAD_CUOTAS} cuotas, ` +
          `saldo ${formatCurrency(resultado.saldo ?? 0)}, estado ${resultado.estado}). ` +
          'No volverá a corregirse.',
      );
    } else {
      this.logger.warn(
        `${prestamo.numeroPrestamo}: reconstrucción omitida — ${resultado.motivo ?? 'sin motivo'}.`,
      );
    }
  }
}
