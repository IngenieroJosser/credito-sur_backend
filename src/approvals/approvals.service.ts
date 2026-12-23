import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { auditarEdicionCliente } from '../clients/auditoria-edicion';
import { auditarSolicitudAprobacion } from '../common/auditoria-solicitud';
import {
  objetoDeJson,
  textosDeJson,
  textoDeJson,
  unidadesDeJson,
} from '../common/json.util';
import { mensajeDeRechazoDeCredito } from './mensaje-de-rechazo';
import { textoDeValor } from '../common/texto.util';
import { accionDecision } from '../common/decisiones-cuenta-vencida';
import {
  Aprobacion,
  EfectoProvisional,
  EstadoAprobacion,
  EstadoPrestamo,
  EstadoCuota,
  TipoAprobacion,
  TipoTransaccion,
  MetodoPago,
  FrecuenciaPago,
  TipoAmortizacion,
  RolUsuario,
  TipoGasto,
  Prisma,
} from '@prisma/client';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import {
  formatBogotaOffsetIso,
  getBogotaDayKey,
  getBogotaStartEndOfDay,
} from '../utils/date-utils';
import { LedgerService } from '../accounting/ledger.service';
import { resolverFechaEfectivaOperativa } from '../common/fecha-efectiva-operacion';
import { aplicarCobro, aplicacionVigente } from '../payments/aplicacion-de-cobro';
import { liquidarExcedenteSiCierra } from '../payments/liquidacion-excedente';
import { asegurarCuotaParaSaldoDescubierto } from '../payments/ampliacion-automatica';
import { aplicarEfectosBajaPorPerdida } from '../loans/baja-por-perdida';
import {
  cuotaVencidaEn,
  estadoEfectivoCredito,
} from '../loans/loans.service';
import { recalcularResumenMoraCliente } from '../loans/mora.service';
import { randomUUID } from 'crypto';
import {
  calcularAmortizacionFrancesa,
  calcularFechaVencimiento,
  FilaAmortizacion,
} from '../loans/utils/amortizacion.utils';
import { pesos } from '../common/dinero.util';
import {
  calcularInteresTotal,
  construirTablaCuotas,
  TipoAmortizacionImportacion,
} from '../importaciones/interes-credito';

/**
 * Aprobaciones y "efecto provisional".
 *
 * ── El problema que resuelve ─────────────────────────────────────────────────
 * Un cobrador en la calle no puede quedarse esperando a que un admin apruebe un
 * credito: el cliente esta enfrente. Asi que la operacion no se bloquea; el
 * credito surte efecto de inmediato (sale la plata de la caja, se crean las
 * cuotas, entra a la ruta) pero queda marcado como PENDIENTE de aprobacion.
 * Eso es el efecto provisional.
 *
 * ── Ciclo de vida ────────────────────────────────────────────────────────────
 *   PENDIENTE_REVISION  --aprobar-->  CONFIRMADO
 *                       --rechazar--> REVERTIDO  --reaplicar--> CONFIRMADO
 *
 *  - Aprobar (`confirmarEfectoProvisional` + `confirmarPrestamoProvisional`) no
 *    mueve plata: solo sella lo que ya paso.
 *  - Rechazar (`revertirPrestamoProvisional`) si mueve plata, y en sentido
 *    contrario: hay que deshacer transacciones y asientos que YA se registraron.
 *    Por eso no se borran, se crean reversas
 *    (`crearReversasPrestamoProvisionalRobusto`): la contabilidad no se edita
 *    hacia atras, se corrige hacia adelante, y asi queda la huella de lo que
 *    paso.
 *  - Reaplicar (`reaplicarPrestamoProvisionalRevertido`) es para el rechazo
 *    equivocado: revive un credito ya revertido.
 *
 * ── Idempotencia ─────────────────────────────────────────────────────────────
 * Casi todos los metodos empiezan comprobando si el efecto ya esta en el estado
 * destino y salen sin hacer nada. Estas operaciones se disparan desde la app en
 * campo, con reintentos y conexion intermitente: sin esa guarda, un reintento
 * duplicaria reversas y descuadraria la caja.
 *
 * El `rollbackData` guardado en el efecto es lo que permite revertir: lleva el
 * estado previo del credito y los ids de lo que se creo al aplicarlo.
 */
/**
 * Los estados en que un credito sigue cobrandose.
 *
 * Se saca a una constante porque la comprobacion se hacia dos veces con un
 * `[...].includes(...)`, y `includes` sobre una lista de literales exige
 * justamente uno de esos dos literales, no el enum entero. Con `some` se compara
 * sin pedir casting.
 */
const ESTADOS_COBRABLES = [EstadoPrestamo.ACTIVO, EstadoPrestamo.EN_MORA];

/**
 * La aprobacion CON sus dos relaciones de usuario cargadas.
 *
 * Va con `Prisma.validator` y no escrita a mano: el `include` de la consulta y el
 * tipo salen del mismo sitio, asi que no pueden separarse. `enrichApprovalContext`
 * lee `approval.solicitadoPor`, que el modelo plano no trae; con `approval: any`
 * eso compilaba y nadie comprobaba que la consulta lo cargara.
 */
const aprobacionConSolicitante =
  Prisma.validator<Prisma.AprobacionDefaultArgs>()({
    include: {
      solicitadoPor: {
        select: { id: true, nombres: true, apellidos: true, rol: true },
      },
      aprobadoPor: {
        select: { id: true, nombres: true, apellidos: true, rol: true },
      },
    },
  });

type AprobacionConSolicitante = Prisma.AprobacionGetPayload<
  typeof aprobacionConSolicitante
>;

function estadoResultadoAprobacion(
  decision: 'APROBADA' | 'RECHAZADA' | 'CONFIRMADA' | 'REVERTIDA',
) {
  if (decision === 'APROBADA' || decision === 'CONFIRMADA') return 'APROBADO';
  return decision === 'REVERTIDA' ? 'PENDIENTE' : 'RECHAZADO';
}

function sufijoMotivoRechazo(
  motivo: string | null | undefined,
  prefijo = ' — ',
) {
  return motivo ? `${prefijo}${motivo}` : '';
}

function notaReversionSuperadmin(notas: string | null | undefined, comentarios: string | null) {
  const sufijoRechazo = comentarios ? ` | Rechazo original: ${comentarios}` : '';
  const motivo = notas ? `: ${notas}` : ' para re-evaluación';
  return `[SuperAdmin] Revertido a pendiente${motivo}${sufijoRechazo}`;
}

@Injectable()
export class ApprovalsService {
  /**
   * El `select` de las transacciones que se rehacen al revertir. Se extrae a una constante
   * porque las DOS consultas que llenan `transaccionesOriginales` usaban los mismos ocho
   * campos escritos dos veces, y asi el tipo se DERIVA de la consulta en vez de repetirse.
   */
  private static readonly SELECCION_TRANSACCION_ROLLBACK = {
    id: true,
    cajaId: true,
    tipo: true,
    monto: true,
    descripcion: true,
    creadoPorId: true,
    tipoReferencia: true,
    referenciaId: true,
  } as const;

  private readonly logger = new Logger(ApprovalsService.name);

  constructor(
    private prisma: PrismaService,
    private notificacionesService: NotificacionesService,
    private notificacionesGateway: NotificacionesGateway,
    private readonly ledgerService: LedgerService,
  ) {}

  /**
   * La ruta a la que pertenece una solicitud de aprobación, o null si no se
   * puede resolver (por ejemplo NUEVO_CLIENTE, que aún no tiene crédito).
   *
   * El orden replica cómo se crea cada tipo: GASTO / BASE / TRANSFERENCIA
   * llevan `datosSolicitud.rutaId`; PRORROGA, REPROGRAMACION, BAJA y
   * NUEVO_PRESTAMO se anclan al préstamo (`datosSolicitud.prestamoId` o
   * `referenciaId` cuando la tabla es la de préstamos).
   */
  private async rutaIdDeAprobacion(
    db: PrismaService | TransaccionPrisma,
    aprobacion: {
      datosSolicitud: Prisma.JsonValue;
      referenciaId: string;
      tablaReferencia: string;
    },
  ): Promise<string | null> {
    const datos = objetoDeJson(aprobacion.datosSolicitud);
    const rutaIdDatos =
      typeof datos?.rutaId === 'string' ? datos.rutaId.trim() : '';
    if (rutaIdDatos) return rutaIdDatos;

    const prestamoId =
      typeof datos?.prestamoId === 'string' && datos.prestamoId.trim()
        ? datos.prestamoId.trim()
        : /prestamo/i.test(String(aprobacion.tablaReferencia || ''))
          ? aprobacion.referenciaId
          : null;
    if (!prestamoId) return null;

    const prestamo = await db.prestamo.findUnique({
      where: { id: prestamoId },
      select: { rutaId: true },
    });
    return prestamo?.rutaId ?? null;
  }

  /**
   * Un SUPERVISOR solo resuelve solicitudes de las rutas que supervisa y un
   * COORDINADOR solo las de las rutas que coordina — la misma frontera que
   * `alcanceLecturaCreditos` aplica a los créditos y que `loans` aplica a la
   * escritura. Sin ella el módulo de revisiones le mostraba y le dejaba
   * aprobar gastos, transferencias, créditos y bajas de rutas ajenas: un
   * coordinador podia activar un NUEVO_PRESTAMO de otra coordinadora.
   */
  private async assertActorPuedeResolverAprobacion(
    aprobacion: {
      datosSolicitud: Prisma.JsonValue;
      referenciaId: string;
      tablaReferencia: string;
    },
    actor?: { id?: string; rol?: string } | null,
    db: PrismaService | TransaccionPrisma = this.prisma,
  ) {
    const rol = String(actor?.rol || '').toUpperCase();
    const filtroRuta =
      rol === RolUsuario.SUPERVISOR
        ? { supervisorId: actor?.id }
        : rol === RolUsuario.COORDINADOR
          ? { coordinadorId: actor?.id }
          : null;
    if (!filtroRuta || !actor?.id) return;

    const rutaId = await this.rutaIdDeAprobacion(db, aprobacion);
    const ruta = rutaId
      ? await db.ruta.findFirst({
          where: {
            id: rutaId,
            ...filtroRuta,
            eliminadoEn: null,
          },
          select: { id: true },
        })
      : null;

    if (!ruta?.id) {
      throw new ForbiddenException(
        'No tienes permiso para resolver esta solicitud: no pertenece a una ruta bajo tu cargo.',
      );
    }
  }

  private async ensureCajaBanco(tx: TransaccionPrisma) {
    const existing = await tx.caja.findUnique({
      where: { codigo: 'CAJA-BANCO' },
      select: { id: true, nombre: true, saldoActual: true },
    });
    if (existing?.id) return existing;

    const adminUser = await tx.usuario.findFirst({
      where: {
        rol: { in: ['SUPER_ADMINISTRADOR', 'ADMIN'] },
        estado: 'ACTIVO',
        eliminadoEn: null,
      },
      orderBy: { creadoEn: 'asc' },
      select: { id: true },
    });
    if (!adminUser?.id) {
      throw new BadRequestException(
        'No existe un usuario ADMIN/SUPER_ADMIN activo para asignar la Caja Banco. Cree uno e intente nuevamente.',
      );
    }

    return tx.caja.create({
      data: {
        codigo: 'CAJA-BANCO',
        nombre: 'Caja Banco',
        tipo: 'PRINCIPAL',
        responsableId: adminUser.id,
        saldoActual: 0,
        activa: true,
      },
      select: { id: true, nombre: true, saldoActual: true },
    });
  }

  private async resolvePaymentCobradorForClient(
    db: TransaccionPrisma,
    clienteId: string,
    requestedCobradorId?: string,
  ) {
    const select = {
      cobradorId: true,
      ruta: { select: { cobradorId: true } },
    };

    const matchingAssignment = requestedCobradorId
      ? await db.asignacionRuta?.findFirst({
          where: {
            clienteId,
            activa: true,
            OR: [
              { cobradorId: requestedCobradorId },
              { ruta: { cobradorId: requestedCobradorId } },
            ],
          },
          select,
        })
      : null;

    const activeAssignment =
      matchingAssignment ||
      (await db.asignacionRuta?.findFirst({
        where: { clienteId, activa: true },
        select,
      }));

    return (
      activeAssignment?.ruta?.cobradorId ||
      activeAssignment?.cobradorId ||
      requestedCobradorId
    );
  }

  private async resolveActiveRouteCashContext(
    db: TransaccionPrisma,
    params: { rutaId?: string; cajaId?: string },
  ) {
    let rutaId = params.rutaId || '';

    if (!rutaId && params.cajaId) {
      const caja = await db.caja.findUnique?.({
        where: { id: params.cajaId },
        select: { rutaId: true },
      });
      rutaId = caja?.rutaId || '';
    }

    if (!rutaId) {
      throw new BadRequestException('La solicitud no tiene una ruta válida');
    }

    const ruta = await db.ruta.findFirst({
      where: { id: rutaId, eliminadoEn: null },
      select: { id: true, cobradorId: true },
    });

    if (!ruta?.id) {
      throw new NotFoundException('Ruta no encontrada');
    }
    if (!ruta.cobradorId) {
      throw new BadRequestException('La ruta no tiene cobrador asignado');
    }

    const cajaRuta = await db.caja.findFirst({
      where: { rutaId: ruta.id, tipo: 'RUTA', activa: true },
      select: { id: true, nombre: true, rutaId: true, responsableId: true },
    });

    if (!cajaRuta?.id) {
      throw new NotFoundException('Caja de ruta activa no encontrada');
    }

    return {
      rutaId: ruta.id,
      cobradorId: ruta.cobradorId,
      cajaId: cajaRuta.id,
    };
  }

  private async notifyCobradorGestionVencida(params: {
    prestamoId: string;
    titulo: string;
    mensaje: string;
    tipo?: string;
    /** Se le hace spread mas abajo, asi que es un objeto, no cualquier Json. */
    metadata?: Record<string, Prisma.InputJsonValue | undefined>;
  }) {
    try {
      const asignacion = await this.prisma.asignacionRuta.findFirst({
        where: {
          cliente: { prestamos: { some: { id: params.prestamoId } } },
          activa: true,
        },
        select: { ruta: { select: { cobradorId: true } } },
      });

      const cobradorId = asignacion?.ruta?.cobradorId;
      if (!cobradorId) return;

      await this.notificacionesService.create({
        usuarioId: cobradorId,
        titulo: params.titulo,
        mensaje: params.mensaje,
        tipo: params.tipo || 'SISTEMA',
        entidad: 'Prestamo',
        entidadId: params.prestamoId,
        metadata: {
          ...(params.metadata || {}),
          prestamoId: params.prestamoId,
        },
      });
    } catch (e) {
      this.logger.warn(
        'No se pudo notificar al cobrador por gestión vencida',
        e,
      );
    }
  }

  private parseJsonObject(value: unknown): Record<string, unknown> {
    if (!value) return {};
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch {
        return {};
      }
    }
    return typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  // Las cinco columnas de referencias del cliente, y nada mas. Eran `any`, asi que
  // `cliente.referencia1Nonbre` mal escrito habria devuelto `undefined` y la referencia
  // se habria caido del filtro de abajo sin una queja.
  private buildReferenciasCliente(
    cliente: {
      referencia1Nombre?: string | null;
      referencia1Telefono?: string | null;
      referencia2Nombre?: string | null;
      referencia2Telefono?: string | null;
      referencia?: string | null;
    } | null,
  ) {
    return [
      {
        tipo: 'REFERENCIA_1',
        nombre: cliente?.referencia1Nombre,
        telefono: cliente?.referencia1Telefono,
      },
      {
        tipo: 'REFERENCIA_2',
        nombre: cliente?.referencia2Nombre,
        telefono: cliente?.referencia2Telefono,
      },
      {
        tipo: 'REFERENCIA_GENERAL',
        nombre: cliente?.referencia,
        telefono: null,
      },
    ].filter((referencia) => referencia.nombre || referencia.telefono);
  }

  private enrichApprovalContext(
    approval: AprobacionConSolicitante,
    datosSolicitud: Record<string, unknown>,
  ) {
    return {
      ...approval,
      datosSolicitud,
      solicitante: approval.solicitadoPor
        ? `${approval.solicitadoPor.nombres || ''} ${approval.solicitadoPor.apellidos || ''}`.trim()
        : 'Desconocido',
      rolSolicitante: approval.solicitadoPor?.rol || 'N/A',
    };
  }

  async getApprovalContext(
    aprobacionId: string,
    actor?: { id?: string; rol?: string } | null,
  ) {
    const approval = await this.prisma.aprobacion.findUnique({
      where: { id: aprobacionId },
      ...aprobacionConSolicitante,
    });

    if (!approval) {
      throw new NotFoundException('Aprobación no encontrada');
    }

    await this.assertActorPuedeResolverAprobacion(approval, actor);

    const datosSolicitud = this.parseJsonObject(approval.datosSolicitud);
    // `textoDeJson` en vez de `String(...)`: si la columna Json trae un objeto donde se
    // esperaba un id, `String` devuelve "[object Object]" y eso se busca como id.
    let prestamoId = (
      textoDeJson(datosSolicitud.prestamoId) ??
      (approval.tablaReferencia === 'Prestamo'
        ? String(approval.referenciaId ?? '')
        : '')
    ).trim();
    const tablaReferencia = String(approval.tablaReferencia || '');
    const cuotaId = (
      textoDeJson(datosSolicitud.cuotaId) ??
      (['Cuota', 'cuotas'].includes(tablaReferencia)
        ? String(approval.referenciaId ?? '')
        : '')
    ).trim();
    let clienteId = (textoDeJson(datosSolicitud.clienteId) ?? '').trim();

    if ((!clienteId || !prestamoId) && cuotaId) {
      const cuotaBase = await this.prisma.cuota.findUnique({
        where: { id: cuotaId },
        select: {
          id: true,
          prestamoId: true,
          prestamo: { select: { clienteId: true } },
        },
      });

      if (!prestamoId) {
        prestamoId = cuotaBase?.prestamoId || '';
      }

      if (!clienteId) {
        clienteId = cuotaBase?.prestamo?.clienteId || '';
      }
    }

    if (!clienteId && prestamoId) {
      const prestamoBase = await this.prisma.prestamo.findUnique({
        where: { id: prestamoId },
        select: { clienteId: true },
      });
      clienteId = prestamoBase?.clienteId || '';
    }

    if (!clienteId) {
      return {
        approval: this.enrichApprovalContext(approval, datosSolicitud),
        cliente: null,
        creditoSolicitud: null,
        creditosCliente: [],
        referencias: [],
        multimedia: [],
        pagosUltimos30Dias: [],
        metricas: {
          saldoTotalPendiente: 0,
          creditosActivos: 0,
          cuotasVencidas: 0,
          cuotasPagadas: 0,
          reprogramacionesPrevias: 0,
          pagosUltimos30Dias: 0,
          montoPagadoUltimos30Dias: 0,
          candidatoReprogramacion: false,
          alertas: ['La solicitud no tiene cliente asociado.'],
        },
      };
    }

    const fechaHace30Dias = new Date(Date.now() - 30 * 86_400_000);

    const [
      cliente,
      creditosCliente,
      multimedia,
      reprogramacionesPrevias,
      pagosUltimos30Dias,
    ] = await Promise.all([
      this.prisma.cliente.findUnique({
        where: { id: clienteId },
        select: {
          id: true,
          codigo: true,
          dni: true,
          nombres: true,
          apellidos: true,
          telefono: true,
          direccion: true,
          nivelRiesgo: true,
          enListaNegra: true,
          razonListaNegra: true,
          referencia: true,
          referencia1Nombre: true,
          referencia1Telefono: true,
          referencia2Nombre: true,
          referencia2Telefono: true,
          asignacionesRuta: {
            where: { activa: true },
            select: {
              ruta: {
                select: {
                  id: true,
                  nombre: true,
                  codigo: true,
                  cobrador: {
                    select: { id: true, nombres: true, apellidos: true },
                  },
                },
              },
            },
            take: 1,
          },
        },
      }),
      this.prisma.prestamo.findMany({
        where: { clienteId, eliminadoEn: null },
        orderBy: { creadoEn: 'desc' },
        include: {
          producto: {
            select: { id: true, nombre: true, marca: true, modelo: true },
          },
          cuotas: {
            orderBy: { numeroCuota: 'asc' },
            select: {
              id: true,
              numeroCuota: true,
              fechaVencimiento: true,
              fechaVencimientoProrroga: true,
              fechaPago: true,
              monto: true,
              montoPagado: true,
              estado: true,
            },
          },
        },
      }),
      this.prisma.multimedia.findMany({
        where: {
          clienteId,
          estado: 'ACTIVO',
          eliminadoEn: null,
        },
        orderBy: { creadoEn: 'desc' },
        take: 50,
      }),
      this.prisma.aprobacion.count({
        where: {
          id: { not: aprobacionId },
          tipoAprobacion: TipoAprobacion.REPROGRAMACION_CUOTA,
          estado: {
            in: [
              EstadoAprobacion.PENDIENTE,
              EstadoAprobacion.APROBADO,
              EstadoAprobacion.RECHAZADO,
            ],
          },
          datosSolicitud: {
            path: ['clienteId'],
            equals: clienteId,
          },
        },
      }),
      this.prisma.pago.findMany({
        where: {
          reversion: null,
          clienteId,
          fechaPago: { gte: fechaHace30Dias },
        },
        orderBy: { fechaPago: 'desc' },
        select: {
          id: true,
          numeroPago: true,
          prestamoId: true,
          montoTotal: true,
          metodoPago: true,
          fechaPago: true,
          origenGestion: true,
          fechaOperativaRuta: true,
        },
      }),
    ]);

    const ahora = new Date();
    const cuotas = creditosCliente.flatMap((credito) =>
      Array.isArray(credito.cuotas) ? credito.cuotas : [],
    );
    const cuotasVencidas = cuotas.filter((cuota) => {
      if (cuota.estado === EstadoCuota.VENCIDA) return true;
      if (
        cuota.estado === EstadoCuota.PAGADA ||
        cuota.estado === EstadoCuota.PRORROGADA
      ) {
        return false;
      }
      const fecha = cuota.fechaVencimientoProrroga || cuota.fechaVencimiento;
      return fecha ? new Date(fecha).getTime() < ahora.getTime() : false;
    }).length;
    const cuotasPagadas = cuotas.filter(
      (cuota) => cuota.estado === EstadoCuota.PAGADA,
    ).length;
    const saldoTotalPendiente = creditosCliente.reduce(
      (sum: number, credito) => sum + Number(credito.saldoPendiente || 0),
      0,
    );
    const creditosActivos = creditosCliente.filter((credito) =>
      (
        [EstadoPrestamo.ACTIVO, EstadoPrestamo.EN_MORA] as EstadoPrestamo[]
      ).includes(credito.estado),
    ).length;
    const montoPagadoUltimos30Dias = pagosUltimos30Dias.reduce(
      (sum: number, pago) => sum + Number(pago.montoTotal || 0),
      0,
    );

    const alertas: string[] = [];
    if (cliente?.enListaNegra) {
      alertas.push('El cliente está en lista negra.');
    }
    if (cuotasVencidas > 0) {
      alertas.push(`El cliente tiene ${cuotasVencidas} cuota(s) vencida(s).`);
    }
    if (reprogramacionesPrevias > 0) {
      alertas.push(
        `El cliente registra ${reprogramacionesPrevias} reprogramación(es).`,
      );
    }
    if (montoPagadoUltimos30Dias <= 0) {
      alertas.push('No registra pagos en los últimos 30 días.');
    }

    const metricas = {
      saldoTotalPendiente,
      creditosActivos,
      cuotasVencidas,
      cuotasPagadas,
      reprogramacionesPrevias,
      pagosUltimos30Dias: pagosUltimos30Dias.length,
      montoPagadoUltimos30Dias,
      candidatoReprogramacion:
        cuotasVencidas <= 2 &&
        reprogramacionesPrevias <= 2 &&
        montoPagadoUltimos30Dias > 0 &&
        !cliente?.enListaNegra,
      alertas,
    };

    return {
      approval: this.enrichApprovalContext(approval, datosSolicitud),
      cliente,
      creditoSolicitud:
        creditosCliente.find((credito) => credito.id === prestamoId) || null,
      creditosCliente,
      referencias: this.buildReferenciasCliente(cliente),
      multimedia,
      pagosUltimos30Dias,
      metricas,
    };
  }

