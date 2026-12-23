import { ConflictException, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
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
 * Conciliación única al arranque — recibos históricos de Gerlin Padilla
 * Ortiz y Diana Patricia Cuesta (créditos de artículo importados de la
 * cartera vieja, sin pagos reales en el sistema).
 *
 * La importación cascateó el abonado en cuotas completas y las correcciones
 * manuales posteriores dejaron excedentes SALDO_FAVOR/CAPITAL sin cuota de
 * origen, así que la tabla no puede mostrar el recibo real de cada visita.
 * La conciliación (conciliar-recibos-historicos.ts) reescribe el abonado por
 * cuota con los recibos de la tarjeta y enlaza los excedentes con
 * RECIBO_HISTORICO: la cuota origen muestra lo que el cliente entregó y las
 * cuotas cubiertas por ese dinero muestran de dónde salió. No crea pagos,
 * recibos ni movimientos de caja; la obligación (campo Cuota) no se toca.
 *
 *   Gerlin (10 cuotas de $220.000, a financiar $2.200.000):
 *     recibos 1-10 = 220 / 220 / 267 / 400 / 260 / 220 / 0 / 0 / 0 / 0
 *     miles → excedentes 47+180+40 = $267.000 cubren las cuotas 7 y 8.
 *     Saldo esperado: $613.000.
 *
 *   Diana (12 cuotas de $54.500, a financiar $654.000):
 *     recibos 1-12 = 54 / 54 / 31 / 100 / 55 / 50 / 0 / 0 / 0 / 0 / 0 / 0
 *     miles → los excedentes cubren los faltantes de las cuotas 1, 2, 3,
 *     6 y 7. Saldo esperado: $310.000 (sin cambio: la importación ya lo
 *     tenía bien a nivel de totales, solo había que ordenar los recibos).
 *
 * Solo actúa si el crédito sigue siendo artículo histórico sin enlaces
 * RECIBO_HISTORICO y sin pagos reales; la conciliación misma vuelve a
 * validar todo (pagos, prórrogas, intereses, ajustes contables) y aborta
 * con excepción si algo no cuadra — el arranque la registra y reintenta
 * en el próximo inicio. Al verificar el estado final sella cada crédito
 * con la auditoría CONCILIACION_RECIBOS_HISTORICOS_ARRANQUE y no vuelve a
 * actuar. Nunca lanza: un fallo aquí no puede tumbar el arranque.
 */
const ACCION_AUDITORIA = 'CONCILIACION_RECIBOS_HISTORICOS_ARRANQUE';

const OBJETIVOS = [
  {
    prestamoId: 'eb6f5c3e-fce6-4cad-b20f-f6dd76f19b06',
    nombre: ['gerlin', 'padilla'],
    // Abonos reales por número de cuota, en pesos (0 = sin recibo).
    abonos: [220000, 220000, 267000, 400000, 260000, 220000, 0, 0, 0, 0],
    saldoEsperado: 613000,
  },
  {
    prestamoId: '912e08d7-9757-4be2-a3b8-87145241bc3b',
    nombre: ['diana', 'cuesta'],
    abonos: [54000, 54000, 31000, 100000, 55000, 50000, 0, 0, 0, 0, 0, 0],
    saldoEsperado: 310000,
  },
] as const;

@Injectable()
export class ConciliacionRecibosHistoricosArranque implements OnApplicationBootstrap {
  private readonly logger = new Logger(ConciliacionRecibosHistoricosArranque.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly loans: LoansService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    const actor = await this.actorSistema();
    if (!actor) {
      this.logger.warn('Sin administrador activo: se omite la conciliación de recibos históricos.');
      return;
    }
    for (const objetivo of OBJETIVOS) {
      try {
        await this.ejecutarConReintentos(objetivo, actor);
      } catch (error) {
        this.logger.error(
          `Conciliación del crédito ${objetivo.prestamoId} falló: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
  }

  /*
   * Otros procesos del arranque (p. ej. el saneamiento de mora) pueden tocar
   * el crédito entre la lectura de la versión y la confirmación, y la edición
   * aborta con ConflictException. La conciliación es idempotente y cada
   * intento relee el estado, así que se reintenta unas veces antes de rendirse.
   */
  private async ejecutarConReintentos(
    objetivo: (typeof OBJETIVOS)[number],
    actor: UsuarioAutenticado,
  ): Promise<void> {
    const maxIntentos = 3;
    for (let intento = 1; ; intento++) {
      try {
        await this.ejecutar(objetivo, actor);
        return;
      } catch (error) {
        const esConflictoVersion =
          error instanceof ConflictException ||
          (error instanceof Error && error.message.includes('El crédito cambió'));
        if (!esConflictoVersion || intento >= maxIntentos) throw error;
        this.logger.warn(
          `${objetivo.prestamoId}: el crédito cambió durante la conciliación (intento ${intento}/${maxIntentos}), reintento en 3 s.`,
        );
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  }

  private async ejecutar(
    objetivo: (typeof OBJETIVOS)[number],
    actor: UsuarioAutenticado,
  ): Promise<void> {
    const yaAuditado = await this.prisma.registroAuditoria.findFirst({
      where: { accion: ACCION_AUDITORIA, entidad: 'Prestamo', entidadId: objetivo.prestamoId },
      select: { id: true },
    });
    if (yaAuditado) return;

    const prestamo = await this.prisma.prestamo.findFirst({
      where: { id: objetivo.prestamoId, eliminadoEn: null },
      select: {
        id: true,
        numeroPrestamo: true,
        version: true,
        saldoPendiente: true,
        cargaHistoricaEn: true,
        tipoPrestamo: true,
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
          },
        },
        ajustesCuota: {
          select: { tratamiento: true },
        },
      },
    });
    if (!prestamo) return;
    if (!prestamo.cargaHistoricaEn || prestamo.tipoPrestamo !== 'ARTICULO') {
      this.logger.warn(
        `${prestamo.numeroPrestamo}: no es un artículo histórico, se omite la conciliación de recibos.`,
      );
      return;
    }

    const nombreCliente = `${prestamo.cliente?.nombres ?? ''} ${prestamo.cliente?.apellidos ?? ''}`.toLowerCase();
    if (!objetivo.nombre.every((t) => nombreCliente.includes(t))) {
      this.logger.warn(
        `${prestamo.numeroPrestamo}: el cliente "${nombreCliente.trim()}" no coincide con el objetivo, se omite.`,
      );
      return;
    }
    if (prestamo.cuotas.length !== objetivo.abonos.length) {
      this.logger.warn(
        `${prestamo.numeroPrestamo}: el plan tiene ${prestamo.cuotas.length} cuotas y se esperaban ${objetivo.abonos.length}, se omite.`,
      );
      return;
    }
    if (prestamo.ajustesCuota.some((a) => a.tratamiento === 'RECIBO_HISTORICO')) {
      // Ya conciliado por otra vía: solo falta verificar y sellar abajo.
    } else {
      const payload: EditarPlanAdministrativoDto = {
        version: prestamo.version,
        correccionesCuotas: prestamo.cuotas.map((c, i) => ({
          cuotaId: c.id,
          montoCapital: Number(c.montoCapital),
          montoInteres: Number(c.montoInteres),
          montoPagado: objetivo.abonos[i],
        })),
      };
      const simulacion = await this.loans.editarPlanAdministrativo(
        objetivo.prestamoId,
        payload,
        actor,
      );
      const huella = (simulacion as { huella?: string }).huella;
      if (!huella) throw new Error('La simulación no devolvió huella.');
      const confirmacion = {
        ...payload,
        huella,
        autorizaAjusteCartera: true,
        motivo:
          'Conciliación de recibos históricos al arranque: abonos reales por cuota según la tarjeta, sin modificar la obligación ni crear recaudos.',
        tipoCambio: 'CORRECCION',
      } as ConfirmarPlanAdministrativoDto;
      await this.loans.editarPlanAdministrativo(
        objetivo.prestamoId,
        confirmacion,
        actor,
        confirmacion,
      );
      this.logger.log(
        `${prestamo.numeroPrestamo}: recibos históricos conciliados (${objetivo.abonos.filter((a) => a > 0).length} cuotas con recibo).`,
      );
    }

    // Verificación final antes de sellar con la auditoría.
    const despues = await this.prisma.prestamo.findFirst({
      where: { id: objetivo.prestamoId },
      select: {
        numeroPrestamo: true,
        saldoPendiente: true,
        ajustesCuota: { select: { tratamiento: true } },
      },
    });
    if (!despues) {
      this.logger.error(`El crédito ${objetivo.prestamoId} no existe tras la conciliación.`);
      return;
    }
    const fallos: string[] = [];
    if (Number(despues.saldoPendiente) !== objetivo.saldoEsperado) {
      fallos.push(`saldo ${despues.saldoPendiente} ≠ ${objetivo.saldoEsperado}`);
    }
    if (!despues.ajustesCuota.some((a) => a.tratamiento === 'RECIBO_HISTORICO')) {
      fallos.push('no quedaron enlaces RECIBO_HISTORICO');
    }
    if (fallos.length) {
      this.logger.error(
        `${despues.numeroPrestamo}: la conciliación no dejó el estado esperado (${fallos.join('; ')}). Se reintentará en el próximo arranque.`,
      );
      return;
    }

    await this.prisma.registroAuditoria.create({
      data: {
        usuarioId: null,
        rolUsuario: null,
        accion: ACCION_AUDITORIA,
        entidad: 'Prestamo',
        entidadId: objetivo.prestamoId,
        valoresNuevos: {
          motivo: `Estado final verificado al arranque: saldo ${formatCurrency(objetivo.saldoEsperado)} y recibos enlazados por cuota.`,
          script: 'conciliacion-recibos-historicos-arranque.ts',
          saldo: objetivo.saldoEsperado,
        },
        cambios: { diff: 'auto-arranque' },
      },
    });
    this.logger.log(
      `${despues.numeroPrestamo}: recibos históricos verificados (saldo ${formatCurrency(objetivo.saldoEsperado)}). No volverá a conciliarse.`,
    );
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
