import { formatCurrency } from '../utils/date-utils';
import {
  aplicarCobro,
  calcularAplicacionAbono,
  calcularAplicacionPago,
  aplicacionVigente,
  validarPagoOrdinario,
} from './aplicacion-de-cobro';
import { asegurarCuotaParaSaldoDescubierto } from './materializar-cuotas-plan-agotado';
import {
  elPagoNecesitaCuotaNueva,
  type CuotaAmpliada,
} from './ampliacion-automatica';
import {
  devolverExcedenteLiquidado,
  liquidarExcedenteSiCierra,
} from './liquidacion-excedente';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Logger,
} from '@nestjs/common';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { porQueNoEsDinero } from '../common/dinero.util';
import { tokensNormalizadosDeBusqueda } from '../common/busqueda-por-palabras';
import { unoDeLosPermitidos } from '../common/texto.util';
import { auditarSolicitudAprobacion } from '../common/auditoria-solicitud';
import { anexarSeguimientoPago } from '../common/anexar-seguimiento';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import {
  EstadoPrestamo,
  Cuota,
  EstadoCuota,
  MetodoPago,
  TipoTransaccion,
  EstadoAprobacion,
  Prisma,
  RolUsuario,
  TipoRegistroPago,
} from '@prisma/client';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { AuditService } from '../audit/audit.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { PagoConRelacionesExport } from '../common/types';
import {
  generarExcelPagos,
  generarPDFPagos,
  PagoRow,
  PagosTotales,
} from '../templates/exports/historial-pagos.template';
import { StorageService } from '../upload/storage.service';
import {
  formatBogotaFecha,
  formatBogotaOffsetIso,
  getBogotaDayKey,
  getBogotaStartEndOfDayFromKey,
} from '../utils/date-utils';
import { LedgerService } from '../accounting/ledger.service';
import { AccountingService } from '../accounting/accounting.service';
import { esRolDeOficina, resolverOrigenDeGestion } from './origen-de-gestion';
import {
  clasificarFechaEfectiva,
  diasDeVentanaOffline,
  type ClaseDeFechaEfectiva,
} from './ventana-de-sincronizacion';
import {
  MoraService,
  recalcularResumenMoraCliente,
} from '../loans/mora.service';
import { createHash, randomUUID } from 'crypto';

/**
 * Truncamiento monetario estricto sin redondeo ni tolerancia.
 * Un residuo de $1 sigue siendo deuda.
 */
function truncCop(
  value: number | string | Prisma.Decimal | null | undefined,
): number {
  return Math.trunc(Number(value) || 0);
}

function estadoCuotaProyectada(isOverdue: boolean, extensionId: unknown) {
  if (isOverdue) return EstadoCuota.VENCIDA;
  return extensionId ? EstadoCuota.PRORROGADA : EstadoCuota.PENDIENTE;
}

type PaymentActor =
  | {
      id?: string;
      rol?: RolUsuario;
    }
  | null
  | undefined;

/**
 * El pago que se devuelve cuando alguien repite una peticion con la misma llave de
 * idempotencia.
 *
 * El `include` se saca de la consulta para que `buildIdempotentPaymentReplay`
 * declare lo que recibe. Decia `pago: any`, y ese metodo suma los detalles y lee el
 * cliente y el saldo del prestamo: si la consulta dejara de cargar `detalles`, la
 * respuesta del reintento diria que se abono cero a capital y a interes sin que
 * nada fallara.
 */
const pagoParaReplay = Prisma.validator<Prisma.PagoDefaultArgs>()({
  include: {
    reversion: { select: { pagoId: true } },
    detalles: true,
    cliente: {
      select: { id: true, nombres: true, apellidos: true },
    },
    prestamo: {
      select: { id: true, saldoPendiente: true },
    },
  },
});

type PagoParaReplay = Prisma.PagoGetPayload<typeof pagoParaReplay>;

/**
 * El prestamo sobre el que se aplica un pago, con sus cuotas abiertas en orden y
 * los datos del cliente que van al recibo.
 *
 * El `include` estaba escrito DOS veces en este archivo, y las dos firmas que
 * reciben esas filas decian `prestamo: any` y `prestamoActual: any`. Son los
 * metodos que reparten el dinero entre las cuotas: si una de las dos consultas
 * dejara de pedir `cuotas`, el reparto no tendria donde aplicar y el pago quedaria
 * sin imputar, sin que nada fallara al compilar.
 *
 * El `orderBy` es parte del contrato, no un detalle: la cascada aplica el dinero
 * cuota por cuota en ese orden, y recibirlas desordenadas cambia a que cuota entra
 * cada peso.
 */
const prestamoParaCobrar = Prisma.validator<Prisma.PrestamoDefaultArgs>()({
  include: {
    cuotas: {
      where: {
        estado: {
          in: [
            EstadoCuota.PENDIENTE,
            EstadoCuota.PARCIAL,
            EstadoCuota.VENCIDA,
            EstadoCuota.PRORROGADA,
          ],
        },
      },
      orderBy: { numeroCuota: 'asc' },
      include: aplicacionVigente,
    },
    cliente: {
      select: { id: true, dni: true, nombres: true, apellidos: true },
    },
  },
});