  async getMyRequests(usuarioId: string) {
    return this.prisma.aprobacion.findMany({
      where: { solicitadoPorId: usuarioId },
      orderBy: { creadoEn: 'desc' },
      take: 100,
      include: {
        solicitadoPor: {
          select: {
            id: true,
            nombres: true,
            apellidos: true,
            rol: true,
          },
        },
        aprobadoPor: {
          select: {
            id: true,
            nombres: true,
            apellidos: true,
            rol: true,
          },
        },
      },
    });
  }

  private generarNumeroPago() {
    return `PAG-${Date.now()}-${randomUUID().slice(0, 8)}`;
  }

  private generarNumeroTransaccion(prefix = 'TRX') {
    return `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  }

  /**
   * Trae el efecto provisional de una aprobacion, exigiendo que siga pendiente.
   *
   * Si ya fue procesado (confirmado o revertido) lanza, en vez de devolverlo:
   * aprobar dos veces la misma solicitud duplicaria los movimientos.
   *
   * Devuelve `null` si no hay efecto, que es valido: no todas las aprobaciones
   * nacen de algo que ya surtio efecto.
   */
  private async cargarEfectoProvisionalPendiente(
    db: TransaccionPrisma,
    aprobacionId: string,
  ) {
    const efecto = await db.efectoProvisional?.findFirst?.({
      where: { aprobacionId },
      orderBy: { creadoEn: 'desc' },
    });

    if (efecto && efecto.estado !== 'PENDIENTE_REVISION') {
      throw new BadRequestException('El efecto provisional ya fue procesado');
    }

    return efecto || null;
  }

  private async confirmarEfectoProvisional(
    tx: TransaccionPrisma,
    efecto: EfectoProvisional,
  ) {
    if (!efecto?.id) return;

    await tx.efectoProvisional.update({
      where: { id: efecto.id },
      data: {
        estado: 'CONFIRMADO',
        confirmadoEn: new Date(),
      },
    });
  }

  private async confirmarPrestamoProvisional(
    tx: TransaccionPrisma,
    approval: Aprobacion,
    aprobadoPorId?: string,
  ) {
    if (!approval.referenciaId) {
      throw new BadRequestException('La aprobación no tiene préstamo asociado');
    }

    await tx.prestamo.update({
      where: { id: approval.referenciaId },
      data: {
        estado: EstadoPrestamo.ACTIVO,
        estadoAprobacion: EstadoAprobacion.APROBADO,
        aprobadoPorId: aprobadoPorId || undefined,
      },
    });
  }

  private async asegurarRestauracionProvisionalPermitida(aprobacionId: string) {
    const efecto = await this.prisma.efectoProvisional?.findFirst?.({
      where: { aprobacionId },
      orderBy: { creadoEn: 'desc' },
    });

    if (efecto && efecto.estado !== 'PENDIENTE_REVISION') {
      throw new BadRequestException(
        'Esta solicitud ya ejecutó su efecto provisional. Debe crearse una nueva solicitud para reabrirla.',
      );
    }
  }

  /**
   * Deshace los movimientos de un credito provisional rechazado.
   *
   * No borra las transacciones ni los asientos originales: crea contrapartidas
   * marcadas con `REVERSA:<id original>`. Borrar seria reescribir la
   * contabilidad hacia atras y dejaria sin rastro que el credito existio.
   *
   * Esa misma referencia es la que da la idempotencia: antes de crear cada
   * reversa se busca si ya existe una con esa marca y, si esta, se reutiliza. Un
   * reintento desde la app en campo no duplica el movimiento.
   */
  private async crearReversasPrestamoProvisionalRobusto(
    tx: TransaccionPrisma,
    rollbackData: Record<string, unknown>,
    transaccionesOriginales: Prisma.TransaccionGetPayload<{
      select: typeof ApprovalsService.SELECCION_TRANSACCION_ROLLBACK;
    }>[],
    journalsOriginales: Prisma.JournalEntryGetPayload<{
      include: { lines: true };
    }>[],
    reversadoPorId?: string,
    motivoRechazo?: string,
  ) {
    const transaccionReversaIds: string[] = [];
    const journalEntryReversaIds: string[] = [];

    // Reversa de transacciones
    for (const original of transaccionesOriginales) {
      const reversaReferenciaId = `REVERSA:${original.id}`;

      // Validar idempotencia: verificar si ya existe reversa
      const existingReversa = await tx.transaccion.findFirst({
        where: {
          referenciaId: reversaReferenciaId,
        },
        select: { id: true },
      });

      if (existingReversa?.id) {
        this.logger.log(
          `Reversa de transacción ${original.id} ya existe, saltando`,
        );
        transaccionReversaIds.push(existingReversa.id);
        continue;
      }

      const tipoReversa =
        original.tipo === TipoTransaccion.EGRESO
          ? TipoTransaccion.INGRESO
          : TipoTransaccion.EGRESO;

      try {
        const reversa = await tx.transaccion.create({
          data: {
            numeroTransaccion: this.generarNumeroTransaccion('REV'),
            cajaId: original.cajaId,
            tipo: tipoReversa,
            monto: Number(original.monto || 0),
            descripcion: `Reversa de ${original.descripcion || 'movimiento'}${sufijoMotivoRechazo(motivoRechazo)}`,
            creadoPorId: reversadoPorId || original.creadoPorId,
            aprobadoPorId: reversadoPorId || undefined,
            tipoReferencia: original.tipoReferencia || 'PRESTAMO',
            referenciaId: reversaReferenciaId,
          },
          select: { id: true },
        });
        transaccionReversaIds.push(reversa.id);
      } catch (error) {
        this.logger.error(
          `Error creando reversa de transacción ${original.id}:`,
          error,
        );
        throw new BadRequestException(
          `No se pudo crear reversa de transacción: ${(error as Error).message}`,
        );
      }
    }

    // Reversa de journals
    for (const original of journalsOriginales) {
      if (!Array.isArray(original.lines)) continue;

      const reversaReferenceType = 'AJUSTE';
      const reversaReferenceId = `REVERSA:${original.id}`;

      // Validar idempotencia: verificar si ya existe reversa
      const existingReversa = await tx.journalEntry.findFirst({
        where: {
          referenceType: reversaReferenceType,
          referenceId: reversaReferenceId,
        },
        select: { id: true },
      });

      if (existingReversa?.id) {
        this.logger.log(
          `Reversa de journal ${original.id} ya existe, saltando`,
        );
        journalEntryReversaIds.push(existingReversa.id);
        continue;
      }

      try {
        const reversalLines = original.lines
          .map((line) => {
            const debit = Number(line.debitAmount || 0);
            const credit = Number(line.creditAmount || 0);
            const cajaDelta =
              line.cajaId && (debit > 0 || credit > 0)
                ? credit - debit
                : undefined;

            return {
              accountCode: line.accountCode,
              debitAmount: credit > 0 ? credit : undefined,
              creditAmount: debit > 0 ? debit : undefined,
              cajaId: line.cajaId || undefined,
              cajaDelta,
            };
          })
          .filter(
            (line) =>
              Number(line.debitAmount || 0) > 0 ||
              Number(line.creditAmount || 0) > 0,
          );

        for (const line of reversalLines) {
          const cajaDelta = Number(line.cajaDelta || 0);
          if (!line.cajaId || cajaDelta >= 0) continue;

          const caja = await tx.caja.findUnique({
            where: { id: line.cajaId },
            select: { nombre: true, saldoActual: true },
          });
          const saldoActual = Number(caja?.saldoActual || 0);
          const montoRequerido = Math.abs(cajaDelta);

          if (saldoActual < montoRequerido) {
            const label =
              original.referenceType === 'VENTA_ARTICULO'
                ? 'devolver la cuota inicial del crédito de artículo'
                : 'reversar el movimiento de caja';
            throw new BadRequestException(
              `No se puede rechazar esta solicitud porque debe ${label} por $${montoRequerido.toLocaleString('es-CO')} desde la caja ${caja?.nombre || line.cajaId}, pero el saldo actual es $${saldoActual.toLocaleString('es-CO')}. Primero ingrese saldo suficiente a esa caja o gestione el reintegro manual antes de rechazar.`,
            );
          }
        }

        const reversa = await this.ledgerService.registrarAsiento(
          {
            referenceType: reversaReferenceType,
            referenceId: reversaReferenceId,
            description: `Reversa de asiento ${original.referenceType || ''} ${original.referenceId || ''}${sufijoMotivoRechazo(motivoRechazo)}`,
            createdBy: reversadoPorId || original.createdBy,
            lines: reversalLines,
          },
          tx,
        );
        if (reversa?.id) journalEntryReversaIds.push(reversa.id);
      } catch (error) {
        if (error instanceof BadRequestException) {
          throw error;
        }
        this.logger.error(
          `Error creando reversa de journal ${original.id}:`,
          error,
        );
        throw new BadRequestException(
          'No se pudo deshacer el movimiento contable, así que la operación se ' +
            'canceló completa y nada quedó a medias. Vuelva a intentarlo; si ' +
            'sigue pasando, repórtelo. ' +
            `Detalle: ${(error as Error)?.message || 'sin detalle'}`,
        );
      }
    }

    return { transaccionReversaIds, journalEntryReversaIds };
  }

  private async reaplicarPrestamoProvisionalRevertido(
    tx: TransaccionPrisma,
    approval: Aprobacion,
    userId: string,
    notas?: string,
  ) {
    const efectoAnterior = await tx.efectoProvisional.findFirst({
      where: { aprobacionId: approval.id },
      orderBy: { creadoEn: 'desc' },
    });

    if (!efectoAnterior || efectoAnterior.estado !== 'REVERTIDO') {
      return null;
    }

    const rollbackData = objetoDeJson(efectoAnterior.rollbackData);
    // `rollbackData` viene de un campo Json, asi que su TIPO admite objetos, y
    // `String(objeto)` daria "[object Object]", que es truthy: el guard de abajo lo
    // dejaria pasar y se seguiria con un id inventado.
    //
    // Hoy eso no puede pasar: se rastrearon los escritores y los dos que llenan
    // `prestamoId` y `cuotaId` guardan `prestamo.id` y `cuota.id`, que son texto.
    // Asi que esto no arregla un fallo, cierra la puerta: `textoDeJson` devuelve
    // undefined cuando el valor no es texto ni numero, y entonces el guard salta
    // en vez de dejar pasar basura. Es lo que pide la regla no-base-to-string.
    const prestamoId =
      textoDeJson(rollbackData.prestamoId) || approval.referenciaId || '';
    if (!prestamoId) {
      throw new BadRequestException('La aprobación no tiene préstamo asociado');
    }

    await tx.prestamo.update({
      where: { id: prestamoId },
      data: {
        estado: EstadoPrestamo.PENDIENTE_APROBACION,
        estadoAprobacion: EstadoAprobacion.PENDIENTE,
        eliminadoEn: null,
        aprobadoPorId: null,
      },
    });

    await tx.cuota.updateMany({
      where: { prestamoId },
      data: {
        estado: EstadoCuota.PENDIENTE,
        montoPagado: 0,
        fechaPago: null,
      },
    });

    if (rollbackData.asignacionRutaId) {
      await tx.asignacionRuta.updateMany({
        where: { id: textoDeJson(rollbackData.asignacionRutaId) },
        data: { activa: true },
      });
    }

    if (rollbackData.stockDescontado && rollbackData.productoId) {
      // Las unidades que de verdad salieron, no una. El monto del prestamo se
      // cobra por `precio x cantidad`, asi que volver a aplicar el descuento
      // con un 1 fijo dejaba stock de sobra en el sistema que no esta en bodega.
      await tx.producto.update({
        where: { id: textoDeJson(rollbackData.productoId) },
        data: {
          stock: { decrement: unidadesDeJson(rollbackData.cantidadProducto) },
        },
      });
    }

    const transaccionIds: string[] = [];
    const journalEntryIds: string[] = [];

    for (const transaccionId of textosDeJson(rollbackData.transaccionIds)) {
      const original = await tx.transaccion.findUnique?.({
        where: { id: transaccionId },
      });
      if (!original?.id) continue;

      const nueva = await tx.transaccion.create({
        data: {
          numeroTransaccion: this.generarNumeroTransaccion('REP'),
          cajaId: original.cajaId,
          tipo: original.tipo,
          monto: Number(original.monto || 0),
          descripcion: `Reapertura provisional: ${original.descripcion || 'movimiento'}`,
          creadoPorId: userId,
          tipoReferencia: original.tipoReferencia,
          referenciaId: original.referenciaId,
        },
        select: { id: true },
      });
      transaccionIds.push(nueva.id);
    }

    const originalJournalIds = [
      ...textosDeJson(rollbackData.journalEntryIds),
      ...textosDeJson(rollbackData.journalReferenceIds),
    ];
    for (const journalEntryId of originalJournalIds) {
      const original = await tx.journalEntry.findUnique?.({
        where: { id: journalEntryId },
        include: { lines: true },
      });
      if (!original?.id || !Array.isArray(original.lines)) continue;

      const nuevo = await this.ledgerService.registrarAsiento(
        {
          referenceType: 'AJUSTE',
          referenceId: `REAPERTURA:${original.id}`,
          description: `Reapertura provisional de ${original.referenceType || ''} ${original.referenceId || ''}${sufijoMotivoRechazo(notas)}`,
          createdBy: userId,
          lines: original.lines
            .map((line) => {
              const debit = Number(line.debitAmount || 0);
              const credit = Number(line.creditAmount || 0);
              return {
                accountCode: line.accountCode,
                debitAmount: debit > 0 ? debit : undefined,
                creditAmount: credit > 0 ? credit : undefined,
                cajaId: line.cajaId || undefined,
                cajaDelta:
                  line.cajaId && (debit > 0 || credit > 0)
                    ? debit - credit
                    : undefined,
              };
            })
            .filter(
              (line) =>
                Number(line.debitAmount || 0) > 0 ||
                Number(line.creditAmount || 0) > 0,
            ),
        },
        tx,
      );
      if (nuevo?.id) journalEntryIds.push(nuevo.id);
    }

    return tx.efectoProvisional.create({
      data: {
        aprobacionId: approval.id,
        tipoAccion: 'NUEVO_PRESTAMO',
        tipoEntidad: 'Prestamo',
        entidadId: prestamoId,
        estado: 'PENDIENTE_REVISION',
        snapshotAntes: { efectoAnteriorId: efectoAnterior.id },
        snapshotDespues: { reapertura: true },
        rollbackData: {
          ...rollbackData,
          transaccionIds,
          journalEntryIds,
          journalReferenceIds: journalEntryIds,
          efectoAnteriorId: efectoAnterior.id,
          reaperturaPorId: userId,
        },
        entidadesAfectadas: {
          prestamoId,
          cuotaIds: rollbackData.cuotaIds || [],
          aprobacionId: approval.id,
        },
        aplicadoPorId: userId,
      },
    });
  }

  private async rejectLoanDirecto(
    tx: TransaccionPrisma,
    approval: Aprobacion,
    rechazadoPorId?: string,
    _motivoRechazo?: string,
  ) {
    if (!approval.referenciaId) {
      throw new BadRequestException('La aprobación no tiene préstamo asociado');
    }

    const prestamoRechazado = await tx.prestamo.update({
      where: { id: approval.referenciaId },
      data: {
        estadoAprobacion: EstadoAprobacion.RECHAZADO,
        aprobadoPorId: rechazadoPorId || undefined,
        eliminadoEn: new Date(),
      },
      include: { producto: true },
    });

    await tx.cuota.updateMany({
      where: { prestamoId: approval.referenciaId },
      data: {
        estado: EstadoCuota.PENDIENTE,
        montoPagado: 0,
        fechaPago: null,
      },
    });

    if (prestamoRechazado.productoId) {
      try {
        // Se devuelven las unidades que se financiaron. Con un 1 fijo, un
        // credito de tres telefonos rechazado dejaba dos fuera del inventario.
        await tx.producto.update({
          where: { id: prestamoRechazado.productoId },
          data: {
            stock: {
              increment: unidadesDeJson(prestamoRechazado.cantidadProducto),
            },
          },
        });
      } catch (e) {
        this.logger.warn(
          `No se pudo restablecer stock al rechazar el préstamo ${approval.referenciaId}:`,
          e,
        );
      }
    }
  }

  private async revertirPrestamoProvisional(
    tx: TransaccionPrisma,
    approval: Aprobacion,
    efecto: EfectoProvisional,
    rechazadoPorId?: string,
    motivoRechazo?: string,
  ) {
    // Validar idempotencia
    if (efecto.estado === 'REVERTIDO') {
      this.logger.log(
        `Efecto provisional ${efecto.id} ya está revertido, retornando idempotente`,
      );
      return;
    }

    // `objetoDeJson` y no `|| {}`: al declarar `efecto: EfectoProvisional`, Prisma tipa
    // `rollbackData` como JsonValue, que puede ser texto o numero, y leerle campos deja
    // de compilar. El helper que ya existe en el repo devuelve un objeto de valores Json
    // y es lo que usan los otros dos sitios que leen este mismo campo.
    const rollbackData = objetoDeJson(efecto?.rollbackData);
    // `textoDeJson` y no `String(...)`: el valor sale de un campo Json y su tipo admite
    // objetos, sobre los que `String` daria "[object Object]" —truthy— y el guard de
    // abajo lo dejaria pasar. Es la misma regla que ya se aplico en los otros dos sitios
    // que leen rollbackData.
    const prestamoId =
      textoDeJson(rollbackData.prestamoId) || approval.referenciaId || '';

    if (!prestamoId) {
      throw new BadRequestException('La aprobación no tiene préstamo asociado');
    }

    // Validar que el préstamo existe
    const prestamo = await tx.prestamo.findUnique({
      where: { id: prestamoId },
      select: { id: true, productoId: true },
    });

    if (!prestamo?.id) {
      throw new NotFoundException(`Préstamo ${prestamoId} no encontrado`);
    }

    // Resolver transacciones originales con fallback
    const transaccionIds = textosDeJson(rollbackData.transaccionIds);

    let transaccionesOriginales: Prisma.TransaccionGetPayload<{
      select: typeof ApprovalsService.SELECCION_TRANSACCION_ROLLBACK;
    }>[] = [];

    if (transaccionIds.length > 0) {
      transaccionesOriginales = await tx.transaccion.findMany({
        where: { id: { in: transaccionIds } },
        select: ApprovalsService.SELECCION_TRANSACCION_ROLLBACK,
      });
    }

    if (transaccionesOriginales.length === 0) {
      transaccionesOriginales = await tx.transaccion.findMany({
        where: {
          tipoReferencia: 'PRESTAMO',
          referenciaId: prestamoId,
          tipo: TipoTransaccion.EGRESO,
        },
        select: ApprovalsService.SELECCION_TRANSACCION_ROLLBACK,
      });
    }

    // Resolver journals originales con fallback
    const journalEntryIds = [
      ...textosDeJson(rollbackData.journalEntryIds),
      ...textosDeJson(rollbackData.journalReferenceIds),
    ];

    let journalsOriginales: Prisma.JournalEntryGetPayload<{
      include: { lines: true };
    }>[] = [];

    if (journalEntryIds.length > 0) {
      journalsOriginales = await tx.journalEntry.findMany({
        where: { id: { in: journalEntryIds } },
        include: { lines: true },
      });
    }

    if (journalsOriginales.length === 0) {
      journalsOriginales = await tx.journalEntry.findMany({
        where: {
          referenceType: 'DESEMBOLSO',
          referenceId: prestamoId,
        },
        include: { lines: true },
      });
    }

    // Validar que existan movimientos originales para revertir
    if (
      transaccionesOriginales.length === 0 &&
      journalsOriginales.length === 0
    ) {
      throw new BadRequestException(
        `No se encontraron movimientos originales para revertir el préstamo provisional ${prestamoId}`,
      );
    }

    // Validar que exista journal original si hay transacciones
    if (transaccionesOriginales.length > 0 && journalsOriginales.length === 0) {
      throw new BadRequestException(
        `No se encontró el asiento contable original del desembolso para el préstamo ${prestamoId}. No se puede revertir caja de forma segura.`,
      );
    }

    const reversas = await this.crearReversasPrestamoProvisionalRobusto(
      tx,
      rollbackData,
      transaccionesOriginales,
      journalsOriginales,
      rechazadoPorId,
      motivoRechazo,
    );

    const prestamoRechazado = await tx.prestamo.update({
      where: { id: prestamoId },
      data: {
        estadoAprobacion: EstadoAprobacion.RECHAZADO,
        aprobadoPorId: rechazadoPorId || undefined,
        eliminadoEn: new Date(),
      },
      include: { producto: true },
    });

    await tx.cuota.updateMany({
      where: { prestamoId },
      data: {
        estado: EstadoCuota.PENDIENTE,
        montoPagado: 0,
        fechaPago: null,
      },
    });

    if (rollbackData.asignacionRutaId) {
      await tx.asignacionRuta.updateMany({
        where: { id: textoDeJson(rollbackData.asignacionRutaId) },
        data: { activa: false },
      });
    }

    if (rollbackData.stockDescontado && prestamoRechazado.productoId) {
      // Las unidades que salieron. El prestamo las trae en su columna; el
      // `rollbackData` es el respaldo para los efectos guardados antes de que
      // la columna existiera.
      await tx.producto.update({
        where: { id: prestamoRechazado.productoId },
        data: {
          stock: {
            increment: unidadesDeJson(
              prestamoRechazado.cantidadProducto ??
                rollbackData.cantidadProducto,
            ),
          },
        },
      });
    }

    await tx.efectoProvisional.update({
      where: { id: efecto.id },
      data: {
        estado: 'REVERTIDO',
        revertidoEn: new Date(),
        motivoReversion: motivoRechazo || 'Solicitud rechazada',
        rollbackData: {
          ...rollbackData,
          ...reversas,
        },
      },
    });
  }

  private async rejectReprogramacionCuota(
    approval: Aprobacion,
    // Admite null a proposito: `cargarEfectoProvisionalPendiente` puede no encontrarlo, y
    // la primera linea del cuerpo ya lo comprueba y lanza. Declararlo sin null obligaria
    // a mover ese guarda al llamador y perderia el mensaje que explica que falto.
    efectoProvisional: EfectoProvisional | null,
    rechazadoPorId?: string,
    motivoRechazo?: string,
  ) {
    if (!efectoProvisional) {
      throw new BadRequestException(
        'No se encontró efecto provisional para revertir la reprogramación',
      );
    }

    if (efectoProvisional.estado !== 'PENDIENTE_REVISION') {
      throw new BadRequestException('El efecto provisional ya fue procesado');
    }

    const rollbackData = objetoDeJson(efectoProvisional.rollbackData);

    // Igual que en `confirmarEfectoProvisional`: el tipo admite un objeto que
    // pasaria el guard como "[object Object]". Ningun escritor actual lo hace.
    const cuotaId =
      textoDeJson(rollbackData.cuotaId) || approval.referenciaId || '';

    if (!cuotaId) {
      throw new BadRequestException(
        'La solicitud de reprogramación no tiene cuota asociada',
      );
    }

    // Se captura el texto antes: la comprobacion de verdad es "es un texto", no "es
    // truthy", y `new Date(undefined)` no existe como sobrecarga.
    const textoFechaOriginal = textoDeJson(
      rollbackData.fechaVencimientoOriginal,
    );
    const fechaVencimientoOriginal = textoFechaOriginal
      ? new Date(textoFechaOriginal)
      : null;

    if (
      !fechaVencimientoOriginal ||
      Number.isNaN(fechaVencimientoOriginal.getTime())
    ) {
      throw new BadRequestException(
        'La solicitud no contiene una fecha original válida para revertir',
      );
    }

    const fechaOperativaOriginal =
      typeof rollbackData.fechaOperativaOriginal === 'string'
        ? rollbackData.fechaOperativaOriginal
        : null;

    const registroVisitaAnterior = objetoDeJson(
      rollbackData.registroVisitaAnterior,
    );
    const debeRevertirRegistroVisita =
      rollbackData.origenGestion === 'CIERRE_PENDIENTE' &&
      fechaOperativaOriginal;

    let autoConfirmada = false;

    await this.prisma.$transaction(async (tx) => {
      // La cuota se bloquea y se relee dentro de la transacción: un pago que
      // confirme en medio quedaría cobrada y esta reversión le restauraría la
      // fecha y el estado de vencida encima (lost update).
      const referencia = await tx.cuota.findUnique({
        where: { id: cuotaId },
        select: { prestamoId: true },
      });
      if (!referencia) {
        throw new BadRequestException('La cuota ya no existe');
      }
      await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${referencia.prestamoId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "cuotas" WHERE id = ${cuotaId} FOR UPDATE`;

      const cuotaActual = await tx.cuota.findUniqueOrThrow({
        where: { id: cuotaId },
        select: {
          id: true,
          prestamoId: true,
          fechaVencimiento: true,
          fechaVencimientoProrroga: true,
          estado: true,
        },
      });

      if (cuotaActual.estado === EstadoCuota.PAGADA) {
        /*
         * La cuota ya se cobró con la fecha reprogramada: revertirla
         * restauraría un vencimiento que el pago ya no respeta y falsearía el
         * historial. Antes esto lanzaba y la solicitud quedaba PENDIENTE para
         * siempre —ni se podía rechazar ni quedaba claro que aprobarla era la
         * salida—. Como el efecto provisional ya surtió efecto real, la
         * resolución correcta es confirmarlo: la reprogramación queda
         * aprobada, auditada como automática y notificada como tal.
         */
        const claimedAuto = await tx.aprobacion.updateMany({
          where: {
            id: approval.id,
            estado: EstadoAprobacion.PENDIENTE,
          },
          data: {
            estado: EstadoAprobacion.APROBADO,
            aprobadoPorId: rechazadoPorId || undefined,
            comentarios:
              'Confirmada automáticamente al rechazar: la cuota ya fue pagada y su fecha no se puede revertir.',
            revisadoEn: new Date(),
          },
        });

        if (claimedAuto.count !== 1) {
          throw new BadRequestException(
            'Esta solicitud ya fue tomada por otro usuario',
          );
        }

        await this.confirmarEfectoProvisional(tx, efectoProvisional);

        await this.auditarDecisionAprobacion(
          approval,
          'APROBADA',
          rechazadoPorId,
          {
            autoConfirmadaPorCuotaPagada: true,
            motivoRechazoIntentado: motivoRechazo ?? null,
            via: 'reprogramacion_cuota',
          },
          tx,
        );

        autoConfirmada = true;
        return;
      }

      /*
       * La reprogramación escribe sobre el vencimiento EFECTIVO: la prórroga
       * cuando existe, el vencimiento base si no. La reversa restaura el mismo
       * campo que se movió (`movioProrroga` en rollbackData; ausente en
       * solicitudes anteriores al cambio, que siempre movieron la base).
       */
      const movioProrroga = rollbackData.movioProrroga === true;
      const fechaProrrogaOriginalTexto = textoDeJson(
        rollbackData.fechaVencimientoProrrogaOriginal,
      );
      const fechaProrrogaOriginal = fechaProrrogaOriginalTexto
        ? new Date(fechaProrrogaOriginalTexto)
        : null;

      const textoFechaNueva = textoDeJson(rollbackData.fechaVencimientoNueva);
      const fechaNuevaEsperada = textoFechaNueva
        ? new Date(textoFechaNueva)
        : null;

      if (fechaNuevaEsperada && !Number.isNaN(fechaNuevaEsperada.getTime())) {
        const fechaMovida = movioProrroga
          ? cuotaActual.fechaVencimientoProrroga
          : cuotaActual.fechaVencimiento;
        const actualMs = fechaMovida ? new Date(fechaMovida).getTime() : NaN;
        const esperadaMs = fechaNuevaEsperada.getTime();

        if (actualMs !== esperadaMs) {
          this.logger.warn(
            `La cuota ${cuotaId} fue modificada después de la solicitud (esperada: ${fechaNuevaEsperada.toISOString()}, actual: ${cuotaActual.fechaVencimiento}). Revertiendo a fecha original de todas formas.`,
          );
        }
      }

      const claimed = await tx.aprobacion.updateMany({
        where: {
          id: approval.id,
          estado: EstadoAprobacion.PENDIENTE,
        },
        data: {
          estado: EstadoAprobacion.RECHAZADO,
          aprobadoPorId: rechazadoPorId || undefined,
          comentarios: motivoRechazo || 'Rechazado sin motivo especificado',
          revisadoEn: new Date(),
        },
      });

      if (claimed.count !== 1) {
        throw new BadRequestException(
          'Esta solicitud ya fue tomada por otro usuario',
        );
      }

      // La reprogramación devuelve la fecha Y el estado originales (una cuota
      // VENCIDA reprogramada quedó PENDIENTE). El estado solo se restaura si
      // la cuota sigue en el estado que dejó la reprogramación.
      const estadoOriginal = textoDeJson(rollbackData.estadoOriginal);
      const estadoQueDejoLaReprogramacion =
        estadoOriginal === 'VENCIDA' ? 'PENDIENTE' : estadoOriginal;
      const restaurarEstado =
        estadoOriginal && cuotaActual.estado === estadoQueDejoLaReprogramacion
          ? { estado: estadoOriginal as EstadoCuota }
          : {};
      await tx.cuota.update({
        where: { id: cuotaId },
        data: {
          ...(movioProrroga
            ? { fechaVencimientoProrroga: fechaProrrogaOriginal }
            : { fechaVencimiento: fechaVencimientoOriginal }),
          ...restaurarEstado,
        },
      });

      // La cuota vuelve a contar (o no) como vencida según su fecha original:
      // el estado del crédito y el riesgo del cliente se recalculan aquí, no
      // en la corrida de las 6 a. m.
      const prestamo = await tx.prestamo.findUnique({
        where: { id: cuotaActual.prestamoId },
        select: { estado: true, clienteId: true },
      });
      if (prestamo) {
        const cuotas = await tx.cuota.findMany({
          where: { prestamoId: cuotaActual.prestamoId },
          select: {
            estado: true,
            fechaVencimiento: true,
            fechaVencimientoProrroga: true,
          },
        });
        const hoyKey = getBogotaDayKey(new Date());
        const cuotasVencidas = cuotas.filter((c) =>
          cuotaVencidaEn(c, hoyKey),
        ).length;
        const estadoEfectivo = estadoEfectivoCredito(
          prestamo.estado,
          cuotasVencidas,
        );
        if (estadoEfectivo !== prestamo.estado) {
          await tx.prestamo.update({
            where: { id: cuotaActual.prestamoId },
            data: { estado: estadoEfectivo },
          });
        }
        await recalcularResumenMoraCliente(tx, prestamo.clienteId);
      }

      if (debeRevertirRegistroVisita && rollbackData.rutaIdOriginal) {
        const rutaIdOriginal = textoDeJson(rollbackData.rutaIdOriginal);

        if (registroVisitaAnterior?.id) {
          await tx.registroVisita.update({
            where: { id: textoDeJson(registroVisitaAnterior.id) },
            data: {
              // Salen de una columna Json, asi que llegan como `unknown`. Los dos anulables
              // conservan el null en vez de convertirse en el texto "null".
              estadoVisita:
                textoDeJson(registroVisitaAnterior.estadoVisita) ?? '',
              notas:
                registroVisitaAnterior.notas == null
                  ? null
                  : textoDeJson(registroVisitaAnterior.notas),
              prestamoId:
                registroVisitaAnterior.prestamoId == null
                  ? null
                  : textoDeJson(registroVisitaAnterior.prestamoId),
              cobradorId: textoDeJson(registroVisitaAnterior.cobradorId) ?? '',
            },
          });
        } else {
          await tx.registroVisita.deleteMany({
            where: {
              rutaId: rutaIdOriginal,
              clienteId: String(rollbackData.clienteId),
              fechaVisita: fechaOperativaOriginal,
            },
          });
        }
      }

      await tx.efectoProvisional.update({
        where: { id: efectoProvisional.id },
        data: {
          estado: 'REVERTIDO',
          revertidoEn: new Date(),
          motivoReversion: motivoRechazo || 'Reprogramación rechazada',
        },
      });

      // La decisión queda auditada dentro de la misma transacción que
      // revierte la cuota: si el insert falla, nada quedó a medias.
      await this.auditarDecisionAprobacion(
        approval,
        'RECHAZADA',
        rechazadoPorId,
        { motivoRechazo: motivoRechazo ?? null, via: 'reprogramacion_cuota' },
        tx,
      );
    });

    const datos =
      typeof approval.datosSolicitud === 'string'
        ? JSON.parse(approval.datosSolicitud)
        : approval.datosSolicitud || {};

    const clienteNombre = datos.clienteNombre || datos.cliente || '';
    const accionCuota = autoConfirmada
      ? 'REPROGRAMACION_APROBADA'
      : 'REPROGRAMACION_RECHAZADA';

    try {
      await this.notificacionesService.create({
        usuarioId: approval.solicitadoPorId,
        titulo: autoConfirmada
          ? 'Reprogramación confirmada'
          : 'Reprogramación rechazada',
        mensaje: autoConfirmada
          ? `La reprogramación de la cuota del cliente ${clienteNombre} quedó confirmada: la cuota ya fue pagada con la nueva fecha y no se puede revertir.`
          : `La reprogramación de la cuota del cliente ${clienteNombre} fue rechazada y revertida.${
              motivoRechazo ? ` Motivo: ${motivoRechazo}` : ''
            }`,
        tipo: accionCuota,
        entidad: 'Aprobacion',
        entidadId: approval.id,
        metadata: {
          tipoAprobacion: 'REPROGRAMACION_CUOTA',
          estadoAprobacion: autoConfirmada ? 'APROBADO' : 'RECHAZADO',
          ...(autoConfirmada
            ? { autoConfirmadaPorCuotaPagada: true }
            : { motivoRechazo: motivoRechazo || undefined }),
          prestamoId: rollbackData.prestamoId || datos.prestamoId,
          cuotaId: rollbackData.cuotaId || datos.cuotaId,
        },
      });
    } catch {
      // No interrumpir la resolución si falla la notificación
    }

    this.notificacionesGateway.broadcastAprobacionesActualizadas({
      accion: autoConfirmada ? 'APROBAR' : 'RECHAZAR',
      aprobacionId: approval.id,
      tipoAprobacion: approval.tipoAprobacion,
    });

    this.notificacionesGateway.broadcastRutasActualizadas({
      accion: accionCuota,
      prestamoId: rollbackData.prestamoId,
      cuotaId: rollbackData.cuotaId || approval.referenciaId,
    });

    this.notificacionesGateway.broadcastPrestamosActualizados({
      accion: accionCuota,
      prestamoId: rollbackData.prestamoId,
      cuotaId: rollbackData.cuotaId || approval.referenciaId,
    });

    this.notificacionesGateway.broadcastDashboardsActualizados({
      origen: 'REPROGRAMACION_CUOTA',
    });

    return {
      success: true,
      message: autoConfirmada
        ? 'La cuota ya fue pagada: la reprogramación quedó confirmada.'
        : 'Reprogramación rechazada y revertida',
    };
  }

  /**
   * La decisión sobre una solicitud queda en Auditorías una sola vez, con el
   * actor real (quien aprobó/rechazó/confirmó), no con el solicitante. El
   * efecto de dominio puede tener su propia auditoría; esta registra la
   * decisión misma: quién, cuándo, sobre qué solicitud y con qué motivo.
   *
   * Se llama DENTRO de la transacción del efecto siempre que exista una: si
   * el insert falla, la operación completa revierte y nunca queda una
   * aprobación exitosa sin auditoría ni una auditoría de algo que no pasó.
   * Fuera de transacción (cliente suelto) un fallo sí se propaga: el caller
   * decide si la operación ya estaba confirmada.
   */
  private async auditarDecisionAprobacion(
    approval: Aprobacion,
    decision: 'APROBADA' | 'RECHAZADA' | 'CONFIRMADA' | 'REVERTIDA',
    actorId: string | undefined,
    extra?: Record<string, unknown>,
    db: TransaccionPrisma = this.prisma,
  ) {
    if (!actorId) return;
    const actor = await db.usuario.findUnique({
      where: { id: actorId },
      select: { rol: true },
    });
    await db.registroAuditoria.create({
      data: {
        usuarioId: actorId,
        rolUsuario: actor?.rol ?? null,
        accion: `APROBACION_${decision}`,
        entidad: 'Aprobacion',
        entidadId: approval.id,
        valoresAnteriores: {
          estado: approval.estado,
          tipoAprobacion: approval.tipoAprobacion,
          solicitadoPorId: approval.solicitadoPorId,
        },
        valoresNuevos: {
          tipoAprobacion: approval.tipoAprobacion,
          estado: estadoResultadoAprobacion(decision),
          referenciaId: approval.referenciaId,
          tablaReferencia: approval.tablaReferencia,
          solicitadoPorId: approval.solicitadoPorId,
          decisionPorId: actorId,
          ...extra,
        },
      },
    });
  }

  async approveItem(
    id: string,
    _type: TipoAprobacion,
    aprobadoPorId?: string,
    notas?: string,
    editedData?: Record<string, unknown>,
    actorRol?: string,
  ) {
    const approval = await this.prisma.aprobacion.findUnique({
      where: { id },
    });

    if (!approval) {
      throw new NotFoundException('Aprobación no encontrada');
    }

    await this.assertActorPuedeResolverAprobacion(approval, {
      id: aprobadoPorId,
      rol: actorRol,
    });

    // Segregación de funciones: nadie aprueba su propia solicitud (cuatro
    // ojos). El SUPER_ADMINISTRADOR queda como escape para no bloquear una
    // operación donde sea el único aprobador posible.
    if (aprobadoPorId && approval.solicitadoPorId === aprobadoPorId) {
      const aprobador = await this.prisma.usuario.findUnique({
        where: { id: aprobadoPorId },
        select: { rol: true },
      });
      if (aprobador?.rol !== RolUsuario.SUPER_ADMINISTRADOR) {
        throw new ForbiddenException(
          'No puedes aprobar tu propia solicitud. Debe revisarla otra persona.',
        );
      }
    }

    if (approval.estado !== EstadoAprobacion.PENDIENTE) {
      throw new BadRequestException(
        `Esta solicitud ya fue procesada (estado: ${approval.estado})`,
      );
    }

    const efectoProvisional = await this.cargarEfectoProvisionalPendiente(
      this.prisma,
      id,
    );

    if (approval.tipoAprobacion === TipoAprobacion.REPROGRAMACION_CUOTA) {
      if (!efectoProvisional) {
        throw new BadRequestException(
          'No se encontró efecto provisional para confirmar la reprogramación',
        );
      }

      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.aprobacion.updateMany({
          where: {
            id,
            estado: EstadoAprobacion.PENDIENTE,
          },
          data: {
            estado: EstadoAprobacion.APROBADO,
            aprobadoPorId: aprobadoPorId || undefined,
            comentarios: notas || undefined,
            datosAprobados: editedData || undefined,
            revisadoEn: new Date(),
          },
        });

        if (claimed.count !== 1) {
          throw new BadRequestException(
            'Esta solicitud ya fue tomada por otro usuario',
          );
        }

        await this.confirmarEfectoProvisional(tx, efectoProvisional);

        await this.auditarDecisionAprobacion(
          approval,
          'APROBADA',
          aprobadoPorId,
          { notas: notas ?? null, via: 'reprogramacion_cuota' },
          tx,
        );
      });

      const rollbackData = objetoDeJson(efectoProvisional.rollbackData);

      this.notificacionesGateway.broadcastAprobacionesActualizadas({
        accion: 'APROBAR',
        aprobacionId: id,
        tipoAprobacion: approval.tipoAprobacion,
      });

      this.notificacionesGateway.broadcastRutasActualizadas({
        accion: 'REPROGRAMACION_APROBADA',
        prestamoId: rollbackData.prestamoId,
        cuotaId: rollbackData.cuotaId || approval.referenciaId,
      });

      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'REPROGRAMACION_APROBADA',
        prestamoId: rollbackData.prestamoId,
        cuotaId: rollbackData.cuotaId || approval.referenciaId,
      });

      this.notificacionesGateway.broadcastDashboardsActualizados({
        origen: 'REPROGRAMACION_CUOTA',
      });

      return {
        success: true,
        message: 'Reprogramación aprobada',
      };
    }

    if (
      efectoProvisional &&
      approval.tipoAprobacion === TipoAprobacion.NUEVO_PRESTAMO
    ) {
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.aprobacion.updateMany({
          where: {
            id,
            estado: EstadoAprobacion.PENDIENTE,
          },
          data: {
            estado: EstadoAprobacion.APROBADO,
            aprobadoPorId: aprobadoPorId || undefined,
            comentarios: notas || undefined,
            datosAprobados: editedData || undefined,
            revisadoEn: new Date(),
          },
        });

        if (claimed.count !== 1) {
          throw new BadRequestException(
            'Esta solicitud ya fue tomada por otro usuario',
          );
        }

        await this.confirmarPrestamoProvisional(tx, approval, aprobadoPorId);
        await this.confirmarEfectoProvisional(tx, efectoProvisional);

        await this.auditarDecisionAprobacion(
          approval,
          'APROBADA',
          aprobadoPorId,
          { notas: notas ?? null, via: 'efecto_provisional' },
          tx,
        );
      });

      this.notificacionesGateway.broadcastAprobacionesActualizadas({
        accion: 'APROBAR',
        aprobacionId: id,
        tipoAprobacion: approval.tipoAprobacion,
      });
      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'APROBAR',
        prestamoId: approval.referenciaId,
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({});

      this.logger.log(
        `Aprobación provisional ${id} confirmada por ${aprobadoPorId || 'desconocido'} (tipo: ${approval.tipoAprobacion})`,
      );

      return { success: true, message: 'Aprobación procesada exitosamente' };
    }

    const claimed = await this.prisma.aprobacion.updateMany({
      where: {
        id,
        estado: EstadoAprobacion.PENDIENTE,
      },
      data: {
        estado: EstadoAprobacion.APROBADO,
        aprobadoPorId: aprobadoPorId || undefined,
        comentarios: notas || undefined,
        datosAprobados: editedData || undefined,
        revisadoEn: new Date(),
      },
    });

    if (claimed.count !== 1) {
      throw new BadRequestException(
        'Esta solicitud ya fue tomada por otro usuario',
      );
    }

    /*
     * La auditoría de la decision viaja dentro de la transacción del efecto:
     * si el insert falla, la aprobación y su efecto revierten juntos y la
     * solicitud puede reintentarse; nunca queda una aprobación exitosa sin
     * auditoría ni una auditoría de algo que no pasó.
     */
    const auditarAprobacion = (tx: TransaccionPrisma) =>
      this.auditarDecisionAprobacion(
        approval,
        'APROBADA',
        aprobadoPorId,
        { notas: notas ?? null },
        tx,
      );

    try {
      switch (approval.tipoAprobacion) {
        case TipoAprobacion.NUEVO_CLIENTE:
          await this.approveNewClient(approval, aprobadoPorId, auditarAprobacion);
          break;
        case TipoAprobacion.NUEVO_PRESTAMO:
          await this.approveNewLoan(
            approval,
            aprobadoPorId,
            editedData,
            auditarAprobacion,
          );
          break;
        case TipoAprobacion.GASTO:
          await this.approveExpense(approval, aprobadoPorId, auditarAprobacion);
          break;
        case TipoAprobacion.SOLICITUD_BASE_EFECTIVO:
          await this.approveCashBase(
            approval,
            aprobadoPorId,
            auditarAprobacion,
          );
          break;
        case TipoAprobacion.PRORROGA_PAGO:
          await this.approvePaymentExtension(
            approval,
            aprobadoPorId,
            auditarAprobacion,
          );
          break;
        case TipoAprobacion.BAJA_POR_PERDIDA:
          await this.approveLoanLoss(
            approval,
            aprobadoPorId,
            editedData,
            auditarAprobacion,
          );
          break;
        case 'PAGO_TRANSFERENCIA':
          await this.approveTransferPayment(
            approval,
            aprobadoPorId,
            auditarAprobacion,
          );
          break;
        default:
          throw new BadRequestException('Tipo de aprobación no soportado');
      }
    } catch (error) {
      await this.prisma.aprobacion.update({
        where: { id },
        data: {
          estado: EstadoAprobacion.PENDIENTE,
          aprobadoPorId: null,
          comentarios: notas
            ? `${notas} | Error al procesar: ${(error as Error).message}`
            : `Error al procesar: ${(error as Error).message}`,
          datosAprobados: undefined,
          revisadoEn: null,
        },
      });
      throw error;
    }

    this.notificacionesGateway.broadcastAprobacionesActualizadas({
      accion: 'APROBAR',
      aprobacionId: id,
      tipoAprobacion: approval.tipoAprobacion,
    });

    this.logger.log(
      `Aprobación ${id} procesada por ${aprobadoPorId || 'desconocido'} (tipo: ${approval.tipoAprobacion})`,
    );

    return { success: true, message: 'Aprobación procesada exitosamente' };
  }

  // `protected` y no `private`: las pruebas ejercitan estos cuatro uno por uno en vez de
  // pasar por `procesarAprobacion`, que ramifica sobre el tipo. Con `private` tenian que
  // llamarlos por `(service as any).approveX(...)`, y asi la firma no se comprobaba en
  // ningun sitio: cambiarle un parametro al metodo no rompia la prueba. `protected` no
  // amplia la API publica -sigue sin poder llamarse desde fuera-, solo deja que la
  // subclase de prueba lo exponga con su firma de verdad.
  protected async approveTransferPayment(
    approval: Aprobacion,
    aprobadoPorId?: string,
    auditoria?: (tx: TransaccionPrisma) => Promise<void>,
  ) {
    const data =
      typeof approval.datosSolicitud === 'string'
        ? JSON.parse(approval.datosSolicitud)
        : approval.datosSolicitud;

    const prestamoId = String(data?.prestamoId || approval.referenciaId || '');
    const requestedCobradorId = String(
      data?.cobradorId || approval.solicitadoPorId || '',
    );
    const montoTotal = Number(data?.montoTotal || approval.montoSolicitud || 0);
    const rawFechaPago = String(data?.fechaPago || '');
    const origenGestion = String(data?.origenGestion || '').trim();
    const fechaOperativaRuta = String(data?.fechaOperativaRuta || '').trim();
    const cuotaId = String(data?.cuotaId || '').trim();
    let tipoRegistro: 'ABONO' | 'PAGO' | undefined;
    if (data?.tipoRegistro === 'ABONO') tipoRegistro = 'ABONO';
    else if (data?.tipoRegistro === 'PAGO') tipoRegistro = 'PAGO';
    const rutaId = String(data?.rutaId || '').trim();
    const esCierrePendiente = origenGestion === 'CIERRE_PENDIENTE';
    const idempotencyKey =
      (data?.idempotencyKey || approval.idempotencyKey || '')
        .toString()
        .trim() || undefined;

    if (!prestamoId || !requestedCobradorId || !montoTotal || montoTotal <= 0) {
      throw new BadRequestException(
        'Datos insuficientes para aprobar pago por transferencia',
      );
    }

    const fechaPagoBogota = (() => {
      if (!rawFechaPago) return new Date(formatBogotaOffsetIso(new Date()));
      const hasTz = /([zZ]|[+-]\d{2}:?\d{2})$/.test(rawFechaPago);
      if (hasTz) return new Date(rawFechaPago);
      if (/^\d{4}-\d{2}-\d{2}$/.test(rawFechaPago)) {
        return new Date(`${rawFechaPago}T00:00:00.000-05:00`);
      }
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(rawFechaPago)) {
        return new Date(`${rawFechaPago}-05:00`);
      }
      return new Date(rawFechaPago);
    })();

    const prestamo = await this.prisma.prestamo.findFirst({
      where: { id: prestamoId, eliminadoEn: null },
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
        cliente: { select: { id: true } },
      },
    });

    if (!prestamo) throw new NotFoundException('Préstamo no encontrado');
    if (!ESTADOS_COBRABLES.some((estado) => estado === prestamo.estado)) {
      throw new BadRequestException(
        `No se puede aplicar pago: préstamo en estado ${prestamo.estado}`,
      );
    }

    const numeroPago = this.generarNumeroPago();

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${prestamoId} FOR UPDATE`;

      const prestamoActual = await tx.prestamo.findFirst({
        where: { id: prestamoId, eliminadoEn: null },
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
          cliente: { select: { id: true } },
        },
      });

      if (!prestamoActual)
        throw new NotFoundException('Préstamo no encontrado');
      if (
        !ESTADOS_COBRABLES.some((estado) => estado === prestamoActual.estado)
      ) {
        throw new BadRequestException(
          `No se puede aplicar pago: préstamo en estado ${prestamoActual.estado}`,
        );
      }
      if (montoTotal > Number(prestamoActual.saldoPendiente || 0)) {
        throw new BadRequestException(
          `El monto del pago (${montoTotal}) no puede ser mayor al saldo pendiente del préstamo (${prestamoActual.saldoPendiente})`,
        );
      }

      const cobradorId = await this.resolvePaymentCobradorForClient(
        tx,
        prestamoActual.clienteId,
        requestedCobradorId,
      );
      if (!cobradorId) {
        throw new BadRequestException(
          'No se pudo determinar el cobrador de la ruta para este pago',
        );
      }

      // Si el plan se agotó o el saldo quedó por encima de lo que las cuotas
      // pendientes absorben, la cuota siguiente nace aquí —dentro de la
      // transacción— para que la transferencia aprobada tenga dónde caer.
      await asegurarCuotaParaSaldoDescubierto(
        tx,
        prestamoActual,
        fechaPagoBogota,
        montoTotal,
      );

      const {
        detallesPago,
        cuotasActualizar,
        capitalTotal,
        interesTotal,
        moraTotal,
        interesCondonado,
        excedenteTotal,
      } = aplicarCobro(prestamoActual, montoTotal, fechaPagoBogota, {
        tipo: tipoRegistro,
        cuotaId: cuotaId || undefined,
        numeroEsperado: Number(data?.cuotaNumeroEsperada || 0),
        cierrePendiente: esCierrePendiente,
      });

      // Pesos enteros: el peso colombiano no tiene centavos y guardar
      // fracciones aquí las arrastraba a la descomposición del pago.
      const interesTotalFinal = pesos(interesTotal);
      const moraTotalFinal = pesos(moraTotal);
      // El excedente no es capital ni interés: queda como saldo a favor del
      // cliente (pasivo 2.4) hasta que el plan se agota y las cuotas del
      // final quedan cortas — ahí se liquida contra ellas.
      const excedenteTotalFinal = pesos(excedenteTotal ?? 0);
      const capitalTotalFinal = pesos(
        montoTotal -
          excedenteTotalFinal -
          interesTotalFinal -
          moraTotalFinal,
      );

      const pago = await tx.pago.create({
        data: {
          numeroPago,
          idempotencyKey,
          clienteId: prestamoActual.clienteId,
          prestamoId: prestamoActual.id,
          cobradorId,
          fechaPago: fechaPagoBogota,
          montoTotal,
          metodoPago: MetodoPago.TRANSFERENCIA,
          tipoRegistro,
          versionAplicacion: prestamoActual.version + 1,
          numeroReferencia: data?.numeroReferencia || null,
          notas: data?.notas || null,
          rutaId: rutaId || undefined,
          fechaOperativaRuta: fechaOperativaRuta || undefined,
          origenGestion: esCierrePendiente ? 'CIERRE_PENDIENTE' : undefined,
          detalles: { create: detallesPago },
        },
        select: { id: true },
      });

      // La visita del día se marca igual que en un pago en efectivo:
      // 'pagado' para PAGO, 'gestionado' para ABONO, y la ausencia queda
      // anulada. Antes solo se corregía el caso CIERRE_PENDIENTE y un cobro
      // por transferencia dejaba la jornada como si el cliente no hubiera
      // pagado.
      const rutaVisitaId =
        rutaId ||
        (
          await tx.asignacionRuta.findFirst({
            where: { clienteId: prestamoActual.clienteId, activa: true },
            select: { rutaId: true },
          })
        )?.rutaId;
      if (rutaVisitaId) {
        const fechaVisitaKey = /^\d{4}-\d{2}-\d{2}$/.test(fechaOperativaRuta)
          ? fechaOperativaRuta
          : getBogotaDayKey(fechaPagoBogota);
        const estadoVisitaPostPago =
          tipoRegistro === 'ABONO' ? 'gestionado' : 'pagado';
        await tx.registroVisita.upsert({
          where: {
            rutaId_clienteId_fechaVisita: {
              rutaId: rutaVisitaId,
              clienteId: prestamoActual.clienteId,
              fechaVisita: fechaVisitaKey,
            },
          },
          create: {
            rutaId: rutaVisitaId,
            clienteId: prestamoActual.clienteId,
            prestamoId: prestamoActual.id,
            cobradorId,
            registradoPorId: aprobadoPorId || approval.solicitadoPorId || null,
            fechaVisita: fechaVisitaKey,
            estadoVisita: estadoVisitaPostPago,
            notas:
              tipoRegistro === 'ABONO'
                ? 'Gestión operativa completada por registro de abono.'
                : 'Gestión operativa completada por registro de pago.',
          },
          update: {
            prestamoId: prestamoActual.id,
            estadoVisita: estadoVisitaPostPago,
            notas:
              tipoRegistro === 'ABONO'
                ? 'Ausencia anulada automáticamente por registro de abono.'
                : 'Ausencia anulada automáticamente por registro de pago.',
            registradoPorId: aprobadoPorId || approval.solicitadoPorId || null,
          },
        });
      }

      for (const upd of cuotasActualizar) {
        await tx.cuota.update({
          where: { id: upd.id },
          data: {
            montoPagado: upd.montoPagado,
            monto: upd.monto,
            montoInteres: upd.montoInteres,
            estado: upd.estado,
            fechaPago:
              upd.estado === EstadoCuota.PAGADA ? fechaPagoBogota : undefined,
          },
        });
      }

      // Actualizar préstamo
      const nuevoSaldo = Math.max(
        0,
        Number(prestamoActual.saldoPendiente || 0) -
          montoTotal -
          interesCondonado,
      );
      const prestamoQuedaPagado = nuevoSaldo <= 0;
      let nuevoEstadoPrestamo: EstadoPrestamo = prestamoActual.estado;
      if (prestamoQuedaPagado) nuevoEstadoPrestamo = EstadoPrestamo.PAGADO;
      else if (prestamoActual.estado === EstadoPrestamo.EN_MORA) {
        const vencidasRestantes = await tx.cuota.count({
          where: { prestamoId: prestamoActual.id, estado: EstadoCuota.VENCIDA },
        });
        if (vencidasRestantes === 0)
          nuevoEstadoPrestamo = EstadoPrestamo.ACTIVO;
      }

      await tx.prestamo.update({
        where: { id: prestamoActual.id },
        data: {
          totalPagado: Number(prestamoActual.totalPagado || 0) + montoTotal,
          capitalPagado:
            Number(prestamoActual.capitalPagado || 0) + capitalTotal,
          interesPagado:
            Number(prestamoActual.interesPagado || 0) + interesTotal,
          interesMoraPagado: { increment: moraTotal },
          interesCondonado:
            interesCondonado > 0 ? { increment: interesCondonado } : undefined,
          saldoPendiente: nuevoSaldo,
          estado: nuevoEstadoPrestamo,
          version: { increment: 1 },
          estadoSincronizacion: 'PENDIENTE',
        },
      });

      /*
       * Crédito cerrado por transferencia: el saldo a favor que quedó en 2.4
       * se liquida contra las cuotas del final que quedaron cortas.
       */
      if (prestamoQuedaPagado) {
        await liquidarExcedenteSiCierra(
          tx,
          { ...prestamoActual, estado: nuevoEstadoPrestamo },
          aprobadoPorId || approval.solicitadoPorId || cobradorId,
          this.ledgerService,
          fechaPagoBogota,
        );
      }

      // El pago ya se aplicó: el riesgo del cliente se recalcula aquí, no en
      // la corrida de las 6 a. m. — la misma regla que el pago en efectivo.
      await recalcularResumenMoraCliente(tx, prestamoActual.clienteId);

      // Registrar transacción en CAJA-BANCO
      const cajaBanco = await this.ensureCajaBanco(tx);
      const numeroTransaccionCaja = this.generarNumeroTransaccion('TRX-IN');
      await tx.transaccion.create({
        data: {
          numeroTransaccion: numeroTransaccionCaja,
          cajaId: cajaBanco.id,
          tipo: TipoTransaccion.INGRESO,
          monto: montoTotal,
          descripcion: `Cobranza ${numeroPago} (Transferencia verificada)`,
          creadoPorId: cobradorId,
          aprobadoPorId: aprobadoPorId || null,
          tipoReferencia: 'PAGO',
          referenciaId: numeroPago,
          fechaTransaccion: fechaPagoBogota,
        },
      });

      // Asiento contable de Partida Doble
      // Débito:  1.1.2 Cuentas Bancarias (Transferencia)
      // Crédito: 1.3.1 Cartera Vigente + 3.1 Intereses + 3.2 Mora
      await this.ledgerService.registrarAsiento(
        {
          referenceType: 'PAGO',
          referenceId: pago.id,
          description: `Pago transferencia verificada ${numeroPago}`,
          createdBy: aprobadoPorId || cobradorId,
          lines: [
            {
              accountCode: '1.1.2', // Cuentas Bancarias
              debitAmount: montoTotal,
              cajaId: cajaBanco.id,
              cajaDelta: montoTotal,
            },
            {
              accountCode: '1.3.1',
              creditAmount: capitalTotalFinal,
            },
            ...(interesTotalFinal > 0
              ? [
                  {
                    accountCode: '3.1',
                    creditAmount: interesTotalFinal,
                  },
                ]
              : []),
            ...(moraTotalFinal > 0
              ? [
                  {
                    accountCode: '3.2',
                    creditAmount: moraTotalFinal,
                  },
                ]
              : []),
            ...(excedenteTotalFinal > 0
              ? [
                  {
                    accountCode: '2.4',
                    creditAmount: excedenteTotalFinal,
                  },
                ]
              : []),
          ],
        },
        tx,
      );

      // Vincular comprobante (si existe) al pago real
      try {
        const comprobante = await tx.multimedia.findFirst({
          where: {
            prestamoId: prestamo.id,
            clienteId: prestamo.clienteId,
            entidad: 'APROBACION',
            tipoContenido: 'COMPROBANTE_TRANSFERENCIA',
            estado: 'ACTIVO',
            eliminadoEn: null,
          },
          orderBy: { creadoEn: 'desc' },
          select: { id: true },
        });
        if (comprobante?.id) {
          await tx.multimedia.update({
            where: { id: comprobante.id },
            data: { pagoId: pago.id },
          });
        }
      } catch {
        // ignore
      }

      await auditoria?.(tx);
    });
  }

  /**
   * Obtener el historial de aprobaciones para una entidad específica
   */
  async getHistory(referenciaId: string, tablaReferencia: string) {
    return this.prisma.aprobacion.findMany({
      where: {
        referenciaId,
        tablaReferencia,
      },
      include: {
        solicitadoPor: {
          select: { nombres: true, apellidos: true },
        },
        aprobadoPor: {
          select: { nombres: true, apellidos: true },
        },
      },
      orderBy: { creadoEn: 'desc' },
    });
  }

  private async reconcilePendingLoansWithoutApproval() {
    const pendingLoans = await this.prisma.prestamo.findMany({
      where: {
        estadoAprobacion: EstadoAprobacion.PENDIENTE,
        estado: EstadoPrestamo.PENDIENTE_APROBACION,
        eliminadoEn: null,
      },
      take: 50,
      orderBy: { creadoEn: 'desc' },
      include: {
        cliente: {
          select: {
            nombres: true,
            apellidos: true,
            dni: true,
            telefono: true,
          },
        },
        producto: {
          select: {
            nombre: true,
          },
        },
      },
    });

    if (pendingLoans.length === 0) return;

    const loanIds = pendingLoans.map((loan) => loan.id);
    const existingApprovals = await this.prisma.aprobacion.findMany({
      where: {
        tipoAprobacion: TipoAprobacion.NUEVO_PRESTAMO,
        tablaReferencia: 'Prestamo',
        referenciaId: { in: loanIds },
        estado: EstadoAprobacion.PENDIENTE,
      },
      select: { referenciaId: true },
    });
    const approvedLoanIds = new Set(
      existingApprovals.map((approval) => approval.referenciaId),
    );

    await Promise.all(
      pendingLoans
        .filter((loan) => !approvedLoanIds.has(loan.id))
        .map((loan) => this.recuperarAprobacionDePrestamo(loan)),
    );
  }

  private async recuperarAprobacionDePrestamo(
    loan: Prisma.PrestamoGetPayload<{
      include: {
        cliente: {
          select: { nombres: true; apellidos: true; dni: true; telefono: true };
        };
        producto: { select: { nombre: true } };
      };
    }>,
  ) {
    const isArticulo = String(loan.tipoPrestamo).toUpperCase() === 'ARTICULO';
    const capital = Number(loan.monto || 0);
    const interesTotal = Number(loan.interesTotal || 0);
    const valorArticulo = Number(loan.precioVentaArticulo || loan.monto || 0);
    const cuotaInicial = Number(loan.cuotaInicial || 0);

    await this.prisma.$transaction(async (tx) => {
      const aprobacion = await tx.aprobacion.create({
        data: {
          tipoAprobacion: TipoAprobacion.NUEVO_PRESTAMO,
          idempotencyKey: loan.idempotencyKey || undefined,
          referenciaId: loan.id,
          tablaReferencia: 'Prestamo',
          solicitadoPorId: loan.creadoPorId,
          montoSolicitud: isArticulo ? valorArticulo : capital,
          estado: EstadoAprobacion.PENDIENTE,
          datosSolicitud: {
          numeroPrestamo: loan.numeroPrestamo,
          cliente:
            `${loan.cliente?.nombres || ''} ${loan.cliente?.apellidos || ''}`.trim(),
          cedula: String(loan.cliente?.dni || ''),
          telefono: String(loan.cliente?.telefono || ''),
          monto: capital,
          montoTotal: capital + interesTotal,
          interesTotal,
          tipo: String(loan.tipoPrestamo),
          tipoPrestamo: String(loan.tipoPrestamo),
          tipoAmortizacion: loan.tipoAmortizacion,
          articulo: loan.producto?.nombre || 'Artículo',
          valorArticulo: isArticulo ? valorArticulo : capital,
          cuotas: Number(loan.cantidadCuotas || 0),
          cantidadCuotas: Number(loan.cantidadCuotas || 0),
          plazoMeses: Number(loan.plazoMeses || 0),
          porcentaje: Number(loan.tasaInteres || 0),
          tasaInteres: Number(loan.tasaInteres || 0),
          frecuenciaPago: String(loan.frecuenciaPago),
          cuotaInicial,
          notas: loan.notas || undefined,
          garantia: loan.garantia || undefined,
          fechaInicio: loan.fechaInicio
            ? formatBogotaOffsetIso(loan.fechaInicio)
            : undefined,
          fechaPrimerCobro: loan.fechaPrimerCobro
            ? formatBogotaOffsetIso(loan.fechaPrimerCobro)
            : undefined,
          recuperadaAutomaticamente: true,
          },
        },
      });
      await auditarSolicitudAprobacion(tx, aprobacion);
    });
  }

  /**
   * Obtener todas las aprobaciones pendientes agrupadas por tipo.
   * Incluye datos del solicitante y montos para el módulo de Revisiones.
   */
  async getPendingApprovals(
    tipo?: TipoAprobacion,
    actor?: { id?: string; rol?: string } | null,
  ) {
    await this.reconcilePendingLoansWithoutApproval();

    const where: Prisma.AprobacionWhereInput = {
      estado: EstadoAprobacion.PENDIENTE,
    };
    if (tipo) where.tipoAprobacion = tipo;

    const pendientes = await this.prisma.aprobacion.findMany({
      where,
      include: {
        solicitadoPor: {
          select: { id: true, nombres: true, apellidos: true, rol: true },
        },
        aprobadoPor: {
          select: { id: true, nombres: true, apellidos: true },
        },
      },
      orderBy: { creadoEn: 'desc' },
    });

    /*
     * El supervisor solo resuelve lo de SUS rutas y el coordinador solo lo de
     * las rutas que coordina. El filtro se hace en lote: primero se recogen
     * las rutas propias y los préstamos referenciados, luego una sola
     * consulta de rutas del actor y una de préstamos, y cada solicitud queda
     * si su ruta resuelta es suya. Las que no se pueden amarrar a una ruta
     * (NUEVO_CLIENTE) no las ve: no hay forma de comprobar a quién
     * pertenecen y quedan para oficina.
     */
    const rolActor = String(actor?.rol || '').toUpperCase();
    const esRolAcotado =
      rolActor === RolUsuario.SUPERVISOR || rolActor === RolUsuario.COORDINADOR;
    let visibles = pendientes;
    if (esRolAcotado && actor?.id) {
      const rutasDelActor = await this.prisma.ruta.findMany({
        where: {
          eliminadoEn: null,
          ...(rolActor === RolUsuario.SUPERVISOR
            ? { supervisorId: actor.id }
            : { coordinadorId: actor.id }),
        },
        select: { id: true },
      });
      const rutasPermitidas = new Set(rutasDelActor.map((r) => r.id));

      const rutaDirecta = new Map<string, string>();
      const prestamoIds = new Set<string>();
      for (const item of pendientes) {
        const datos = objetoDeJson(item.datosSolicitud);
        const rutaIdDatos =
          typeof datos?.rutaId === 'string' ? datos.rutaId.trim() : '';
        if (rutaIdDatos) {
          rutaDirecta.set(item.id, rutaIdDatos);
          continue;
        }
        const prestamoId =
          typeof datos?.prestamoId === 'string' && datos.prestamoId.trim()
            ? datos.prestamoId.trim()
            : /prestamo/i.test(String(item.tablaReferencia || ''))
              ? item.referenciaId
              : null;
        if (prestamoId) prestamoIds.add(prestamoId);
      }

      const rutaPorPrestamo = new Map<string, string | null>();
      if (prestamoIds.size) {
        const prestamos = await this.prisma.prestamo.findMany({
          where: { id: { in: [...prestamoIds] } },
          select: { id: true, rutaId: true },
        });
        for (const p of prestamos) rutaPorPrestamo.set(p.id, p.rutaId);
      }

      visibles = pendientes.filter((item) => {
        const rutaId =
          rutaDirecta.get(item.id) ??
          (() => {
            const datos = objetoDeJson(item.datosSolicitud);
            const prestamoId =
              typeof datos?.prestamoId === 'string' && datos.prestamoId.trim()
                ? datos.prestamoId.trim()
                : /prestamo/i.test(String(item.tablaReferencia || ''))
                  ? item.referenciaId
                  : null;
            return prestamoId ? rutaPorPrestamo.get(prestamoId) : null;
          })();
        return !!rutaId && rutasPermitidas.has(rutaId);
      });
    }

    const grouped: Record<string, unknown[]> = {};
    const conteo: Record<string, number> = {};

    for (const item of visibles) {
      const key = item.tipoAprobacion;
      if (!grouped[key]) {
        grouped[key] = [];
        conteo[key] = 0;
      }

      const datos =
        typeof item.datosSolicitud === 'string'
          ? JSON.parse(item.datosSolicitud)
          : item.datosSolicitud;

      grouped[key].push({
        ...item,
        datosSolicitud: datos,
        solicitante: item.solicitadoPor
          ? `${item.solicitadoPor.nombres} ${item.solicitadoPor.apellidos}`.trim()
          : 'Desconocido',
        rolSolicitante: item.solicitadoPor?.rol || 'N/A',
      });
      conteo[key]++;
    }

    return {
      total: visibles.length,
      conteo,
      items: grouped,
    };
  }

  /**
   * Obtener items rechazados que necesitan revisión final del SuperAdmin.
   */
  async getSuperadminReviewItems() {
    const rechazados = await this.prisma.aprobacion.findMany({
      where: {
        estado: EstadoAprobacion.RECHAZADO,
        revisadoEn: {
          gte: new Date(Date.now() - 72 * 60 * 60 * 1000),
        },
      },
      include: {
        solicitadoPor: {
          select: { id: true, nombres: true, apellidos: true, rol: true },
        },
        aprobadoPor: {
          select: { id: true, nombres: true, apellidos: true, rol: true },
        },
      },
      orderBy: { revisadoEn: 'desc' },
    });

    /*
     * El botón "Restaurar" del frontend se decide aquí, con la misma regla que
     * `confirmSuperadminAction` aplica al REVERTIR: si el rechazo ya revirtió
     * un efecto provisional o aplicó un resultado sin reversa, la solicitud no
     * es restaurable y hay que decir por qué y cuál es la salida (una solicitud
     * nueva). Se calcula una sola vez por lote para los NUEVO_PRESTAMO.
     */
    const idsPrestamo = rechazados
      .filter((r) => r.tipoAprobacion === TipoAprobacion.NUEVO_PRESTAMO)
      .map((r) => r.id);
    const ultimoEfectoPorAprobacion = new Map<string, string>();
    if (idsPrestamo.length) {
      const efectos = await this.prisma.efectoProvisional.findMany({
        where: { aprobacionId: { in: idsPrestamo } },
        orderBy: { creadoEn: 'asc' },
        select: { aprobacionId: true, estado: true },
      });
      for (const efecto of efectos) {
        ultimoEfectoPorAprobacion.set(efecto.aprobacionId, efecto.estado);
      }
    }

    return {
      total: rechazados.length,
      items: rechazados.map((item) => {
        const datos =
          typeof item.datosSolicitud === 'string'
            ? JSON.parse(item.datosSolicitud)
            : item.datosSolicitud;

        let restaurable = true;
        let motivoNoRestaurable: string | null = null;
        if (item.tipoAprobacion === TipoAprobacion.REPROGRAMACION_CUOTA) {
          restaurable = false;
          motivoNoRestaurable =
            'La reprogramación ya revirtió su efecto al rechazarse. Si aún hace falta mover la cuota, cree una nueva solicitud de reprogramación.';
        } else if (
          item.tipoAprobacion === TipoAprobacion.GASTO &&
          (datos?.esProvisional === true || datos?.esProvisional === 'true')
        ) {
          restaurable = false;
          motivoNoRestaurable =
            'El gasto provisional ya aplicó su resultado de revisión (deuda del cobrador o reintegro de caja), que no tiene reversa automática. Para volver a presentarlo cree una nueva solicitud de gasto.';
        } else if (item.tipoAprobacion === TipoAprobacion.NUEVO_PRESTAMO) {
          const ultimoEfecto = ultimoEfectoPorAprobacion.get(item.id);
          if (ultimoEfecto !== 'REVERTIDO') {
            restaurable = false;
            motivoNoRestaurable =
              'Este crédito no tiene un efecto provisional revertido que restaurar (es anterior al mecanismo provisional). Para reabrirlo debe crearse una nueva solicitud de crédito.';
          }
        }

        return {
          ...item,
          datosSolicitud: datos,
          restaurable,
          motivoNoRestaurable,
          solicitante: item.solicitadoPor
            ? `${item.solicitadoPor.nombres} ${item.solicitadoPor.apellidos}`.trim()
            : 'Desconocido',
          rechazadoPor: item.aprobadoPor
            ? `${item.aprobadoPor.nombres} ${item.aprobadoPor.apellidos}`.trim()
            : 'Desconocido',
          rolRechazador: item.aprobadoPor?.rol || 'N/A',
        };
      }),
    };
  }

  /**
   * Confirmar o revertir un rechazo (decisión final del SuperAdmin).
   */
  async confirmSuperadminAction(
    id: string,
    accion: 'CONFIRMAR' | 'REVERTIR',
    userId: string,
    notas?: string,
  ) {
    const approval = await this.prisma.aprobacion.findUnique({ where: { id } });

    if (!approval) {
      throw new NotFoundException('Aprobación no encontrada');
    }

    if (approval.estado !== EstadoAprobacion.RECHAZADO) {
      throw new BadRequestException(
        `Solo se puede confirmar o restaurar una revisión rechazada. Estado actual: ${approval.estado}`,
      );
    }

    if (accion === 'CONFIRMAR') {
      return this.confirmarEliminacionSuperadmin(approval, id, userId, notas);
    }
    return this.revertirRevisionSuperadmin(approval, id, userId, notas);
  }

  private async confirmarEliminacionSuperadmin(
    approval: Aprobacion,
    id: string,
    userId: string,
    notas?: string,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.aprobacion.updateMany({
        where: {
          id,
          estado: EstadoAprobacion.RECHAZADO,
        },
        data: {
          estado: EstadoAprobacion.CANCELADO,
          comentarios: notas
            ? `[SuperAdmin] Eliminación confirmada: ${notas}`
            : `[SuperAdmin] Eliminación confirmada`,
        },
      });

      if (claimed.count !== 1) {
        throw new BadRequestException('Esta revisión final ya fue procesada');
      }

      await this.auditarDecisionAprobacion(
        approval,
        'CONFIRMADA',
        userId,
        { notas: notas ?? null },
        tx,
      );
    });

    this.notificacionesGateway.broadcastAprobacionesActualizadas({
      accion: 'CONFIRMAR',
      aprobacionId: id,
      tipoAprobacion: approval.tipoAprobacion,
    });

    return {
      success: true,
      message: 'Eliminación confirmada por el SuperAdministrador',
    };
  }

  private async revertirRevisionSuperadmin(
    approval: Aprobacion,
    id: string,
    userId: string,
    notas?: string,
  ) {
    /*
     * REVERTIR no es simétrico para todos los tipos: el rechazo ya pudo haber
     * deshecho un efecto provisional o aplicado un resultado de revisión que
     * no tiene reversa. Restaurar la solicitud a PENDIENTE en esos casos la
     * deja en un limbo del que no puede salir — la aprobación posterior
     * falla siempre—, así que se rechaza con un mensaje que indica la vía
     * correcta. El frontend ya oculta el botón para estos casos; esto cierra
     * la puerta para quien llame la API directamente.
     */
    if (approval.tipoAprobacion === TipoAprobacion.REPROGRAMACION_CUOTA) {
      throw new BadRequestException(
        'Una reprogramación rechazada ya revirtió su efecto provisional. Para volver a mover la cuota debe crearse una nueva solicitud de reprogramación.',
      );
    }

    const datosRechazo = objetoDeJson(
      typeof approval.datosSolicitud === 'string'
        ? JSON.parse(approval.datosSolicitud)
        : approval.datosSolicitud,
    );
    const esGastoProvisionalRechazado =
      approval.tipoAprobacion === TipoAprobacion.GASTO &&
      (datosRechazo.esProvisional === true ||
        datosRechazo.esProvisional === 'true');
    if (esGastoProvisionalRechazado) {
      throw new BadRequestException(
        'Un gasto provisional rechazado ya aplicó su resultado de revisión (deuda del cobrador o reintegro de caja), que no tiene reversa automática. Para volver a presentarlo debe crearse una nueva solicitud de gasto.',
      );
    }

    await this.validarPrestamoRestaurable(approval, id);

    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.aprobacion.updateMany({
        where: {
          id,
          estado: EstadoAprobacion.RECHAZADO,
        },
        data: {
          estado: EstadoAprobacion.PENDIENTE,
          aprobadoPorId: null,
          revisadoEn: null,
          // El motivo del rechazo se conserva: sin él la solicitud vuelve a
          // pendiente sin el contexto de por qué fue devuelta.
          comentarios: notaReversionSuperadmin(notas, approval.comentarios),
        },
      });

      if (claimed.count !== 1) {
        throw new BadRequestException('Esta revisión final ya fue procesada');
      }

      if (
        approval.tipoAprobacion === TipoAprobacion.NUEVO_PRESTAMO &&
        approval.referenciaId
      ) {
        const efectoReaplicado =
          await this.reaplicarPrestamoProvisionalRevertido(
            tx,
            approval,
            userId,
            notas,
          );

        if (!efectoReaplicado) {
          await tx.prestamo.update({
            where: { id: approval.referenciaId },
            data: {
              estadoAprobacion: EstadoAprobacion.PENDIENTE,
              eliminadoEn: null,
            },
          });
        }
      } else if (
        approval.tipoAprobacion === TipoAprobacion.NUEVO_CLIENTE &&
        approval.referenciaId
      ) {
        await tx.cliente.update({
          where: { id: approval.referenciaId },
          data: {
            estadoAprobacion: EstadoAprobacion.PENDIENTE,
            eliminadoEn: null,
          },
        });
      }

      await this.auditarDecisionAprobacion(
        approval,
        'REVERTIDA',
        userId,
        { notas: notas ?? null },
        tx,
      );
    });

    this.notificacionesGateway.broadcastAprobacionesActualizadas({
      accion: 'REVERTIR',
      aprobacionId: id,
      tipoAprobacion: approval.tipoAprobacion,
    });

    if (
      approval.tipoAprobacion === TipoAprobacion.NUEVO_PRESTAMO &&
      approval.referenciaId
    ) {
      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'RESTAURAR',
        prestamoId: approval.referenciaId,
      });

      this.notificacionesGateway.broadcastDashboardsActualizados({
        origen: 'RESTAURAR_PRESTAMO_PROVISIONAL',
      });
    }

    try {
      await this.notificacionesService.create({
        usuarioId: approval.solicitadoPorId,
        titulo: 'Solicitud Restaurada',
        mensaje:
          'Tu solicitud fue restaurada a estado pendiente por el SuperAdministrador para re-evaluación.',
        tipo: 'SISTEMA',
        entidad: 'Aprobacion',
        entidadId: approval.id,
      });
    } catch {
      /* no interrumpir */
    }

    return {
      success: true,
      message: 'Solicitud restaurada a pendiente para re-evaluación',
    };
  }

  /*
   * Un crédito solo puede restaurarse si su rechazo revirtió un
   * EfectoProvisional (estado REVERTIDO): `reaplicarPrestamoProvisionalRevertido`
   * lo usa para deshacer la reversa completa (caja, asiento, stock, cuotas).
   * Sin ese efecto —préstamos legacy anteriores al mecanismo provisional— la
   * reversión del rechazo solo devolvió el stock y ocultó el crédito, y la
   * re-aprobación posterior no vuelve a descontar inventario: restaurarlo
   * dejaría el stock inflado. La salida correcta también es una solicitud nueva.
   */
  private async validarPrestamoRestaurable(
    approval: Aprobacion,
    id: string,
  ) {
    if (approval.tipoAprobacion !== TipoAprobacion.NUEVO_PRESTAMO) return;
    const efectoRechazo = await this.prisma.efectoProvisional?.findFirst?.({
      where: { aprobacionId: id },
      orderBy: { creadoEn: 'desc' },
    });
    if (efectoRechazo?.estado !== 'REVERTIDO') {
      throw new BadRequestException(
        'Este crédito rechazado no tiene un efecto provisional revertido que restaurar. Para reabrirlo debe crearse una nueva solicitud de crédito.',
      );
    }
  }

  async rejectItem(
    id: string,
    _type: TipoAprobacion,
    rechazadoPorId?: string,
    motivoRechazo?: string,
    resultadoRevision?: 'RECHAZADO_CON_DEUDA' | 'RECHAZADO_CON_REINTEGRO',
    actorRol?: string,
  ) {
    const approval = await this.prisma.aprobacion.findUnique({
      where: { id },
    });

    if (!approval) {
      throw new NotFoundException('Aprobación no encontrada');
    }

    await this.assertActorPuedeResolverAprobacion(approval, {
      id: rechazadoPorId,
      rol: actorRol,
    });

    if (approval.estado !== EstadoAprobacion.PENDIENTE) {
      throw new BadRequestException(
        `Esta solicitud ya fue procesada (estado: ${approval.estado})`,
      );
    }

    const efectoProvisional = await this.cargarEfectoProvisionalPendiente(
      this.prisma,
      id,
    );

    if (approval.tipoAprobacion === TipoAprobacion.REPROGRAMACION_CUOTA) {
      return this.rejectReprogramacionCuota(
        approval,
        efectoProvisional,
        rechazadoPorId,
        motivoRechazo,
      );
    }

    if (
      efectoProvisional &&
      approval.tipoAprobacion === TipoAprobacion.NUEVO_PRESTAMO
    ) {
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.aprobacion.updateMany({
          where: {
            id,
            estado: EstadoAprobacion.PENDIENTE,
          },
          data: {
            estado: EstadoAprobacion.RECHAZADO,
            aprobadoPorId: rechazadoPorId || undefined,
            comentarios: motivoRechazo || 'Rechazado sin motivo especificado',
            revisadoEn: new Date(),
          },
        });

        if (claimed.count !== 1) {
          throw new BadRequestException(
            'Esta solicitud ya fue tomada por otro usuario',
          );
        }

        await this.revertirPrestamoProvisional(
          tx,
          approval,
          efectoProvisional,
          rechazadoPorId,
          motivoRechazo,
        );

        await this.auditarDecisionAprobacion(
          approval,
          'RECHAZADA',
          rechazadoPorId,
          {
            motivoRechazo: motivoRechazo ?? null,
            resultadoRevision: resultadoRevision ?? null,
            via: 'efecto_provisional',
          },
          tx,
        );
      });

      this.notificacionesGateway.broadcastAprobacionesActualizadas({
        accion: 'RECHAZAR',
        aprobacionId: id,
        tipoAprobacion: approval.tipoAprobacion,
      });
      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'RECHAZAR',
        prestamoId: approval.referenciaId,
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({});

      /*
       * El mensaje dice QUE se deshizo.
       *
       * Rechazar un credito nuevo no es un cambio de estado: revierte el
       * desembolso, devuelve el articulo al inventario, anula las cuotas y
       * oculta el prestamo. Antes todo eso se resumia en «Aprobacion
       * rechazada» —y la pantalla ni leia ese texto—, asi que quien revisaba
       * no tenia como saber si el televisor habia vuelto al stock.
       *
       * Cada parte sale del `rollbackData` del propio efecto, que es lo que
       * acaba de revertirse. Lo que no este, no se dice.
       */
      const rollback = objetoDeJson(efectoProvisional.rollbackData);
      const prestamoDelRechazo = await this.prisma.prestamo.findUnique({
        where: { id: approval.referenciaId },
        select: { producto: { select: { nombre: true } } },
      });

      return {
        success: true,
        message: mensajeDeRechazoDeCredito({
          montoRevertido: Number(rollback.montoDesembolsado || 0),
          unidadesDevueltas: rollback.stockDescontado
            ? unidadesDeJson(rollback.cantidadProducto)
            : 0,
          articulo: prestamoDelRechazo?.producto?.nombre || null,
          cuotasAnuladas: textosDeJson(rollback.cuotaIds).length,
        }),
      };
    }

    // Verificar si es un gasto provisional con resultado de revisión específico
    const data =
      typeof approval.datosSolicitud === 'string'
        ? JSON.parse(approval.datosSolicitud)
        : approval.datosSolicitud;
    const esProvisional = data.esProvisional === true;
    const tieneResultadoRevision =
      resultadoRevision === 'RECHAZADO_CON_DEUDA' ||
      resultadoRevision === 'RECHAZADO_CON_REINTEGRO';

    // Si es un gasto provisional, es obligatorio indicar resultadoRevision
    if (
      approval.tipoAprobacion === TipoAprobacion.GASTO &&
      esProvisional &&
      !tieneResultadoRevision
    ) {
      throw new BadRequestException(
        'Debe indicar si el gasto provisional se rechaza con deuda o con reintegro.',
      );
    }

    if (esProvisional && tieneResultadoRevision) {
      // ======== NUEVO FLUJO: RECHAZAR GASTO PROVISIONAL ========
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.aprobacion.updateMany({
          where: {
            id,
            estado: EstadoAprobacion.PENDIENTE,
          },
          data: {
            estado: EstadoAprobacion.RECHAZADO,
            aprobadoPorId: rechazadoPorId || undefined,
            comentarios: motivoRechazo || 'Rechazado sin motivo especificado',
            revisadoEn: new Date(),
          },
        });

        if (claimed.count !== 1) {
          throw new BadRequestException(
            'Esta solicitud ya fue tomada por otro usuario',
          );
        }

        const existingGasto = await tx.gasto.findUnique({
          where: { id: approval.referenciaId },
          include: {
            ruta: { select: { id: true, nombre: true } },
            caja: { select: { id: true, nombre: true } },
            cobrador: { select: { id: true, nombres: true, apellidos: true } },
          },
        });

        if (!existingGasto) {
          throw new NotFoundException('Gasto provisional no encontrado');
        }

        // Actualizar estado del gasto
        await tx.gasto.update({
          where: { id: existingGasto.id },
          data: {
            estadoAprobacion: EstadoAprobacion.RECHAZADO,
            resultadoRevisionGasto: resultadoRevision,
            esProvisional: false,
            aprobadoPorId: rechazadoPorId || undefined,
          },
        });

        if (resultadoRevision === 'RECHAZADO_CON_DEUDA') {
          // Reclasificar contable: de 1.6.1 (Gastos por legalizar) a 1.4.1 (Cuenta por cobrar a cobrador)
          // NO mueve caja (ya fue afectada al solicitar)
          await this.ledgerService.registrarAsiento(
            {
              referenceType: 'GASTO',
              referenceId: `RECHAZADO_DEUDA:${existingGasto.id}`,
              description: `Gasto provisional rechazado con deuda: ${data.descripcion}`,
              createdBy: rechazadoPorId || approval.solicitadoPorId,
              lines: [
                {
                  accountCode: '1.4.1', // Cuenta por cobrar a cobrador
                  debitAmount: Number(data.monto),
                  cajaId: existingGasto.cajaId, // Para atribución al cobrador
                },
                {
                  accountCode: '1.6.1', // Gastos por legalizar (cuenta puente)
                  creditAmount: Number(data.monto),
                },
              ],
            },
            tx,
          );
        } else if (resultadoRevision === 'RECHAZADO_CON_REINTEGRO') {
          // Reclasificar contable: de 1.6.1 (Gastos por legalizar) a 1.2.1 (Caja Ruta)
          // Restaura caja (reintegro del monto)
          await this.ledgerService.registrarAsiento(
            {
              referenceType: 'GASTO',
              referenceId: `RECHAZADO_REINTEGRO:${existingGasto.id}`,
              description: `Gasto provisional rechazado con reintegro: ${data.descripcion}`,
              createdBy: rechazadoPorId || approval.solicitadoPorId,
              lines: [
                {
                  accountCode: '1.2.1', // Caja Ruta
                  debitAmount: Number(data.monto),
                  cajaId: existingGasto.cajaId,
                  cajaDelta: Number(data.monto), // Ledger incrementa el saldo
                },
                {
                  accountCode: '1.6.1', // Gastos por legalizar (cuenta puente)
                  creditAmount: Number(data.monto),
                },
              ],
            },
            tx,
          );
        }

        await this.auditarDecisionAprobacion(
          approval,
          'RECHAZADA',
          rechazadoPorId,
          {
            motivoRechazo: motivoRechazo ?? null,
            resultadoRevision: resultadoRevision ?? null,
            via: 'gasto_provisional',
          },
          tx,
        );
      });

      this.notificacionesGateway.broadcastAprobacionesActualizadas({
        accion: 'RECHAZAR',
        aprobacionId: id,
        tipoAprobacion: approval.tipoAprobacion,
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({
        origen: 'GASTO',
      });

      return { success: true, message: 'Gasto provisional rechazado' };
    }

    // La decisión y su auditoría comparten transacción: una aprobación
    // rechazada nunca queda sin registro aunque falle un efecto posterior.
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.aprobacion.updateMany({
        where: {
          id,
          estado: EstadoAprobacion.PENDIENTE,
        },
        data: {
          estado: EstadoAprobacion.RECHAZADO,
          aprobadoPorId: rechazadoPorId || undefined,
          comentarios: motivoRechazo || 'Rechazado sin motivo especificado',
          revisadoEn: new Date(),
        },
      });

      if (claimed.count !== 1) {
        throw new BadRequestException(
          'Esta solicitud ya fue tomada por otro usuario',
        );
      }

      await this.auditarDecisionAprobacion(
        approval,
        'RECHAZADA',
        rechazadoPorId,
        {
          motivoRechazo: motivoRechazo ?? null,
        },
        tx,
      );
    });

    if (approval.tipoAprobacion === TipoAprobacion.PRORROGA_PAGO) {
      try {
        const data =
          typeof approval.datosSolicitud === 'string'
            ? JSON.parse(approval.datosSolicitud)
            : approval.datosSolicitud;

        if (data?.tipo === 'GESTION_VENCIDA' && data?.prestamoId) {
          const nombreCliente =
            data?.clienteNombre || data?.cliente || 'Cliente';
          const numeroPrestamo = data?.numeroPrestamo || '';
          const decision = (data?.decision as string) || 'PRORROGAR';
          const fechaOriginal = data?.fechaVencimientoOriginal
            ? new Date(data.fechaVencimientoOriginal)
            : null;

          if (fechaOriginal && !isNaN(fechaOriginal.getTime())) {
            try {
              await this.prisma.prestamo.update({
                where: { id: data.prestamoId },
                data: { fechaFin: fechaOriginal },
              });
              this.notificacionesGateway.broadcastPrestamosActualizados({
                accion: 'REVERTIR_PRORROGA',
                prestamoId: data.prestamoId,
              });
            } catch {
              // no interrumpir
            }
          }
          const sufijoNumero = numeroPrestamo ? ` (${numeroPrestamo})` : '';
          await this.notifyCobradorGestionVencida({
            prestamoId: data.prestamoId,
            titulo: `Gestión de cuenta vencida rechazada — ${nombreCliente}${sufijoNumero}`,
            // `accionDecision` en vez del ternario: decía «dejar quieto» o
            // «prórroga», dos nombres que no coinciden con ninguno de los que
            // muestran las pantallas, y cualquier decisión que no fuera
            // DEJAR_QUIETO salía como «prórroga» aunque fuera un castigo.
            mensaje: `La solicitud de ${accionDecision(decision)} fue rechazada.${sufijoMotivoRechazo(motivoRechazo, ' Motivo: ')}`,
            tipo: 'ADVERTENCIA',
            metadata: {
              tipo: 'GESTION_VENCIDA',
              decision,
              aprobado: false,
              motivoRechazo: motivoRechazo || undefined,
              rechazadoPorId,
              aprobacionId: approval.id,
            },
          });
        }
      } catch {
        // no interrumpir
      }
    }

    this.notificacionesGateway.broadcastAprobacionesActualizadas({
      accion: 'RECHAZAR',
      aprobacionId: id,
      tipoAprobacion: approval.tipoAprobacion,
    });

    // Operación específica por tipo de rechazo
    if (
      approval.tipoAprobacion === TipoAprobacion.NUEVO_PRESTAMO &&
      approval.referenciaId
    ) {
      try {
        const prestamoRechazado = await this.prisma.prestamo.update({
          where: { id: approval.referenciaId },
          data: {
            estadoAprobacion: EstadoAprobacion.RECHAZADO,
            aprobadoPorId: rechazadoPorId || undefined,
            eliminadoEn: new Date(), // Oculta el préstamo del listado
          },
          include: {
            producto: true,
          },
        });

        // CORRECCIÓN: Restablecer stock si el préstamo incluye un artículo físico (stock !== undefined)
        if (
          prestamoRechazado.productoId &&
          prestamoRechazado.producto?.stock !== undefined &&
          prestamoRechazado.producto?.stock !== null
        ) {
          try {
            await this.prisma.producto.update({
              where: { id: prestamoRechazado.productoId },
              data: {
                stock: {
                  increment: unidadesDeJson(prestamoRechazado.cantidadProducto),
                },
              },
            });
          } catch (e) {
            this.logger.error(
              `Error devolviendo stock al rechazar el préstamo ${approval.referenciaId}:`,
              e,
            );
          }
        }
      } catch (error) {
        this.logger.error(
          `Error actualizando préstamo rechazado ${approval.referenciaId}:`,
          error,
        );
      }
    } else if (
      approval.tipoAprobacion === TipoAprobacion.NUEVO_CLIENTE &&
      approval.referenciaId
    ) {
      try {
        await this.prisma.cliente.update({
          where: { id: approval.referenciaId },
          data: {
            estadoAprobacion: EstadoAprobacion.RECHAZADO,
            aprobadoPorId: rechazadoPorId || undefined,
            eliminadoEn: new Date(), // Oculta el cliente del listado
          },
        });
      } catch (error) {
        this.logger.error(
          `Error actualizando cliente rechazado ${approval.referenciaId}:`,
          error,
        );
      }
    }

    let nombreRevisor: string | undefined;
    if (rechazadoPorId) {
      const usuario = await this.prisma.usuario.findUnique({
        where: { id: rechazadoPorId },
        select: { nombres: true, apellidos: true },
      });
      nombreRevisor = usuario
        ? `${usuario.nombres} ${usuario.apellidos}`.trim()
        : undefined;
    }
    const datos = approval.datosSolicitud || {};
    // Notificar al solicitante que su solicitud fue rechazada (con metadata para no mostrar botones y mostrar quién rechazó)
    try {
      await this.notificacionesService.create({
        usuarioId: approval.solicitadoPorId,
        titulo: 'Solicitud Rechazada',
        mensaje: motivoRechazo
          ? `Tu solicitud fue rechazada. Motivo: ${motivoRechazo}`
          : 'Tu solicitud fue rechazada por el administrador.',
        tipo: 'ALERTA',
        entidad: 'Aprobacion',
        entidadId: approval.id,
        metadata: {
          estadoAprobacion: 'RECHAZADO',
          revisadoPor: nombreRevisor,
          descSolicitud: textoDeValor(
            objetoDeJson(datos).descripcion || objetoDeJson(datos).motivo,
          ),
        },
      });
    } catch {
      // No interrumpir si la notificación falla
    }

    this.logger.log(
      `Aprobación ${id} rechazada por ${rechazadoPorId || 'desconocido'}`,
    );

    return { success: true, message: 'Aprobación rechazada' };
  }

  private async approveNewClient(
    approval: Aprobacion,
    aprobadoPorId: string | undefined,
    auditoria?: (tx: TransaccionPrisma) => Promise<void>,
  ) {
    if (!aprobadoPorId) throw new BadRequestException('Falta el responsable de la aprobación');
    const data =
      typeof approval.datosSolicitud === 'string'
        ? JSON.parse(approval.datosSolicitud)
        : approval.datosSolicitud;

    let clienteId = '';
    // El cliente ya existe con estado PENDIENTE, lo actualizamos a APROBADO.
    // La actualización y la auditoría de la decisión comparten transacción.
    await this.prisma.$transaction(async (tx) => {
      const anterior = await tx.cliente.findUniqueOrThrow({ where: { id: approval.referenciaId } });
      const cliente = await tx.cliente.update({
        where: { id: anterior.id, version: anterior.version },
        data: {
          version: { increment: 1 },
          estadoAprobacion: EstadoAprobacion.APROBADO,
          // Sincronizar otros campos por si hubo ediciones en la aprobación
          dni: data.dni,
          nombres: data.nombres,
          apellidos: data.apellidos,
          telefono: data.telefono,
          direccion: data.direccion,
          correo: data.correo,
          referencia: data.referencia,
          referencia1Nombre: data.referencia1Nombre,
          referencia1Telefono: data.referencia1Telefono,
          referencia2Nombre: data.referencia2Nombre,
          referencia2Telefono: data.referencia2Telefono,
        },
      });
      clienteId = cliente.id;
      await auditarEdicionCliente(tx, { id: aprobadoPorId }, anterior, cliente, 'APROBACION');
      await auditoria?.(tx);
    });

    this.notificacionesGateway.broadcastClientesActualizados({
      accion: 'ACTUALIZAR',
      clienteId,
    });
  }

  protected async approveNewLoan(
    approval: Aprobacion,
    aprobadoPorId?: string,
    editedData?: Record<string, unknown>,
    auditoria?: (tx: TransaccionPrisma) => Promise<void>,
  ) {
    // `objetoDeJson` alrededor del parse: sin el, `data` es `any` (lo que devuelve
    // `JSON.parse`) y por la union `editedData || data` el `finalData` volvia a ser `any`,
    // asi que declarar `editedData` no comprobaba NADA de lo que se lee abajo.
    const data = objetoDeJson(
      typeof approval.datosSolicitud === 'string'
        ? JSON.parse(approval.datosSolicitud)
        : approval.datosSolicitud,
    );

    // Usar datos editados si existen, de lo contrario los originales
    const finalData = editedData || data;

    // Ejecutar en una transacción
    await this.prisma.$transaction(async (tx) => {
      // Los tres `textoDeJson` de este bloque son por lo mismo: estos valores salen de
      // una columna `Json`, y un `String(objeto)` da "[object Object]", que aqui habria
      // decidido el tipo de credito, la amortizacion y el nombre en la notificacion.
      const isArticulo =
        (textoDeJson(finalData?.tipo) ?? '').toUpperCase() === 'ARTICULO';
      const cuotaInicial =
        finalData.cuotaInicial !== undefined
          ? Number(finalData.cuotaInicial)
          : undefined;
      const tasaInteresNormalizada =
        finalData.porcentaje !== undefined
          ? Number(finalData.porcentaje)
          : finalData.tasaInteres !== undefined
            ? Number(finalData.tasaInteres)
            : undefined;
      const plazoMesesNormalizado =
        finalData.plazoMeses !== undefined ||
        finalData.plazo !== undefined ||
        finalData.plajeMeses !== undefined
          ? Number(
              finalData.plazoMeses || finalData.plazo || finalData.plajeMeses,
            )
          : undefined;
      const tipoAmortizacionNormalizado = textoDeJson(
        finalData.tipoAmortizacion,
      )
        ? ((
            textoDeJson(finalData.tipoAmortizacion) ?? ''
          ).toUpperCase() as TipoAmortizacion)
        : undefined;

      const montoNormalizado = (() => {
        const monto =
          finalData.monto !== undefined ? Number(finalData.monto) : undefined;
        const valorArticulo =
          finalData.valorArticulo !== undefined
            ? Number(finalData.valorArticulo)
            : undefined;

        // Para ARTICULO: monto es "a financiar". Si solo llegó valorArticulo, derivamos con cuotaInicial.
        if (isArticulo) {
          if (monto !== undefined && !isNaN(monto)) return monto;
          if (valorArticulo !== undefined && !isNaN(valorArticulo)) {
            const ci = !isNaN(Number(cuotaInicial)) ? Number(cuotaInicial) : 0;
            return Math.max(0, valorArticulo - ci);
          }
          return undefined;
        }

        // Para EFECTIVO: monto representa el capital del préstamo
        if (monto !== undefined && !isNaN(monto)) return monto;
        if (valorArticulo !== undefined && !isNaN(valorArticulo))
          return valorArticulo;
        return undefined;
      })();

      // 0. Capturar estado previo para ajustes (Bug Gap 4 Fix)
      const prestamoPrevio = await tx.prestamo.findUnique({
        where: { id: approval.referenciaId },
        select: { estado: true, monto: true },
      });
      const fueActivo =
        prestamoPrevio?.estado === EstadoPrestamo.ACTIVO ||
        prestamoPrevio?.estado === EstadoPrestamo.EN_MORA;
      const montoOriginal = Number(prestamoPrevio?.monto || 0);

      // 1. Activar el préstamo (aplicando cambios si fueron editados)
      const prestamo = await tx.prestamo.update({
        where: { id: approval.referenciaId },
        data: {
          estado: EstadoPrestamo.ACTIVO,
          estadoAprobacion: EstadoAprobacion.APROBADO,
          aprobadoPorId: aprobadoPorId || undefined,
          // Actualizar campos financieros si cambiaron en la revisión
          monto: montoNormalizado,
          cantidadCuotas:
            finalData.cantidadCuotas || finalData.cuotas || finalData.numCuotas
              ? Number(
                  finalData.cantidadCuotas ||
                    finalData.cuotas ||
                    finalData.numCuotas,
                )
              : undefined,
          tasaInteres:
            tasaInteresNormalizada !== undefined &&
            !Number.isNaN(tasaInteresNormalizada)
              ? tasaInteresNormalizada
              : undefined,
          frecuenciaPago: finalData.frecuenciaPago || undefined,
          plazoMeses:
            plazoMesesNormalizado !== undefined &&
            !Number.isNaN(plazoMesesNormalizado)
              ? plazoMesesNormalizado
              : undefined,
          tipoAmortizacion: tipoAmortizacionNormalizado || undefined,
          cuotaInicial,
          precioVentaArticulo: isArticulo
            ? Number(
                finalData.valorArticulo ||
                  finalData.precioVentaArticulo ||
                  finalData.precioVenta ||
                  0,
              ) || undefined
            : undefined,
          costoArticulo: isArticulo
            ? Number(finalData.costoArticulo || finalData.costo || 0) ||
              undefined
            : undefined,
          // `textoDeJson` y no la lectura directa: esto viene de una columna `Json`, y
          // `new Date(objeto)` da Invalid Date, que se guardaba como fecha de inicio del
          // credito sin una sola queja. Con `any` no habia forma de verlo.
          fechaInicio: textoDeJson(finalData.fechaInicio)
            ? new Date(String(finalData.fechaInicio))
            : undefined,
          notas: textoDeJson(finalData.notas) || undefined,
        },
        include: {
          cliente: {
            include: {
              asignacionesRuta: {
                where: { activa: true },
                take: 1,
              },
            },
          },
        },
      });

      // Si es crédito de ARTICULO, registrar la venta completa separando ingreso, costo e inventario.
      // Idempotente para evitar duplicación por reintentos.
      const cuotaInicialVal = Number(cuotaInicial || 0);
      if (isArticulo && !fueActivo) {
        /*
         * La caja de la que sale el dinero es la de la ruta DEL CREDITO.
         *
         * Antes se elegia con `cliente.asignacionesRuta[0]`, la asignacion del
         * CLIENTE, y ese `[0]` es una cualquiera: el indice unico parcial es
         * `(rutaId, clienteId) WHERE activa`, asi que un cliente con creditos
         * en dos rutas tiene dos asignaciones activas. El desembolso podia
         * salir de la caja de una ruta que no es la de este credito.
         *
         * Lo dice el propio backend en `resolveCajaIngresoPago`: «Equivocar la
         * caja aqui no se nota en el momento: aparece al cierre de ruta, como
         * un descuadre que nadie sabe de donde salio».
         *
         * La asignacion del cliente se queda SOLO como respaldo, para las filas
         * viejas que todavia no tienen ruta (desde `9b056ad` ningun credito
         * nuevo puede quedarse sin ella).
         */
        const rutaId =
          prestamo.rutaId || prestamo.cliente?.asignacionesRuta?.[0]?.rutaId;
        const cajaRuta = rutaId
          ? await tx.caja.findFirst({
              where: { rutaId, tipo: 'RUTA', activa: true },
              select: { id: true, codigo: true },
            })
          : null;

        const cajaOficina = await tx.caja.findFirst({
          where: { activa: true, codigo: 'CAJA-OFICINA' },
          select: { id: true, codigo: true },
        });

        const cajaPrincipal = !cajaRuta
          ? await tx.caja.findFirst({
              where: {
                activa: true,
                OR: [{ codigo: 'CAJA-PRINCIPAL' }, { tipo: 'PRINCIPAL' }],
              },
              select: { id: true, codigo: true },
            })
          : null;

        const cajaDestino = cajaOficina || cajaRuta || cajaPrincipal;
        const cajaIdDestino = cajaDestino?.id;
        const asientoVentaExistente = await tx.journalEntry.findFirst({
          where: {
            referenceType: 'VENTA_ARTICULO',
            referenceId: prestamo.id,
          },
          select: { id: true },
        });

        if (!asientoVentaExistente?.id) {
          if (cuotaInicialVal > 0 && !cajaIdDestino) {
            throw new BadRequestException(
              'No se encontró una caja activa para registrar la cuota inicial del artículo.',
            );
          }

          const yaExiste =
            cuotaInicialVal > 0 && cajaIdDestino
              ? await tx.transaccion.findFirst({
                  where: {
                    cajaId: cajaIdDestino,
                    tipo: TipoTransaccion.INGRESO,
                    tipoReferencia: 'CUOTA_INICIAL',
                    referenciaId: prestamo.id,
                  },
                  select: { id: true },
                })
              : null;

          if (cuotaInicialVal > 0 && cajaIdDestino && !yaExiste?.id) {
            await tx.transaccion.create({
              data: {
                numeroTransaccion: this.generarNumeroTransaccion('CI'),
                cajaId: cajaIdDestino,
                tipo: TipoTransaccion.INGRESO,
                monto: cuotaInicialVal,
                descripcion: `Cuota inicial crédito artículo #${prestamo.numeroPrestamo}`,
                creadoPorId: approval.solicitadoPorId,
                aprobadoPorId: aprobadoPorId || undefined,
                tipoReferencia: 'CUOTA_INICIAL',
                referenciaId: prestamo.id,
              },
            });
          }

          const precioVentaArticulo = Number(
            prestamo.precioVentaArticulo ||
              finalData.valorArticulo ||
              finalData.precioVentaArticulo ||
              Number(prestamo.monto || 0) + cuotaInicialVal,
          );
          const costoArticulo = Number(
            prestamo.costoArticulo ||
              finalData.costoArticulo ||
              finalData.costo ||
              0,
          );

          await this.ledgerService.registrarVentaArticulo(
            {
              prestamoId: prestamo.id,
              precioVenta: precioVentaArticulo,
              costoArticulo,
              montoFinanciado: Number(prestamo.monto || 0),
              cuotaInicial: cuotaInicialVal,
              cajaId: cajaIdDestino,
              accountCodeCaja:
                cajaDestino?.codigo === 'CAJA-BANCO' ? '1.1.2' : '1.1.1',
              createdBy: aprobadoPorId || approval.solicitadoPorId,
            },
            tx,
          );
        }
      }

      // Si se editaron datos financieros, es probable que las cuotas (instancias de Cuota) necesiten ser regeneradas
      // o ajustadas. Para simplificar, si hay cambios, recalculamos los montos.
      if (editedData) {
        if (fueActivo) {
          const cuotasConPago = await tx.cuota.count({
            where: {
              prestamoId: prestamo.id,
              OR: [
                { estado: EstadoCuota.PAGADA },
                { montoPagado: { gt: 0 } },
                { fechaPago: { not: null } },
              ],
            },
          });

          if (cuotasConPago > 0) {
            throw new BadRequestException(
              'No se pueden regenerar las cuotas de un crédito activo con pagos registrados. Use un flujo de modificación de condiciones sobre cuotas pendientes.',
            );
          }
        }

        // Recalcular componentes financieros del préstamo
        const montoFinanciar = Number(prestamo.monto);
        const tasaInteres = Number(prestamo.tasaInteres);
        const frecuencia = prestamo.frecuenciaPago;
        const cantidadCuotas = Number(
          prestamo.cantidadCuotas ||
            finalData.cantidadCuotas ||
            finalData.cuotas ||
            finalData.numCuotas ||
            0,
        );

        // Determinar plazo real para el cálculo de intereses
        let realPlazoMeses = Number(
          finalData.plazoMeses ||
            finalData.plajeMeses ||
            finalData.plazo ||
            prestamo.plazoMeses ||
            1,
        );

        // Sincronizar con la lógica de loans.service: derivar el plazo de las cuotas si existen
        if (cantidadCuotas > 0) {
          if (frecuencia === FrecuenciaPago.DIARIO)
            realPlazoMeses = cantidadCuotas / 30;
          else if (frecuencia === FrecuenciaPago.SEMANAL)
            realPlazoMeses = cantidadCuotas / 4;
          else if (frecuencia === FrecuenciaPago.QUINCENAL)
            realPlazoMeses = cantidadCuotas / 2;
          else if (frecuencia === FrecuenciaPago.MENSUAL)
            realPlazoMeses = cantidadCuotas;
        }

        const tipoAmort = prestamo.tipoAmortizacion;
        const fechaInicio = new Date(prestamo.fechaInicio);

        let interesTotal = 0;
        // Las dos ramas de abajo (francesa e interes simple) coinciden en cuatro campos, y
        // son los cuatro que el `createMany` lee. Se deriva de `FilaAmortizacion` en vez de
        // repetirlos, para que no puedan divergir; la francesa trae ademas `saldoRestante`,
        // que aqui no se usa.
        let cuotasData: Omit<FilaAmortizacion, 'saldoRestante'>[] = [];

        if (tipoAmort === TipoAmortizacion.FRANCESA) {
          const amortizacion = calcularAmortizacionFrancesa(
            montoFinanciar,
            tasaInteres,
            cantidadCuotas,
            realPlazoMeses,
            frecuencia,
          );
          interesTotal = amortizacion.interesTotal;
          cuotasData = amortizacion.tabla;
        } else {
          // INTERES_PLANO o INTERES_SIMPLE, con la cuenta de la creacion.
          //
          // Aqui habia una sola rama que aplicaba interes simple a TODO lo que no
          // fuera FRANCESA, y el enum tiene tres valores: se comia tambien
          // INTERES_PLANO, que es el tipo por defecto de `createLoan` y por tanto
          // el de casi todos los creditos. En plano la tasa se aplica UNA vez
          // sobre el capital; en simple, una por cada mes de plazo. Tratar plano
          // como simple multiplica el interes por el plazo: un credito de
          // 1.000.000 al 10% mensual a 3 meses pasaba de 100.000 a 300.000, y ese
          // interes entra en el saldo, asi que era deuda real del cliente. El
          // aprobador veia los 100.000 en el modal, porque la pantalla si
          // distingue los dos tipos.
          //
          // Solo se disparaba al aprobar CON cambios: sin editar nada este bloque
          // no corre.
          //
          // Se usan los helpers de `interes-credito`, que su propia documentacion
          // declara replica exacta de `LoansService.calculateInterestAndCuotas`,
          // en vez de una cuarta copia de la cuenta. De paso arregla el reparto:
          // el codigo anterior dividia sin truncar y guardaba cuotas con centavos.
          const tipo: TipoAmortizacionImportacion =
            tipoAmort === TipoAmortizacion.INTERES_PLANO
              ? 'INTERES_PLANO'
              : 'INTERES_SIMPLE';

          interesTotal = calcularInteresTotal(
            tipo,
            montoFinanciar,
            tasaInteres,
            realPlazoMeses,
          );
          cuotasData = construirTablaCuotas(
            tipo,
            montoFinanciar,
            interesTotal,
            cantidadCuotas,
          );
        }

        // Actualizar el préstamo con el nuevo interés calculado y saldo
        await tx.prestamo.update({
          where: { id: prestamo.id },
          data: {
            interesTotal,
            saldoPendiente: montoFinanciar + interesTotal,
          },
        });

        // Eliminar cuotas viejas y crear nuevas para que coincidan con la edición
        await tx.cuota.deleteMany({ where: { prestamoId: prestamo.id } });

        // Las fechas se calculan con `calcularFechaVencimiento`, la misma que usa la
        // creacion del prestamo. Antes habia aqui una copia local que no saltaba
        // domingos, no manejaba la zona de Bogota y no miraba `fechaPrimerCobro`:
        // aprobar con cambios un credito diario le ponia cuotas en domingo y, si
        // tenia primer cobro aplazado, le movia todas las fechas.
        const fechaBaseCuotas = prestamo.fechaPrimerCobro
          ? new Date(prestamo.fechaPrimerCobro)
          : fechaInicio;
        // Sin `fechaPrimerCobro` la primera cuota vence un periodo despues del
        // inicio; con el, vence ese mismo dia. Es la convencion de la creacion.
        const desplazamiento = prestamo.fechaPrimerCobro ? 0 : 1;

        await tx.cuota.createMany({
          data: cuotasData.map((c) => ({
            prestamoId: prestamo.id,
            numeroCuota: c.numeroCuota,
            monto: c.monto,
            montoCapital: c.montoCapital,
            montoInteres: c.montoInteres,
            fechaVencimiento: calcularFechaVencimiento(
              fechaBaseCuotas,
              c.numeroCuota + desplazamiento,
              frecuencia,
            ),
            estado: EstadoCuota.PENDIENTE,
          })),
        });
      }

      // ── Reagendar lo que se venció esperando la aprobación ─────────────────
      //
      // Las cuotas se crean junto con el préstamo, fechadas desde ese día, y el
      // préstamo queda en PENDIENTE_APROBACION. Mientras espera no pasa nada: el
      // cron que marca vencidos exige estado ACTIVO o EN_MORA. Pero en cuanto se
      // aprueba, esa misma noche a las 00:10 marca VENCIDA toda cuota con fecha
      // pasada y voltea el préstamo a EN_MORA. Un crédito diario creado el lunes
      // y aprobado el jueves amanecía el viernes en mora con tres cuotas
      // atrasadas, sin que el cliente hubiera dejado de pagar nada.
      //
      // Esta lógica ya existía escrita, con este mismo razonamiento, dentro de
      // `LoansService.approveLoan`: un endpoint que el frontend nunca llamó. Era
      // el único sitio del backend que reagendaba al aprobar, y estaba en el
      // camino muerto. Aquí corre en el vivo, y dentro de la transacción.
      //
      // Va después de la regeneración por `editedData` a propósito: si el revisor
      // editó las condiciones, se reagendan las cuotas nuevas, no las viejas.
      const { startDate: inicioAprobacion } = getBogotaStartEndOfDay(
        new Date(),
      );
      const claveAprobacion = getBogotaDayKey(inicioAprobacion);
      const inicioPrestamo = prestamo.fechaPrimerCobro ?? prestamo.fechaInicio;
      const claveInicio = inicioPrestamo
        ? getBogotaDayKey(new Date(inicioPrestamo))
        : null;

      if (claveInicio && claveAprobacion && claveInicio < claveAprobacion) {
        const cuotasPorVencer = await tx.cuota.findMany({
          where: {
            prestamoId: prestamo.id,
            estado: { in: [EstadoCuota.PENDIENTE, EstadoCuota.VENCIDA] },
          },
          orderBy: { numeroCuota: 'asc' },
          select: { id: true },
        });

        if (cuotasPorVencer.length > 0) {
          const frecuenciaPrestamo = prestamo.frecuenciaPago;
          const nuevaBase = new Date(inicioAprobacion);

          // La primera cuota reagendada vence un periodo después de hoy, igual
          // que un crédito nuevo sin fecha de primer cobro: aprobar hoy no
          // convierte hoy mismo en día de cobro.
          for (let i = 0; i < cuotasPorVencer.length; i++) {
            await tx.cuota.update({
              where: { id: cuotasPorVencer[i].id },
              data: {
                fechaVencimiento: calcularFechaVencimiento(
                  nuevaBase,
                  i + 2,
                  frecuenciaPrestamo,
                ),
                estado: EstadoCuota.PENDIENTE,
              },
            });
          }

          await tx.prestamo.update({
            where: { id: prestamo.id },
            data: {
              fechaInicio: nuevaBase,
              fechaFin: calcularFechaVencimiento(
                nuevaBase,
                cuotasPorVencer.length + 1,
                frecuenciaPrestamo,
              ),
            },
          });

          this.logger.log(
            `Prestamo ${prestamo.id}: ${cuotasPorVencer.length} cuotas reagendadas desde ${claveAprobacion}; venia fechado desde ${claveInicio}.`,
          );
        }
      }

      const montoDesembolso = Number(prestamo.monto || 0);
      const isArticuloLoan =
        String(prestamo.tipoPrestamo || '').toUpperCase() === 'ARTICULO';

      if (!isArticuloLoan && !fueActivo) {
        const solicitante = await tx.usuario.findFirst({
          where: { id: approval.solicitadoPorId },
          select: { rol: true },
        });
        // La ruta DEL CREDITO, igual que en el credito de articulo: ver la nota
        // de arriba. La asignacion del cliente solo como respaldo.
        const rutaAsignadaId =
          prestamo?.rutaId || prestamo?.cliente?.asignacionesRuta?.[0]?.rutaId;
        const cajaRuta =
          solicitante?.rol === RolUsuario.COBRADOR && rutaAsignadaId
            ? await tx.caja.findFirst({
                where: { activa: true, tipo: 'RUTA', rutaId: rutaAsignadaId },
                select: {
                  id: true,
                  codigo: true,
                  nombre: true,
                  saldoActual: true,
                },
              })
            : null;
        const cajaDesembolso =
          cajaRuta ??
          (await tx.caja.findFirst({
            where: { activa: true, codigo: 'CAJA-OFICINA' },
            select: { id: true, codigo: true, nombre: true, saldoActual: true },
          })) ??
          (await tx.caja.findFirst({
            where: {
              activa: true,
              OR: [{ codigo: 'CAJA-PRINCIPAL' }, { tipo: 'PRINCIPAL' }],
            },
            orderBy: { creadoEn: 'asc' },
            select: { id: true, codigo: true, nombre: true, saldoActual: true },
          }));

        if (!cajaDesembolso?.id) {
          throw new BadRequestException(
            'No existe una caja activa para desembolsar el préstamo.',
          );
        }

        const saldoCajaDesembolso = Number(cajaDesembolso.saldoActual || 0);
        if (montoDesembolso > 0 && saldoCajaDesembolso < montoDesembolso) {
          throw new BadRequestException(
            `Saldo insuficiente en la caja para desembolsar el préstamo. Caja: ${cajaDesembolso.nombre}. Saldo: ${saldoCajaDesembolso.toLocaleString('es-CO')}. Monto desembolso: ${montoDesembolso.toLocaleString('es-CO')}`,
          );
        }
        const accountCodeDesembolso =
          cajaRuta?.id === cajaDesembolso.id
            ? '1.2.1'
            : cajaDesembolso.codigo === 'CAJA-BANCO'
              ? '1.1.2'
              : '1.1.1';

        await tx.transaccion.create({
          data: {
            numeroTransaccion: this.generarNumeroTransaccion('T'),
            cajaId: cajaDesembolso.id,
            tipo: TipoTransaccion.EGRESO,
            monto: montoDesembolso,
            descripcion: `Desembolso de préstamo #${prestamo.numeroPrestamo} - Cliente: ${prestamo.cliente.nombres} ${prestamo.cliente.apellidos}`,
            creadoPorId: approval.solicitadoPorId,
            aprobadoPorId: aprobadoPorId || undefined,
            tipoReferencia: 'PRESTAMO',
            referenciaId: prestamo.id,
          },
        });

        await this.ledgerService.registrarAsiento(
          {
            referenceType: 'DESEMBOLSO',
            referenceId: prestamo.id,
            description: `Desembolso préstamo #${prestamo.numeroPrestamo} - $${montoDesembolso.toLocaleString('es-CO')}`,
            createdBy: aprobadoPorId || approval.solicitadoPorId,
            lines: [
              {
                accountCode: '1.3.1',
                debitAmount: montoDesembolso,
              },
              {
                accountCode: accountCodeDesembolso,
                creditAmount: montoDesembolso,
                cajaId: cajaDesembolso.id,
                cajaDelta: -montoDesembolso,
              },
            ],
          },
          tx,
        );
      }

      if (fueActivo && Number(prestamo.monto) !== montoOriginal) {
        await this.ledgerService.registrarAjusteCartera(
          {
            prestamoId: prestamo.id,
            montoDiferencia: Number(prestamo.monto) - montoOriginal,
            createdBy: aprobadoPorId || approval.solicitadoPorId,
          },
          tx,
        );
      }

      await auditoria?.(tx);
    });

    try {
      // Notificar al solicitante que su préstamo fue aprobado
      const isArticulo =
        data.tipo === 'ARTICULO' || data.tipoPrestamo === 'ARTICULO';
      const label = isArticulo ? 'crédito por un artículo' : 'préstamo';

      await this.notificacionesService.create({
        usuarioId: approval.solicitadoPorId,
        titulo: 'Solicitud Aprobada',
        mensaje: `Tu solicitud de ${label} para ${textoDeJson(data.cliente) || 'el cliente'} ha sido aprobada.`,
        tipo: 'EXITO',
        entidad: 'Prestamo',
        entidadId: approval.referenciaId,
        metadata: {
          estadoAprobacion: 'APROBADO',
          monto: Number(data.monto || 0),
          articulo: textoDeJson(data.articulo) ?? null,
        },
      });
    } catch (e) {
      this.logger.error('Error notifying loan approval:', e);
    }
    this.notificacionesGateway.broadcastPrestamosActualizados({
      accion: 'APROBAR',
      prestamoId: approval.referenciaId,
    });
    this.notificacionesGateway.broadcastDashboardsActualizados({});
  }

  protected async approveExpense(
    approval: Aprobacion,
    aprobadoPorId?: string,
    auditoria?: (tx: TransaccionPrisma) => Promise<void>,
  ) {
    const data =
      typeof approval.datosSolicitud === 'string'
        ? JSON.parse(approval.datosSolicitud)
        : approval.datosSolicitud;

    // Verificar si es un gasto provisional (ya existe el registro de Gasto)
    const esProvisional = data.esProvisional === true;

    // Fecha efectiva del gasto (si la solicitud la trajo): decide fechaGasto
    // y fechaTransaccion; sin ella queda la fecha de aprobación.
    const fechaEfectiva = resolverFechaEfectivaOperativa(data.fechaEfectiva);

    // Procesar en una transacción de base de datos para asegurar consistencia
    const [gasto] = await this.prisma.$transaction(async (tx) => {
      if (esProvisional) {
        // ======== NUEVO FLUJO: GASTO PROVISIONAL ========
        // El gasto ya fue creado al solicitar, solo reclasificar de 1.6.1 a 4.1

        const existingGasto = await tx.gasto.findUnique({
          where: { id: approval.referenciaId },
          include: {
            ruta: { select: { id: true, nombre: true } },
            caja: { select: { id: true, nombre: true } },
            cobrador: { select: { id: true, nombres: true, apellidos: true } },
          },
        });

        if (!existingGasto) {
          throw new NotFoundException('Gasto provisional no encontrado');
        }

        // Validar que el gasto sea provisional y esté pendiente
        if (
          !existingGasto.esProvisional ||
          existingGasto.estadoAprobacion !== EstadoAprobacion.PENDIENTE
        ) {
          throw new BadRequestException(
            'El gasto provisional ya fue procesado o no es un gasto provisional',
          );
        }

        // Actualizar estado del gasto
        const updatedGasto = await tx.gasto.update({
          where: { id: existingGasto.id },
          data: {
            estadoAprobacion: EstadoAprobacion.APROBADO,
            resultadoRevisionGasto: 'APROBADO_OPERATIVO',
            esProvisional: false,
            aprobadoPorId: aprobadoPorId || undefined,
          },
          include: {
            ruta: { select: { id: true, nombre: true } },
            caja: { select: { id: true, nombre: true } },
            cobrador: { select: { id: true, nombres: true, apellidos: true } },
          },
        });

        // Reclasificar contable: de 1.6.1 (Gastos por legalizar) a 4.1 (Gastos de Ruta)
        // NO mueve caja otra vez (ya fue afectada al solicitar)
        await this.ledgerService.registrarAsiento(
          {
            referenceType: 'GASTO',
            referenceId: `APROBADO:${updatedGasto.id}`,
            description: `Gasto provisional aprobado: ${data.descripcion}`,
            createdBy: aprobadoPorId || approval.solicitadoPorId,
            lines: [
              {
                accountCode: '4.1', // Gastos de Ruta
                debitAmount: Number(data.monto),
              },
              {
                accountCode: '1.6.1', // Gastos por legalizar (cuenta puente)
                creditAmount: Number(data.monto),
              },
            ],
          },
          tx,
        );

        await auditoria?.(tx);
        return [updatedGasto];
      } else {
        // ======== FLUJO ANTIGUO: GASTO SIN COMPROBANTE O PERSONAL ========
        // Crear el registro de Gasto y afectar caja

        const routeCash = await this.resolveActiveRouteCashContext(tx, {
          rutaId: data.rutaId,
          cajaId: data.cajaId,
        });
        const newGasto = await tx.gasto.create({
          data: {
            numeroGasto: `G${Date.now()}`,
            rutaId: routeCash.rutaId,
            cobradorId: routeCash.cobradorId,
            cajaId: routeCash.cajaId,
            // La tabla se indexa con lo que traiga la solicitud, que es texto
            // libre, asi que se declara como tal y lo desconocido cae en el
            // respaldo de siempre.
            tipoGasto:
              (
                {
                  GASTO_OPERATIVO: 'OPERATIVO',
                  OPERATIVO: 'OPERATIVO',
                  TRANSPORTE: 'TRANSPORTE',
                  OTRO: 'OTRO',
                } as Record<string, TipoGasto>
              )[data.tipoGasto] || 'OPERATIVO',
            monto: data.monto,
            descripcion: data.descripcion,
            categoriaId: data.categoriaId || undefined,
            aprobadoPorId: aprobadoPorId || undefined,
            estadoAprobacion: EstadoAprobacion.APROBADO,
            fechaGasto: fechaEfectiva,
          },
          include: {
            ruta: { select: { id: true, nombre: true } },
            caja: { select: { id: true, nombre: true } },
            cobrador: { select: { id: true, nombres: true, apellidos: true } },
          },
        });

        // Registrar egreso contable: gasto del cobrador = DEUDA_COBRADOR (no afecta utilidad)
        await tx.transaccion.create({
          data: {
            numeroTransaccion: this.generarNumeroTransaccion('GTRX'),
            cajaId: routeCash.cajaId,
            tipo: TipoTransaccion.EGRESO,
            monto: data.monto,
            descripcion: `Gasto aprobado: ${data.descripcion}`,
            creadoPorId: approval.solicitadoPorId,
            aprobadoPorId: aprobadoPorId || undefined,
            tipoReferencia: 'GASTO',
            referenciaId: newGasto.id,
            fechaTransaccion: fechaEfectiva,
          },
        });

        // Asiento contable de Partida Doble (patrón correcto: Ledger mueve el saldo)
        // Débito: 4.1 Gastos de Ruta (consume patrimonio)
        // Crédito: 1.2.1 Caja Ruta (sale el efectivo) — cajaDelta real
        await this.ledgerService.registrarAsiento(
          {
            referenceType: 'GASTO',
            referenceId: newGasto.id,
            description: `Gasto aprobado: ${data.descripcion}`,
            createdBy: aprobadoPorId || approval.solicitadoPorId,
            lines: [
              {
                accountCode: '4.1',
                debitAmount: Number(data.monto),
              },
              {
                accountCode: '1.2.1',
                creditAmount: Number(data.monto),
                cajaId: routeCash.cajaId,
                cajaDelta: -Number(data.monto), // Ledger decrementa el saldo
              },
            ],
          },
          tx,
        );

        await auditoria?.(tx);
        return [newGasto];
      }
    });

    try {
      // Notificar al solicitante que su gasto fue aprobado
      await this.notificacionesService.create({
        usuarioId: approval.solicitadoPorId,
        titulo: 'Tu Gasto fue Aprobado',
        mensaje: esProvisional
          ? `Tu gasto provisional de ${Number(data.monto).toLocaleString('es-CO', { style: 'currency', currency: 'COP' })} fue aprobado como gasto operativo.`
          : `Tu gasto de ${Number(data.monto).toLocaleString('es-CO', { style: 'currency', currency: 'COP' })} fue aprobado.`,
        tipo: 'EXITO',
        entidad: 'GASTO',
        entidadId: gasto.id,
      });

      await this.notificacionesService.notifyCoordinator({
        titulo: 'Gasto Aprobado',
        mensaje: esProvisional
          ? `Se aprobó un gasto provisional de ${Number(data.monto).toLocaleString('es-CO', { style: 'currency', currency: 'COP' })} en la ruta ${gasto.ruta?.nombre || 'Sin ruta'} (Caja: ${gasto.caja?.nombre || 'N/A'}) por ${gasto.cobrador ? gasto.cobrador.nombres + ' ' + gasto.cobrador.apellidos : 'usuario'}.`
          : `Se aprobó un gasto de ${Number(data.monto).toLocaleString('es-CO', { style: 'currency', currency: 'COP' })} en la ruta ${gasto.ruta?.nombre || 'Sin ruta'} (Caja: ${gasto.caja?.nombre || 'N/A'}) por ${gasto.cobrador ? gasto.cobrador.nombres + ' ' + gasto.cobrador.apellidos : 'usuario'}.`,
        tipo: 'SISTEMA',
        entidad: 'GASTO',
        entidadId: gasto.id,
        metadata: {
          rutaId: gasto.ruta?.id,
          cajaId: gasto.caja?.id,
          cobradorId: gasto.cobrador?.id,
          esProvisional,
        },
      });
    } catch (error) {
      // No interrumpimos el flujo de aprobación si la notificación falla
    }
    this.notificacionesGateway.broadcastDashboardsActualizados({
      origen: 'GASTO',
    });
  }

  protected async approveCashBase(
    approval: Aprobacion,
    aprobadoPorId?: string,
    auditoria?: (tx: TransaccionPrisma) => Promise<void>,
  ) {
    const data =
      typeof approval.datosSolicitud === 'string'
        ? JSON.parse(approval.datosSolicitud)
        : approval.datosSolicitud;

    // Usar la caja de destino desde la aprobación o los datos de solicitud
    // No volver a buscar por rutaId porque podría usar la caja del cobrador en lugar de la caja del supervisor
    const cajaIdDestino = approval.referenciaId || data.cajaId;

    if (!cajaIdDestino) {
      throw new BadRequestException(
        'La solicitud de base no tiene una caja destino válida.',
      );
    }

    // Procesar en una transacción de base de datos
    const trx = await this.prisma.$transaction(async (tx) => {
      // 1. Buscar la Caja de Oficina como origen del capital operativo
      const cajaOficina = await tx.caja.findFirst({
        where: {
          codigo: 'CAJA-OFICINA',
          activa: true,
        },
      });

      if (!cajaOficina) {
        throw new BadRequestException(
          'No se encontró una Caja de Oficina activa para entregar la base.',
        );
      }

      // 2. Validar que la caja destino exista y esté activa
      const cajaDestino = await tx.caja.findFirst({
        where: {
          id: cajaIdDestino,
          activa: true,
        },
        select: {
          id: true,
          nombre: true,
          codigo: true,
          tipo: true,
          rutaId: true,
          responsableId: true,
        },
      });

      if (!cajaDestino?.id) {
        throw new NotFoundException(
          'La caja destino de la solicitud de base no existe o no está activa.',
        );
      }

      const monto = Number(data.monto);

      // 2. Verificar fondos en Caja de Oficina
      if (Number(cajaOficina.saldoActual) < monto) {
        throw new BadRequestException(
          `Fondos insuficientes en la Caja de Oficina (${cajaOficina.nombre}). Saldo actual: ${Number(
            cajaOficina.saldoActual,
          ).toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}`,
        );
      }

      // 3. Crear transacción de salida (EGRESO) desde la Caja de Oficina
      await tx.transaccion.create({
        data: {
          numeroTransaccion: this.generarNumeroTransaccion('TRX-OUT'),
          cajaId: cajaOficina.id,
          tipo: TipoTransaccion.EGRESO,
          monto: monto,
          descripcion: `Entrega de base operativa desde Caja de Oficina a ${cajaDestino.nombre} - Solicitud #${approval.id}`,
          creadoPorId: aprobadoPorId || approval.solicitadoPorId,
          aprobadoPorId: aprobadoPorId || undefined,
          tipoReferencia: 'SOLICITUD_BASE_EFECTIVO',
          referenciaId: approval.id,
        },
      });

      // 5. Crear transacción de ingreso a la caja de ruta
      const newTrx = await tx.transaccion.create({
        data: {
          numeroTransaccion: this.generarNumeroTransaccion('TRX-IN'),
          cajaId: cajaIdDestino,
          tipo: TipoTransaccion.INGRESO,
          monto: monto,
          descripcion: `Base de efectivo recibida - ${data.descripcion}`,
          creadoPorId: approval.solicitadoPorId,
          aprobadoPorId: aprobadoPorId || undefined,
          tipoReferencia: 'SOLICITUD_BASE_EFECTIVO',
          referenciaId: approval.id,
        },
      });

      // Asiento contable de Partida Doble (patrón correcto: Ledger mueve ambos saldos)
      const accountCodeOficina =
        cajaOficina.codigo === 'CAJA-BANCO' ? '1.1.2' : '1.1.1';
      await this.ledgerService.registrarAsiento(
        {
          referenceType: 'BASE',
          referenceId: approval.id,
          description: `Base efectivo: ${data.descripcion}`,
          createdBy: aprobadoPorId || approval.solicitadoPorId,
          lines: [
            {
              accountCode: '1.2.1',
              debitAmount: monto,
              cajaId: cajaIdDestino,
              cajaDelta: +monto, // Caja Ruta RECIBE
            },
            {
              accountCode: accountCodeOficina,
              creditAmount: monto,
              cajaId: cajaOficina.id,
              cajaDelta: -monto, // Caja de Oficina ENTREGA
            },
          ],
        },
        tx,
      );

      await auditoria?.(tx);
      return newTrx;
    });

    try {
      await this.notificacionesService.notifyCoordinator({
        titulo: 'Base de Efectivo Aprobada',
        mensaje: `Se aprobó una base de efectivo por ${Number(data.monto).toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}.`,
        tipo: 'SISTEMA',
        entidad: 'TRANSACCION',
        entidadId: trx.id,
        metadata: {
          cajaId: cajaIdDestino,
          monto: data.monto,
          solicitadoPorId: approval.solicitadoPorId,
          aprobadoPorId: aprobadoPorId,
        },
      });
      await this.notificacionesService.create({
        usuarioId: approval.solicitadoPorId,
        titulo: 'Tu Solicitud de Base fue Aprobada',
        mensaje: `Tu solicitud por ${Number(data.monto).toLocaleString('es-CO', { style: 'currency', currency: 'COP' })} fue aprobada.`,
        tipo: 'EXITO',
        entidad: 'TRANSACCION',
        entidadId: trx.id,
        metadata: {
          cajaId: cajaIdDestino,
        },
      });
    } catch (error) {
      // No interrumpimos el flujo si la notificación falla
    }
    this.notificacionesGateway.broadcastDashboardsActualizados({
      origen: 'BASE',
    });
  }

  private async approvePaymentExtension(
    approval: Aprobacion,
    aprobadoPorId?: string,
    auditoria?: (tx: TransaccionPrisma) => Promise<void>,
  ) {
    const data =
      typeof approval.datosSolicitud === 'string'
        ? JSON.parse(approval.datosSolicitud)
        : approval.datosSolicitud;

    if (data.decision === 'DEJAR_QUIETO') {
      // No hay efecto de dominio, pero la decisión sí ocurrió: se audita
      // como escritura suelta (una fila sola ya es atómica consigo misma).
      await auditoria?.(this.prisma);
      return;
    }
    const prestamoId = String(data.prestamoId || approval.referenciaId || '');
    const responsable = aprobadoPorId || approval.solicitadoPorId;
    const montoInteres = Number(data.montoInteres ?? 0);
    const dias = Number(data.diasGracia ?? 30);
    const hoy = getBogotaDayKey();
    const fechaExplicita = data.nuevaFechaVencimiento || data.fechaLimite;
    let nuevaFecha: Date;
    if (fechaExplicita) {
      const instante = /^\d{4}-\d{2}-\d{2}$/.test(fechaExplicita)
        ? fechaExplicita + 'T12:00:00-05:00'
        : fechaExplicita;
      nuevaFecha = new Date(instante);
    } else {
      nuevaFecha = new Date(Date.now() + dias * 86_400_000);
    }
    const nuevaClave = getBogotaDayKey(nuevaFecha);
    if (
      prestamoId !== approval.referenciaId ||
      !prestamoId ||
      !Number.isSafeInteger(montoInteres) ||
      montoInteres < 0 ||
      !nuevaClave ||
      nuevaClave < hoy
    ) {
      throw new BadRequestException(
        'Revise el crédito, la fecha y el cargo autorizado.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${prestamoId} FOR UPDATE`;
      const credito = await tx.prestamo.findFirst({
        where: {
          id: prestamoId,
          eliminadoEn: null,
          estado: { in: [...ESTADOS_COBRABLES] },
        },
        include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
      });
      if (!credito)
        throw new BadRequestException(
          'El crédito ya no está abierto para prorrogar.',
        );
      const vencidas = credito.cuotas.filter(
        (c) =>
          c.estado !== EstadoCuota.PAGADA &&
          Number(c.monto) > Number(c.montoPagado) &&
          getBogotaDayKey(c.fechaVencimientoProrroga ?? c.fechaVencimiento) <
            hoy,
      );
      const cuota = data.cuotaId
        ? vencidas.find((c) => c.id === data.cuotaId)
        : vencidas[0];
      if (!cuota)
        throw new BadRequestException(
          'La cuota seleccionada ya no tiene saldo vencido en este crédito.',
        );

      const extension = await tx.extensionPago.create({
        data: {
          prestamoId,
          fechaVencimientoOriginal:
            cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento,
          nuevaFechaVencimiento: nuevaFecha,
          razon: data.comentarios || data.razon || 'Prórroga aprobada',
          aprobadoPorId: responsable,
        },
      });
      await tx.cuota.updateMany({
        where: { prestamoId, id: { in: vencidas.map((c) => c.id) } },
        data: {
          estado: EstadoCuota.PRORROGADA,
          fechaVencimientoProrroga: nuevaFecha,
        },
      });
      await tx.cuota.update({
        where: { id: cuota.id, prestamoId },
        data: {
          extensionId: extension.id,
          ...(montoInteres > 0 && {
            monto: { increment: montoInteres },
            montoInteresMora: { increment: montoInteres },
          }),
        },
      });
      await tx.prestamo.update({
        where: { id: prestamoId },
        data: {
          fechaFin: new Date(
            Math.max(credito.fechaFin.getTime(), nuevaFecha.getTime()),
          ),
          estado: EstadoPrestamo.ACTIVO,
          estadoSincronizacion: 'PENDIENTE',
          version: { increment: 1 },
          ...(montoInteres > 0 && {
            saldoPendiente: { increment: montoInteres },
          }),
        },
      });

      // La prórroga saca las cuotas del estado VENCIDA: el riesgo del
      // cliente se recalcula en la misma transacción, no en la corrida de
      // las 6 a. m.
      await recalcularResumenMoraCliente(tx, credito.clienteId);

      await tx.registroAuditoria.create({
        data: {
          usuarioId: responsable,
          entidad: 'Prestamo',
          entidadId: prestamoId,
          accion: 'APROBAR_PRORROGA',
          cambios: {
            aprobacionId: approval.id,
            extensionId: extension.id,
            cuotaDelCargoId: cuota.id,
            montoInteres,
            moraAntes: String(cuota.montoInteresMora ?? 0),
            fechaAnterior: getBogotaDayKey(
              cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento,
            ),
            nuevaFecha: nuevaClave,
            cuotasProrrogadas: vencidas.map((c) => c.id),
            concepto:
              data.tipo === 'ASIGNAR_MORA' ? 'MORA_MANUAL' : 'COSTO_PRORROGA',
          },
        },
      });

      await auditoria?.(tx);
    });

    try {
      await this.notificacionesService.create({
        usuarioId: approval.solicitadoPorId,
        titulo: 'Prórroga Aprobada',
        mensaje: `Tu solicitud de prórroga para el préstamo ${data.numeroPrestamo || ''} ha sido aprobada.`,
        tipo: 'EXITO',
        entidad: 'Prestamo',
        entidadId: data.prestamoId,
      });

      await this.notifyCobradorGestionVencida({
        prestamoId: data.prestamoId,
        titulo: `Prórroga aprobada — ${data.clienteNombre || 'Cliente'}`,
        mensaje: `La solicitud de prórroga para el préstamo ${data.numeroPrestamo || ''} fue aprobada. Nueva fecha: ${nuevaFecha.toLocaleDateString()}`,
        tipo: 'EXITO',
        metadata: {
          tipo: 'GESTION_VENCIDA',
          decision: 'PRORROGAR',
          aprobado: true,
          aprobacionId: approval.id,
        },
      });
    } catch (e) {
      this.logger.error('Error notifying extension approval:', e);
    }

    this.notificacionesGateway.broadcastPrestamosActualizados({
      accion: 'APROBAR_PRORROGA',
      prestamoId: data.prestamoId,
    });
  }

  private async approveLoanLoss(
    approval: Aprobacion,
    aprobadoPorId?: string,
    _editedData?: Record<string, unknown>,
    auditoria?: (tx: TransaccionPrisma) => Promise<void>,
  ) {
    const prestamoId = approval.referenciaId;

    const prestamo = await this.prisma.prestamo.findUnique({
      where: { id: prestamoId },
      include: { cliente: true },
    });

    if (!prestamo) {
      throw new NotFoundException('Préstamo no encontrado');
    }

    // Realizar operaciones en transacción
    await this.prisma.$transaction(async (tx) => {
      // 1. Marcar préstamo como PERDIDA
      await tx.prestamo.update({
        where: { id: prestamoId },
        data: {
          estado: EstadoPrestamo.PERDIDA,
          eliminadoEn: new Date(),
        },
      });

      // 2. Marcar otras aprobaciones pendientes de este préstamo como RECHAZADAS.
      //    Se leen antes del updateMany para poder auditar cada una: un rechazo
      //    automático también es una decisión y no puede quedar sin evento.
      const pendientesDelPrestamo = await tx.aprobacion.findMany({
        where: {
          referenciaId: prestamoId,
          estado: EstadoAprobacion.PENDIENTE,
          id: { not: approval.id },
        },
        select: {
          id: true,
          tipoAprobacion: true,
          solicitadoPorId: true,
          estado: true,
        },
      });
      await tx.aprobacion.updateMany({
        where: {
          referenciaId: prestamoId,
          estado: EstadoAprobacion.PENDIENTE,
          id: { not: approval.id },
        },
        data: {
          estado: EstadoAprobacion.RECHAZADO,
          comentarios:
            'Archivado automáticamente por aprobación de baja por pérdida',
          revisadoEn: new Date(),
        },
      });
      const responsablePerdida = aprobadoPorId || approval.solicitadoPorId;
      await tx.registroAuditoria.createMany({
        data: pendientesDelPrestamo.map((pendiente) => ({
          usuarioId: responsablePerdida || null,
          accion: 'APROBACION_RECHAZADA',
          entidad: 'Aprobacion',
          entidadId: pendiente.id,
          valoresAnteriores: {
            estado: pendiente.estado,
            tipoAprobacion: pendiente.tipoAprobacion,
            solicitadoPorId: pendiente.solicitadoPorId,
          },
          valoresNuevos: {
            tipoAprobacion: pendiente.tipoAprobacion,
            estado: 'RECHAZADO',
            referenciaId: prestamoId,
            decisionPorId: responsablePerdida ?? null,
            via: 'BAJA_POR_PERDIDA',
          },
        })),
      });

      // 3. Efectos de la baja por pérdida, los mismos que archiveLoan y
      // deleteLoan: reversa de la venta del artículo (antes este camino
      // castigaba cartera también en créditos de artículo, duplicando el
      // efecto), castigo de cartera para créditos de dinero y recálculo del
      // riesgo del cliente.
      await aplicarEfectosBajaPorPerdida(
        tx,
        prestamo,
        aprobadoPorId || approval.solicitadoPorId || '',
        this.ledgerService,
      );

      await auditoria?.(tx);
    });

    try {
      await this.notificacionesService.create({
        usuarioId: approval.solicitadoPorId,
        titulo: 'Baja por Pérdida Aprobada',
        mensaje: `La solicitud de baja por pérdida para el préstamo ${prestamo.numeroPrestamo} ha sido aprobada.`,
        tipo: 'EXITO',
        entidad: 'Prestamo',
        entidadId: prestamoId,
      });

      await this.notifyCobradorGestionVencida({
        prestamoId,
        titulo: `Baja por pérdida aprobada — ${prestamo.cliente.nombres} ${prestamo.cliente.apellidos}`,
        mensaje: `La solicitud de baja por pérdida para el préstamo ${prestamo.numeroPrestamo} fue aprobada.`,
        tipo: 'ALERTA',
        metadata: {
          tipo: 'GESTION_VENCIDA',
          decision: 'CASTIGAR',
          aprobado: true,
          aprobacionId: approval.id,
        },
      });
    } catch (e) {
      this.logger.error('Error notifying loan loss approval:', e);
    }

    this.notificacionesGateway.broadcastPrestamosActualizados({
      accion: 'ARCHIVAR',
      prestamoId,
    });
    this.notificacionesGateway.broadcastClientesActualizados({
      accion: 'ACTUALIZAR',
      clienteId: prestamo.clienteId,
    });
  }
}