type PrestamoParaCobrar = Prisma.PrestamoGetPayload<typeof prestamoParaCobrar>;

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly MONTO_MINIMO_ABONO_COP = 1000;

  private isCollector(actor: PaymentActor) {
    return String(actor?.rol || '').toUpperCase() === RolUsuario.COBRADOR;
  }

  private async assertCanRegisterRegularizedPayment(
    rutaId: string,
    actor?: PaymentActor,
  ) {
    const rol = String(actor?.rol || '').toUpperCase();

    if (!actor?.id) {
      throw new ForbiddenException(
        'No tienes permiso para registrar pagos regularizados.',
      );
    }

    if (
      rol === RolUsuario.SUPER_ADMINISTRADOR ||
      rol === RolUsuario.ADMIN ||
      rol === RolUsuario.COORDINADOR
    ) {
      return;
    }

    if (rol !== RolUsuario.COBRADOR && rol !== RolUsuario.SUPERVISOR) {
      throw new ForbiddenException(
        'No tienes permiso para registrar pagos regularizados.',
      );
    }

    const ruta = await this.prisma.ruta.findFirst({
      where: {
        id: rutaId,
        eliminadoEn: null,
        ...(rol === RolUsuario.COBRADOR ? { cobradorId: actor.id } : {}),
        ...(rol === RolUsuario.SUPERVISOR ? { supervisorId: actor.id } : {}),
      },
      select: { id: true },
    });

    if (!ruta?.id) {
      throw new ForbiddenException(
        'No tienes permiso para registrar pagos regularizados en esta ruta.',
      );
    }
  }

  /**
   * Si el dia operativo es domingo en Bogota.
   *
   * Se compara en la zona de Bogota y no con `getDay()` del servidor: Render
   * corre en UTC, asi que un pago de domingo por la noche en Colombia ya es
   * lunes en UTC y se clasificaria en el dia equivocado.
   */
  // `protected`: las pruebas lo ejercitan directo y con `private` iban por
  // `(service as any).metodo(...)`, donde la firma no se comprobaba.
  protected isDomingoBogota(date = new Date()) {
    const day = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Bogota',
      weekday: 'short',
    }).format(date);

    return day === 'Sun';
  }

  /**
   * Decide a que caja entra la plata de un pago.
   *
   * No es una sola caja: depende de quien cobra y como.
   *  - Oficina (coordinador/admin) en efectivo -> CAJA-OFICINA: el dinero se
   *    recibe en la sede, no en la calle.
   *  - Cualquier metodo distinto de efectivo -> CAJA-BANCO: no hay billete que
   *    entre a ninguna caja fisica, el movimiento es bancario.
   *  - Cobrador en efectivo -> la caja de la ruta: el dinero queda en su poder
   *    hasta el cierre, y es lo que despues se cuadra contra el recaudo.
   *
   * Equivocar la caja aqui no se nota en el momento: aparece al cierre de ruta,
   * como un descuadre que nadie sabe de donde salio.
   */
  private async resolveCajaIngresoPago(
    tx: TransaccionPrisma,
    params: {
      actor: PaymentActor;
      rutaId: string;
      metodoPago?: string;
    },
  ) {
    const actorId = String(params.actor?.id || '').trim();
    const rol = String(params.actor?.rol || '').toUpperCase();
    const metodoPago = params.metodoPago || 'EFECTIVO';

    const rolesOficina = ['COORDINADOR', 'ADMIN', 'SUPER_ADMINISTRADOR'];

    if (rolesOficina.includes(rol) && metodoPago === MetodoPago.EFECTIVO) {
      // Roles de oficina registrando pago en efectivo: usar CAJA-OFICINA
      const cajaOficina = await tx.caja.findFirst({
        where: {
          codigo: 'CAJA-OFICINA',
          tipo: 'PRINCIPAL',
          activa: true,
        },
        select: {
          id: true,
          codigo: true,
          nombre: true,
          saldoActual: true,
          rutaId: true,
          responsableId: true,
          tipo: true,
        },
      });

      if (!cajaOficina?.id) {
        throw new BadRequestException(
          'No existe una Caja de Oficina activa para registrar pagos en efectivo.',
        );
      }

      return cajaOficina;
    }

    if (rol === RolUsuario.SUPERVISOR) {
      // Validar que la ruta pertenece a la supervisión del supervisor
      const rutaSupervisada = await tx.ruta.findFirst({
        where: {
          id: params.rutaId,
          supervisorId: actorId,
          eliminadoEn: null,
        },
        select: { id: true },
      });

      if (!rutaSupervisada?.id) {
        throw new ForbiddenException(
          'No tienes permiso para registrar cobros en esta ruta supervisada.',
        );
      }

      // La caja del supervisor se aprovisiona aquí mismo: antes bastaba con
      // que nadie hubiera abierto antes el listado de cajas para que su
      // primer cobro fallara con «no tiene caja operativa». `asegurar` es
      // idempotente y reactiva la caja si fue apagada.
      return this.accountingService.asegurarCajaSupervisor(actorId);
    }

    const cajaRuta = await tx.caja.findFirst({
      where: {
        rutaId: params.rutaId,
        tipo: 'RUTA',
        activa: true,
      },
      select: {
        id: true,
        codigo: true,
        nombre: true,
        saldoActual: true,
        rutaId: true,
        responsableId: true,
        tipo: true,
      },
    });

    if (!cajaRuta?.id) {
      throw new BadRequestException(
        'No existe una caja de ruta activa asociada a la ruta del cliente.',
      );
    }

    return cajaRuta;
  }

  /**
   * Normaliza la fecha operativa de un pago a la clave `YYYY-MM-DD` de Bogota.
   *
   * La fecha operativa es el dia de ruta al que se imputa el pago, que no siempre
   * es el instante en que se registro: un cobro de la noche puede cerrarse al dia
   * siguiente. Si ya viene en formato de clave se respeta tal cual, para no
   * reinterpretar con zona horaria algo que el cliente ya decidio.
   */
  private parseFechaOperativaPagoKey(value?: string | null, fallback?: Date) {
    if (!value) return getBogotaDayKey(fallback ?? new Date());

    const raw = String(value).trim();

    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      return raw;
    }

    const date = new Date(raw);

    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException(
        'fechaOperativaRuta inválida. Debe usar formato YYYY-MM-DD.',
      );
    }

    return getBogotaDayKey(date);
  }

  private rethrowKnownPaymentError(error: unknown): never {
    if (error instanceof HttpException) {
      throw error;
    }

    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002') {
        throw new ConflictException('El pago ya fue registrado previamente');
      }
      if (error.code === 'P2003') {
        this.logger.error(
          `Relación inválida al registrar pago: ${JSON.stringify(error.meta ?? {})}`,
        );
        throw new BadRequestException(
          'Relación inválida al registrar el pago. Verifica que el préstamo, cliente, cobrador y caja de ruta existan y estén activos.',
        );
      }
      if (error.code === 'P2025') {
        throw new NotFoundException(
          'No se encontró un registro requerido para registrar el pago',
        );
      }
    }

    this.logger.error('Error inesperado registrando pago', error);
    throw error;
  }

  constructor(
    private readonly prisma: PrismaService,
    private notificacionesService: NotificacionesService,
    private auditService: AuditService,
    private notificacionesGateway: NotificacionesGateway,
    private readonly storageService: StorageService,
    private readonly ledgerService: LedgerService,
    private readonly moraService: MoraService,
    private readonly accountingService: AccountingService,
  ) {}

  /**
   * Descomponer un pago en capital e interés usando la fórmula del Excel:
   *
   *   paramDivision = (100 / tasaInteres) + 1          → M2
   *   paramInverso  = 100 / tasaInteres                → M3
   *   capitalRecuperado = montoPagado / paramDivision * paramInverso
   *   interesRecuperado = montoPagado / paramDivision
   *
   * Simplificado:
   *   capitalRecuperado = montoPagado * 100 / (100 + tasaInteres)
   *   interesRecuperado = montoPagado * tasaInteres / (100 + tasaInteres)
   */
  private descomponerPago(
    montoPagado: number,
    tasaInteres: number,
  ): { capital: number; interes: number } {
    if (tasaInteres <= 0) {
      return { capital: montoPagado, interes: 0 };
    }
    const divisor = 100 + tasaInteres;
    const capital = (montoPagado * 100) / divisor;
    const interes = (montoPagado * tasaInteres) / divisor;
    return { capital, interes };
  }

  private generarNumeroPago() {
    return `PAG-${Date.now()}-${randomUUID().slice(0, 8)}`;
  }

  private generarNumeroTransaccion(prefix = 'TRX') {
    return `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  }

  private normalizeIdempotencyKey(value?: string | null) {
    const key = value?.toString().trim();
    if (!key) return undefined;
    if (key.length <= 100) return key;

    return `sha256:${createHash('sha256').update(key).digest('hex')}`;
  }

  private buildIdempotentPaymentReplay(pago: PagoParaReplay) {
    if (pago.reversion) {
      throw new ConflictException(
        'Esta operación ya se registró y fue revertida. No se volvió a aplicar.',
      );
    }
    const montoTotal = Number(pago?.montoTotal || 0);
    const capitalRecuperado = (pago?.detalles || []).reduce(
      (sum: number, detalle) => sum + Number(detalle?.montoCapital || 0),
      0,
    );
    const interesRecuperado = (pago?.detalles || []).reduce(
      (sum: number, detalle) => sum + Number(detalle?.montoInteres || 0),
      0,
    );
    /*
     * El saldo a favor vive en `montoExcedente` de los detalles. El reintento
     * idempotente devuelve la misma foto que el registro original, así que
     * también tiene que reportarlo: si no, un pago sincronizado dos veces
     * (habitual en offline) perdería el saldo a favor en la respuesta.
     */
    const excedenteTotal = (pago?.detalles || []).reduce(
      (sum: number, detalle) => sum + Number(detalle?.montoExcedente || 0),
      0,
    );
    const saldoNuevo = Number(pago?.prestamo?.saldoPendiente || 0);

    return {
      pago,
      descomposicion: {
        montoTotal,
        capitalRecuperado,
        interesRecuperado,
        saldoAnterior: saldoNuevo + montoTotal,
        saldoNuevo,
        cuotasAfectadas: pago?.detalles?.length || 0,
        prestamoQuedaPagado: saldoNuevo <= 0,
        excedenteTotal,
      },
      idempotentReplay: true,
    };
  }

  private async findPagoByIdempotencyKey(idempotencyKey?: string) {
    if (!idempotencyKey) return null;
    return this.prisma.pago.findFirst({
      where: { idempotencyKey },
      ...pagoParaReplay,
    });
  }

  /**
   * Cuántos segundos se considera que un pago idéntico es el mismo pago.
   *
   * El tamaño de la ventana es el único ajuste delicado: corta de más y no tapa
   * el reintento de una petición que se quedó esperando; larga de más y estorba
   * a un segundo pago legítimo del mismo importe.
   *
   * 60 segundos porque es lo que cubre el caso real que se persigue: la
   * petición sale, la respuesta se pierde, y la persona o el navegador la
   * repiten. Dos pagos de verdad por el mismo importe y el mismo crédito
   * separados por menos de un minuto no son algo que pase en una jornada de
   * cobro; el doble envío sí.
   *
   * Se deja configurable para poder ajustarlo sin desplegar código.
   */
  private ventanaDePagoRepetidoEnMs(): number {
    const segundos = Number(process.env.PAGO_REPETIDO_VENTANA_SEGUNDOS);
    return Number.isFinite(segundos) && segundos >= 0
      ? Math.floor(segundos) * 1000
      : 60_000;
  }

  /**
   * La llave que lleva un pago cuando quien lo manda no trae ninguna.
   *
   * ── Por qué una llave derivada y no una consulta ────────────────────────────
   *
   * El primer intento de parar el cobro doble fue consultar antes de escribir:
   * «¿hay ya un pago idéntico en el último minuto?». Medido contra la base de
   * pruebas, NO funciona: los dos envíos del doble clic llegan a la vez, los
   * dos consultan antes de que ninguno haya guardado, los dos encuentran nada y
   * los dos entran. La deuda bajó 14.000 por dos pagos de 7.000. Ninguna
   * comprobación de leer-y-después-escribir puede ganarle a una carrera; hace
   * falta que lo frene la base de datos.
   *
   * Y la base ya tiene con qué: `Pago.idempotencyKey` es UNIQUE
   * (`Pago_idempotencyKey_key`). Así que en vez de consultar, al pago sin llave
   * se le pone una derivada de su propio contenido. Dos envíos idénticos
   * producen la MISMA llave, el índice único deja pasar uno solo, y el otro
   * recibe el pago que ya existe. Eso es atómico: no hay ventana entre la
   * comprobación y la escritura porque no hay comprobación.
   *
   * ── Qué entra en la llave ───────────────────────────────────────────────────
   *
   * El crédito, el importe, el cobrador y un cubo de tiempo. Los tres primeros
   * son lo que hace que un pago sea «el mismo»; con menos se estorbaría a cosas
   * que sí pasan —dos clientes pagando la misma cuota el mismo minuto, o dos
   * cobradores en la misma ruta—.
   *
   * El cubo de tiempo es lo que impide que un pago legítimo del mismo importe
   * quede bloqueado para siempre: pasada la ventana, el cubo cambia, la llave
   * es otra y el pago entra. Es deliberadamente grueso: todo lo que cae en el
   * mismo minuto de reloj comparte cubo.
   */
  private llaveDerivadaDelPago(dto: {
    prestamoId?: string;
    montoTotal: number;
    cobradorId?: string;
  }): { actual: string; ventanaAnterior?: Prisma.DateTimeFilter } | undefined {
    const ventanaMs = this.ventanaDePagoRepetidoEnMs();
    // Ventana cero: se apaga la protección a propósito, por configuración.
    if (ventanaMs <= 0) return undefined;
    if (!dto.prestamoId) return undefined;

    const cubo = Math.floor(Date.now() / ventanaMs);
    const partes = [
      'auto',
      dto.prestamoId,
      String(dto.montoTotal),
      dto.cobradorId || 'sin-cobrador',
      String(cubo),
    ].join(':');

    // La columna es VarChar(100). Si las partes se pasan de largo se recorta
    // con un resumen, que conserva la propiedad que importa: igual entrada,
    // igual llave. Sin esto, dos pagos distintos de un mismo crédito con ids
    // largos podrían recortarse al mismo texto y fundirse.
    if (partes.length <= 100) return { actual: partes };
    return {
      actual: `auto:${createHash('sha256').update(partes).digest('hex')}`,
      ventanaAnterior: { gte: new Date(cubo * ventanaMs), lt: new Date((cubo + 1) * ventanaMs) },
    };
  }

  // La llave antigua no permite recuperar el cobrador original. Ante una
  // coincidencia ambigua nunca se debe atribuir el pago a alguien distinto.
  private pagoAnterior<T extends { idempotencyKey: string | null; cobradorId: string }>(
    candidatos: T[], cobradorId?: string,
  ): T | undefined {
    const anteriores = candidatos.filter(p => /^auto:[a-f0-9]{40}$/.test(p.idempotencyKey ?? ''));
    if (!anteriores.length) return undefined;
    if (anteriores.length !== 1 || anteriores[0].cobradorId !== cobradorId) {
      throw new ConflictException('Hay un registro reciente por el mismo importe. Revise el historial antes de volver a cobrar.');
    }
    return anteriores[0];
  }

  /**
   * Reparte el dinero recibido entre las cuotas del prestamo.
   *
   * ── Orden de imputacion (cascada) ───────────────────────────────────────────
   * Dentro de cada cuota el dinero se aplica SIEMPRE en este orden:
   *
   *     mora  ->  interes  ->  capital
   *
   * Primero se cobra lo que el atraso genero, despues el rendimiento pactado y
   * de ultimo se abona al capital. Invertir el orden haria que un cliente en
   * mora fuera bajando su deuda mientras la mora sigue viva y sin registrar, y
   * la contabilidad reconoceria capital recuperado que en realidad no lo esta.
   *
   * El `montoPagado` que trae la cuota es un acumulado sin desglosar, asi que
   * antes de aplicar hay que reconstruir cuanto de ese acumulado ya cubrio mora,
   * interes y capital (los `yaPagado*`), y solo entonces saber que falta.
   *
   * ── Los tres modos ──────────────────────────────────────────────────────────
   *  - Sin `cuotaIdObjetivo`: se recorren todas las cuotas en orden y el sobrante
   *    de una pasa a la siguiente. Es el pago normal de ruta.
   *  - Con `cuotaIdObjetivo` y `aplicarDesdeCuotaObjetivo = false`: el pago se
   *    encierra en esa cuota. Si sobra plata se rechaza, en lugar de derramarla
   *    a las siguientes: quien apunto a una cuota concreta no pidio adelantar.
   *  - Con `cuotaIdObjetivo` y `aplicarDesdeCuotaObjetivo = true`: se arranca en
   *    esa cuota y se sigue hacia adelante. Es el abono a capital / adelanto.
   *
   * ── Por que `truncCop` al cerrar la cuota ───────────────────────────────────
   * La comparacion de "ya quedo pagada" se hace truncada a pesos. Los repartos
   * dejan residuos de centavos que no existen en efectivo; sin truncar, una cuota
   * pagada completa se quedaria en PARCIAL por dos centavos y el cliente seguiria
   * apareciendo como deudor.
   *
   * No escribe nada: devuelve el plan (`detallesPago`, `cuotasActualizar`) para
   * que quien llama lo aplique dentro de su propia transaccion.
   */
  protected calcularAplicacionAbono(
    prestamo: PrestamoParaCobrar,
    montoTotal: number,
    fechaEfectiva: Date,
  ) {
    return calcularAplicacionAbono(prestamo, montoTotal, fechaEfectiva);
  }

  /**
   * Evita que un pago se registre contra una vista vieja de la ruta.
   *
   * El cobrador puede tener la pantalla cargada desde hace rato: en el medio otro
   * usuario pudo pagar o modificar esa cuota. Se compara la cuota que el cliente
   * creia estar pagando (`cuotaNumeroEsperada`) contra la que hoy esta pendiente,
   * y si no coinciden se rechaza pidiendo refrescar.
   *
   * Es tambien la proteccion contra el doble clic: el segundo envio llega con un
   * numero de cuota que ya avanzo.
   */
  /**
   * Una operacion de una jornada ya cerrada no se cuela en silencio.
   *
   * ── Que se bloquea y que no ────────────────────────────────────────────────
   *
   * SOLO el pago con fecha efectiva ANTERIOR a hoy cuya jornada de ruta de ese
   * dia ya esta cerrada, regularizada o anulada. El pago de hoy sigue entrando
   * exactamente como hasta ahora.
   *
   * Esa frontera no es prudencia: es que hasta ahora NINGUNA pantalla mandaba
   * `fechaPago`, asi que un pago con fecha anterior no podia existir. Bloquear
   * solo ese caso tiene alcance cero sobre la operacion diaria, y comprobar la
   * frecuencia real de pagos sobre jornadas cerradas exigiria consultar la base
   * desplegada, que esta fuera de limites. No se bloquea lo que no se midio.
   *
   * ── Por que remite al cierre pendiente ─────────────────────────────────────
   *
   * Porque el procedimiento autorizado ya existe: `origenGestion =
   * CIERRE_PENDIENTE` sobre una jornada en `PENDIENTE_CIERRE`, con su propia
   * fecha operativa, su permiso (`assertCanRegisterRegularizedPayment`) y su
   * rastro. Reabrir una jornada cerrada desde aqui seria inventar un segundo
   * mecanismo para lo mismo.
   */
  private async rechazarSiLaJornadaYaCerro(params: {
    claseDeFecha: ClaseDeFechaEfectiva;
    fechaEfectiva: Date;
    rutaId: string | null;
    esRegularizacion: boolean;
  }) {
    const { claseDeFecha, fechaEfectiva, rutaId, esRegularizacion } = params;

    if (claseDeFecha === 'EN_LINEA' || esRegularizacion || !rutaId) return;

    const fechaOperativa = getBogotaDayKey(fechaEfectiva);
    const jornada = await this.prisma.rutaJornada.findFirst({
      where: {
        rutaId,
        fechaOperativa,
        estado: { in: ['CERRADA', 'REGULARIZADA'] },
      },
      select: { estado: true },
    });

    if (!jornada) return;

    throw new ConflictException(
      `La jornada del ${formatBogotaFecha(fechaEfectiva)} de esta ruta ya está ` +
        `${String(jornada.estado).toLowerCase()}, así que un cobro de ese día no puede ` +
        'entrar sin más: cambiaría un cierre que ya está hecho. Use el proceso de ' +
        'cierre pendiente para regularizarlo.',
    );
  }

  /**
   * La fecha efectiva de un pago no puede estar en el futuro ni antes del credito.
   *
   * ── Lo que pasaba ──────────────────────────────────────────────────────────
   *
   * `fechaPago` lo valida el DTO con `@IsDateString()` y nada mas. Comprobado
   * contra la API del entorno aislado: un pago con `fechaPago: "2027-06-01"` se
   * registro sin una sola queja. Ese dinero desaparece del recaudo de hoy y
   * reaparece en un reporte de dentro de seis meses, porque los reportes y el
   * dashboard filtran por `fechaPago` -no por `creadoEn`-, que es lo correcto.
   *
   * ── Por que hace falta en el servidor y no en la pantalla ──────────────────
   *
   * En Credisur hay operaciones que se hacen un dia y se registran al
   * siguiente, asi que la fecha efectiva TIENE que poder ser anterior a la de
   * registro: eso se permite. Lo que no existe es cobrar dinero que todavia no
   * se ha recibido, ni recibirlo antes de que el credito existiera.
   *
   * El cobrador sin señal tampoco teclea esta fecha: se le estampa la del
   * momento en que recibio el dinero, que siempre cae dentro de la ventana.
   */
  protected validarFechaEfectiva(
    fechaEfectiva: Date,
    prestamo: { fechaInicio?: Date | null; numeroPrestamo?: string },
    rawFechaPago: string,
  ) {
    if (!rawFechaPago) return;

    if (Number.isNaN(fechaEfectiva.getTime())) {
      throw new BadRequestException(
        `La fecha del pago no se entiende: "${rawFechaPago}".`,
      );
    }

    const { endDate: finDeHoy } = getBogotaStartEndOfDayFromKey(
      getBogotaDayKey(new Date()),
    );

    if (fechaEfectiva.getTime() > finDeHoy.getTime()) {
      throw new BadRequestException(
        `La fecha del pago (${formatBogotaFecha(fechaEfectiva)}) está en el futuro. ` +
          'Un pago se registra el día que se recibió el dinero o después, nunca antes.',
      );
    }

    const inicio = prestamo.fechaInicio ? new Date(prestamo.fechaInicio) : null;
    if (inicio && !Number.isNaN(inicio.getTime())) {
      const { startDate: inicioDelDiaDelCredito } =
        getBogotaStartEndOfDayFromKey(getBogotaDayKey(inicio));
      if (fechaEfectiva.getTime() < inicioDelDiaDelCredito.getTime()) {
        throw new BadRequestException(
          `La fecha del pago (${formatBogotaFecha(fechaEfectiva)}) es anterior al inicio del crédito ` +
            `(${formatBogotaFecha(inicio)}). Revise la fecha antes de registrarlo.`,
        );
      }
    }
  }

  async create(
    dto: CreatePaymentDto,
    comprobante?: Express.Multer.File,
    actor?: PaymentActor,
  ) {
    const paymentDto = {
      ...dto,
      tipoRegistro: dto.tipoRegistro ?? 'PAGO',
      cobradorId:
        this.isCollector(actor) && actor?.id ? actor.id : dto.cobradorId,
    };
    const llaveRecibida = this.normalizeIdempotencyKey(
      paymentDto.idempotencyKey,
    );

    const pagoExistente = await this.findPagoByIdempotencyKey(llaveRecibida);
    if (pagoExistente) {
      return this.buildIdempotentPaymentReplay(pagoExistente);
    }

    // El importe, antes de nada: con la misma regla que el resto del dinero del
    // sistema. Lo que esto cierra, medido: `montoTotal: 1000.57` entraba con
    // 201 y la deuda bajaba 1.001, o sea que el sistema se inventaba 43
    // centavos. En pesos colombianos no hay centavos, y la contabilidad ya los
    // rechazaba por su lado: eran dos reglas distintas para el mismo peso.
    const motivoDelMonto = porQueNoEsDinero(paymentDto.montoTotal);
    if (motivoDelMonto) {
      throw new BadRequestException(`El monto del pago ${motivoDelMonto}.`);
    }

    // 1. Validar que se proporcione el prestamoId
    if (!paymentDto.prestamoId) {
      throw new BadRequestException('El ID del préstamo es requerido');
    }

    // Sin llave de idempotencia, el servidor se defiende solo del cobro doble.
    //
    // Medido: dos POST /payments simultáneos con el mismo cuerpo y sin llave
    // respondían 201 y 201, y la deuda bajaba 100.000 por dos pagos de 50.000.
    // Hoy eso lo frena la PANTALLA —el modal bloquea el botón mientras envía, y
    // hay guardas equivalentes en las cuatro pantallas que registran pagos—,
    // pero el servidor no tenía ninguna, así que la protección entera dependía
    // de que ninguna pantalla futura se olvidara. Y ya pasó una vez en
    // producción: está contado en el comentario de `VistaCobrador.tsx:499`.
    //
    // A partir de aquí, TODO pago lleva llave: la que trajo quien lo manda, o
    // una derivada de su contenido. De ahí en adelante no hay dos caminos.
    const derivada = llaveRecibida ? undefined : this.llaveDerivadaDelPago(paymentDto);
    const idempotencyKey = llaveRecibida ?? derivada?.actual;

    // Con la llave derivada ya usada, el doble envío llegó: se devuelve el pago
    // que sí entró, igual que con una llave propia. Esto atrapa el doble clic
    // en serie —dos envíos con medio segundo de diferencia—; el que llega en
    // paralelo lo atrapa el índice único al escribir, y se resuelve igual en el
    // `catch` de abajo.
    if (!llaveRecibida && idempotencyKey) {
      const yaEntro = await this.findPagoByIdempotencyKey(idempotencyKey);
      if (yaEntro) {
        return this.buildIdempotentPaymentReplay(yaEntro);
      }
      if (derivada?.ventanaAnterior) {
        const candidatos = await this.prisma.pago.findMany({
          where: {
            prestamoId: paymentDto.prestamoId,
            montoTotal: paymentDto.montoTotal,
            creadoEn: derivada.ventanaAnterior,
            idempotencyKey: { startsWith: 'auto:' },
          },
          ...pagoParaReplay,
        });
        const anterior = this.pagoAnterior(candidatos, paymentDto.cobradorId);
        if (anterior) return this.buildIdempotentPaymentReplay(anterior);
      }
    }

    if (paymentDto.origenGestion === 'CIERRE_PENDIENTE') {
      if (this.isDomingoBogota()) {
        throw new BadRequestException(
          'No se pueden registrar pagos regularizados en domingo. Realice la gestión el siguiente día hábil.',
        );
      }

      if (!paymentDto.cuotaId) {
        throw new BadRequestException(
          'cuotaId es requerido para pagos desde cierre pendiente.',
        );
      }

      if (!paymentDto.fechaOperativaRuta) {
        throw new BadRequestException(
          'fechaOperativaRuta es requerida para pagos desde cierre pendiente.',
        );
      }

      if (!paymentDto.rutaId) {
        throw new BadRequestException(
          'rutaId es requerido para pagos desde cierre pendiente.',
        );
      }

      await this.assertCanRegisterRegularizedPayment(paymentDto.rutaId, actor);
    }

    // 2. Si el método es TRANSFERENCIA, el comprobante es OBLIGATORIO
    if (paymentDto.metodoPago === MetodoPago.TRANSFERENCIA && !comprobante) {
      throw new BadRequestException(
        'Para pagos por transferencia debe adjuntar el comprobante (imagen)',
      );
    }

    const prestamoIdVal = paymentDto.prestamoId;
    let cobradorIdVal = paymentDto.cobradorId;

    // Ajustar cobradorId para supervisor antes de cualquier flujo
    const rolActor = String(actor?.rol || '').toUpperCase();
    if (rolActor === RolUsuario.SUPERVISOR && actor?.id) {
      cobradorIdVal = actor.id;
    }

    this.logger.log(
      `Registrando pago: préstamo=${prestamoIdVal}, monto=${paymentDto.montoTotal}`,
    );

    // Obtener préstamo con cuotas pendientes
    const prestamo = await this.prisma.prestamo.findFirst({
      where: { id: prestamoIdVal, eliminadoEn: null },
      ...prestamoParaCobrar,
    });

    if (!prestamo) {
      throw new NotFoundException('Préstamo no encontrado');
    }

    // Usar el clienteId del préstamo si no se proporciona
    const clienteId = paymentDto.clienteId || prestamo.clienteId;

    if (
      prestamo.estado !== EstadoPrestamo.ACTIVO &&
      prestamo.estado !== EstadoPrestamo.EN_MORA
    ) {
      throw new BadRequestException(
        `No se puede registrar pago: el préstamo está en estado ${prestamo.estado}`,
      );
    }

    if (clienteId && prestamo.clienteId !== clienteId) {
      throw new BadRequestException(
        'El cliente no corresponde al préstamo indicado',
      );
    }

    /*
     * Cuota adicional: el cliente debía una cuota más de las que el plan
     * registra y el pago corresponde a esa cuota nueva. Solo la oficina la
     * crea —es deuda nueva— y solo en efectivo (la transferencia queda
     * sujeta a verificación y no pasa por esta transacción). En artículos
     * la cuota es capital puro; en efectivo se reparte capital/interés con
     * la misma proporción que traen las cuotas pendientes del plan.
     */
    if (paymentDto.cuotaAdicional) {
      if (!esRolDeOficina(rolActor)) {
        throw new ForbiddenException(
          'Solo la oficina puede registrar un pago sobre una cuota adicional.',
        );
      }
      if ((paymentDto.metodoPago || MetodoPago.EFECTIVO) !== MetodoPago.EFECTIVO) {
        throw new BadRequestException(
          'La cuota adicional solo aplica a pagos en efectivo de oficina.',
        );
      }
      if (
        paymentDto.valorCuotaAdicional !== undefined &&
        (!Number.isSafeInteger(paymentDto.valorCuotaAdicional) ||
          paymentDto.valorCuotaAdicional < 1)
      ) {
        throw new BadRequestException(
          'valorCuotaAdicional debe ser un entero positivo.',
        );
      }
    }

    const esCobroEnOficina =
      esRolDeOficina(rolActor) &&
      paymentDto.metodoPago === MetodoPago.EFECTIVO &&
      paymentDto.origenGestion !== 'CIERRE_PENDIENTE';
    const rutaDelCredito = esCobroEnOficina ? prestamo.rutaId : null;
    const rutaParaAsignacion = rutaDelCredito || paymentDto.rutaId;

    if (rolActor === RolUsuario.SUPERVISOR && actor?.id) {
      cobradorIdVal = actor.id;
    } else if (!this.isCollector(actor)) {
      const asignacionActiva = await this.prisma.asignacionRuta.findFirst({
        where: {
          clienteId: prestamo.clienteId,
          activa: true,
          ...(rutaParaAsignacion ? { rutaId: rutaParaAsignacion } : {}),
        },
        select: {
          cobradorId: true,
          rutaId: true,
          ruta: {
            select: {
              cobradorId: true,
            },
          },
        },
      });

      // El cobrador indicado en el pago es el ultimo recurso: el error de
      // abajo invita a «indicar el cobrador», pero la asignacion lo pisaba
      // siempre y un cliente sin ruta no podia cobrarse ni indicando quien
      // lo recibio.
      cobradorIdVal =
        asignacionActiva?.cobradorId ||
        asignacionActiva?.ruta?.cobradorId ||
        cobradorIdVal;
    }

    if (!cobradorIdVal) {
      throw new BadRequestException(
        'No se puede registrar el pago porque el cliente no esta asignado a ninguna ' +
          'ruta, asi que el sistema no sabe a que cobrador acreditarlo. Asigne el ' +
          'cliente a una ruta, o indique el cobrador al registrar el pago.',
      );
    }

    const montoTotal = Number(paymentDto.montoTotal);

    if (!Number.isSafeInteger(montoTotal) || montoTotal <= 0) {
      throw new BadRequestException(
        'El monto del pago debe ser un número mayor a cero',
      );
    }

    if (
      paymentDto.tipoRegistro === 'ABONO' &&
      montoTotal < this.MONTO_MINIMO_ABONO_COP
    ) {
      throw new BadRequestException(
        `El abono mínimo permitido es $${this.MONTO_MINIMO_ABONO_COP.toLocaleString('es-CO')}.`,
      );
    }

    /*
     * Con cuota adicional la deuda nueva ya está autorizada: el tope sube en
     * el valor de la cuota que se va a crear —`valorCuotaAdicional` o, si no
     * viene, el de la última cuota pendiente— igual que en la transacción.
     * Si ese valor no se puede determinar, la validación fina dentro del tx
     * es la que responde con el motivo exacto.
     */
    let topeDelPago = Number(prestamo.saldoPendiente);
    if (paymentDto.cuotaAdicional) {
      const ultimaDelPlan = prestamo.cuotas.at(-1);
      const valorPorDefecto = ultimaDelPlan
        ? Number(ultimaDelPlan.montoCapital) +
          Number(ultimaDelPlan.montoInteres)
        : NaN;
      const valorCuota = paymentDto.valorCuotaAdicional ?? valorPorDefecto;
      if (Number.isSafeInteger(valorCuota) && valorCuota > 0) {
        topeDelPago += valorCuota;
      }
    }
    if (montoTotal > topeDelPago) {
      throw new BadRequestException(
        `El monto del pago (${formatCurrency(montoTotal)}) no puede ser mayor al saldo pendiente del préstamo (${formatCurrency(topeDelPago)})`,
      );
    }

    const numeroPago = this.generarNumeroPago();

    // Validar cobrador
    if (!cobradorIdVal) {
      throw new BadRequestException(
        'No se puede registrar el pago porque el cliente no esta asignado a ninguna ' +
          'ruta, asi que el sistema no sabe a que cobrador acreditarlo. Asigne el ' +
          'cliente a una ruta, o indique el cobrador al registrar el pago.',
      );
    }

    const rawFechaPago = (paymentDto.fechaPago || '').toString().trim();
    const fechaPagoBogota = (() => {
      if (!rawFechaPago) return new Date(formatBogotaOffsetIso(new Date()));
      const hasTz = /([zZ]|[+-]\d{2}:?\d{2})$/.test(rawFechaPago);
      if (hasTz) return new Date(rawFechaPago);
      if (/^\d{4}-\d{2}-\d{2}$/.test(rawFechaPago)) {
        return new Date(`${rawFechaPago}T00:00:00.000-05:00`);
      }
      // ISO sin zona horaria (ej: 2026-04-06T23:44 o 2026-04-06T23:44:10.123)
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(rawFechaPago)) {
        return new Date(`${rawFechaPago}-05:00`);
      }
      return new Date(rawFechaPago);
    })();

    this.validarFechaEfectiva(fechaPagoBogota, prestamo, rawFechaPago);

    const claseDeFecha = clasificarFechaEfectiva({
      rawFechaPago,
      fechaEfectiva: fechaPagoBogota,
      rolActor,
    });

    if (claseDeFecha === 'FUERA_DE_PLAZO') {
      /*
       * El pago NO se descarta. Este 400 es la puerta de entrada a revision:
       * `syncManager` lo considera fallo definitivo, lo manda a
       * `POST /sync-conflicts/report-failed` con el payload completo y solo
       * entonces lo borra de la cola del telefono. Queda PENDIENTE para que un
       * administrador lo resuelva viendo el dinero, el cliente y la fecha.
       */
      throw new BadRequestException(
        `Este cobro se registró el ${formatBogotaFecha(fechaPagoBogota)} y han pasado más de ` +
          `${diasDeVentanaOffline()} días, así que no puede aplicarse solo. ` +
          'Queda guardado para que un administrador lo revise y lo autorice.',
      );
    }

    await this.rechazarSiLaJornadaYaCerro({
      claseDeFecha,
      fechaEfectiva: fechaPagoBogota,
      rutaId: paymentDto.rutaId || prestamo.rutaId || null,
      esRegularizacion: paymentDto.origenGestion === 'CIERRE_PENDIENTE',
    });

    // Si es TRANSFERENCIA, se crea una aprobación pendiente. El pago NO afecta el crédito
    // hasta que sea aprobado en el módulo de Revisiones.
    if (paymentDto.metodoPago === MetodoPago.TRANSFERENCIA) {
      // Resolver rutaIdOperativa para todos los roles
      let rutaIdOperativa = paymentDto.rutaId || null;

      if (!rutaIdOperativa) {
        const asignacionActiva = await this.prisma.asignacionRuta.findFirst({
          where: {
            clienteId: prestamo.clienteId,
            activa: true,
            ...(rolActor === RolUsuario.SUPERVISOR && actor?.id
              ? { ruta: { supervisorId: actor.id, eliminadoEn: null } }
              : {}),
          },
          select: {
            rutaId: true,
            ruta: {
              select: {
                id: true,
                supervisorId: true,
                cobradorId: true,
              },
            },
          },
        });

        rutaIdOperativa = asignacionActiva?.rutaId || null;
      }

      if (!rutaIdOperativa) {
        throw new BadRequestException(
          'No se pudo resolver una ruta activa para registrar este pago.',
        );
      }

      // Validar que supervisor solo pueda registrar pagos en rutas que supervisa
      if (rolActor === RolUsuario.SUPERVISOR && actor?.id) {
        const rutaSupervisada = await this.prisma.ruta.findFirst({
          where: {
            id: rutaIdOperativa,
            supervisorId: actor.id,
            eliminadoEn: null,
          },
          select: { id: true },
        });

        if (!rutaSupervisada?.id) {
          throw new ForbiddenException(
            'No tienes permiso para registrar pagos en esta ruta supervisada.',
          );
        }
      }

      let aprobacionExistente = idempotencyKey
        ? await this.prisma.aprobacion.findFirst({
            where: { idempotencyKey },
            select: { id: true, estado: true },
          })
        : null;

      if (!aprobacionExistente && derivada?.ventanaAnterior) {
        const candidatos = await this.prisma.aprobacion.findMany({
          where: {
            tipoAprobacion: 'PAGO_TRANSFERENCIA',
            referenciaId: prestamoIdVal,
            montoSolicitud: montoTotal,
            creadoEn: derivada.ventanaAnterior,
            idempotencyKey: { startsWith: 'auto:' },
          },
          select: { id: true, estado: true, idempotencyKey: true, solicitadoPorId: true },
        });
        aprobacionExistente = this.pagoAnterior(
          candidatos.map(a => ({ ...a, cobradorId: a.solicitadoPorId })),
          paymentDto.cobradorId,
        ) ?? null;
      }

      if (aprobacionExistente) {
        return {
          pendingVerification: true,
          aprobacionId: aprobacionExistente.id,
          idempotentReplay: true,
          message: 'Pago por transferencia ya estaba enviado a revisiones.',
        };
      }

      // Validar que el cliente pertenezca a la ruta indicada
      const asignacionRutaPago = await this.prisma.asignacionRuta.findFirst({
        where: {
          clienteId: prestamo.clienteId,
          rutaId: rutaIdOperativa,
          activa: true,
          ...(rolActor === RolUsuario.SUPERVISOR && actor?.id
            ? { ruta: { supervisorId: actor.id, eliminadoEn: null } }
            : {}),
        },
        select: {
          rutaId: true,
        },
      });

      if (!asignacionRutaPago?.rutaId) {
        throw new BadRequestException(
          'El cliente no pertenece a la ruta indicada para registrar este pago.',
        );
      }

      // Si el plan no tiene cuota donde aplicar el dinero pero el crédito
      // aún debe saldo, la cuota siguiente se crea al aprobar el pago —la
      // validación estricta de aquí rebotaría antes de llegar a eso.
      const planSinCobertura = elPagoNecesitaCuotaNueva(prestamo, montoTotal);
      if (!planSinCobertura) {
        if (paymentDto.tipoRegistro === 'PAGO') {
          validarPagoOrdinario(
            prestamo,
            montoTotal,
            paymentDto.cuotaId,
            paymentDto.cuotaNumeroEsperada,
          );
        } else {
          calcularAplicacionAbono(prestamo, montoTotal, fechaPagoBogota, paymentDto.cuotaId, paymentDto.cuotaNumeroEsperada);
        }
      }

      // `let` capturado dentro del callback de $transaction pierde el
      // narrowing de los guardas de arriba; se fija en una const.
      const cobradorIdAprobacion = cobradorIdVal;
      const approval = await this.prisma.$transaction(async (tx) => {
        const creada = await tx.aprobacion.create({
          data: {
            tipoAprobacion: 'PAGO_TRANSFERENCIA',
            idempotencyKey,
            referenciaId: prestamoIdVal,
            tablaReferencia: 'prestamos',
            solicitadoPorId: cobradorIdAprobacion,
            estado: EstadoAprobacion.PENDIENTE,
            montoSolicitud: montoTotal,
            datosSolicitud: {
              prestamoId: prestamoIdVal,
              clienteId: prestamo.clienteId,
              cobradorId: cobradorIdVal,
              rutaId: rutaIdOperativa || paymentDto.rutaId || null,
              montoTotal,
              fechaPago: formatBogotaOffsetIso(fechaPagoBogota),
              numeroReferencia: paymentDto.numeroReferencia || null,
              notas: paymentDto.notas || null,
              metodoPago: 'TRANSFERENCIA',
              tipoRegistro: paymentDto.tipoRegistro,
              cuotaNumeroEsperada: paymentDto.cuotaNumeroEsperada ?? null,
              cuotaId: paymentDto.cuotaId || null,
              fechaOperativaRuta: paymentDto.fechaOperativaRuta || null,
              origenGestion: resolverOrigenDeGestion(
                paymentDto.origenGestion,
                actor?.rol,
              ),
              idempotencyKey: idempotencyKey || null,
            },
          },
        });
        await auditarSolicitudAprobacion(tx, creada);
        return creada;
      });

      // Subir comprobante y asociarlo a la aprobación.
      try {
        const sanitize = (v?: string) =>
          (v || '')
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/(^-|-$)/g, '')
            .slice(0, 60);

        const dni = (prestamo.cliente.dni || '').replace(/\D/g, '');
        const dniLast4 = dni ? dni.slice(-4) : '';
        const nombres = sanitize(prestamo.cliente.nombres);
        const apellidos = sanitize(prestamo.cliente.apellidos);
        const clientLabel = [`cc-${dni}`, nombres, apellidos, dniLast4]
          .filter(Boolean)
          .join('-');

        const storageResult = await this.storageService.subirArchivo(
          comprobante!,
          {
            folder: `clientes/${clientLabel}/comprobantes-transferencia`,
          },
        );

        await this.prisma.multimedia.create({
          data: {
            prestamoId: prestamoIdVal,
            clienteId: prestamo.clienteId,
            entidad: 'APROBACION',
            tipoContenido: 'COMPROBANTE_TRANSFERENCIA',
            tipoArchivo: comprobante!.mimetype,
            formato: storageResult.formato,
            nombreOriginal: comprobante!.originalname,
            nombreAlmacenamiento: storageResult.publicId,
            ruta: storageResult.publicId,
            url: storageResult.url,
            tamanoBytes: storageResult.tamanoBytes,
            esPublico: false,
            esPrincipal: true,
            // Quien subio el archivo es quien esta registrando el pago, no el
            // cobrador de la ruta: en un cobro de oficina `cobradorIdVal` es
            // el cobrador (el recaudo se le acredita a el) pero el comprobante
            // lo esta adjuntando oficina.
            subidoPorId: actor?.id || cobradorIdVal,
          },
        });
      } catch (err) {
        this.logger.error(
          `Aprobación ${approval.id} creada, pero falló la subida del comprobante: ${(err as Error).message}`,
        );
      }

      // Notificar aprobadores para verificación
      await this.notificacionesService.notifyApprovers({
        titulo: `Pago por Transferencia — Requiere Verificación`,
        mensaje: `Se solicitó aprobación de pago por transferencia de ${montoTotal.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })} para ${prestamo.cliente.nombres} ${prestamo.cliente.apellidos} (${prestamo.numeroPrestamo}).`,
        tipo: 'PAGO',
        entidad: 'APROBACION',
        entidadId: approval.id,
        metadata: {
          aprobacionId: approval.id,
          tipoAprobacion: 'PAGO_TRANSFERENCIA',
          prestamoId: prestamoIdVal,
          numeroPrestamo: prestamo.numeroPrestamo,
          cliente: `${prestamo.cliente.nombres} ${prestamo.cliente.apellidos}`,
          clienteId: prestamo.clienteId,
          monto: montoTotal,
          metodoPago: 'TRANSFERENCIA',
          numeroReferencia: paymentDto.numeroReferencia || null,
          tieneComprobante: true,
          pagoPendiente: true,
        },
      });

      this.notificacionesGateway.broadcastDashboardsActualizados({});
      this.notificacionesGateway.broadcastAprobacionesActualizadas({
        accion: 'CREAR',
        aprobacionId: approval.id,
        tipoAprobacion: 'PAGO_TRANSFERENCIA',
      });

      return {
        pendingVerification: true,
        aprobacionId: approval.id,
        message:
          'Pago por transferencia enviado a revisiones para verificación.',
      };
    }

    // Crear pago y actualizar todo en una transacción (EFECTIVO)
    const resultado = await this.prisma
      .$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${prestamoIdVal} FOR UPDATE`;

        const prestamoActual = await tx.prestamo.findFirst({
          where: { id: prestamoIdVal, eliminadoEn: null },
          ...prestamoParaCobrar,
        });

        if (!prestamoActual) {
          throw new NotFoundException('Préstamo no encontrado');
        }

        if (
          prestamoActual.estado !== EstadoPrestamo.ACTIVO &&
          prestamoActual.estado !== EstadoPrestamo.EN_MORA
        ) {
          throw new BadRequestException(
            `No se puede registrar pago: el préstamo está en estado ${prestamoActual.estado}`,
          );
        }

        /*
         * Cuota adicional: nace aquí, dentro de la transacción y con el
         * préstamo ya bloqueado. La cuota toma el valor de la última del
         * plan —`montoCapital + montoInteres`, sin la mora que pueda tener
         * cargada— o `valorCuotaAdicional` si la tarjeta física quedó en
         * otro valor. La deuda es nueva: sube el capital y el saldo en el
         * valor de la cuota, y el pago se aplicará desde ella en adelante
         * para no tocar el saldo que las anteriores conservan.
         */
        const saldoAntesDelPago = Number(prestamoActual.saldoPendiente);
        let cuotaAdicional: (CuotaAmpliada & { id: string }) | null = null;
        if (paymentDto.cuotaAdicional) {
          const ultima = await tx.cuota.findFirst({
            where: { prestamoId: prestamoIdVal },
            orderBy: { numeroCuota: 'desc' },
            select: { numeroCuota: true },
          });
          const numeroNueva = (ultima?.numeroCuota ?? 0) + 1;
          const ultimaDelPlan = prestamoActual.cuotas.at(-1);
          const valorPorDefecto = ultimaDelPlan
            ? Number(ultimaDelPlan.montoCapital) +
              Number(ultimaDelPlan.montoInteres)
            : NaN;
          const valorCuota =
            paymentDto.valorCuotaAdicional ?? valorPorDefecto;
          if (!Number.isSafeInteger(valorCuota) || valorCuota < 1) {
            throw new BadRequestException(
              'No se pudo determinar el valor de la cuota adicional. Indique valorCuotaAdicional.',
            );
          }
          /*
           * Reparto capital/interés de la cuota nueva. En artículos la
           * cuota es capital puro. En efectivo se usa la proporción que
           * traen las cuotas aún pendientes del plan (interés ÷ monto);
           * si el plan no tiene pendiente con interés, queda como capital.
           */
          let montoCapitalCuota = valorCuota;
          let montoInteresCuota = 0;
          if (prestamoActual.tipoPrestamo !== 'ARTICULO') {
            const pendientes = prestamoActual.cuotas.filter(
              (c) =>
                Number(c.monto) - Number(c.montoPagado) > 0 &&
                Number(c.montoInteres ?? 0) > 0,
            );
            const montoPendiente = pendientes.reduce(
              (s, c) => s + (Number(c.monto) - Number(c.montoPagado)),
              0,
            );
            const interesPendiente = pendientes.reduce(
              (s, c) => s + Number(c.montoInteres ?? 0),
              0,
            );
            if (montoPendiente > 0 && interesPendiente > 0) {
              montoInteresCuota = Math.min(
                valorCuota - 1,
                Math.round((valorCuota * interesPendiente) / montoPendiente),
              );
              montoCapitalCuota = valorCuota - montoInteresCuota;
            }
          }
          const creada = await tx.cuota.create({
            data: {
              prestamoId: prestamoIdVal,
              numeroCuota: numeroNueva,
              fechaVencimiento: fechaPagoBogota,
              monto: valorCuota,
              montoCapital: montoCapitalCuota,
              montoInteres: montoInteresCuota,
              montoInteresMora: 0,
              estado: EstadoCuota.PENDIENTE,
              montoPagado: 0,
            },
          });
          await tx.prestamo.update({
            where: { id: prestamoIdVal },
            data: {
              monto: { increment: montoCapitalCuota },
              interesTotal: prestamoActual.tipoPrestamo === 'ARTICULO'
                ? undefined
                : { increment: montoInteresCuota },
              saldoPendiente: { increment: valorCuota },
              cantidadCuotas: { increment: 1 },
              fechaFin: creada.fechaVencimiento,
              estadoSincronizacion: 'PENDIENTE',
            },
          });
          prestamoActual.cuotas.push({
            ...creada,
            fechaVencimientoProrroga: null,
            detallesPago: [],
            ajustesDestino: [],
          } as (typeof prestamoActual.cuotas)[number]);
          prestamoActual.monto = new Prisma.Decimal(
            Number(prestamoActual.monto) + montoCapitalCuota,
          );
          if (prestamoActual.tipoPrestamo !== 'ARTICULO') {
            prestamoActual.interesTotal = new Prisma.Decimal(
              Number(prestamoActual.interesTotal ?? 0) + montoInteresCuota,
            );
          }
          prestamoActual.saldoPendiente = new Prisma.Decimal(
            Number(prestamoActual.saldoPendiente) + valorCuota,
          );
          prestamoActual.cantidadCuotas += 1;
          cuotaAdicional = {
            id: creada.id,
            numeroCuota: numeroNueva,
            monto: valorCuota,
          };
        }

        if (montoTotal > Number(prestamoActual.saldoPendiente)) {
          throw new BadRequestException(
            `El monto del pago (${formatCurrency(montoTotal)}) no puede ser mayor al saldo pendiente del préstamo (${formatCurrency(Number(prestamoActual.saldoPendiente))})`,
          );
        }

        if (esCobroEnOficina && prestamoActual.rutaId !== prestamo.rutaId) {
          throw new ConflictException(
            'La ruta del crédito cambió. Vuelva a consultar el crédito antes de registrar el pago.',
          );
        }

        // Si el plan se agotó o el saldo quedó por encima de lo que las
        // cuotas pendientes pueden absorber, la cuota siguiente se crea
        // aquí mismo —dentro de la transacción— para que este pago tenga
        // dónde aplicarse. Cubre tanto efectivo de oficina como ruta.
        const cuotaAmpliada = await asegurarCuotaParaSaldoDescubierto(
          tx,
          prestamoActual,
          montoTotal,
        );

        // CIERRE_PENDIENTE es una regularización: puede cubrir varias cuotas
        // desde la objetivo hacia adelante, así que no se valida como pago
        // ordinario de una sola cuota. El resto usa la regla del tipo enviado.
        const esCierrePendiente =
          paymentDto.origenGestion === 'CIERRE_PENDIENTE';
        const {
          detallesPago: detallesPagoActuales,
          cuotasActualizar: cuotasActualizarActuales,
          capitalTotal: capitalTotalActual,
          interesTotal: interesTotalActual,
          moraTotal: moraTotalActual,
          interesCondonado: interesCondonadoActual,
          excedenteTotal: excedenteTotalActual,
        } = cuotaAdicional
          ? // El dinero es de la cuota recién creada: se aplica desde ella
            // en adelante y NO rellena el saldo que conservan las anteriores
            // (una cuota 4 en PARCIAL sigue debiendo lo suyo).
            calcularAplicacionPago(
              prestamoActual,
              montoTotal,
              cuotaAdicional.id,
              true,
            )
          : aplicarCobro(prestamoActual, montoTotal, fechaPagoBogota, {
              tipo: esCierrePendiente ? undefined : paymentDto.tipoRegistro,
              cuotaId: paymentDto.cuotaId,
              numeroEsperado: paymentDto.cuotaNumeroEsperada,
              cierrePendiente: esCierrePendiente,
            });

        const interesTotalFinalActual = truncCop(interesTotalActual);
        const moraTotalFinalActual = truncCop(moraTotalActual);
        // El excedente no es capital ni interés: queda como saldo a favor del
        // cliente (pasivo 2.4) hasta que el plan se agota y las cuotas del
        // final quedan cortas — ahí se liquida contra ellas.
        const excedenteTotalFinalActual = truncCop(excedenteTotalActual ?? 0);
        const capitalTotalFinalActual = truncCop(
          montoTotal -
            excedenteTotalFinalActual -
            interesTotalFinalActual -
            moraTotalFinalActual,
        );

        const asignacion = await tx.asignacionRuta.findFirst({
          where: this.isCollector(actor)
            ? {
                clienteId,
                activa: true,
                ...(paymentDto.rutaId ? { rutaId: paymentDto.rutaId } : {}),
                OR: [
                  { cobradorId: cobradorIdVal },
                  { ruta: { cobradorId: cobradorIdVal } },
                ],
              }
            : {
                clienteId,
                activa: true,
                ...(rutaParaAsignacion ? { rutaId: rutaParaAsignacion } : {}),
                ...(rolActor === RolUsuario.SUPERVISOR && actor?.id
                  ? { ruta: { supervisorId: actor.id, eliminadoEn: null } }
                  : {}),
              },
          select: {
            rutaId: true,
            cobradorId: true,
            ruta: { select: { cobradorId: true, supervisorId: true } },
          },
        });
        if (!asignacion?.rutaId) {
          throw new BadRequestException(
            'El cliente no tiene una ruta asignada activa para registrar el pago',
          );
        }

        if (rolActor === RolUsuario.SUPERVISOR && actor?.id) {
          cobradorIdVal = actor.id;
        } else if (!this.isCollector(actor)) {
          // Mismo respaldo que arriba: si el cliente no tiene ruta, el
          // cobrador que indico quien registra el pago sigue valiendo.
          cobradorIdVal =
            asignacion.ruta?.cobradorId ||
            asignacion.cobradorId ||
            cobradorIdVal;
        }

        if (!cobradorIdVal) {
          throw new BadRequestException(
            'No se puede registrar el pago porque el cliente no esta asignado a ninguna ' +
              'ruta, asi que el sistema no sabe a que cobrador acreditarlo. Asigne el ' +
              'cliente a una ruta, o indique el cobrador al registrar el pago.',
          );
        }

        const cajaIngreso = await this.resolveCajaIngresoPago(tx, {
          actor,
          rutaId: asignacion.rutaId,
          metodoPago: paymentDto.metodoPago,
        });

        // 1. Crear el registro de pago
        const pago = await tx.pago.create({
          data: {
            numeroPago,
            idempotencyKey,
            clienteId: clienteId,
            prestamoId: prestamoIdVal,
            cobradorId: cobradorIdVal,
            rutaId: asignacion.rutaId,
            fechaPago: fechaPagoBogota,
            montoTotal,
            metodoPago: paymentDto.metodoPago || MetodoPago.EFECTIVO,
            tipoRegistro: paymentDto.tipoRegistro,
            versionAplicacion: prestamoActual.version + 1,
            numeroReferencia: paymentDto.numeroReferencia,
            notas: paymentDto.notas,
            fechaOperativaRuta: paymentDto.fechaOperativaRuta,
            origenGestion: resolverOrigenDeGestion(
              paymentDto.origenGestion,
              actor?.rol,
            ),
            detalles: {
              create: detallesPagoActuales,
            },
          },
          include: {
            detalles: true,
            cliente: {
              select: { id: true, nombres: true, apellidos: true, dni: true },
            },
            prestamo: {
              select: { id: true, numeroPrestamo: true },
            },
            ruta: {
              select: { id: true, nombre: true, codigo: true },
            },
            cobrador: {
              select: { id: true, nombres: true, apellidos: true },
            },
          },
        });

        /*
         * La cuota adicional nace con este pago: si el pago se reversa, la
         * cuota se elimina con él —la deuda nueva solo existía porque este
         * pago la autorizó—. El marcador es lo único que distingue esta cuota
         * de una del plan o de la ampliación automática (que sí representa
         * deuda ya existente y debe quedarse).
         */
        if (cuotaAdicional) {
          await tx.cuota.update({
            where: { id: cuotaAdicional.id },
            data: { creadoPorPagoId: pago.id },
          });
        }

        // 1.5. Limpiar estado de ausente si el cliente estaba marcado como ausente
        const fechaKey = this.parseFechaOperativaPagoKey(
          paymentDto.fechaOperativaRuta,
          fechaPagoBogota,
        );

        const estadoVisitaPostPago =
          paymentDto.tipoRegistro === 'PAGO' ? 'pagado' : 'gestionado';
        const notaGestionPostPago =
          paymentDto.tipoRegistro === 'PAGO'
            ? 'Gestión operativa completada por registro de pago.'
            : 'Gestión operativa completada por registro de abono.';

        await tx.registroVisita.upsert({
          where: {
            rutaId_clienteId_fechaVisita: {
              rutaId: asignacion.rutaId,
              clienteId,
              fechaVisita: fechaKey,
            },
          },
          create: {
            rutaId: asignacion.rutaId,
            clienteId,
            prestamoId: prestamoIdVal,
            cobradorId: cobradorIdVal,
            registradoPorId: actor?.id || null,
            fechaVisita: fechaKey,
            estadoVisita: estadoVisitaPostPago,
            notas: notaGestionPostPago,
          },
          update: {
            prestamoId: prestamoIdVal,
            estadoVisita: estadoVisitaPostPago,
            notas:
              paymentDto.tipoRegistro === 'PAGO'
                ? 'Ausencia anulada automáticamente por registro de pago.'
                : 'Ausencia anulada automáticamente por registro de abono.',
            registradoPorId: actor?.id || null,
          },
        });

        // 2. Actualizar cada cuota afectada
        for (const cuotaUpd of cuotasActualizarActuales) {
          await tx.cuota.update({
            where: { id: cuotaUpd.id },
            data: {
              montoPagado: cuotaUpd.montoPagado,
              estado: cuotaUpd.estado,
              // Solo el abono extraordinario los manda: al prepagar capital se
              // condona el interes no corrido y el nominal de la cuota baja.
              ...(cuotaUpd.monto !== undefined
                ? { monto: cuotaUpd.monto }
                : {}),
              ...(cuotaUpd.montoInteres !== undefined
                ? { montoInteres: cuotaUpd.montoInteres }
                : {}),
              fechaPago:
                cuotaUpd.estado === EstadoCuota.PAGADA
                  ? fechaPagoBogota
                  : undefined,
            },
          });
        }

        // 3. Actualizar saldos del préstamo
        const nuevoTotalPagado =
          Number(prestamoActual.totalPagado) + montoTotal;
        const nuevoCapitalPagado =
          Number(prestamoActual.capitalPagado) + capitalTotalActual;
        const nuevoInteresPagado =
          Number(prestamoActual.interesPagado) + interesTotalActual;
        // El saldo pendiente es la suma de lo que falta por cobrar, asi que si
        // el abono condono interes no corrido tambien hay que restarlo: ese
        // dinero ya no se le va a pedir al cliente.
        const nuevoSaldoPendiente =
          Number(prestamoActual.saldoPendiente) -
          montoTotal -
          interesCondonadoActual;

        const saldoPendienteFinal = Math.max(0, truncCop(nuevoSaldoPendiente));

        // Verificar si el préstamo queda pagado
        const prestamoQuedaPagado = saldoPendienteFinal <= 0;

        // Si el préstamo estaba EN_MORA y ya no quedan cuotas VENCIDAS, debe volver a ACTIVO inmediatamente.
        // Esto evita que un cliente que pagó cuota(s) atrasada(s) + la del día siga figurando en mora hasta el próximo job.
        let nuevoEstadoPrestamo: EstadoPrestamo = prestamoActual.estado;
        if (prestamoQuedaPagado) {
          nuevoEstadoPrestamo = EstadoPrestamo.PAGADO;
        } else if (prestamoActual.estado === EstadoPrestamo.EN_MORA) {
          const vencidasRestantes = await tx.cuota.count({
            where: {
              prestamoId: prestamoIdVal,
              estado: EstadoCuota.VENCIDA,
            },
          });
          if (vencidasRestantes === 0) {
            nuevoEstadoPrestamo = EstadoPrestamo.ACTIVO;
          }
        }

        await tx.prestamo.update({
          where: { id: prestamoIdVal },
          data: {
            totalPagado: nuevoTotalPagado,
            capitalPagado: nuevoCapitalPagado,
            interesPagado: nuevoInteresPagado,
            interesMoraPagado: { increment: moraTotalFinalActual },
            saldoPendiente: saldoPendienteFinal,
            // Acumula lo condonado sin tocar `interesTotal`, que son las
            // condiciones originales del contrato. El total efectivo es
            // `monto + interesTotal - interesCondonado`.
            ...(interesCondonadoActual > 0
              ? {
                  interesCondonado:
                    Number(prestamoActual.interesCondonado || 0) +
                    interesCondonadoActual,
                }
              : {}),
            estado: nuevoEstadoPrestamo,
            version: { increment: 1 },
            estadoSincronizacion: 'PENDIENTE',
          },
        });

        /*
         * Crédito cerrado: el saldo a favor que quedó en 2.4 se liquida
         * contra las cuotas del final que quedaron cortas —la última cuota
         * cobró de más y las del final solo debían el remanente—.
         */
        if (prestamoQuedaPagado) {
          await liquidarExcedenteSiCierra(
            tx,
            { ...prestamoActual, estado: nuevoEstadoPrestamo },
            actor?.id || cobradorIdVal,
            this.ledgerService,
            fechaPagoBogota,
          );
        }

        await this.moraService.recalcularNivelRiesgoCliente(clienteId, tx);

        const numeroTransaccionCaja = this.generarNumeroTransaccion('TRX-IN');

        await tx.transaccion.create({
          data: {
            numeroTransaccion: numeroTransaccionCaja,
            cajaId: cajaIngreso.id,
            tipo: TipoTransaccion.INGRESO,
            monto: montoTotal,
            descripcion: `Cobranza ${numeroPago}`,
            creadoPorId: actor?.id || cobradorIdVal,
            tipoReferencia: 'PAGO',
            referenciaId: numeroPago,
            // `fechaTransaccion` es la fecha efectiva del movimiento (la que
            // reportan los informes de caja), no la de registro: un cobro
            // digitado hoy con fecha de cobro de ayer —o sincronizado días
            // después— debe caer en el día en que el dinero se recibió.
            fechaTransaccion: fechaPagoBogota,
          },
        });

        // Asiento contable de Partida Doble
        // Débito en la cuenta de la caja que recibe; crédito a Cartera, interés y mora.
        // LedgerService actualiza saldoActual de la caja en la misma transacción (cajaDelta=+montoTotal)
        await this.ledgerService.registrarPago(
          {
            pagoId: pago.id,
            cajaReceptora: cajaIngreso,
            montoCapital: capitalTotalFinalActual,
            montoInteres: interesTotalFinalActual,
            montoMora: moraTotalFinalActual,
            montoExcedente: excedenteTotalFinalActual,
            metodoPago: pago.metodoPago,
            createdBy: actor?.id || cobradorIdVal,
          },
          tx,
        );

        return {
          pago,
          descomposicion: {
            montoTotal,
            capitalRecuperado: capitalTotalActual,
            interesRecuperado: interesTotalActual,
            saldoAnterior: saldoAntesDelPago,
            saldoNuevo: saldoPendienteFinal,
            cuotasAfectadas: cuotasActualizarActuales.length,
            prestamoQuedaPagado,
            excedenteTotal: excedenteTotalFinalActual,
            cuotaAmpliada: cuotaAmpliada ?? null,
            cuotaAdicional,
          },
        };
      })
      .catch((error) => this.rethrowKnownPaymentError(error));

    // Auditoría
    try {
      await this.auditService.create({
        usuarioId: actor?.id || cobradorIdVal,
        accion: 'REGISTRAR_PAGO',
        entidad: 'Pago',
        entidadId: resultado.pago.id,
        datosNuevos: {
          numeroPago,
          prestamoIdVal,
          montoTotal,
          capitalRecuperado: truncCop(
            Number(resultado.descomposicion.capitalRecuperado || 0),
          ),
          interesRecuperado: truncCop(
            Number(resultado.descomposicion.interesRecuperado || 0),
          ),
          moraRecuperada: truncCop(
            montoTotal -
              Number(resultado.descomposicion.capitalRecuperado || 0) -
              Number(resultado.descomposicion.interesRecuperado || 0) -
              resultado.descomposicion.excedenteTotal,
          ),
          saldoFavorCliente: resultado.descomposicion.excedenteTotal,
          ...(resultado.descomposicion.cuotaAmpliada
            ? { cuotaAmpliada: resultado.descomposicion.cuotaAmpliada }
            : {}),
          ...(resultado.descomposicion.cuotaAdicional
            ? { cuotaAdicional: resultado.descomposicion.cuotaAdicional }
            : {}),
        },
      });
    } catch (error) {
      this.logger.error(
        `Pago ${resultado.pago.id} registrado, pero falló auditoría: ${(error as Error)?.message || error}`,
      );
    }

    if (paymentDto.origenGestion === 'CIERRE_PENDIENTE') {
      try {
        const clienteNombre =
          `${resultado.pago.cliente?.nombres || ''} ${resultado.pago.cliente?.apellidos || ''}`.trim();
        const cobradorNombre =
          `${resultado.pago.cobrador?.nombres || ''} ${resultado.pago.cobrador?.apellidos || ''}`.trim();
        const rutaNombre = resultado.pago.ruta?.nombre || 'Ruta';
        const fechaRealPago = formatBogotaOffsetIso(fechaPagoBogota);
        const dedupeKey = [
          'PAGO_REGULARIZADO',
          resultado.pago.id,
          paymentDto.fechaOperativaRuta,
        ].join(':');
        const notaAdministrativa = String(paymentDto.notas || '').trim();
        const metadataRegularizacion = {
          tipoEvento: 'PAGO_REGULARIZADO',
          pagoId: resultado.pago.id,
          numeroPago: resultado.pago.numeroPago,
          rutaId: resultado.pago.rutaId || paymentDto.rutaId,
          rutaNombre,
          rutaCodigo: resultado.pago.ruta?.codigo || null,
          clienteId,
          clienteNombre,
          clienteDni: resultado.pago.cliente?.dni || null,
          prestamoId: prestamoIdVal,
          numeroPrestamo: resultado.pago.prestamo?.numeroPrestamo || null,
          cobradorId: resultado.pago.cobradorId,
          cobradorNombre,
          fechaOperativaRuta: paymentDto.fechaOperativaRuta,
          fechaRealPago,
          metodoPago: resultado.pago.metodoPago,
          montoTotal,
          capitalRecuperado: truncCop(
            Number(resultado.descomposicion.capitalRecuperado || 0),
          ),
          interesRecuperado: truncCop(
            Number(resultado.descomposicion.interesRecuperado || 0),
          ),
          saldoAnterior: resultado.descomposicion.saldoAnterior,
          saldoNuevo: resultado.descomposicion.saldoNuevo,
          cuotasAfectadas: resultado.descomposicion.cuotasAfectadas,
          prestamoQuedaPagado: resultado.descomposicion.prestamoQuedaPagado,
          ...(notaAdministrativa
            ? {
                notaAdministrativa,
                notas: notaAdministrativa,
              }
            : {}),
        };

        await this.notificacionesService.notifyRolesDeduped?.({
          roles: [
            RolUsuario.SUPER_ADMINISTRADOR,
            RolUsuario.ADMIN,
            RolUsuario.COORDINADOR,
            RolUsuario.SUPERVISOR,
          ],
          titulo: 'Pago regularizado registrado',
          mensaje: `${clienteNombre || 'Cliente'} · ${montoTotal.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}. Asociado a la jornada ${paymentDto.fechaOperativaRuta} de ${rutaNombre}.`,
          tipo: 'INFO',
          entidad: 'Pago',
          entidadId: resultado.pago.id,
          dedupeKey,
          metadata: metadataRegularizacion,
        });

        if (resultado.pago.cobradorId) {
          await this.notificacionesService.createDeduped?.({
            usuarioId: resultado.pago.cobradorId,
            titulo: 'Pago regularizado registrado',
            mensaje: `${clienteNombre || 'Cliente'} · ${montoTotal.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}. Asociado a la jornada ${paymentDto.fechaOperativaRuta} de ${rutaNombre}.`,
            tipo: 'INFO',
            entidad: 'Pago',
            entidadId: resultado.pago.id,
            dedupeKey: `${dedupeKey}:${resultado.pago.cobradorId}`,
            metadata: metadataRegularizacion,
          });
        }
      } catch (error) {
        this.logger.error(
          `Pago regularizado ${resultado.pago.id} registrado, pero falló notificación: ${(error as Error)?.message || error}`,
        );
      }
    }

    // Para EFECTIVO no se genera revisión.

    this.logger.log(
      `Pago ${numeroPago} registrado: capital=${truncCop(resultado.descomposicion.capitalRecuperado)}, interés=${truncCop(resultado.descomposicion.interesRecuperado)}, saldo=${truncCop(resultado.descomposicion.saldoNuevo)}`,
    );

    try {
      this.notificacionesGateway.broadcastPagosActualizados({
        accion: 'CREAR',
        pagoId: resultado.pago.id,
        prestamoId: prestamo.id,
        clienteId: prestamo.clienteId,
        rutaId: resultado.pago.rutaId,
        origenGestion: resultado.pago.origenGestion,
        fechaOperativaRuta: resultado.pago.fechaOperativaRuta,
      });
      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'PAGO',
        prestamoId: prestamoIdVal,
      });
      this.notificacionesGateway.broadcastRutasActualizadas({
        accion: 'PAGO',
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({});
    } catch (error) {
      this.logger.error(
        `Pago ${resultado.pago.id} registrado, pero falló broadcast: ${(error as Error)?.message || error}`,
      );
    }

    return resultado;
  }

  async findAll(
    filters?: {
      prestamoId?: string;
      clienteId?: string;
      rutaId?: string;
      cobradorId?: string;
      fechaOperativa?: string;
      /**
       * Rango de días Bogotá (YYYY-MM-DD) para el historial: el pago normal
       * cuenta por `fechaPago` y el de cierre pendiente por su
       * `fechaOperativaRuta`, la misma regla que `fechaOperativa` de un día.
       */
      fechaInicio?: string;
      fechaFin?: string;
      metodoPago?: string;
      soloRevertidos?: boolean;
      search?: string;
      page?: number;
      limit?: number;
    },
    actor?: PaymentActor,
  ) {
    const {
      prestamoId,
      clienteId,
      rutaId,
      cobradorId,
      fechaOperativa,
      fechaInicio,
      fechaFin,
      metodoPago,
      search,
      page = 1,
      limit: limitRaw = 20,
    } = filters || {};
    const limit = Math.min(Math.max(1, Number(limitRaw) || 20), 200);
    const skip = (page - 1) * limit;

    const soloRevertidos = filters?.soloRevertidos === true;
    if (
      soloRevertidos &&
      actor?.rol !== RolUsuario.ADMIN &&
      actor?.rol !== RolUsuario.SUPER_ADMINISTRADOR
    ) {
      throw new ForbiddenException(
        'Solo Admin y Super Administrador pueden consultar el historial de reversiones.',
      );
    }
    const where: Prisma.PagoWhereInput = {
      reversion: soloRevertidos ? { isNot: null } : null,
    };
    if (prestamoId) where.prestamoId = prestamoId;
    if (clienteId) where.clienteId = clienteId;
    if (rutaId) where.rutaId = rutaId;

    /**
     * Los pagos de un cobrador.
     *
     * El historial de una ruta se queda solo con los pagos de su cobrador
     * (`useRutaHistorial` filtra `p.cobradorId === cobradorIdActual` en sus dos
     * usos), así que pedirlos acotados da el mismo resultado sin bajarse los de
     * todos los demás. Más abajo, si el actor ES cobrador, su propio filtro
     * sigue mandando: nadie puede usar este parámetro para ver pagos ajenos.
     */
    if (cobradorId) where.cobradorId = cobradorId;

    /**
     * Los pagos de UN día operativo (hora de Bogotá).
     *
     * Sin esto, las pantallas que necesitan el día pedían
     * `obtenerPagos({ limit: 5000 })` y filtraban en el navegador: con 64.091
     * pagos en la base de pruebas eso son 25 peticiones y megas de datos para
     * quedarse con los de una jornada.
     *
     * Y NO sirve acotar esas pantallas por `rutaId`: esa columna se añadió en
     * la migración `20260526190000_add_ruta_id_to_pago` SIN relleno, así que
     * todo pago anterior la tiene en NULL para siempre —medido: 64.000 de
     * 64.091—. El frontend lo sabe y tiene un camino de respaldo por crédito
     * justo para esos pagos (`filterPagosDelDiaByRuta`); filtrar por `rutaId`
     * los escondería antes de que ese respaldo pudiera verlos, y el recaudo de
     * los días viejos saldría por debajo.
     *
     * La forma del filtro es la misma que usa `getDailyVisits` para su
     * `pagosDeHoy`, para que "un día" signifique lo mismo en los dos lados:
     * el pago normal cuenta por `fechaPago` y el de cierre pendiente por su
     * `fechaOperativaRuta`.
     *
     * La rama `origenGestion: null` no es de adorno: en Prisma
     * `{ not: 'CIERRE_PENDIENTE' }` se traduce a `<> 'CIERRE_PENDIENTE'`, que
     * en SQL es NULL —no verdadero— para las filas donde la columna es NULL, y
     * sin ella se perderían todos los pagos sin `origenGestion`.
     */
    if (fechaOperativa) {
      const { startDate, endDate } =
        getBogotaStartEndOfDayFromKey(fechaOperativa);
      where.AND = [
        {
          OR: [
            {
              fechaPago: { gte: startDate, lte: endDate },
              OR: [
                { origenGestion: null },
                { origenGestion: { not: 'CIERRE_PENDIENTE' } },
              ],
            },
            {
              fechaOperativaRuta: fechaOperativa,
              origenGestion: 'CIERRE_PENDIENTE',
            },
          ],
        },
      ];
    } else if (fechaInicio || fechaFin) {
      const previas: Prisma.PagoWhereInput[] = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [...previas, this.rangoFechasPago(fechaInicio, fechaFin)];
    }

    const metodoPagoValido = metodoPago
      ? unoDeLosPermitidos(metodoPago, Object.values(MetodoPago))
      : undefined;
    if (metodoPagoValido) where.metodoPago = metodoPagoValido;

    // Búsqueda por palabras: cada una debe aparecer en al menos un campo
    // (recibo, referencia, notas, crédito, cliente, cobrador o ruta). Se
    // aplica en el `where`, antes de paginar — no sobre la página visible.
    const condicionesBusqueda = this.condicionesDeBusquedaPago(search);
    if (condicionesBusqueda.length > 0) {
      const previas: Prisma.PagoWhereInput[] = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [...previas, ...condicionesBusqueda];
    }

    if (this.isCollector(actor) && actor?.id) {
      where.cobradorId = actor.id;
    } else if (
      String(actor?.rol || '').toUpperCase() === RolUsuario.SUPERVISOR &&
      actor?.id
    ) {
      // El supervisor ve los pagos de las rutas que supervisa y los que él
      // mismo registró en su caja (Pago.cobradorId = su id). La segunda rama
      // hace falta porque hay pagos históricos con rutaId NULL —sin ella sus
      // propios cobros desaparecían de su historial—.
      where.OR = [
        { ruta: { supervisorId: actor.id } },
        { cobradorId: actor.id },
      ];
    }

    const [pagos, total, porMetodo] = await Promise.all([
      this.prisma.pago.findMany({
        where,
        include: {
          ...(soloRevertidos
            ? {
                reversion: {
                  select: {
                    revertidoEn: true,
                    motivo: true,
                    monto: true,
                    creadoPorId: true,
                  },
                },
              }
            : {}),
          detalles: {
            include: {
              cuota: {
                select: {
                  id: true,
                  numeroCuota: true,
                  monto: true,
                  montoPagado: true,
                  estado: true,
                },
              },
            },
          },
          cliente: {
            select: {
              id: true,
              nombres: true,
              apellidos: true,
              dni: true,
              direccion: true,
              telefono: true,
              nivelRiesgo: true,
            },
          },
          prestamo: {
            select: {
              id: true,
              numeroPrestamo: true,
              monto: true,
              tasaInteres: true,
              saldoPendiente: true,
              cantidadCuotas: true,
              frecuenciaPago: true,
              tipoPrestamo: true,
            },
          },
          cobrador: {
            select: { id: true, nombres: true, apellidos: true },
          },
          ruta: {
            select: { id: true, nombre: true, codigo: true },
          },
        },
        skip,
        take: limit,
        orderBy: soloRevertidos
          ? [
              { reversion: { revertidoEn: 'desc' } },
              { fechaPago: 'desc' },
              { id: 'desc' },
            ]
          : [{ fechaPago: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.pago.count({ where }),
      // Los totales del conjunto filtrado completo (no de la página) para
      // los KPIs del historial. En la pestaña de revertidos nadie los usa.
      soloRevertidos
        ? Promise.resolve(null)
        : this.prisma.pago.groupBy({
            by: ['metodoPago'],
            where,
            _sum: { montoTotal: true },
          }),
    ]);

    /**
     * Quien REGISTRO el pago, que no siempre es el cobrador del pago.
     *
     * `Pago.cobradorId` es el cobrador de la ruta a proposito —el recaudo y
     * la meta lo cuentan a el—, asi que un pago recibido en oficina queda
     * atribuido al cobrador aunque lo haya digitado el coordinador. El actor
     * real ya quedaba en `Transaccion.creadoPorId` (se escribe en la misma
     * transaccion que aplica el pago), y cada pago tiene exactamente una
     * transaccion `tipoReferencia='PAGO'` con `referenciaId=numeroPago`.
     * Se resuelve aqui, en una sola consulta para toda la pagina, para que
     * el historial y el detalle puedan decir quien lo registro de verdad.
     */
    const registradosPor = await this.registradosPorDePagos(pagos);
    let pagosConRegistradoPor = pagos.map((pago) => ({
      ...pago,
      registradoPor: registradosPor.get(pago.numeroPago) ?? null,
    }));

    // Quien revirtio cada pago (`ReversionPago.creadoPorId` es un id suelto,
    // sin relacion en el esquema): se resuelven los nombres en una consulta.
    if (soloRevertidos) {
      const idsRevertidores = [
        ...new Set(
          pagosConRegistradoPor
            .map((p) => p.reversion?.creadoPorId)
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      const revertidores = await this.usuariosBasicosPorIds(idsRevertidores);
      pagosConRegistradoPor = pagosConRegistradoPor.map((pago) => ({
        ...pago,
        revertidoPor: pago.reversion?.creadoPorId
          ? (revertidores.get(pago.reversion.creadoPorId) ?? null)
          : null,
      }));
    }

    /**
     * Totales del conjunto FILTRADO completo, no de la página visible: los
     * KPIs del historial (total, efectivo, transferencia, promedio) se
     * calculan sobre todos los pagos que cumplen los filtros.
     */
    let totales: {
      cantidad: number;
      montoTotal: number;
      montoEfectivo: number;
      montoTransferencia: number;
      promedio: number;
    } | null = null;
    if (porMetodo) {
      let montoTotal = 0;
      let montoTransferencia = 0;
      for (const grupo of porMetodo) {
        const suma = Number(grupo._sum.montoTotal ?? 0);
        montoTotal += suma;
        if (grupo.metodoPago === MetodoPago.TRANSFERENCIA) {
          montoTransferencia += suma;
        }
      }
      totales = {
        cantidad: total,
        montoTotal,
        montoEfectivo: montoTotal - montoTransferencia,
        montoTransferencia,
        promedio: total > 0 ? montoTotal / total : 0,
      };
    }

    return {
      pagos: pagosConRegistradoPor,
      paginacion: {
        total,
        pagina: page,
        limite: limit,
        totalPaginas: Math.ceil(total / limit),
      },
      totales,
    };
  }

  /**
   * Las condiciones OR de la búsqueda por palabras de pagos: cada token
   * debe aparecer en `busquedaNorm` del pago o de alguna de sus relaciones
   * (cliente, cobrador, crédito, producto, artículo histórico, ruta).
   * Compartidas por el listado y la exportación para que ambas encuentren
   * exactamente lo mismo.
   */
  private condicionesDeBusquedaPago(
    search?: string,
  ): Prisma.PagoWhereInput[] {
    return tokensNormalizadosDeBusqueda(String(search || '')).map((token) => ({
      OR: [
        { busquedaNorm: { contains: token } },
        { cliente: { busquedaNorm: { contains: token } } },
        { cobrador: { busquedaNorm: { contains: token } } },
        { prestamo: { busquedaNorm: { contains: token } } },
        { prestamo: { producto: { busquedaNorm: { contains: token } } } },
        {
          prestamo: {
            articuloHistorico: { busquedaNorm: { contains: token } },
          },
        },
        { ruta: { busquedaNorm: { contains: token } } },
        // La pantalla rotula los pagos de cierre como "regularizado":
        // el valor guardado es CIERRE_PENDIENTE, así que ese token
        // tiene que encontrarlo por su nombre en pantalla.
        ...(token === 'regularizado'
          ? [{ origenGestion: 'CIERRE_PENDIENTE' }]
          : []),
      ],
    }));
  }

  /**
   * Rango de días Bogotá para el historial de pagos. El pago normal cuenta
   * por `fechaPago` y el de cierre pendiente por su `fechaOperativaRuta`
   * (clave YYYY-MM-DD, comparable como texto), la misma regla que el
   * filtro `fechaOperativa` de un solo día.
   */
  private rangoFechasPago(
    fechaInicio?: string,
    fechaFin?: string,
  ): Prisma.PagoWhereInput {
    const claveDia = (valor?: string) =>
      valor && /^\d{4}-\d{2}-\d{2}$/.test(valor)
        ? valor
        : valor
          ? getBogotaDayKey(new Date(valor))
          : undefined;
    const inicioKey = claveDia(fechaInicio);
    const finKey = claveDia(fechaFin);

    const fechaPago: Prisma.DateTimeFilter = {};
    if (inicioKey) {
      fechaPago.gte = getBogotaStartEndOfDayFromKey(inicioKey).startDate;
    }
    if (finKey) {
      fechaPago.lte = getBogotaStartEndOfDayFromKey(finKey).endDate;
    }

    const fechaOperativaRuta: Prisma.StringFilter = {};
    if (inicioKey) fechaOperativaRuta.gte = inicioKey;
    if (finKey) fechaOperativaRuta.lte = finKey;

    return {
      OR: [
        {
          fechaPago,
          OR: [
            { origenGestion: null },
            { origenGestion: { not: 'CIERRE_PENDIENTE' } },
          ],
        },
        { fechaOperativaRuta, origenGestion: 'CIERRE_PENDIENTE' },
      ],
    };
  }

  async findOne(id: string, actor?: PaymentActor) {
    const where: Prisma.PagoWhereInput = { id };
    /*
     * El alcance por rol no puede ser solo `cobradorId`/`ruta.supervisorId`
     * del pago: un cliente que cambió de cobrador o de ruta dejaba todos sus
     * pagos viejos invisibles para el cobrador nuevo (y el modal de detalle
     * caía a "Datos parciales" con 404). Se acepta el pago si el cobrador lo
     * registró, si es de una ruta suya, o si el CLIENTE tiene hoy una
     * asignación activa con él — el mismo criterio con el que
     * `clients.service` decide qué clientes ve cada cobrador.
     */
    if (this.isCollector(actor) && actor?.id) {
      where.OR = [
        { cobradorId: actor.id },
        { ruta: { cobradorId: actor.id } },
        {
          cliente: {
            asignacionesRuta: {
              some: {
                activa: true,
                OR: [
                  { cobradorId: actor.id },
                  { ruta: { cobradorId: actor.id } },
                ],
              },
            },
          },
        },
      ];
    }
    if (actor?.rol === RolUsuario.SUPERVISOR && actor.id) {
      where.OR = [
        { ruta: { supervisorId: actor.id } },
        // Sus propios cobros (cobradorId = él) aunque el pago haya quedado
        // sin rutaId o el cliente ya no tenga asignación activa.
        { cobradorId: actor.id },
        {
          cliente: {
            asignacionesRuta: {
              some: {
                activa: true,
                ruta: { supervisorId: actor.id },
              },
            },
          },
        },
      ];
    }

    const pago = await this.prisma.pago.findFirst({
      where,
      include: {
        reversion: {
          select: {
            revertidoEn: true,
            monto: true,
            motivo:
              actor?.rol === RolUsuario.ADMIN ||
              actor?.rol === RolUsuario.SUPER_ADMINISTRADOR,
            creadoPorId: true,
          },
        },
        detalles: {
          include: {
            cuota: true,
          },
        },
        cliente: {
          select: { id: true, nombres: true, apellidos: true, dni: true },
        },
        prestamo: {
          select: {
            id: true,
            numeroPrestamo: true,
            tipoPrestamo: true,
            productoId: true,
            monto: true,
            tasaInteres: true,
            saldoPendiente: true,
            interesTotal: true,
            totalPagado: true,
            capitalPagado: true,
            interesPagado: true,
          },
        },
        cobrador: {
          select: { id: true, nombres: true, apellidos: true },
        },
        // Incluir archivos multimedia (comprobantes de transferencia, etc.)
        archivos: {
          where: { estado: 'ACTIVO', eliminadoEn: null },
          select: {
            id: true,
            tipoContenido: true,
            tipoArchivo: true,
            nombreOriginal: true,
            url: true,
            ruta: true,
            formato: true,
            tamanoBytes: true,
            creadoEn: true,
          },
          orderBy: { creadoEn: 'asc' },
        },
        recibo: true,
      },
    });

    if (!pago) {
      throw new NotFoundException('Pago no encontrado');
    }

    const registradosPor = await this.registradosPorDePagos([pago]);
    const revertidoPor = pago.reversion?.creadoPorId
      ? ((await this.usuariosBasicosPorIds([pago.reversion.creadoPorId])).get(
          pago.reversion.creadoPorId,
        ) ?? null)
      : null;
    return {
      ...pago,
      registradoPor: registradosPor.get(pago.numeroPago) ?? null,
      revertidoPor,
    };
  }

  /** Id -> {id,nombres,apellidos} para los usuarios indicados. */
  private async usuariosBasicosPorIds(
    ids: string[],
  ): Promise<Map<string, { id: string; nombres: string; apellidos: string }>> {
    const mapa = new Map<
      string,
      { id: string; nombres: string; apellidos: string }
    >();
    if (!ids.length) return mapa;
    const usuarios = await this.prisma.usuario.findMany({
      where: { id: { in: ids } },
      select: { id: true, nombres: true, apellidos: true },
    });
    for (const u of usuarios) mapa.set(u.id, u);
    return mapa;
  }

  /**
   * Actor real que registro cada pago (`Transaccion.creadoPor`), por numero
   * de pago. `Pago.cobradorId` siempre es el cobrador de la ruta; quien
   * digita el pago —cobrador en ruta u oficina en mostrador— queda en la
   * transaccion contable que aplica el pago. Una sola consulta para toda
   * la pagina del listado.
   */
  private async registradosPorDePagos(
    pagos: { numeroPago: string }[],
  ): Promise<
    Map<string, { id: string; nombres: string; apellidos: string; rol: string }>
  > {
    const mapa = new Map<
      string,
      { id: string; nombres: string; apellidos: string; rol: string }
    >();
    const numeros = pagos.map((p) => p.numeroPago).filter(Boolean);
    if (!numeros.length) return mapa;

    const transacciones = await this.prisma.transaccion.findMany({
      where: {
        tipoReferencia: 'PAGO',
        referenciaId: { in: numeros },
      },
      select: {
        referenciaId: true,
        creadoPor: {
          select: { id: true, nombres: true, apellidos: true, rol: true },
        },
      },
    });

    for (const tx of transacciones) {
      if (tx.referenciaId && tx.creadoPor && !mapa.has(tx.referenciaId)) {
        mapa.set(tx.referenciaId, tx.creadoPor);
      }
    }
    return mapa;
  }

  async reconcilePayment(pagoId: string): Promise<{
    pagoId: string;
    numeroPago: string;
    cuotasActualizadas: {
      cuotaId: string;
      numeroCuota: number;
      estadoAntes: string;
    }[];
    cuotasOmitidas: { cuotaId: string; numeroCuota: number; razon: string }[];
    prestamoEstadoAntes: string;
    prestamoEstadoDespues: string;
  }> {
    const pago = await this.prisma.pago.findUnique({
      where: { id: pagoId, reversion: null },
      include: {
        detalles: true,
      },
    });

    if (!pago) {
      throw new NotFoundException(`Pago ${pagoId} no encontrado`);
    }

    if (!pago.detalles?.length) {
      throw new BadRequestException(
        `El pago ${pago.numeroPago} no tiene detalles de cuotas asociados`,
      );
    }

    const prestamo = await this.prisma.prestamo.findUnique({
      where: { id: pago.prestamoId },
      select: { id: true, estado: true, clienteId: true },
    });

    if (!prestamo) {
      throw new NotFoundException(
        `Préstamo asociado al pago ${pago.numeroPago} no encontrado`,
      );
    }

    const cuotasActualizadas: {
      cuotaId: string;
      numeroCuota: number;
      estadoAntes: string;
    }[] = [];
    const cuotasOmitidas: {
      cuotaId: string;
      numeroCuota: number;
      razon: string;
    }[] = [];
    const prestamoEstadoAntes = String(prestamo.estado);
    let prestamoEstadoDespues = prestamoEstadoAntes;

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Pago" WHERE id = ${pagoId} FOR UPDATE`;
      if (
        await tx.reversionPago.findUnique({
          where: { pagoId },
          select: { pagoId: true },
        })
      ) {
        throw new ConflictException(
          'Un pago revertido no puede volver a aplicarse.',
        );
      }
      for (const detalle of pago.detalles) {
        const cuota = await tx.cuota.findUnique({
          where: { id: detalle.cuotaId },
          select: {
            id: true,
            numeroCuota: true,
            monto: true,
            montoPagado: true,
            estado: true,
          },
        });

        if (!cuota) {
          cuotasOmitidas.push({
            cuotaId: detalle.cuotaId,
            numeroCuota: 0,
            razon: 'Cuota no encontrada en BD',
          });
          continue;
        }

        if (cuota.estado === EstadoCuota.PAGADA) {
          cuotasOmitidas.push({
            cuotaId: cuota.id,
            numeroCuota: Number(cuota.numeroCuota || 0),
            razon: 'Ya estaba PAGADA',
          });
          continue;
        }

        const montoCuota = Number(cuota.monto || 0);
        const montoPagadoActual = Number(cuota.montoPagado || 0);
        const montoDetalle = Number(detalle.monto || 0);
        const nuevoMontoPagado = montoPagadoActual + montoDetalle;
        const cuotaCompleta =
          truncCop(nuevoMontoPagado) >= truncCop(montoCuota);

        if (!cuotaCompleta) {
          cuotasOmitidas.push({
            cuotaId: cuota.id,
            numeroCuota: Number(cuota.numeroCuota || 0),
            razon: `Pago insuficiente: ${truncCop(nuevoMontoPagado)} de ${truncCop(montoCuota)}`,
          });
          continue;
        }

        await tx.cuota.update({
          where: { id: cuota.id },
          data: {
            estado: EstadoCuota.PAGADA,
            montoPagado: montoCuota,
            fechaPago: pago.fechaPago,
          },
        });

        cuotasActualizadas.push({
          cuotaId: cuota.id,
          numeroCuota: Number(cuota.numeroCuota || 0),
          estadoAntes: String(cuota.estado),
        });
      }

      if (
        cuotasActualizadas.length > 0 &&
        prestamo.estado === EstadoPrestamo.EN_MORA
      ) {
        const vencidasRestantes = await tx.cuota.count({
          where: {
            prestamoId: prestamo.id,
            estado: EstadoCuota.VENCIDA,
          },
        });

        if (vencidasRestantes === 0) {
          await tx.prestamo.update({
            where: { id: prestamo.id },
            data: { estado: EstadoPrestamo.ACTIVO },
          });
          prestamoEstadoDespues = EstadoPrestamo.ACTIVO;
        }
      }

      // La reconciliación puede cerrar cuotas vencidas y sacar el crédito de
      // EN_MORA: el riesgo del cliente se recalcula en la misma transacción,
      // no en la corrida de las 6 a. m. — la misma regla que el pago.
      if (cuotasActualizadas.length > 0 && prestamo.clienteId) {
        await recalcularResumenMoraCliente(tx, prestamo.clienteId);
      }
    });

    this.logger.log(
      `Reconciliación ${pago.numeroPago}: ${cuotasActualizadas.length} cuotas cerradas, ` +
        `${cuotasOmitidas.length} omitidas. Préstamo: ${prestamoEstadoAntes} → ${prestamoEstadoDespues}`,
    );

    return {
      pagoId: pago.id,
      numeroPago: pago.numeroPago,
      cuotasActualizadas,
      cuotasOmitidas,
      prestamoEstadoAntes,
      prestamoEstadoDespues,
    };
  }

  async exportPayments(
    filters: {
      startDate?: string;
      endDate?: string;
      rutaId?: string;
      prestamoId?: string;
      search?: string;
      metodoPago?: string;
    },
    format: 'excel' | 'pdf',
    actor?: PaymentActor,
  ): Promise<{ data: Buffer; contentType: string; filename: string }> {
    // 1. Solo consulta de BD
    const where: Prisma.PagoWhereInput = { reversion: null };
    if (filters.prestamoId) {
      where.prestamoId = filters.prestamoId;
    }
    if (filters.rutaId) {
      where.rutaId = filters.rutaId;
    }
    /**
     * Los filtros de la pantalla viajan al export: mismo rango de fechas
     * (con la regla del cierre pendiente), misma búsqueda por palabras y
     * mismo método de pago que el listado — lo que se ve es lo que se
     * exporta.
     */
    if (filters.startDate || filters.endDate) {
      where.AND = [this.rangoFechasPago(filters.startDate, filters.endDate)];
    }
    const metodoPagoValido = filters.metodoPago
      ? unoDeLosPermitidos(filters.metodoPago, Object.values(MetodoPago))
      : undefined;
    if (metodoPagoValido) where.metodoPago = metodoPagoValido;
    const condicionesBusqueda = this.condicionesDeBusquedaPago(filters.search);
    if (condicionesBusqueda.length > 0) {
      const previas: Prisma.PagoWhereInput[] = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [...previas, ...condicionesBusqueda];
    }

    // Mismo alcance que findAll: el export no puede ser la puerta trasera
    // para bajarse los pagos de toda la empresa. El cobrador no esta en los
    // roles de este endpoint; el supervisor si, acotado a sus rutas y a lo
    // que el registro.
    if (this.isCollector(actor) && actor?.id) {
      where.cobradorId = actor.id;
    } else if (
      String(actor?.rol || '').toUpperCase() === RolUsuario.SUPERVISOR &&
      actor?.id
    ) {
      const previas: Prisma.PagoWhereInput[] = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [
        ...previas,
        {
          OR: [
            { ruta: { supervisorId: actor.id } },
            { cobradorId: actor.id },
          ],
        },
      ];
    }

    /**
     * Lotes de 2.000 hasta agotar el conjunto filtrado: antes `take: 10000`
     * cortaba en silencio cualquier exportación más grande.
     */
    const pagos: PagoConRelacionesExport[] = [];
    const TAMANO_LOTE = 2000;
    for (let salto = 0; ; salto += TAMANO_LOTE) {
      const lote = await this.prisma.pago.findMany({
        where,
        include: {
          cliente: { select: { nombres: true, apellidos: true, dni: true } },
          prestamo: { select: { numeroPrestamo: true } },
          cobrador: { select: { nombres: true, apellidos: true, rol: true } },
          /**
           * El desglose del pago vive aqui, no en `Pago`.
           *
           * Las columnas de capital, interes y mora de este export se leian como
           * `p.capitalPagado`, `p.interesPagado` y `p.moraPagada`, y ninguna de las tres
           * es columna de `model Pago`: las dos primeras son de `model Prestamo` y la
           * tercera no existe en ningun sitio. O sea que el archivo exportado las traia
           * SIEMPRE en 0. Lo real es la suma de los detalles, una fila por cuota cubierta.
           */
          detalles: {
            select: {
              montoCapital: true,
              montoInteres: true,
              montoInteresMora: true,
            },
          },
        },
        orderBy: [{ fechaPago: 'desc' }, { id: 'desc' }],
        skip: salto,
        take: TAMANO_LOTE,
      });
      pagos.push(...lote);
      if (lote.length < TAMANO_LOTE) break;
    }

    // Obtener transacciones asociadas a los pagos para determinar origenCaja
    const numerosPago = pagos.map((p) => p.numeroPago).filter(Boolean);
    const transaccionesPago =
      numerosPago.length > 0
        ? await this.prisma.transaccion.findMany({
            where: {
              tipoReferencia: 'PAGO',
              referenciaId: { in: numerosPago },
            },
            include: {
              caja: {
                select: {
                  codigo: true,
                  tipo: true,
                  rutaId: true,
                },
              },
            },
          })
        : [];

    const transaccionPorNumeroPago = new Map(
      transaccionesPago.map((t) => [t.referenciaId, t]),
    );

    const fecha = (() => {
      if (
        filters.startDate &&
        filters.endDate &&
        filters.startDate !== filters.endDate
      ) {
        return `${filters.startDate} a ${filters.endDate}`;
      }

      return (
        filters.startDate || filters.endDate || getBogotaDayKey(new Date())
      );
    })();

    // Obtener registros de visita para mostrar estado de ausencia
    const clienteIds = Array.from(
      new Set(pagos.map((p) => p.clienteId).filter(Boolean)),
    );

    const fechasPago = Array.from(
      new Set(pagos.map((p) => getBogotaDayKey(p.fechaPago)).filter(Boolean)),
    );

    const registrosVisitas =
      clienteIds.length > 0 && fechasPago.length > 0
        ? await this.prisma.registroVisita.findMany({
            where: {
              clienteId: { in: clienteIds },
              fechaVisita: { in: fechasPago },
              ...(filters.rutaId ? { rutaId: filters.rutaId } : {}),
            },
            select: {
              clienteId: true,
              fechaVisita: true,
              estadoVisita: true,
              notas: true,
            },
          })
        : [];

    type VisitaPago = {
      clienteId: string;
      fechaVisita: string;
      estadoVisita: string;
      notas: string | null;
    };

    const visitasMap = new Map<string, VisitaPago>(
      registrosVisitas.map((r: VisitaPago) => [
        `${r.clienteId}|${r.fechaVisita}`,
        r,
      ]),
    );

    // 2. Mapeo al tipo del template
    /** Suma un campo del desglose de un pago. */
    const sumaDetalles = (
      detalles: PagoConRelacionesExport['detalles'],
      campo: 'montoCapital' | 'montoInteres' | 'montoInteresMora',
    ): number =>
      (detalles || []).reduce((total, d) => total + Number(d[campo] || 0), 0);

    const filas: PagoRow[] = pagos.map((p: PagoConRelacionesExport) => {
      const fechaPagoKey = getBogotaDayKey(p.fechaPago);
      const gestion = visitasMap.get(`${p.clienteId}|${fechaPagoKey}`);

      // Determinar origenCaja desde la transacción asociada al pago
      const transaccion = transaccionPorNumeroPago.get(p.numeroPago);
      const caja = transaccion?.caja;

      let origenCaja = 'Ruta';
      if (caja) {
        if (caja.codigo === 'CAJA-OFICINA') {
          origenCaja = 'Oficina';
        } else if (caja.tipo === 'RUTA' && !caja.rutaId) {
          origenCaja = 'Supervisor';
        } else if (caja.tipo === 'RUTA' && caja.rutaId) {
          origenCaja = 'Ruta';
        } else if (
          caja.tipo === 'PRINCIPAL' &&
          caja.codigo !== 'CAJA-OFICINA'
        ) {
          origenCaja = 'Principal';
        }
      } else if (!p.cobrador) {
        origenCaja = 'Admin';
      }

      return {
        fecha: p.fechaPago,
        numeroPago: p.numeroPago || '',
        cliente: p.cliente ? `${p.cliente.nombres} ${p.cliente.apellidos}` : '',
        documento: p.cliente?.dni || '',
        numeroPrestamo: p.prestamo?.numeroPrestamo || '',
        montoTotal: Number(p.montoTotal),
        metodoPago: p.metodoPago || '',
        cobrador: p.cobrador
          ? `${p.cobrador.nombres} ${p.cobrador.apellidos}`
          : 'Admin',
        /**
         * Ya se puede saber: `tipoRegistro` es columna de `Pago` desde la migracion
         * `20260927120000_tipo_registro_pago`. Antes esta celda salia SIEMPRE en false.
         *
         * Los pagos anteriores a esa columna tienen `null` —no se sabe cual fueron— y
         * caen en `false`, que es lo que el export ya mostraba para todos.
         */
        esAbono: p.tipoRegistro === TipoRegistroPago.ABONO,
        capitalPagado: sumaDetalles(p.detalles, 'montoCapital'),
        interesPagado: sumaDetalles(p.detalles, 'montoInteres'),
        moraPagada: sumaDetalles(p.detalles, 'montoInteresMora'),
        comentario: p.notas || '',
        origenCaja,
        estadoVisita: gestion?.estadoVisita || null,
        notasVisita: gestion?.notas || null,
      };
    });

    const totales: PagosTotales = {
      totalRecaudado: filas.reduce((s, p) => s + p.montoTotal, 0),
      totalPagos: filas.length,
      totalCapital: filas.reduce((s, p) => s + (p.capitalPagado || 0), 0),
      totalIntereses: filas.reduce((s, p) => s + (p.interesPagado || 0), 0),
      totalMora: filas.reduce((s, p) => s + (p.moraPagada || 0), 0),
      cantidadAbonos: filas.filter((p) => p.esAbono).length,
      cantidadCuotasCompletas: filas.filter((p) => !p.esAbono).length,
    };

    // 3. Delegamos al template
    if (format === 'excel') return generarExcelPagos(filas, totales, fecha);
    if (format === 'pdf') return generarPDFPagos(filas, totales, fecha);

    throw new BadRequestException(`Formato no soportado: ${format}`);
  }

  async findRepairCandidates(filters: {
    amount?: number;
    from?: string;
    to?: string;
    cliente?: string;
  }) {
    const where: Prisma.PagoWhereInput = { reversion: null };

    if (
      Number.isFinite(Number(filters.amount || 0)) &&
      Number(filters.amount || 0) > 0
    ) {
      where.montoTotal = Number(filters.amount);
    }

    if (filters.from || filters.to) {
      where.fechaPago = {};
      if (filters.from) {
        where.fechaPago.gte = new Date(`${filters.from}T00:00:00-05:00`);
      }
      if (filters.to) {
        where.fechaPago.lte = new Date(`${filters.to}T23:59:59-05:00`);
      }
    }

    if (filters.cliente?.trim()) {
      // Cada palabra del nombre debe aparecer en nombres o apellidos: el
      // texto entero no es subcadena de ninguno cuando se busca "Nombre
      // Apellido" completo.
      where.cliente = {
        AND: tokensNormalizadosDeBusqueda(filters.cliente).map((token) => ({
          busquedaNorm: { contains: token },
        })),
      };
    }

    const pagos = await this.prisma.pago.findMany({
      where,
      include: {
        cliente: { select: { id: true, nombres: true, apellidos: true } },
        prestamo: {
          select: { id: true, numeroPrestamo: true, saldoPendiente: true },
        },
        detalles: {
          include: {
            cuota: {
              select: {
                id: true,
                numeroCuota: true,
                monto: true,
                montoPagado: true,
                estado: true,
              },
            },
          },
        },
      },
      orderBy: { fechaPago: 'desc' },
      take: 25,
    });

    return {
      candidatos: pagos.map((p) => ({
        id: p.id,
        numeroPago: p.numeroPago,
        fechaPago: p.fechaPago,
        montoTotal: Number(p.montoTotal || 0),
        cliente: p.cliente
          ? `${p.cliente.nombres || ''} ${p.cliente.apellidos || ''}`.trim()
          : p.clienteId,
        prestamoId: p.prestamoId,
        numeroPrestamo: p.prestamo?.numeroPrestamo,
        saldoPrestamo: Number(p.prestamo?.saldoPendiente || 0),
        cuotas: (p.detalles || []).map((d) => ({
          cuotaId: d.cuotaId,
          numeroCuota: d.cuota?.numeroCuota,
          montoAplicado: Number(d.monto || 0),
          cuotaMonto: Number(d.cuota?.monto || 0),
          cuotaPagadoActual: Number(d.cuota?.montoPagado || 0),
          cuotaEstadoActual: d.cuota?.estado,
        })),
      })),
    };
  }

  /**
   * Estado en que queda una cuota despues de revertirle un pago.
   *
   * No basta con devolverla a PENDIENTE: hay que recalcularlo desde el monto que
   * queda pagado (`nextPaid`), porque la cuota pudo tener otros abonos que siguen
   * siendo validos. Si ya no queda nada pagado, el estado depende de la fecha:
   * una cuota cuyo vencimiento ya paso vuelve a VENCIDA, no a PENDIENTE, o el
   * atraso desapareceria del sistema al revertir.
   *
   * La `fechaPago` solo se conserva si la cuota sigue completa; en cualquier otro
   * caso se limpia, porque ya no esta saldada.
   */
  private getCuotaStateAfterRevert(
    cuota: Cuota,
    nextPaid: number,
    amount = Number(cuota.monto),
  ) {
    if (nextPaid >= amount) {
      return {
        estado: EstadoCuota.PAGADA,
        fechaPago: cuota?.fechaPago || null,
      };
    }
    if (nextPaid > 0) {
      return { estado: EstadoCuota.PARCIAL, fechaPago: null };
    }
    const due = cuota?.fechaVencimientoProrroga || cuota?.fechaVencimiento;
    const isOverdue = due
      ? getBogotaDayKey(due) < getBogotaDayKey(new Date())
      : false;
    return {
      estado: estadoCuotaProyectada(isOverdue, cuota.extensionId),
      fechaPago: null,
    };
  }

  /**
   * Verifica que el pago se pueda revertir y devuelve los totales
   * conciliados contra el crédito. Cualquier inconsistencia aborta la
   * transacción sin tocar nada.
   */
  private async verificarElegibilidadReversion(
    tx: TransaccionPrisma,
    pago: Prisma.PagoGetPayload<{}>,
    prestamo: Prisma.PrestamoGetPayload<{}>,
    detalles: Prisma.DetallePagoGetPayload<{}>[],
  ) {
    if (!detalles.length) {
      throw new BadRequestException(
        'El pago no tiene detalles de cuotas; no se puede reversar automáticamente.',
      );
    }
    if (
      pago.tipoRegistro === 'ABONO' &&
      Number(prestamo.interesCondonado) > 0 &&
      detalles.some((d) => d.interesCondonado == null)
    ) {
      throw new ConflictException(
        'Este abono puede incluir interés condonado. Concilie su aplicación antes de reversarlo.',
      );
    }
    const interesRestaurado = detalles.reduce(
      (total, detalle) => total.plus(detalle.interesCondonado ?? 0),
      new Prisma.Decimal(0),
    );
    if (
      interesRestaurado.lt(0) ||
      (interesRestaurado.gt(0) &&
        (pago.tipoRegistro !== 'ABONO' ||
          prestamo.interesCondonado.lt(interesRestaurado)))
    ) {
      throw new ConflictException(
        'La condonación no concilia con el crédito.',
      );
    }

    const abonoPosterior = await tx.detallePago.findFirst({
      where: {
        cuotaId: { in: detalles.map((d) => d.cuotaId) },
        interesCondonado: { gt: 0 },
        pago: {
          id: { not: pago.id },
          reversion: null,
          versionAplicacion:
            pago.versionAplicacion != null
              ? { gt: pago.versionAplicacion }
              : { not: null },
        },
      },
      select: { pagoId: true },
    });
    if (abonoPosterior) {
      throw new ConflictException(
        'Revierta primero el abono posterior que modificó el interés de estas cuotas.',
      );
    }

    const montoTotal = Number(pago.montoTotal || 0);
    const capitalTotal = detalles.reduce(
      (s: number, d) => s + Number(d.montoCapital || 0),
      0,
    );
    const interesTotal = detalles.reduce(
      (s: number, d) => s + Number(d.montoInteres || 0),
      0,
    );
    const moraTotal = detalles.reduce(
      (s: number, d) => s + Number(d.montoInteresMora || 0),
      0,
    );
    /*
     * El excedente no es capital, interés ni mora: queda en `montoExcedente`
     * del detalle y se reconoce como saldo a favor (2.4). La conciliación lo
     * suma aparte — los pagos anteriores al cambio tienen 0 y siguen igual.
     */
    const excedenteTotal = detalles.reduce(
      (s: number, d) => s + Number(d.montoExcedente || 0),
      0,
    );
    if (
      montoTotal <= 0 ||
      capitalTotal + interesTotal + moraTotal + excedenteTotal !== montoTotal ||
      detalles.reduce((s, d) => s + Number(d.monto), 0) + excedenteTotal !==
        montoTotal ||
      Number(prestamo.totalPagado) < montoTotal ||
      Number(prestamo.capitalPagado) < capitalTotal ||
      Number(prestamo.interesPagado) < interesTotal ||
      Number(prestamo.interesMoraPagado) < moraTotal
    ) {
      throw new ConflictException(
        'El pago no concilia con los acumulados vigentes del crédito.',
      );
    }
    return {
      interesRestaurado,
      montoTotal,
      capitalTotal,
      interesTotal,
      moraTotal,
      excedenteTotal,
    };
  }

  /**
   * Localiza el soporte contable del pago (asiento y/o movimiento de caja)
   * y prepara las líneas de reversa y los deltas de caja. Verifica que el
   * asiento original y la caja receptora concilien con el importe.
   */
  private async prepararSoporteReversion(
    tx: TransaccionPrisma,
    pago: Prisma.PagoGetPayload<{}>,
  ) {
    const originalTransaccion = await tx.transaccion.findFirst({
      where: { tipoReferencia: 'PAGO', referenciaId: pago.numeroPago },
    });
    const originalEntry = await tx.journalEntry.findFirst({
      where: { referenceType: 'PAGO', referenceId: pago.id },
      include: { lines: true },
    });
    if (!originalEntry && !originalTransaccion) {
      throw new ConflictException(
        'No se encontró el soporte contable del pago.',
      );
    }
    if (
      originalTransaccion &&
      (originalTransaccion.tipo !== TipoTransaccion.INGRESO ||
        !originalTransaccion.monto.eq(pago.montoTotal))
    ) {
      throw new ConflictException(
        'El movimiento original no coincide con el importe del pago.',
      );
    }
    const cero = new Prisma.Decimal(0);
    const deltasCaja = new Map<string, Prisma.Decimal>();
    const lineasReversas = originalEntry?.lines.map((linea) => {
      const cajaDelta = linea.cajaId
        ? (
            linea.cajaDelta ??
            (linea.debitAmount ?? cero).minus(linea.creditAmount ?? cero)
          ).neg()
        : null;
      if (linea.cajaId && cajaDelta) {
        deltasCaja.set(
          linea.cajaId,
          (deltasCaja.get(linea.cajaId) ?? cero).plus(cajaDelta),
        );
      }
      return {
        accountCode: linea.accountCode,
        debitAmount: linea.creditAmount,
        creditAmount: linea.debitAmount,
        cajaId: linea.cajaId,
        cajaDelta,
      };
    });
    if (originalEntry) {
      const diferencia = originalEntry.lines.reduce(
        (saldo, linea) =>
          saldo.plus(linea.debitAmount ?? 0).minus(linea.creditAmount ?? 0),
        cero,
      );
      const movimientoCaja = [...deltasCaja].filter(
        ([, delta]) => !delta.isZero(),
      );
      if (
        !diferencia.isZero() ||
        movimientoCaja.length !== 1 ||
        !movimientoCaja[0][1].eq(pago.montoTotal.neg()) ||
        (originalTransaccion &&
          movimientoCaja[0][0] !== originalTransaccion.cajaId)
      ) {
        throw new ConflictException(
          'El asiento original y la caja receptora no concilian con el pago.',
        );
      }
    }
    return { originalTransaccion, originalEntry, lineasReversas, deltasCaja };
  }

  /** Descuenta cada detalle del pago de su cuota, bloqueando la fila. */
  private async revertirCuotasDelPago(
    tx: TransaccionPrisma,
    pago: Prisma.PagoGetPayload<{}>,
    detalles: Prisma.DetallePagoGetPayload<{}>[],
  ) {
    for (const detalle of detalles) {
      await tx.$queryRaw`SELECT id FROM "cuotas" WHERE id = ${detalle.cuotaId} FOR UPDATE`; // NOSONAR: secuencial a proposito dentro de la transaccion/bucle
      const cuota = await tx.cuota.findUnique({ // NOSONAR: secuencial a proposito dentro de la transaccion/bucle
        where: { id: detalle.cuotaId },
      });
      if (!cuota)
        throw new NotFoundException(`Cuota ${detalle.cuotaId} no encontrada`);

      const nextPaid = cuota.montoPagado.minus(detalle.monto);
      if (cuota.prestamoId !== pago.prestamoId || nextPaid.lt(0)) {
        throw new ConflictException(
          'El detalle no coincide con el monto aplicado a la cuota.',
        );
      }
      const restitucion = detalle.interesCondonado;
      if (
        restitucion?.gt(0) &&
        (!detalle.montoCuotaResultante?.eq(cuota.monto) ||
          !detalle.pagadoCuotaResultante?.eq(cuota.montoPagado) ||
          !detalle.interesCuotaResultante?.eq(cuota.montoInteres) ||
          !cuota.monto.eq(cuota.montoCapital.plus(cuota.montoInteres)) ||
          !cuota.montoInteresMora.isZero())
      ) {
        throw new ConflictException(
          'La cuota cambió después del abono; concilie sus movimientos antes de reversarlo.',
        );
      }
      const montoRestaurado = cuota.monto.plus(restitucion ?? 0);
      const nextState = this.getCuotaStateAfterRevert(
        cuota,
        Number(nextPaid),
        Number(montoRestaurado),
      );
      await tx.cuota.update({ // NOSONAR: secuencial a proposito dentro de la transaccion/bucle
        where: { id: cuota.id },
        data: {
          montoPagado: nextPaid,
          estado: nextState.estado,
          fechaPago: nextState.fechaPago,
          ...(restitucion?.gt(0) && {
            monto: montoRestaurado,
            montoInteres: { increment: restitucion },
          }),
        },
      });
    }
  }

  /**
   * Elimina las cuotas que ESTE pago creó como «cuota adicional»
   * (`Cuota.creadoPorPagoId`), cuando nada más las ha tocado. Devuelve lo que
   * hay que descontar del crédito: su monto completo vuelve a ser obligación
   * pendiente al revertir el pago, y al borrar la cuota esa obligación
   * desaparece — el saldo no puede seguir cargándola.
   *
   * La cuota de la AMPLIACIÓN automática no entra aquí: representa deuda que
   * ya existía sin cuota donde caer, no deuda nueva, así que se queda.
   */
  private async revertirCuotasAdicionalesDelPago(
    tx: TransaccionPrisma,
    pago: Prisma.PagoGetPayload<{}>,
    detalles: Prisma.DetallePagoGetPayload<{}>[],
  ) {
    const cuotaIds = [...new Set(detalles.map((d) => d.cuotaId))];
    if (!cuotaIds.length) return [];
    const candidatas = await tx.cuota.findMany({
      where: { id: { in: cuotaIds }, creadoPorPagoId: pago.id },
      include: {
        detallesPago: {
          where: { pago: { reversion: null } },
          select: { pagoId: true },
        },
      },
    });

    const eliminadas: {
      monto: Prisma.Decimal;
      montoCapital: Prisma.Decimal;
      montoInteres: Prisma.Decimal;
    }[] = [];

    for (const cuota of candidatas) {
      // Otro pago vigente, una prórroga, un cargo de mora o un ajuste del plan
      // sobre la cuota → la deuda quedó legitimada por esa actividad: la cuota
      // se conserva y los contadores del crédito no se tocan.
      const otroPagoVigente = cuota.detallesPago.some(
        (d) => d.pagoId !== pago.id,
      );
      if (
        otroPagoVigente ||
        cuota.extensionId ||
        !cuota.montoInteresMora.isZero()
      ) {
        continue;
      }
      const ajustes = await tx.ajusteCuota.count({
        where: {
          OR: [
            { cuotaOrigenId: cuota.id },
            { cuotaDestinoId: cuota.id },
          ],
        },
      });
      if (ajustes > 0) continue;

      // Los detalles de ESTE pago sobre la cuota se van con ella: la FK no
      // deja borrar la cuota con hijos, y el detalle de un pago revertido ya
      // no cuenta para nada (`desgloseVigente` filtra `pago.reversion: null`).
      await tx.detallePago.deleteMany({
        where: { pagoId: pago.id, cuotaId: cuota.id },
      });
      await tx.cuota.delete({ where: { id: cuota.id } });
      eliminadas.push({
        monto: cuota.monto,
        montoCapital: cuota.montoCapital,
        montoInteres: cuota.montoInteres,
      });
    }
    return eliminadas;
  }

  /**
   * Recalcula el estado del crédito tras la reversión y actualiza sus
   * acumulados. Devuelve el saldo y el estado resultantes.
   */
  private async actualizarPrestamoTrasReversion(
    tx: TransaccionPrisma,
    pago: Prisma.PagoGetPayload<{}>,
    prestamo: Prisma.PrestamoGetPayload<{}>,
    totales: {
      montoTotal: number;
      capitalTotal: number;
      interesTotal: number;
      moraTotal: number;
      excedenteTotal?: number;
      interesRestaurado: Prisma.Decimal;
    },
    cuotasEliminadas: {
      monto: Prisma.Decimal;
      montoCapital: Prisma.Decimal;
      montoInteres: Prisma.Decimal;
    }[] = [],
  ) {
    const { startDate: inicioHoy } = getBogotaStartEndOfDayFromKey(
      getBogotaDayKey(new Date()),
    );
    const cuotasVencidas = await tx.cuota.count({
      where: {
        prestamoId: pago.prestamoId,
        estado: {
          in: [
            EstadoCuota.PENDIENTE,
            EstadoCuota.PARCIAL,
            EstadoCuota.VENCIDA,
            EstadoCuota.PRORROGADA,
          ],
        },
        monto: { gt: tx.cuota.fields.montoPagado },
        OR: [
          { fechaVencimientoProrroga: { lt: inicioHoy } },
          {
            fechaVencimientoProrroga: null,
            fechaVencimiento: { lt: inicioHoy },
          },
        ],
      },
    });
    /*
     * Las cuotas adicionales eliminadas devuelven su obligación completa:
     * al revertir el pago su `montoPagado` quedó en 0, así que su `monto`
     * era saldo pendiente que ya no existe — hay que descontarlo o el saldo
     * cargaría una deuda que ya no tiene cuota.
     */
    const montoCuotasEliminadas = cuotasEliminadas.reduce(
      (s, c) => s.plus(c.monto),
      new Prisma.Decimal(0),
    );
    const capitalCuotasEliminadas = cuotasEliminadas.reduce(
      (s, c) => s.plus(c.montoCapital),
      new Prisma.Decimal(0),
    );
    const interesCuotasEliminadas = cuotasEliminadas.reduce(
      (s, c) => s.plus(c.montoInteres),
      new Prisma.Decimal(0),
    );
    const saldoDespues = prestamo.saldoPendiente
      .plus(pago.montoTotal)
      .plus(totales.interesRestaurado)
      .minus(montoCuotasEliminadas);
    const estadosProtegidos: readonly EstadoPrestamo[] = [
      EstadoPrestamo.INCUMPLIDO,
      EstadoPrestamo.PERDIDA,
    ];
    let estadoDespues: EstadoPrestamo = EstadoPrestamo.ACTIVO;
    if (estadosProtegidos.includes(prestamo.estado)) estadoDespues = prestamo.estado;
    else if (cuotasVencidas > 0) estadoDespues = EstadoPrestamo.EN_MORA;

    /*
     * Los contadores del crédito que la cuota adicional infló al nacer
     * (`monto`, `interesTotal`, `cantidadCuotas`, `fechaFin`) se restauran
     * junto con ella. `interesTotal` solo bajaba en créditos que no son
     * ARTICULO — igual que al crearla.
     */
    let fechaFinRestaurada: Date | undefined;
    if (cuotasEliminadas.length > 0) {
      const restantes = await tx.cuota.findMany({
        where: { prestamoId: pago.prestamoId },
        select: {
          fechaVencimiento: true,
          fechaVencimientoProrroga: true,
        },
      });
      if (restantes.length > 0) {
        fechaFinRestaurada = restantes.reduce((max, c) => {
          const efectiva = c.fechaVencimientoProrroga ?? c.fechaVencimiento;
          return efectiva > max ? efectiva : max;
        }, restantes[0].fechaVencimientoProrroga ?? restantes[0].fechaVencimiento);
      }
    }

    await tx.prestamo.update({
      where: { id: pago.prestamoId },
      data: {
        totalPagado: Number(prestamo.totalPagado) - totales.montoTotal,
        capitalPagado: Number(prestamo.capitalPagado) - totales.capitalTotal,
        interesPagado: Number(prestamo.interesPagado) - totales.interesTotal,
        interesMoraPagado:
          Number(prestamo.interesMoraPagado) - totales.moraTotal,
        saldoPendiente: saldoDespues,
        ...(cuotasEliminadas.length > 0 && {
          monto: { decrement: capitalCuotasEliminadas },
          ...(prestamo.tipoPrestamo !== 'ARTICULO' && {
            interesTotal: { decrement: interesCuotasEliminadas },
          }),
          cantidadCuotas: { decrement: cuotasEliminadas.length },
          ...(fechaFinRestaurada ? { fechaFin: fechaFinRestaurada } : {}),
        }),
        ...(totales.interesRestaurado.gt(0) && {
          interesCondonado: { decrement: totales.interesRestaurado },
        }),
        estado: estadoDespues,
        version: { increment: 1 },
        estadoSincronizacion: 'PENDIENTE',
      },
    });
    return { saldoDespues, estadoDespues };
  }

  /**
   * Crea el movimiento de egreso, el asiento de reversa y aplica los
   * deltas de caja. Devuelve los ids para `ReversionPago`.
   */
  private async registrarSoporteReversion(
    tx: TransaccionPrisma,
    pago: Prisma.PagoGetPayload<{}>,
    soporte: {
      originalTransaccion: Prisma.TransaccionGetPayload<{}> | null;
      originalEntry: Prisma.JournalEntryGetPayload<{ include: { lines: true } }> | null;
      lineasReversas:
        | {
            accountCode: string;
            debitAmount: Prisma.Decimal | null;
            creditAmount: Prisma.Decimal | null;
            cajaId: string | null;
            cajaDelta: Prisma.Decimal | null;
          }[]
        | undefined;
      deltasCaja: Map<string, Prisma.Decimal>;
    },
    actorId: string,
    motivo: string,
    montoTotal: number,
    reverseId: string,
  ) {
    const transaccionReversa = soporte.originalTransaccion
      ? await tx.transaccion.create({
          data: {
            numeroTransaccion: this.generarNumeroTransaccion('TRX-REV'),
            cajaId: soporte.originalTransaccion.cajaId,
            tipo: TipoTransaccion.EGRESO,
            monto: montoTotal,
            descripcion: `Reverso pago ${pago.numeroPago}`,
            notas: motivo,
            creadoPorId: actorId,
            tipoReferencia: 'REVERSO_PAGO',
            referenciaId: pago.numeroPago,
          },
          select: { id: true },
        })
      : null;

    let asientoReversaId: string | undefined;
    if (soporte.originalEntry) {
      /*
       * La reversa se escribe por el libro, no a mano: `registrarAsiento`
       * valida partida doble, al menos dos líneas, un solo lado por línea y
       * pesos enteros, y aplica los deltas de caja por el mismo camino que
       * cualquier otro asiento. Antes se creaba `journalEntry` directo con
       * `cajaDelta` recalculado aparte: un error de signo o una línea torcida
       * entraba sin validarse.
       */
      const asiento = await this.ledgerService.registrarAsiento(
        {
          referenceType: 'AJUSTE',
          referenceId: reverseId,
          description: `Reverso administrativo de pago ${pago.numeroPago}`,
          createdBy: actorId,
          lines: (soporte.lineasReversas ?? []).map((linea) => ({
            accountCode: linea.accountCode,
            debitAmount: linea.debitAmount
              ? Number(linea.debitAmount)
              : undefined,
            creditAmount: linea.creditAmount
              ? Number(linea.creditAmount)
              : undefined,
            cajaId: linea.cajaId ?? undefined,
            cajaDelta: linea.cajaDelta ? Number(linea.cajaDelta) : undefined,
          })),
        },
        tx,
      );
      asientoReversaId = asiento.id;
    } else if (soporte.originalTransaccion) {
      await this.ledgerService.aplicarDeltaCajaSeguro(
        tx,
        soporte.originalTransaccion.cajaId,
        -montoTotal,
      );
    }
    return {
      transaccionReversaId: transaccionReversa?.id,
      asientoReversaId,
    };
  }

  /**
   * Si el pago vino de una visita de ruta y ya no queda otro recaudo ese
   * día para el cliente, la visita vuelve a pendiente (solo si el estado
   * lo generó la cobranza, no una gestión manual posterior).
   */
  private async revertirVisitaRutaDelPago(
    tx: TransaccionPrisma,
    pago: Prisma.PagoGetPayload<{}>,
  ) {
    if (!pago.rutaId) return;
    const fechaVisita = this.parseFechaOperativaPagoKey(
      pago.fechaOperativaRuta ?? undefined,
      pago.fechaPago,
    );
    const { startDate, endDate } =
      getBogotaStartEndOfDayFromKey(fechaVisita);
    const otroRecaudo = await tx.pago.findFirst({
      where: {
        rutaId: pago.rutaId,
        clienteId: pago.clienteId,
        reversion: null,
        OR: [
          { fechaOperativaRuta: fechaVisita },
          {
            fechaOperativaRuta: null,
            fechaPago: { gte: startDate, lte: endDate },
          },
        ],
      },
      select: { id: true },
    });
    if (otroRecaudo) return;
    await tx.registroVisita.updateMany({
      where: {
        rutaId: pago.rutaId,
        clienteId: pago.clienteId,
        prestamoId: pago.prestamoId,
        fechaVisita,
        estadoVisita: { in: ['pagado', 'gestionado'] },
        notas: {
          in: [
            'Gestión operativa completada por registro de pago.',
            'Gestión operativa completada por registro de abono.',
            'Ausencia anulada automáticamente por registro de pago.',
            'Ausencia anulada automáticamente por registro de abono.',
          ],
        },
      },
      data: {
        estadoVisita: 'pendiente',
        notas: 'Recaudo revertido; consultar el pago original.',
      },
    });
  }

  async revertPaymentForRepair(params: {
    pagoId: string;
    confirmPagoId?: string;
    motivo?: string;
    actor?: PaymentActor;
  }) {
    const pagoId = params.pagoId?.trim();
    if (!pagoId) throw new BadRequestException('Falta pagoId');
    if (params.confirmPagoId !== pagoId) {
      throw new BadRequestException(
        'Para reversar, confirmPagoId debe ser igual al pagoId',
      );
    }
    const actorId = params.actor?.id;
    const rol = params.actor?.rol;
    if (
      !actorId ||
      (rol !== RolUsuario.ADMIN && rol !== RolUsuario.SUPER_ADMINISTRADOR)
    ) {
      throw new ForbiddenException(
        'Solo Admin y Super Administrador pueden reversar pagos.',
      );
    }
    const motivo = params.motivo?.trim();
    if (!motivo || motivo.length > 500) {
      throw new BadRequestException(
        'Indique un motivo de reversión de hasta 500 caracteres.',
      );
    }

    const { result, cambio } = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Pago" WHERE id = ${pagoId} FOR UPDATE`;

      const pago = await tx.pago.findUnique({
        where: { id: pagoId },
        include: {
          cliente: { select: { nombres: true, apellidos: true } },
          reversion: true,
        },
      });
      if (!pago) throw new NotFoundException('Pago no encontrado');
      const cliente = pago.cliente
        ? `${pago.cliente.nombres || ''} ${pago.cliente.apellidos || ''}`.trim()
        : pago.clienteId;
      if (pago.reversion) {
        return {
          result: {
            pagoId: pago.id,
            numeroPago: pago.numeroPago,
            cliente,
            montoReversado: Number(pago.reversion.monto),
            cuotasAfectadas: pago.reversion.cuotasAfectadas,
            saldoPrestamo: Number(pago.reversion.saldoRestaurado),
            revertidoEn: pago.reversion.revertidoEn,
          },
          cambio: null,
        };
      }

      const reverseId = `REVERSO-${pago.id}`;
      const existingReverse = await tx.journalEntry.findFirst({
        where: { referenceType: 'AJUSTE', referenceId: reverseId },
        select: { id: true },
      });
      if (existingReverse) {
        throw new ConflictException(
          `Este pago ya fue reversado (${existingReverse.id})`,
        );
      }

      await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${pago.prestamoId} FOR UPDATE`;
      const prestamo = await tx.prestamo.findUnique({
        where: { id: pago.prestamoId },
      });
      if (!prestamo) throw new NotFoundException('Préstamo no encontrado');
      if (prestamo.estado === EstadoPrestamo.PERDIDA) {
        throw new ConflictException(
          'El crédito tiene una baja contable. No se puede reabrir mediante la reversión de un pago.',
        );
      }
      const detalles = await tx.detallePago.findMany({
        where: { pagoId: pago.id },
      });

      const totales = await this.verificarElegibilidadReversion(
        tx,
        pago,
        prestamo,
        detalles,
      );
      const { interesRestaurado, montoTotal } = totales;
      const soporte = await this.prepararSoporteReversion(tx, pago);

      await this.revertirCuotasDelPago(tx, pago, detalles);
      /*
       * La cuota adicional que este pago creó desaparece con él: la deuda
       * nueva solo existía porque el pago la autorizó. Si otra cosa la tocó
       * —un pago posterior, una prórroga, un ajuste del plan— se queda, porque
       * esa actividad ya la legitimó y borrarla rompería sus vínculos.
       */
      const cuotasAdicionales =
        await this.revertirCuotasAdicionalesDelPago(tx, pago, detalles);
      const { saldoDespues, estadoDespues } =
        await this.actualizarPrestamoTrasReversion(
          tx,
          pago,
          prestamo,
          totales,
          cuotasAdicionales,
        );

      /*
       * Si el crédito vuelve a deber (reabrió), la liquidación del saldo a
       * favor ya no aplica: las cuotas del final vuelven a quedar cortas y
       * el 2.4 recupera el dinero — todo por el asiento espejo.
       */
      if (Number(saldoDespues) > 0) {
        await devolverExcedenteLiquidado(
          tx,
          prestamo,
          actorId,
          this.ledgerService,
        );
      }

      const { transaccionReversaId, asientoReversaId } =
        await this.registrarSoporteReversion(
          tx, pago, soporte, actorId, motivo, montoTotal, reverseId,
        );

      const reversionCreada = await tx.reversionPago.create({
        data: {
          pagoId,
          creadoPorId: actorId,
          motivo,
          monto: montoTotal,
          saldoRestaurado: saldoDespues,
          cuotasAfectadas: detalles.length,
          transaccionReversaId,
          asientoReversaId,
        },
      });
      // El motivo de la reversión queda citado en el seguimiento del cliente.
      await anexarSeguimientoPago(tx, pagoId, {
        autorId: actorId,
        accion: 'Pago revertido',
        detalle: motivo,
      });
      await this.revertirVisitaRutaDelPago(tx, pago);
      await this.moraService.recalcularNivelRiesgoCliente(pago.clienteId, tx);

      const result = {
        pagoId: pago.id,
        numeroPago: pago.numeroPago,
        cliente,
        montoReversado: montoTotal,
        cuotasAfectadas: detalles.length,
        saldoPrestamo: Number(saldoDespues),
      };
      await tx.registroAuditoria.create({
        data: {
          usuarioId: actorId,
          rolUsuario: rol,
          accion: 'REVERSAR_PAGO',
          entidad: 'Pago',
          entidadId: pagoId,
          valoresAnteriores: {
            saldoPrestamo: Number(prestamo.saldoPendiente),
            estado: prestamo.estado,
          },
          valoresNuevos: { ...result, estado: estadoDespues },
          cambios: {
            motivo,
            interesCondonadoRestaurado: Number(interesRestaurado),
          },
          endpoint: `/payments/repair/revert/${pagoId}`,
        },
      });
      return {
        result: { ...result, revertidoEn: reversionCreada.revertidoEn },
        cambio: {
          accion: 'REVERSAR_PAGO',
          pagoId,
          prestamoId: pago.prestamoId,
          rutaId: pago.rutaId,
        },
      };
    });
    if (cambio) {
      try {
        this.notificacionesGateway.broadcastPagosActualizados(cambio);
        this.notificacionesGateway.broadcastPrestamosActualizados(cambio);
        this.notificacionesGateway.broadcastRutasActualizadas(cambio);
        this.notificacionesGateway.broadcastDashboardsActualizados(cambio);
      } catch (error) {
        this.logger.warn(
          `La reversión de ${pagoId} se guardó, pero falló la actualización en vivo: ${String(error)}`,
        );
      }
    }
    return result;
  }
}
