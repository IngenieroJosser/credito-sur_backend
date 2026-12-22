import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  Inject,
  forwardRef,
  Logger,
} from '@nestjs/common';

import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { codigoDeError } from '../common/error.util';
import { tokensNormalizadosDeBusqueda } from '../common/busqueda-por-palabras';
import { computeEficienciaRecaudo } from '../reports/meta-recaudo';
import { sincronizarAsignacionesCliente } from './sincronizar-asignaciones';

import { AuditService } from '../audit/audit.service';

import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';

import { NotificacionesService } from '../notificaciones/notificaciones.service';

import {
  formatBogotaOffsetIso,
  getBogotaDayKey,
  getBogotaStartEndOfDay,
  getBogotaStartEndOfDayFromKey,
} from '../utils/date-utils';

import { CreateRouteDto } from './dto/create-route.dto';

import { UpdateRouteDto } from './dto/update-route.dto';
import {
  getCuotaFechaEfectivaKeyRuta,
  getEstadoRevisionOperacion,
  isPrestamoOperativoRuta,
  resolveCuotaObjetivoOperativa,
  isObligacionOperativaRuta,
  type PrestamoOperativo,
} from './ruta-operational-rules';

import { Prisma, EstadoAprobacion, RolUsuario } from '@prisma/client';

import { cargarVisitas, type DatosVisitas } from './datos-visitas';
import { construirExportacionDeRuta } from './exportar-ruta';
import {
  leerRecaudoContable,
  leerEstadisticasDeRutas,
  moraDelListado,
} from './estadisticas-listado';
import { normalizarCodigoRuta } from './codigo-ruta';
import {
  describirPendiente,
  leerCierresDelListado,
} from './cierres-del-listado';
import {
  proyectarVisitas as proyectarJornada,
  resolveEstadoGestionCierrePendiente,
  computePendienteOperativoPrestamo,
  buildObligacionesOperativas,
  type PrestamoDeVisita,
  type VisitaDelDia,
} from './proyeccion-visitas';
import {
  includeDelDetalleDeRuta,
  SELECT_USUARIO_DE_RUTA,
} from './detalle-de-ruta-consulta';

type RouteActor =
  | {
      id?: string;
      rol?: RolUsuario;
    }
  | null
  | undefined;

@Injectable()
export class RoutesService {
  private readonly logger = new Logger(RoutesService.name);

  constructor(
    private prisma: PrismaService,

    private auditService: AuditService,

    @Inject(forwardRef(() => NotificacionesGateway))
    private notificacionesGateway: NotificacionesGateway,

    private notificacionesService: NotificacionesService,
  ) {}

  /**
   * Codigo de la caja de una ruta: `CAJA-<codigo de ruta>`.
   *
   * La columna `cajas.codigo` es VarChar(20) y unica. Si el codigo de la ruta es
   * largo se recorta conservando el principio y el final, porque en los codigos
   * de ruta lo que las distingue suele estar en los extremos (zona al inicio,
   * consecutivo al final); cortar solo por la derecha haria chocar rutas
   * distintas contra la restriccion de unicidad.
   */
  private buildCodigoCajaRuta(codigoRuta: string) {
    const base = `CAJA-${codigoRuta}`;
    if (base.length <= 20) return base;
    // "CAJA-" (5) + 10 primeros + "-" (1) + 4 ultimos = 20
    const start = codigoRuta.slice(0, 10);
    const end = codigoRuta.slice(-4);
    return `CAJA-${start}-${end}`;
  }

  private getInicioFinHoy() {
    const { startDate, endDate } = getBogotaStartEndOfDay(new Date());
    return { inicio: startDate, fin: endDate };
  }

  private isCollector(actor: RouteActor) {
    return String(actor?.rol || '').toUpperCase() === RolUsuario.COBRADOR;
  }

  private isAssignedRouteSupervisor(actor: RouteActor) {
    const rol = String(actor?.rol || '').toUpperCase();
    return rol === RolUsuario.SUPERVISOR;
  }

  private assertCollectorOwnUser(cobradorId: string, actor?: RouteActor) {
    if (!this.isCollector(actor)) return;
    if (actor?.id && actor.id === cobradorId) return;
    throw new ForbiddenException(
      'No tienes permiso para consultar información de otro cobrador.',
    );
  }

  /**
   * Un COBRADOR solo puede tocar la ruta que tiene asignada.
   *
   * Para los demas roles no hace nada: su acceso ya lo resuelven los guards de
   * roles y permisos del controlador. Esta comprobacion existe porque el guard
   * solo sabe que el usuario es cobrador, no si esa ruta en particular es suya;
   * sin ella un cobrador podria consultar la cartera de otro cambiando el id en
   * la URL.
   */
  private async assertCollectorOwnRoute(rutaId: string, actor?: RouteActor) {
    if (!this.isCollector(actor)) return;
    const ruta = await this.prisma.ruta.findFirst({
      where: {
        id: rutaId,
        eliminadoEn: null,
        cobradorId: actor?.id || '__NO_ACTOR_ID__',
      },
      select: { id: true },
    });
    if (!ruta?.id) {
      throw new ForbiddenException(
        'No tienes permiso para acceder a esta ruta.',
      );
    }
  }

  /**
   * Un SUPERVISOR solo puede tocar las rutas que supervisa.
   *
   * `findOne` ya lo hacia —acota la consulta con `supervisorId: actor.id`—,
   * pero editar, archivar, activar y mover clientes no recibian siquiera el
   * actor: con el id en la URL, un supervisor operaba sobre la ruta de otro.
   * Editar no es cosmetico: `update` admite `cobradorId`, o sea que podia
   * cambiar quien cobra una ruta ajena, y el dinero entra a la caja de quien
   * cobra.
   *
   * Para los demas roles no hace nada: el coordinador y la oficina atienden
   * cualquier ruta a proposito.
   */
  private async assertSupervisorOwnRoute(rutaId: string, actor?: RouteActor) {
    if (!this.isAssignedRouteSupervisor(actor)) return;
    const ruta = await this.prisma.ruta.findFirst({
      where: {
        id: rutaId,
        eliminadoEn: null,
        supervisorId: actor?.id || '__NO_ACTOR_ID__',
      },
      select: { id: true },
    });
    if (!ruta?.id) {
      throw new ForbiddenException(
        'No tienes permiso para realizar operaciones en esta ruta supervisada.',
      );
    }
  }

  /**
   * Normaliza la fecha operativa a clave `YYYY-MM-DD` de Bogota. Misma regla que
   * `PaymentsService.parseFechaOperativaPagoKey`: una clave ya formada se respeta
   * tal cual, sin reinterpretarle zona horaria.
   */
  private parseFechaOperativaBogotaKey(value?: string | null) {
    if (!value) return getBogotaDayKey(new Date());

    const raw = String(value).trim();

    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      return raw;
    }

    const date = new Date(raw);

    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException(
        'fechaOperativa inválida. Debe usar formato YYYY-MM-DD.',
      );
    }

    return getBogotaDayKey(date);
  }

  private async buscarTransaccionCajaDia(
    cajaId: string,
    inicio: Date,
    fin: Date,
  ) {
    const porDiaBogota = await this.prisma.transaccion.findFirst({
      where: {
        cajaId,
        fechaTransaccion: {
          gte: inicio,
          lt: fin,
        },
      },
      select: {
        id: true,
        fechaTransaccion: true,
        creadoPorId: true,
        tipoReferencia: true,
      },
    });

    if (porDiaBogota?.id) return porDiaBogota;

    // Fallback: buscar por rango UTC completo del día
    const hoyUtcInicio = new Date();
    hoyUtcInicio.setUTCHours(0, 0, 0, 0);
    const hoyUtcFin = new Date();
    hoyUtcFin.setUTCHours(23, 59, 59, 999);

    const porUtc = await this.prisma.transaccion.findFirst({
      where: {
        cajaId,
        fechaTransaccion: {
          gte: hoyUtcInicio,
          lte: hoyUtcFin,
        },
      },
      select: {
        id: true,
        fechaTransaccion: true,
        creadoPorId: true,
        tipoReferencia: true,
      },
    });

    return porUtc || null;
  }

  private async buscarActivacionRutaDia(
    cajaId: string,
    inicio: Date,
    fin: Date,
  ) {
    return this.prisma.transaccion.findFirst({
      where: {
        cajaId,
        tipoReferencia: 'ACTIVACION_RUTA',
        fechaTransaccion: {
          gte: inicio,
          lt: fin,
        },
      },
      select: {
        id: true,
        fechaTransaccion: true,
        creadoPorId: true,
        tipoReferencia: true,
      },
    });
  }

  async getRutaActivadaHoy(rutaId: string, actor?: RouteActor) {
    await this.assertCollectorOwnRoute(rutaId, actor);
    await this.assertSupervisorOwnRoute(rutaId, actor);

    const ruta = await this.prisma.ruta.findFirst({
      where: { id: rutaId, eliminadoEn: null },
      select: { id: true, nombre: true },
    });

    if (!ruta) {
      throw new NotFoundException('Ruta no encontrada');
    }

    const cajaRuta = await this.prisma.caja.findFirst({
      where: { rutaId: rutaId, tipo: 'RUTA', activa: true },
      select: { id: true },
    });

    if (!cajaRuta?.id) {
      throw new NotFoundException('Caja de ruta no encontrada');
    }

    if (this.isDomingoBogota()) {
      return {
        rutaId,
        activadaHoy: false,
        operableHoy: false,
        diaNoLaboral: true,
        activacionId: null,
        activacionReal: false,
        tipoReferenciaActivacion: null,
        fechaActivacion: null,
        activadaPorId: null,
        message: 'Hoy es domingo. La ruta no está operable.',
      };
    }

    const fechaOperativa = getBogotaDayKey(new Date());
    const activacionIdempotencyKey = `ACTIVACION_RUTA:${ruta.id}:${fechaOperativa}`;

    const { inicio, fin } = this.getInicioFinHoy();
    const activacionRutaHoy =
      (await this.prisma.transaccion.findFirst({
        where: {
          idempotencyKey: activacionIdempotencyKey,
        },
        select: {
          id: true,
          fechaTransaccion: true,
          creadoPorId: true,
          tipoReferencia: true,
        },
      })) || (await this.buscarActivacionRutaDia(cajaRuta.id, inicio, fin));

    return {
      rutaId,
      activadaHoy: !!activacionRutaHoy?.id,
      operableHoy: !!activacionRutaHoy?.id,
      diaNoLaboral: false,
      activacionId: activacionRutaHoy?.id || null,
      activacionReal: !!activacionRutaHoy?.id,
      tipoReferenciaActivacion: activacionRutaHoy?.tipoReferencia || null,
      fechaActivacion: activacionRutaHoy?.fechaTransaccion
        ? formatBogotaOffsetIso(activacionRutaHoy.fechaTransaccion)
        : null,
      activadaPorId: activacionRutaHoy?.creadoPorId || null,
    };
  }

  /**
   * Abre la jornada del dia de una ruta.
   *
   * La activacion se registra como una transaccion de monto 0 con referencia
   * ACTIVACION_RUTA en la caja de la ruta. No mueve plata: es la marca de que ese
   * dia la ruta salio a operar, y de ella cuelga la `RutaJornada` que despues se
   * cierra y se cuadra.
   *
   * Detalles que importan:
   *  - Domingo no hay jornada operativa, y se bloquea aqui.
   *  - Se toma un `SELECT ... FOR UPDATE` sobre la caja: si el cobrador toca
   *    "activar" dos veces seguidas (o reintenta sin red), las dos peticiones no
   *    pueden crear dos activaciones del mismo dia.
   *  - Es idempotente: si ya hay activacion hoy se devuelve esa
   *    (`creadaAhora: false`), y la clave `ACTIVACION_RUTA:<ruta>:<dia>` respalda
   *    lo mismo a nivel de base.
   *  - Al activar se pasan a PENDIENTE_CIERRE las jornadas de dias anteriores que
   *    quedaron ABIERTAS: una ruta no puede tener abierto un dia que ya paso.
   */
  async activarRutaHoy(rutaId: string, actor?: RouteActor) {
    const userId = actor?.id;
    if (!userId) {
      throw new BadRequestException('Usuario inválido');
    }

    // Sin esto un supervisor activaba la jornada de CUALQUIER ruta con solo
    // cambiar el id en la URL: mover jornadas ABIERTA a PENDIENTE_CIERRE y
    // abrir la suya no es un permiso que tenga sobre rutas ajenas.
    await this.assertSupervisorOwnRoute(rutaId, actor);

    // `activar-hoy` es de oficina: el cobrador no puede concederse la jornada
    // a si mismo —en la calle no puede autorizarse (ver
    // docs/autorizacion-medida-rol-por-rol.md). El controller ya lo deja
    // fuera por @Roles; esto es el segundo candado por si el decorador se
    // olvida o alguien llega al servicio por otra via.
    if (this.isCollector(actor)) {
      throw new ForbiddenException(
        'La jornada la activa la oficina; el cobrador no puede activarla.',
      );
    }

    if (this.isDomingoBogota()) {
      throw new BadRequestException(
        'No se puede activar una ruta en domingo. No hay jornada operativa.',
      );
    }

    const ruta = await this.prisma.ruta.findFirst({
      where: { id: rutaId, eliminadoEn: null },
      select: { id: true, nombre: true, cobradorId: true },
    });

    if (!ruta) {
      throw new NotFoundException('Ruta no encontrada');
    }

    const cajaRuta = await this.prisma.caja.findFirst({
      where: { rutaId, tipo: 'RUTA', activa: true },
      select: { id: true },
    });

    if (!cajaRuta?.id) {
      throw new NotFoundException('Caja de ruta no encontrada');
    }

    const { inicio, fin } = this.getInicioFinHoy();
    const fechaOperativa = getBogotaDayKey(new Date());
    const activacionIdempotencyKey = `ACTIVACION_RUTA:${ruta.id}:${fechaOperativa}`;

    let resultadoActivacion: {
      id: string;
      fechaTransaccion: Date;
      tipoReferencia: string | null;
      creadaAhora: boolean;
    };

    try {
      resultadoActivacion = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "cajas" WHERE id = ${cajaRuta.id} FOR UPDATE`;

        await tx.rutaJornada.updateMany({
          where: {
            rutaId,
            estado: 'ABIERTA',
            fechaOperativa: { lt: fechaOperativa },
          },
          data: { estado: 'PENDIENTE_CIERRE' },
        });

        // Primero buscar específicamente la activación de la ruta
        const activacionRutaHoy = await tx.transaccion.findFirst({
          where: {
            cajaId: cajaRuta.id,
            tipoReferencia: 'ACTIVACION_RUTA',
            fechaTransaccion: {
              gte: inicio,
              lt: fin,
            },
          },
          select: {
            id: true,
            fechaTransaccion: true,
            tipoReferencia: true,
          },
        });

        if (activacionRutaHoy?.id) {
          return this.activarConActivacionPrevia(tx, {
            rutaId,
            cajaId: cajaRuta.id,
            fechaOperativa,
            idempotencyKey: activacionIdempotencyKey,
            activacion: activacionRutaHoy,
          });
        }

        // Se removió la validación de transaccionCajaHoy que impedía activar la ruta
        // si ya se habían registrado movimientos previos hoy (por ejemplo, desembolsos o adición de bases).
        return this.activarConActivacionNueva(tx, {
          userId,
          rol: actor?.rol,
          ruta,
          cajaId: cajaRuta.id,
          fechaOperativa,
          idempotencyKey: activacionIdempotencyKey,
        });
      });
    } catch (error) {
      resultadoActivacion = await this.recuperarActivacionTrasConflicto(error, {
        cajaId: cajaRuta.id,
        inicio,
        fin,
        idempotencyKey: activacionIdempotencyKey,
      });
    }

    return this.finalizarActivacionRuta(ruta, resultadoActivacion);
  }

  private async recuperarActivacionTrasConflicto(
    error: unknown,
    args: {
      cajaId: string;
      inicio: Date;
      fin: Date;
      idempotencyKey: string;
    },
  ): Promise<{
    id: string;
    fechaTransaccion: Date;
    tipoReferencia: string | null;
    creadaAhora: boolean;
  }> {
    if (codigoDeError(error) !== 'P2002') {
      throw error;
    }

    const activacionExistente =
      (await this.prisma.transaccion.findFirst({
        where: { idempotencyKey: args.idempotencyKey },
        select: {
          id: true,
          fechaTransaccion: true,
          tipoReferencia: true,
        },
      })) ||
      (await this.buscarActivacionRutaDia(args.cajaId, args.inicio, args.fin));

    if (!activacionExistente?.id) {
      throw new ConflictException(
        'La caja ya tiene un movimiento registrado para hoy, pero no existe una activación operativa de ruta.',
      );
    }

    return {
      id: activacionExistente.id,
      fechaTransaccion: activacionExistente.fechaTransaccion,
      tipoReferencia: activacionExistente.tipoReferencia,
      creadaAhora: false,
    };
  }

  private async finalizarActivacionRuta(
    ruta: { id: string; nombre: string; cobradorId: string | null },
    resultadoActivacion: {
      id: string;
      fechaTransaccion: Date;
      tipoReferencia: string | null;
      creadaAhora: boolean;
    },
  ) {
    if (ruta.cobradorId && resultadoActivacion.creadaAhora) {
      await this.notificacionesService.create({
        usuarioId: ruta.cobradorId,
        titulo: 'Ruta Activada',
        mensaje: `Se activó tu ruta ${ruta.nombre} para hoy. Ya puedes iniciar cobros.`,
        tipo: 'RUTA',
        entidad: 'Ruta',
        entidadId: ruta.id,
        metadata: { rutaId: ruta.id, activadaHoy: true },
      });
    }

    this.notificacionesGateway.broadcastRutasActualizadas({
      accion: 'ACTUALIZAR',
      rutaId: ruta.id,
    });

    this.notificacionesGateway.broadcastDashboardsActualizados({});

    const activacionReal =
      resultadoActivacion.tipoReferencia === 'ACTIVACION_RUTA';

    // Verificar si hay cierre pendiente de jornada anterior
    const cierrePendiente = await this.getCierrePendienteRuta(ruta.id);

    return {
      rutaId: ruta.id,
      activadaHoy: true,
      operableHoy: true,
      activacionId: resultadoActivacion.id,
      activacionReal,
      tipoReferenciaActivacion: resultadoActivacion.tipoReferencia,
      cierrePendienteAnterior: cierrePendiente,
      message: cierrePendiente
        ? 'Ruta activada para hoy, pero existe una jornada anterior pendiente de cierre.'
        : resultadoActivacion.creadaAhora
          ? 'Ruta activada para hoy correctamente'
          : 'La ruta ya estaba activada hoy',
    };
  }

  private async activarConActivacionPrevia(
    tx: TransaccionPrisma,
    args: {
      rutaId: string;
      cajaId: string;
      fechaOperativa: string;
      idempotencyKey: string;
      activacion: {
        id: string;
        fechaTransaccion: Date;
        tipoReferencia: string | null;
      };
    },
  ) {
    const { activacion } = args;
    if (typeof tx.transaccion.updateMany === 'function') {
      await tx.transaccion.updateMany({
        where: {
          id: activacion.id,
          idempotencyKey: null,
        },
        data: {
          idempotencyKey: args.idempotencyKey,
        },
      });
    }

    await this.registrarJornadaActiva(tx, {
      rutaId: args.rutaId,
      cajaId: args.cajaId,
      fechaOperativa: args.fechaOperativa,
      activacionTransaccionId: activacion.id,
      activadaEn: activacion.fechaTransaccion,
    });

    return {
      id: activacion.id,
      fechaTransaccion: activacion.fechaTransaccion,
      tipoReferencia: activacion.tipoReferencia,
      creadaAhora: false,
    };
  }

  private async activarConActivacionNueva(
    tx: TransaccionPrisma,
    args: {
      userId: string;
      rol: RolUsuario | undefined;
      ruta: { id: string; nombre: string; cobradorId: string | null };
      cajaId: string;
      fechaOperativa: string;
      idempotencyKey: string;
    },
  ) {
    const creada = await tx.transaccion.create({
      data: {
        numeroTransaccion: `AR-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        cajaId: args.cajaId,
        tipo: 'TRANSFERENCIA',
        monto: 0,
        descripcion: `Activación de ruta del día: ${args.ruta.nombre}`,
        tipoReferencia: 'ACTIVACION_RUTA',
        referenciaId: `RUTA:${args.ruta.id}`,
        idempotencyKey: args.idempotencyKey,
        creadoPorId: args.userId,
      },
      select: {
        id: true,
        fechaTransaccion: true,
        tipoReferencia: true,
      },
    });

    await this.registrarJornadaActiva(tx, {
      rutaId: args.ruta.id,
      cajaId: args.cajaId,
      fechaOperativa: args.fechaOperativa,
      activacionTransaccionId: creada.id,
      activadaEn: creada.fechaTransaccion,
    });

    await tx.registroAuditoria.create({
      data: {
        usuarioId: args.userId,
        rolUsuario: args.rol,
        accion: 'JORNADA_ACTIVADA',
        entidad: 'RutaJornada',
        entidadId: args.ruta.id,
        valoresNuevos: {
          rutaId: args.ruta.id,
          rutaNombre: args.ruta.nombre,
          cobradorId: args.ruta.cobradorId,
          fechaOperativa: args.fechaOperativa,
          estado: 'ABIERTA',
          transaccionId: creada.id,
        },
      },
    });

    return {
      id: creada.id,
      fechaTransaccion: creada.fechaTransaccion,
      tipoReferencia: creada.tipoReferencia,
      creadaAhora: true,
    };
  }

  private async registrarJornadaActiva(
    tx: TransaccionPrisma,
    args: {
      rutaId: string;
      cajaId: string;
      fechaOperativa: string;
      activacionTransaccionId: string;
      activadaEn: Date;
    },
  ) {
    await tx.rutaJornada.upsert({
      where: {
        rutaId_fechaOperativa: {
          rutaId: args.rutaId,
          fechaOperativa: args.fechaOperativa,
        },
      },
      create: {
        rutaId: args.rutaId,
        cajaId: args.cajaId,
        fechaOperativa: args.fechaOperativa,
        estado: 'ABIERTA',
        activacionTransaccionId: args.activacionTransaccionId,
        activadaEn: args.activadaEn,
      },
      update: {
        cajaId: args.cajaId,
        activacionTransaccionId: args.activacionTransaccionId,
        activadaEn: args.activadaEn,
      },
    });
  }

  private isDomingoBogota(date = new Date()) {
    const day = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Bogota',
      weekday: 'short',
    }).format(date);

    return day === 'Sun';
  }

  async listarCreditosAsignadosACobrador(
    cobradorId: string,
    actor?: RouteActor,
  ) {
    this.assertCollectorOwnUser(cobradorId, actor);

    const asignaciones = await this.prisma.asignacionRuta.findMany({
      where: {
        cobradorId,

        activa: true,

        ruta: {
          eliminadoEn: null,
        },

        cliente: {
          eliminadoEn: null,
        },
      },

      orderBy: { ordenVisita: 'asc' },

      include: {
        ruta: {
          select: { id: true, nombre: true, codigo: true, activa: true },
        },

        cliente: {
          select: {
            id: true,

            nombres: true,

            apellidos: true,

            telefono: true,

            direccion: true,

            nivelRiesgo: true,

            prestamos: {
              where: {
                eliminadoEn: null,

                // Solo los creditos de las rutas de este cobrador: el cliente
                // puede tener otros en la ruta de otro companero.
                ruta: { cobradorId },

                estado: {
                  in: [
                    'ACTIVO',
                    'EN_MORA',
                    'PAGADO',
                    'INCUMPLIDO',
                    'PENDIENTE_APROBACION',
                  ],
                },

                estadoAprobacion: { not: EstadoAprobacion.RECHAZADO },
              },

              orderBy: { creadoEn: 'asc' },

              select: {
                id: true,
                numeroPrestamo: true,
                tipoPrestamo: true,
                saldoPendiente: true,
                frecuenciaPago: true,
                cantidadCuotas: true,
                estado: true,
                estadoAprobacion: true,
                producto: {
                  select: {
                    id: true,
                    nombre: true,
                    descripcion: true,
                  },
                },
                cuotas: {
                  where: {
                    estado: {
                      in: ['PENDIENTE', 'VENCIDA', 'PARCIAL', 'PRORROGADA'],
                    },
                  },
                  take: 100,
                  // montoCuota, montoNominal, estadoActual y
                  // saldoExigibleEnFechaOperativa NO son columnas de Cuota:
                  // se derivan mas abajo a partir de monto y montoPagado.
                  // Pedirselas a Prisma hacia fallar la consulta entera.
                  select: {
                    id: true,
                    numeroCuota: true,
                    monto: true,
                    estado: true,
                    fechaVencimiento: true,
                    fechaVencimientoProrroga: true,
                    montoPagado: true,
                  },
                },
                extensiones: {
                  orderBy: { creadoEn: 'desc' },
                  take: 1,
                  select: { id: true, nuevaFechaVencimiento: true },
                },
              },
            },
          },
        },
      },
    });

    const filas: unknown[] = [];

    for (const asig of asignaciones) {
      const cliente = asig.cliente;

      const prestamos = cliente?.prestamos || [];

      if (!prestamos.length) continue;

      const hoyKey = getBogotaDayKey(new Date());

      for (const p of prestamos) {
        // Step 1: Validate prestamo is operational
        if (!isPrestamoOperativoRuta(p)) continue;

        // Step 2: Resolve cuota objetivo
        const cuotaObjetivoBase = resolveCuotaObjetivoOperativa(p, hoyKey);
        if (!cuotaObjetivoBase) continue;

        // Step 3: Validate obligacion is operational
        if (
          !isObligacionOperativaRuta(
            { prestamo: p, cuota: cuotaObjetivoBase },
            hoyKey,
          )
        )
          continue;

        // Step 4: Get revision state
        const estadoRevision = getEstadoRevisionOperacion(p);

        // Step 5: Enrich cuota objetivo with necessary fields
        const cuotaObjetivo = {
          ...cuotaObjetivoBase,
          montoCuota: Number(
            cuotaObjetivoBase.montoCuota ?? cuotaObjetivoBase.monto ?? 0,
          ),
          montoNominal: Number(
            cuotaObjetivoBase.montoNominal ??
              cuotaObjetivoBase.montoCuota ??
              cuotaObjetivoBase.monto ??
              0,
          ),
          montoPagado: Number(cuotaObjetivoBase.montoPagado ?? 0),
          // Misma regla que `describirCuotaObjetivo`: lo exigible es la cuota
          // normal del periodo (no el remanente de una parcial), topeada por
          // el saldo total del crédito.
          saldoExigibleEnFechaOperativa: Math.min(
            Number(
              cuotaObjetivoBase.montoCuota ?? cuotaObjetivoBase.monto ?? 0,
            ),
            Math.max(0, Number(p.saldoPendiente ?? 0)),
          ),
          fechaEfectiva: getCuotaFechaEfectivaKeyRuta(cuotaObjetivoBase),
        };

        const cuotaEnProrroga =
          (cuotaObjetivo.estadoActual ?? cuotaObjetivo.estado) === 'PRORROGADA';

        filas.push({
          asignacionId: asig.id,

          rutaId: asig.rutaId,

          rutaNombre: asig.ruta?.nombre,

          rutaCodigo: asig.ruta?.codigo,

          ordenVisita: asig.ordenVisita,

          cliente: {
            id: cliente.id,
            nombres: cliente.nombres,
            apellidos: cliente.apellidos,
            telefono: cliente.telefono,
            direccion: cliente.direccion,
            nivelRiesgo: cliente.nivelRiesgo,
          },

          prestamo: {
            id: p.id,
            tipo: p.tipoPrestamo,
            numeroPrestamo: p.numeroPrestamo,
            saldoPendiente: Number(p.saldoPendiente),
            frecuenciaPago: p.frecuenciaPago,
            cantidadCuotas: p.cantidadCuotas,
            estado: p.estado,
            articulo: p.producto?.nombre || p.producto?.descripcion || null,
            proximaCuota: {
              id: cuotaObjetivo.id,
              numeroCuota: cuotaObjetivo.numeroCuota,
              monto: cuotaObjetivo.montoCuota,
              estado: cuotaObjetivo.estadoActual ?? cuotaObjetivo.estado,
              fechaVencimiento: cuotaObjetivo.fechaVencimiento,
              fechaVencimientoProrroga: cuotaObjetivo.fechaVencimientoProrroga,
              enProrroga: cuotaEnProrroga,
            },
            fechaEfectiva: cuotaObjetivo.fechaEfectiva,
            cuotaObjetivo,
            cuotaObjetivoId: cuotaObjetivo.id,
            montoCuotaNormal: cuotaObjetivo.montoNominal,
            montoMetaOperativaPendiente:
              cuotaObjetivo.saldoExigibleEnFechaOperativa,
            estadoAprobacion: estadoRevision.estadoAprobacion,
            estadoEfectoProvisional: estadoRevision.estadoEfectoProvisional,
            esProvisional: estadoRevision.esProvisional,
            esRevertido: estadoRevision.esRevertido,
            etiquetaRevision: estadoRevision.etiquetaRevision,
          },
        });
      }
    }

    return {
      cobradorId,

      total: filas.length,

      data: filas,
    };
  }

  async create(createRouteDto: CreateRouteDto, actor?: RouteActor) {
    try {
      // El código se guarda siempre con el mismo formato (RT-NOMBRE): es lo que
      // se escribe en la columna "Ruta código" de las importaciones, y cuando
      // cada quien lo escribía a su manera la fila no encontraba la ruta.
      const codigo = normalizarCodigoRuta(createRouteDto.codigo);
      if (!codigo) {
        throw new BadRequestException(
          'El código de ruta no puede quedar vacío. Escriba un nombre corto (por ejemplo "Centro") y el sistema lo guarda como RT-CENTRO.',
        );
      }

      // Verificar si el código ya existe

      const existingRoute = await this.prisma.ruta.findUnique({
        where: { codigo },
      });

      if (existingRoute) {
        throw new ConflictException('El código de ruta ya existe');
      }

      // Verificar si el cobrador existe

      const cobrador = await this.prisma.usuario.findFirst({
        where: {
          id: createRouteDto.cobradorId,

          rol: 'COBRADOR',
        },
      });

      if (!cobrador) {
        throw new BadRequestException(
          'El cobrador especificado no existe o no tiene el rol correcto',
        );
      }

      // Verificar supervisor si se proporciona

      if (createRouteDto.supervisorId) {
        const supervisor = await this.prisma.usuario.findFirst({
          where: {
            id: createRouteDto.supervisorId,

            rol: 'SUPERVISOR',
          },
        });

        if (!supervisor) {
          throw new BadRequestException(
            'El supervisor especificado no existe o no tiene rol SUPERVISOR',
          );
        }
      }

      // Verificar coordinador si se proporciona
      if (createRouteDto.coordinadorId) {
        const coordinador = await this.prisma.usuario.findFirst({
          where: { id: createRouteDto.coordinadorId, rol: 'COORDINADOR' },
        });

        if (!coordinador) {
          throw new BadRequestException(
            'El coordinador especificado no existe o no tiene rol COORDINADOR',
          );
        }
      }

      // Crear la ruta + su caja asociada (tipo RUTA) en una transacción

      const route = await this.prisma.$transaction(async (tx) => {
        const createdRoute = await tx.ruta.create({
          data: {
            codigo,
            nombre: createRouteDto.nombre,
            descripcion: createRouteDto.descripcion,
            zona: createRouteDto.zona,
            cobradorId: createRouteDto.cobradorId,
            supervisorId: createRouteDto.supervisorId,
            coordinadorId: createRouteDto.coordinadorId,
            activa: true,
          },
          include: {
            cobrador: SELECT_USUARIO_DE_RUTA,
            supervisor: SELECT_USUARIO_DE_RUTA,
            coordinador: SELECT_USUARIO_DE_RUTA,
          },
        });

        const codigoCaja = this.buildCodigoCajaRuta(createdRoute.codigo);
        const nombreCaja = `Caja ${createdRoute.nombre}`;

        const cajaExistente = await tx.caja.findFirst({
          where: { rutaId: createdRoute.id, tipo: 'RUTA', activa: true },
          select: { id: true },
        });

        if (!cajaExistente?.id) {
          await tx.caja.create({
            data: {
              codigo: codigoCaja,
              nombre: nombreCaja,
              tipo: 'RUTA',
              rutaId: createdRoute.id,
              responsableId: createdRoute.cobradorId,
              saldoActual: 0,
              activa: true,
            },
          });
        }

        // La auditoría va en la misma transacción: si falla, la ruta no queda
        // creada sin rastro. El autor es quien la crea, no el cobrador asignado.
        if (actor?.id) {
          await this.auditService.create(
            {
              usuarioId: actor.id,

              rolUsuario: actor.rol ?? null,

              accion: 'CREAR_RUTA',

              entidad: 'Ruta',

              entidadId: createdRoute.id,

              datosNuevos: {
                codigo: createdRoute.codigo,

                nombre: createdRoute.nombre,

                descripcion: createdRoute.descripcion,

                zona: createdRoute.zona,

                cobrador: `${createdRoute.cobrador.nombres} ${createdRoute.cobrador.apellidos}`,

                supervisor: createdRoute.supervisor
                  ? `${createdRoute.supervisor.nombres} ${createdRoute.supervisor.apellidos}`
                  : null,
              },
            },
            tx,
          );
        }

        return createdRoute;
      });

      if (createRouteDto.cobradorId) {
        await this.notificacionesService.create({
          usuarioId: createRouteDto.cobradorId,

          titulo: 'Nueva Ruta Asignada',

          mensaje: `Se te ha asignado la ruta ${route.nombre} (${route.codigo})`,

          tipo: 'RUTA',

          entidad: 'Ruta',

          entidadId: route.id,
        });
      }

      this.notificacionesGateway.broadcastRutasActualizadas({
        accion: 'CREAR',

        rutaId: route.id,
      });

      this.notificacionesGateway.broadcastDashboardsActualizados({});

      return route;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new ConflictException('El código de ruta ya existe');
        }

        if (error.code === 'P2003') {
          throw new BadRequestException(
            'Relación inválida con cobrador o supervisor',
          );
        }
      }

      throw error;
    }
  }

  async findAll(
    options?: {
      skip?: number;

      take?: number;

      search?: string;

      activa?: boolean;

      cobradorId?: string;

      supervisorId?: string;
    },
    actor?: RouteActor,
  ) {
    const { skip, take, search, activa, supervisorId } = options || {};
    const rolActor = String(actor?.rol || '').toUpperCase();

    const where: Prisma.RutaWhereInput = {
      eliminadoEn: null,
    };

    if (search?.trim()) {
      // Cada palabra contra `busquedaNorm` (nombre, código, zona,
      // descripción) o el de los responsables (cobrador, supervisor y
      // coordinador son Usuario).
      const condiciones = tokensNormalizadosDeBusqueda(search).map((token) => ({
        OR: [
          { busquedaNorm: { contains: token } },
          { cobrador: { busquedaNorm: { contains: token } } },
          { supervisor: { busquedaNorm: { contains: token } } },
          { coordinador: { busquedaNorm: { contains: token } } },
        ],
      }));
      const previas: Prisma.RutaWhereInput[] = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [...previas, ...condiciones];
    }

    if (activa !== undefined) {
      where.activa = activa;
    }

    // Filtrado por rol del actor
    if (rolActor === RolUsuario.COBRADOR) {
      where.cobradorId = actor?.id || '__NO_ACTOR_ID__';
    } else if (rolActor === RolUsuario.SUPERVISOR) {
      where.supervisorId = actor?.id || '__NO_ACTOR_ID__';
    } else if (rolActor === RolUsuario.COORDINADOR) {
      // Coordinador ve todas las rutas, no filtra por supervisorId ni cobradorId
    } else {
      // ADMIN y SUPER_ADMINISTRADOR: visibilidad total, pero pueden aplicar filtros explícitos
      if (options?.cobradorId) {
        where.cobradorId = options.cobradorId;
      }
      if (supervisorId) {
        where.supervisorId = supervisorId;
      }
    }

    try {
      const [rutas, total] = await Promise.all([
        this.prisma.ruta.findMany({
          where,

          skip,

          take,

          include: {
            cobrador: SELECT_USUARIO_DE_RUTA,

            supervisor: SELECT_USUARIO_DE_RUTA,
            coordinador: SELECT_USUARIO_DE_RUTA,

            asignaciones: {
              where: { activa: true },
              select: { clienteId: true, creadoEn: true },
            },

            _count: {
              select: {
                asignaciones: { where: { activa: true } },

                gastos: true,
              },
            },
          },

          orderBy: { creadoEn: 'desc' },
        }),

        this.prisma.ruta.count({ where }),
      ]);

      // Calcular estadísticas para cada ruta

      const rutaIds = rutas.map((r) => r.id);
      const cierresPendientesMap =
        await this.getCierresPendientesRutasMap(rutas);
      // Activacion del dia. Va en un campo aparte y NO en `estado`: `estado` dice
      // si la ruta esta habilitada, y hay pantallas que cuentan
      // `estado === 'ACTIVA'` como KPI. Meterle un tercer valor bajaria ese
      // contador y sacaria las rutas de la pestaña "Habilitadas".
      const { activadas: rutasActivadasHoy, diaNoLaboral } =
        await this.getActivacionHoyRutasMap(rutaIds);

      const asignacionesPorRuta = new Map(
        rutas
          .filter((r) => r.asignaciones.length > 0)
          .map((r) => [r.id, r.asignaciones.length]),
      );
      const rutasConClientes = [...asignacionesPorRuta.keys()];
      const ahora = new Date();
      const fecha = getBogotaDayKey(ahora);
      const { startDate, endDate } = getBogotaStartEndOfDayFromKey(fecha);
      const detalles = await this.proyectarRutas(
        rutasConClientes,
        fecha,
        (id, datos) => {
          const { resumen } = this.proyectarVisitas(id, fecha, datos);
          return { resumen, mora: moraDelListado(datos, startDate) };
        },
        // De toda la proyeccion, este listado usa `resumen` y `mora`: ninguna
        // cuota viaja al navegador desde aqui.
        { cuotasSoloParaElResumen: true, agregarCuotasEnPostgres: true },
        asignacionesPorRuta,
      );
      const movimientos = await leerRecaudoContable(
        this.prisma,
        rutasConClientes,
        startDate,
        endDate,
      );
      const desde = new Date(ahora.getTime() - 7 * 86_400_000);
      const rutasConEstadisticas = rutas.map((ruta) => {
        const detalle = detalles.get(ruta.id);
        if (ruta.asignaciones.length && !detalle) {
          this.logger.error(
            `La proyección del listado no devolvió la ruta ${ruta.id}`,
          );
          throw new InternalServerErrorException(
            'No se pudo calcular el resumen operativo de todas las rutas.',
          );
        }
        const mora = detalle?.mora ?? 0;
        const cobranza = detalle?.resumen.recaudoOperativo ?? 0;
        const meta = detalle?.resumen.meta ?? 0;
        // Misma regla canonica que el detalle (`src/reports/meta-recaudo.ts`).
        // El LISTADO inventaba 100 sin meta y el detalle dejaba 0: la misma
        // ruta daba dos cifras segun por donde se mirara.
        const avance = computeEficienciaRecaudo(cobranza, meta) ?? 0;
        const movimiento = movimientos.get(ruta.id);
        const cierre = cierresPendientesMap.get(ruta.id);
        /*
         * Las asignaciones se usan para CALCULAR, no se mandan.
         *
         * El `...ruta` las esparcia enteras: la lista de clientes de CADA ruta
         * viajaba en el listado. Medido contra una base de carga de 2.000
         * clientes y 20 rutas: 33.764 bytes por ruta, 635 KB en total, 1,47 s
         * —contra 13 KB y 0,29 s en desarrollo—. Crece con los clientes, asi
         * que con 10.000 serian megas, y es la pantalla que el coordinador
         * tiene abierta todo el dia.
         *
         * El listado solo necesita el numero: lo lee de `clientesAsignados`
         * (`RutasPageView.tsx`), que se sigue calculando aqui con el `Set` de
         * siempre. Quien necesita la lista es el DETALLE, y la pide a `findOne`.
         */
        const {
          asignaciones: asignacionesParaCalcular,
          ...rutaSinAsignaciones
        } = ruta;
        return {
          ...rutaSinAsignaciones,
          clientesAsignados: new Set(
            asignacionesParaCalcular.map((a) => a.clienteId),
          ).size,
          cobranzaDelDia: cobranza,
          metaDelDia: meta,
          clientesNuevos: new Set(
            asignacionesParaCalcular
              .filter((a) => new Date(a.creadoEn) >= desde)
              .map((a) => a.clienteId),
          ).size,
          recaudoRegularizadoHoy: movimiento?.regularizado ?? 0,
          recaudoContableHoy: movimiento?.contable ?? 0,
          nivelRiesgo:
            mora > 30
              ? 'ALTO_RIESGO'
              : mora > 15
                ? 'RIESGO_MODERADO'
                : mora > 10
                  ? 'PRECAUCION'
                  : mora > 5
                    ? 'LEVE_RETRASO'
                    : 'PELIGRO_MINIMO',
          porcentajeMora: Number(mora.toFixed(2)),
          avanceDiario: Number(avance.toFixed(2)),
          cobrador: `${ruta.cobrador.nombres} ${ruta.cobrador.apellidos}`,
          estado: ruta.activa ? 'ACTIVA' : 'INACTIVA',
          activadaHoy: rutasActivadasHoy.has(ruta.id),
          diaNoLaboral,
          frecuenciaVisita: 'DIARIO',
          cierrePendienteAnterior: cierre?.cierrePendienteAnterior ?? null,
          cierresPendientes: cierre?.cierresPendientes ?? [],
          totalCierresPendientes: cierre?.totalCierresPendientes ?? 0,
          tieneCierrePendiente: cierre?.tieneCierrePendiente ?? false,
        };
      });

      return {
        data: rutasConEstadisticas,

        meta: {
          total,

          skip: skip || 0,

          take: take || rutas.length,
        },
      };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error('Error al consultar el listado de rutas', error);
      throw new InternalServerErrorException(
        'No se pudieron obtener las rutas. Intente nuevamente.',
      );
    }
  }

  async findOne(id: string, actor?: RouteActor) {
    try {
      await this.assertCollectorOwnRoute(id, actor);

      const { startDate: hoyInicioUTC } = getBogotaStartEndOfDay(new Date());

      const ruta = await this.prisma.ruta.findFirst({
        where: {
          id,

          eliminadoEn: null,

          ...(this.isAssignedRouteSupervisor(actor)
            ? { supervisorId: actor?.id || '__NO_ACTOR_ID__' }
            : {}),
        },

        include: includeDelDetalleDeRuta(id, hoyInicioUTC),
      });

      if (!ruta) {
        throw new NotFoundException('Ruta no encontrada');
      }

      // Calcular estadísticas detalladas
      // IMPORTANTE: deduplicar para evitar doble conteo si un cliente tiene
      // más de una asignación activa en la misma ruta.
      const clientesIds = [
        ...new Set(ruta.asignaciones.map((a) => a.clienteId)),
      ];

      const estadisticas = {
        clientesAsignados: ruta._count.asignaciones,

        cobranzaDelDia: 0,

        metaDelDia: 0,

        clientesNuevos: 0,

        totalDeuda: 0,

        prestamosActivos: 0,

        // Ver la nota del mismo objeto en `findAll`: los asigna el codigo de abajo.
        recaudoRegularizadoHoy: 0,

        recaudoContableHoy: 0,
      };

      let nivelRiesgo = 'PELIGRO_MINIMO';

      let porcentajeMora = 0;

      let avanceDiario = 0;

      if (clientesIds.length > 0) {
        // Obtener registros de visita del día para excluir clientes ausentes de la meta
        const hoyKey2 = getBogotaDayKey(new Date());
        const registrosVisitas = await this.prisma.registroVisita.findMany({
          where: {
            rutaId: id,
            fechaVisita: hoyKey2,
          },
        });

        // Obtener pagos operativos de hoy para excluir ausentes que realmente pagaron hoy.
        // Las regularizaciones de jornadas pasadas no deben anular una ausencia operativa.
        const { startDate: inicioHoy, endDate: finHoy } =
          getBogotaStartEndOfDay(new Date());
        const pagosOperativosClientesHoy = await this.prisma.pago.findMany({
          where: {
            reversion: null,
            clienteId: { in: clientesIds },
            fechaPago: {
              gte: inicioHoy,
              lte: finHoy,
            },
            OR: [
              { origenGestion: null },
              { origenGestion: { not: 'CIERRE_PENDIENTE' } },
            ],
          },
          select: {
            clienteId: true,
          },
        });
        const clientesConPagoOperativoHoy = new Set(
          pagosOperativosClientesHoy.map((p) => p.clienteId),
        );

        const clientesSinMetaPorGestion = new Set(
          registrosVisitas
            .filter((r) => {
              const estado = String(r.estadoVisita || '').toLowerCase();
              return (
                estado === 'ausente' ||
                estado === 'reprogramado' ||
                estado === 'reprogramada' ||
                estado === 'reprogramacion' ||
                estado === 'reprogramación'
              );
            })
            .filter((r) => !clientesConPagoOperativoHoy.has(r.clienteId))
            .map((r) => r.clienteId),
        );

        // Obtener préstamos activos y en mora, excluyendo clientes ausentes
        const prestamosActivos = ruta.asignaciones
          .filter((a) => !clientesSinMetaPorGestion.has(a.clienteId))
          .flatMap((a) => a?.cliente?.prestamos || [])
          .filter((p) => p && p.eliminadoEn == null);

        const pIds = prestamosActivos.map((p) => p.id);
        // Una sola llamada: getBogotaStartEndOfDay devuelve límites del día bogotano en UTC.
        const { startDate: dInicioBogota, endDate: dFinBogota } =
          getBogotaStartEndOfDay(new Date());
        const dFinUTC = dFinBogota;

        if (pIds.length > 0) {
          // Ver la nota del mismo patron en `findAll`.
          const [pagosRutaRaw, cuotasCriterioQuery, cuotasInicialesHoy] =
            await Promise.all([
              this.prisma.pago.findMany({
                where: {
                  reversion: null,
                  /*
                   * Los pagos de los creditos DE ESTA RUTA.
                   *
                   * Iba por la asignacion del CLIENTE, asi que un pago hecho
                   * sobre un credito del mismo cliente en OTRA ruta entraba en
                   * la cobranza de esta. El listado ya lo acota por
                   * `Prestamo.rutaId` (`estadisticas-listado.ts`), y la ruta la
                   * lleva el credito, no el cliente.
                   */
                  prestamo: { rutaId: id },
                  fechaPago: { gte: dInicioBogota, lte: dFinBogota },
                },
                select: { montoTotal: true, origenGestion: true },
              }),
              this.prisma.cuota.findMany({
                where: {
                  prestamoId: { in: pIds },
                  estado: {
                    in: ['PENDIENTE', 'VENCIDA', 'PARCIAL', 'PRORROGADA'],
                  },
                  fechaVencimiento: { lte: dFinUTC },
                },
                select: {
                  prestamoId: true,
                  fechaVencimiento: true,
                  fechaPago: true,
                  estado: true,
                  monto: true,
                  montoPagado: true,
                },
                orderBy: [{ prestamoId: 'asc' }, { fechaVencimiento: 'asc' }],
              }),
              this.prisma.transaccion.aggregate({
                where: {
                  caja: { rutaId: id, activa: true },
                  tipoReferencia: 'CUOTA_INICIAL',
                  tipo: 'INGRESO',
                  fechaTransaccion: { gte: dInicioBogota, lte: dFinBogota },
                },
                _sum: { monto: true },
              }),
            ]);

          const montoMetaInicial = Number(cuotasInicialesHoy?._sum?.monto || 0);

          const pagosOperativosHoy = pagosRutaRaw.filter(
            (p) =>
              String(p?.origenGestion || '').toUpperCase() !==
              'CIERRE_PENDIENTE',
          );
          const pagosRegularizadosHoy = pagosRutaRaw.filter(
            (p) =>
              String(p?.origenGestion || '').toUpperCase() ===
              'CIERRE_PENDIENTE',
          );
          const recaudoRegularizadoHoy = pagosRegularizadosHoy.reduce(
            (sum, p) => sum + Number(p.montoTotal || 0),
            0,
          );

          estadisticas.cobranzaDelDia =
            pagosOperativosHoy.reduce(
              (sum, p) => sum + Number(p.montoTotal || 0),
              0,
            ) + montoMetaInicial;
          estadisticas.recaudoRegularizadoHoy = recaudoRegularizadoHoy;
          estadisticas.recaudoContableHoy =
            estadisticas.cobranzaDelDia + recaudoRegularizadoHoy;

          let metaNominal = 0;
          const primeraCuotaPorPrestamo = new Map<string, number>();
          for (const c of cuotasCriterioQuery) {
            if (!c?.prestamoId) continue;
            const pid = String(c.prestamoId);
            if (primeraCuotaPorPrestamo.has(pid)) continue;
            const monto = Math.max(
              0,
              Number(c.monto || 0) - Number(c.montoPagado || 0),
            );
            if (monto <= 0) continue;
            primeraCuotaPorPrestamo.set(pid, monto);
          }

          const diariosIds = prestamosActivos
            .filter((p) => {
              const freq = String(p.frecuenciaPago || '').toUpperCase();
              return freq === 'DIARIO' || freq === 'DIA';
            })
            .map((p) => p.id);

          const metaDiariaPorPrestamo = new Map<string, number>();
          const diariosIdsSet = new Set(diariosIds.map((pid) => String(pid)));
          if (diariosIdsSet.size > 0) {
            for (const c of cuotasCriterioQuery) {
              if (!c?.prestamoId) continue;
              const pid = String(c.prestamoId);
              if (!diariosIdsSet.has(pid)) continue;
              const monto = Math.max(
                0,
                Number(c.monto || 0) - Number(c.montoPagado || 0),
              );
              if (monto <= 0) continue;
              metaDiariaPorPrestamo.set(
                pid,
                Number(metaDiariaPorPrestamo.get(pid) || 0) + monto,
              );
            }
          }

          for (const p of prestamosActivos) {
            const pid = String(p.id);
            const freq = String(p.frecuenciaPago || '').toUpperCase();
            if (freq === 'DIARIO' || freq === 'DIA') {
              metaNominal += Number(metaDiariaPorPrestamo.get(pid) || 0);
              continue;
            }
            metaNominal += Number(primeraCuotaPorPrestamo.get(pid) || 0);
          }

          estadisticas.metaDelDia = metaNominal + estadisticas.cobranzaDelDia;
        }

        const cuotasCriterio = prestamosActivos.flatMap((p) => p?.cuotas || []);

        const deudaTotal = prestamosActivos.reduce(
          (acc, p) => acc + Number(p?.saldoPendiente || 0),
          0,
        );

        const montoVencido = cuotasCriterio
          .filter(
            (c) =>
              c.estado !== 'PAGADA' &&
              new Date(c.fechaVencimiento) < hoyInicioUTC,
          )
          .reduce((sum, c) => sum + Number(c.monto), 0);

        estadisticas.totalDeuda = deudaTotal;
        estadisticas.prestamosActivos = prestamosActivos.filter(
          (p) => p.estado !== 'PAGADO',
        ).length;

        // Misma regla canonica que la otra rama de este metodo.
        avanceDiario =
          computeEficienciaRecaudo(
            estadisticas.cobranzaDelDia,
            estadisticas.metaDelDia,
          ) ?? 0;

        // Calcular clientes nuevos (últimos 7 días)
        const sieteDiasAtras = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        estadisticas.clientesNuevos = await this.prisma.asignacionRuta.count({
          where: {
            rutaId: id,
            creadoEn: { gte: sieteDiasAtras },
            activa: true,
          },
        });

        const montoVencidoRiesgo = Number(montoVencido || 0);

        porcentajeMora =
          estadisticas.totalDeuda > 0
            ? (montoVencidoRiesgo / estadisticas.totalDeuda) * 100
            : 0;

        if (porcentajeMora > 30) nivelRiesgo = 'ALTO_RIESGO';
        else if (porcentajeMora > 15) nivelRiesgo = 'RIESGO_MODERADO';
        else if (porcentajeMora > 10) nivelRiesgo = 'PRECAUCION';
        else if (porcentajeMora > 5) nivelRiesgo = 'LEVE_RETRASO';
      }

      // BUG-01 FIX (instancia 3): una sola llamada con alias para hoyInicio y hoyFinUTC.
      const { startDate: hoyInicio } = getBogotaStartEndOfDay(new Date());

      const ultimoCierre = await this.prisma.transaccion.findFirst({
        where: {
          caja: { rutaId: id, tipo: 'RUTA' },
          tipoReferencia: 'CIERRE_RUTA',
        },
        orderBy: { fechaTransaccion: 'desc' },
        select: { fechaTransaccion: true },
      });

      const fechaDesde =
        ultimoCierre?.fechaTransaccion &&
        ultimoCierre.fechaTransaccion > hoyInicio
          ? ultimoCierre.fechaTransaccion
          : hoyInicio;

      const efectivoEntregadoAgg = await this.prisma.transaccion.aggregate({
        where: {
          caja: { rutaId: id, tipo: 'RUTA' },
          tipo: 'TRANSFERENCIA',
          tipoReferencia: 'RECOLECCION',
          // Solo cuenta la salida real desde caja ruta (evita doble conteo con TRX-IN en caja destino)
          numeroTransaccion: { startsWith: 'TRX-OUT-' },
          fechaTransaccion: { gte: fechaDesde },
        },
        _sum: { monto: true },
      });
      const efectivoEntregadoTotal = Number(
        efectivoEntregadoAgg._sum?.monto || 0,
      );

      const hoyKey2 = getBogotaDayKey(new Date());

      const registrosVisitas = await this.prisma.registroVisita.findMany({
        where: {
          rutaId: id,
          fechaVisita: hoyKey2,
        },
      });
      const visitasMap = new Map(registrosVisitas.map((r) => [r.clienteId, r]));

      // Las pasadas de abajo MUTAN estas filas: le agregan a la asignacion el estado de
      // visita, las notas y lo recaudado, y a cada credito su recaudo del dia. El tipo dice
      // eso —la fila de Prisma MAS lo que se le agrega— en vez de `any[]`, que lo tiraba todo.
      type AsignacionEnriquecida = (typeof ruta.asignaciones)[number] & {
        estadoVisita?: string | null;
        notasVisita?: string | null;
        recaudadoDelDia?: number;
        cliente?: {
          prestamos?: Array<
            NonNullable<
              (typeof ruta.asignaciones)[number]['cliente']
            >['prestamos'][number] &
              Partial<PrestamoDeVisita> & {
                fechaEfectiva?: string | Date | null;
              }
          >;
        } | null;
      };
      const asignaciones = ruta.asignaciones as AsignacionEnriquecida[];
      const prestamosIdsRuta = [
        ...new Set(
          asignaciones.flatMap((asig) =>
            (asig?.cliente?.prestamos || []).map((p) => p?.id).filter(Boolean),
          ),
        ),
      ];
      const pagosOperativosRutaHoy =
        prestamosIdsRuta.length > 0
          ? await this.prisma.pago.findMany({
              where: {
                reversion: null,
                rutaId: id,
                prestamoId: { in: prestamosIdsRuta },
                fechaPago: {
                  gte: hoyInicio,
                  lt: getBogotaStartEndOfDay(new Date()).endDate,
                },
                OR: [
                  { origenGestion: null },
                  { origenGestion: { not: 'CIERRE_PENDIENTE' } },
                ],
              },
              select: {
                prestamoId: true,
                clienteId: true,
                montoTotal: true,
              },
            })
          : [];
      const recaudoHoyPorPrestamo = new Map<string, number>();
      const recaudoHoyPorCliente = new Map<string, number>();
      for (const pago of pagosOperativosRutaHoy) {
        const monto = Number(pago.montoTotal || 0);
        if (pago.prestamoId) {
          const key = String(pago.prestamoId);
          recaudoHoyPorPrestamo.set(
            key,
            Number(recaudoHoyPorPrestamo.get(key) || 0) + monto,
          );
        }
        if (pago.clienteId) {
          const key = String(pago.clienteId);
          recaudoHoyPorCliente.set(
            key,
            Number(recaudoHoyPorCliente.get(key) || 0) + monto,
          );
        }
      }

      for (const asig of asignaciones) {
        const reg = visitasMap.get(asig.clienteId);
        const recaudoClienteHoy = Number(
          recaudoHoyPorCliente.get(String(asig.clienteId)) || 0,
        );
        if (reg) {
          asig.estadoVisita =
            reg.estadoVisita === 'ausente' && recaudoClienteHoy > 0
              ? 'pagado'
              : reg.estadoVisita;
          asig.notasVisita = reg.notas;
        }
        asig.recaudadoDelDia = recaudoClienteHoy;
        if (!asig.cliente || !asig.cliente.prestamos) continue;
        for (const p of asig.cliente.prestamos) {
          const recaudoPrestamoHoy = Number(
            recaudoHoyPorPrestamo.get(String(p.id)) || 0,
          );
          p.recaudadoDelDia = recaudoPrestamoHoy;
          p.recaudadoHoy = recaudoPrestamoHoy;

          // BUG-02 FIX: calcular monto acumulado sin mutar el objeto Prisma.
          // El monto/estado se inyecta directamente al construir proximaCuota más abajo.
          let montoAcumuladoHoy = 0;
          let esMoraAtrasada = false;
          if (p.cuotas?.length) {
            for (const c of p.cuotas) {
              const cuotaKey = getBogotaDayKey(new Date(c.fechaVencimiento));
              if (
                c.fechaVencimiento &&
                cuotaKey <= hoyKey2 &&
                c.estado !== 'PAGADA'
              ) {
                montoAcumuladoHoy += Number(c.monto);
                if (cuotaKey < hoyKey2) esMoraAtrasada = true;
              }
            }
          }

          // Enriquecer proximaCuota/fechaEfectiva en la respuesta (fuente autoritativa para frontend)
          const cuotasList = Array.isArray(p?.cuotas) ? p.cuotas : [];
          const extension = p?.extensiones?.[0] || null;
          // El tipo se deriva del propio arreglo en vez de escribirse a mano: asi no
          // puede quedarse atras si la consulta cambia lo que trae.
          type CuotaDeLaFila = (typeof cuotasList)[number];

          const isNoPagada = (c: CuotaDeLaFila) => {
            const s = String(c?.estado || '').toUpperCase();
            return (
              s !== 'PAGADA' &&
              s !== 'PAGADO' &&
              s !== 'ANULADA' &&
              s !== 'ANULADO'
            );
          };
          // Devuelve una fecha, no texto. Decia `string | null` y con `c: any` eso
          // compilaba: nadie comprobaba que `fechaVencimientoProrroga` y
          // `fechaVencimiento` son Date en la base. Sus dos consumidores la pasan a
          // `new Date(...)`, que traga las dos cosas, asi que no fallaba; pero quien
          // leyera la firma y le hiciera un `.slice` tendria un error en ejecucion.
          const getFechaEfectiva = (c: CuotaDeLaFila): Date | null => {
            if (!c) return null;
            const s = String(c?.estado || '').toUpperCase();
            return s === 'PRORROGADA' && c?.fechaVencimientoProrroga
              ? c.fechaVencimientoProrroga
              : (c?.fechaVencimiento ?? null);
          };

          const cuotasSorted = [...cuotasList].sort((a, b) => {
            const ak = getBogotaDayKey(
              new Date(getFechaEfectiva(a) || a?.fechaVencimiento),
            );
            const bk = getBogotaDayKey(
              new Date(getFechaEfectiva(b) || b?.fechaVencimiento),
            );
            return String(ak || '').localeCompare(String(bk || ''));
          });
          const prox = cuotasSorted.find(isNoPagada) || cuotasSorted[0] || null;

          const cuotaEnProrroga =
            String(prox?.estado || '').toUpperCase() === 'PRORROGADA';
          const fechaEfectiva =
            cuotaEnProrroga && prox?.fechaVencimientoProrroga
              ? prox.fechaVencimientoProrroga
              : (extension?.nuevaFechaVencimiento ??
                prox?.fechaVencimiento ??
                null);

          p.fechaEfectiva = fechaEfectiva;
          // BUG-02 FIX: usar monto acumulado (sin mutar) y estado calculado localmente.
          p.proximaCuota = prox
            ? {
                id: prox.id,
                numeroCuota: prox.numeroCuota,
                monto:
                  montoAcumuladoHoy > 0
                    ? montoAcumuladoHoy
                    : Number(prox.monto),
                estado:
                  esMoraAtrasada && montoAcumuladoHoy > 0
                    ? 'VENCIDA'
                    : prox.estado,
                fechaVencimiento: prox.fechaVencimiento,
                fechaVencimientoProrroga: prox.fechaVencimientoProrroga,
                enProrroga: cuotaEnProrroga,
              }
            : null;
        }
      }

      if (estadisticas.clientesAsignados > 0) {
        try {
          const detalleOperativoHoy = await this.getDailyVisits(
            id,
            hoyKey2,
            actor,
          );
          const resumenHoy = detalleOperativoHoy?.resumen || {};
          const recaudoOperativoHoy = Number(
            resumenHoy.recaudoOperativo ?? resumenHoy.recaudo ?? 0,
          );
          const metaOperativaHoy = Number(resumenHoy.meta ?? 0);

          estadisticas.cobranzaDelDia = recaudoOperativoHoy;
          estadisticas.metaDelDia = metaOperativaHoy;
          /*
           * Regla canonica: `src/reports/meta-recaudo.ts`. Las DOS ramas de
           * este mismo `findOne` calculaban el avance y no coincidian: la de
           * arriba dejaba 0 cuando la meta era cero y esta inventaba 100. El
           * mismo endpoint daba dos respuestas para la misma jornada.
           */
          avanceDiario =
            computeEficienciaRecaudo(recaudoOperativoHoy, metaOperativaHoy) ??
            0;

          const visitasOperativas = new Map(
            (detalleOperativoHoy?.visitas || []).map((visita) => [
              String(visita?.cliente?.id || visita?.clienteId || ''),
              visita,
            ]),
          );

          for (const asig of asignaciones) {
            // Sin anotacion: el `Map` ya sabe que guarda, y el `any` solo tapaba eso.
            const visitaOperativa = visitasOperativas.get(
              String(asig.clienteId || ''),
            );

            asig.estadoVisita =
              visitaOperativa?.estadoVisita ?? asig.estadoVisita;
            asig.notasVisita = visitaOperativa?.notasVisita ?? asig.notasVisita;
            asig.recaudadoDelDia = Number(
              visitaOperativa?.recaudadoDelDia || asig.recaudadoDelDia || 0,
            );

            if (asig.cliente) {
              // HALLAZGO, no un arreglo: aqui se sobreescribe el arreglo de creditos del
              // DETALLE (forma de Prisma, con `cuotas` y `extensiones`) con el de la
              // JORNADA (`PrestamoDeVisita`, que es otra forma). Parece intencional —la
              // pantalla quiere ver los creditos de la jornada— pero las dos formas no
              // coinciden y el `any` de `visitaOperativa` lo tapaba por completo.
              //
              // No se cambia el comportamiento: se deja escrito que el destino guarda una
              // de las dos formas, que es lo que de verdad pasa. Unificarlas es otro
              // trabajo y toca el contrato de la respuesta, asi que no va aqui.
              const clienteDelDetalle = asig.cliente as {
                prestamos?: unknown[];
              };
              clienteDelDetalle.prestamos = visitaOperativa?.prestamos || [];
            }
          }
        } catch {
          // Si el detalle operativo no está disponible, conservamos el cálculo
          // previo para no dejar la vista sin datos.
        }
      }

      return {
        ...ruta,

        estadisticas: {
          ...estadisticas,

          avanceDiario: parseFloat(avanceDiario.toFixed(2)),

          efectivoEntregado: efectivoEntregadoTotal,
        },

        nivelRiesgo,

        porcentajeMora: parseFloat(porcentajeMora.toFixed(2)),

        cobrador: `${ruta.cobrador.nombres} ${ruta.cobrador.apellidos}`,

        supervisor: ruta.supervisorId
          ? `${ruta.supervisor?.nombres ?? ''} ${ruta.supervisor?.apellidos ?? ''}`
          : undefined,
      };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException
      )
        throw error;

      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        throw new BadRequestException({
          message: 'Datos inválidos para obtener la ruta.',

          code: error.code,

          meta: error.meta,
        });
      }

      if (error instanceof Prisma.PrismaClientValidationError) {
        throw new BadRequestException({
          message: 'Datos inválidos para obtener la ruta.',

          details: error.message,
        });
      }

      throw new InternalServerErrorException(
        `Error al obtener la ruta: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  async update(id: string, updateRouteDto: UpdateRouteDto, actor?: RouteActor) {
    await this.assertSupervisorOwnRoute(id, actor);

    /*
     * El supervisor edita lo cosmético de su ruta; la estructura —quién
     * cobra, quién supervisa, quién coordina— es de coordinación/oficina.
     * Sin esta guarda un supervisor se cambiaba el `cobradorId` (y con él la
     * caja donde entra el efectivo y todas las asignaciones de visita) o le
     * cedía la ruta a otro supervisor con un PATCH.
     */
    if (this.isAssignedRouteSupervisor(actor)) {
      const camposDeEstructura = [
        'cobradorId',
        'supervisorId',
        'coordinadorId',
      ] as const;
      if (camposDeEstructura.some((c) => updateRouteDto[c] !== undefined)) {
        throw new ForbiddenException(
          'Solo coordinación puede cambiar el cobrador, el supervisor o el coordinador de una ruta.',
        );
      }
    }

    // Verificar si la ruta existe

    const existingRoute = await this.prisma.ruta.findFirst({
      where: {
        id,

        eliminadoEn: null,
      },
    });

    if (!existingRoute) {
      throw new NotFoundException('Ruta no encontrada');
    }

    // Verificar si el código ya existe (si se está actualizando)

    // Mismo formato que al crear (ver `normalizarCodigoRuta`).
    if (updateRouteDto.codigo) {
      const codigoNormalizado = normalizarCodigoRuta(updateRouteDto.codigo);
      if (!codigoNormalizado) {
        throw new BadRequestException(
          'El código de ruta no puede quedar vacío. Escriba un nombre corto (por ejemplo "Centro") y el sistema lo guarda como RT-CENTRO.',
        );
      }
      updateRouteDto.codigo = codigoNormalizado;
    }

    if (
      updateRouteDto.codigo &&
      updateRouteDto.codigo !== existingRoute.codigo
    ) {
      const duplicateCode = await this.prisma.ruta.findUnique({
        where: { codigo: updateRouteDto.codigo },
      });

      if (duplicateCode) {
        throw new ConflictException('El código de ruta ya existe');
      }
    }

    // Verificar cobrador si se proporciona

    if (updateRouteDto.cobradorId) {
      const cobrador = await this.prisma.usuario.findFirst({
        where: {
          id: updateRouteDto.cobradorId,

          rol: 'COBRADOR',
        },
      });

      if (!cobrador) {
        throw new BadRequestException(
          'El cobrador especificado no existe o no tiene el rol correcto',
        );
      }
    }

    // Verificar supervisor si se proporciona

    if (updateRouteDto.supervisorId) {
      const supervisor = await this.prisma.usuario.findFirst({
        where: {
          id: updateRouteDto.supervisorId,

          rol: 'SUPERVISOR',
        },
      });

      if (!supervisor) {
        throw new BadRequestException(
          'El supervisor especificado no existe o no tiene rol SUPERVISOR',
        );
      }
    }

    // Verificar coordinador si se proporciona
    if (updateRouteDto.coordinadorId) {
      const coordinador = await this.prisma.usuario.findFirst({
        where: { id: updateRouteDto.coordinadorId, rol: 'COORDINADOR' },
      });

      if (!coordinador) {
        throw new BadRequestException(
          'El coordinador especificado no existe o no tiene rol COORDINADOR',
        );
      }
    }

    try {
      const updatedRoute = await this.prisma.$transaction(async (tx) => {
        const route = await tx.ruta.update({
          where: { id },

          data: updateRouteDto,

          include: {
            cobrador: SELECT_USUARIO_DE_RUTA,

            supervisor: SELECT_USUARIO_DE_RUTA,
            coordinador: SELECT_USUARIO_DE_RUTA,
          },
        });

        if (
          updateRouteDto.cobradorId &&
          updateRouteDto.cobradorId !== existingRoute.cobradorId
        ) {
          await tx.asignacionRuta.updateMany({
            where: { rutaId: id, activa: true },
            data: { cobradorId: updateRouteDto.cobradorId },
          });

          await tx.caja.updateMany({
            where: { rutaId: id, tipo: 'RUTA', activa: true },
            data: { responsableId: updateRouteDto.cobradorId },
          });
        }

        // La auditoría de la edición va dentro de la misma transacción.
        if (actor?.id) {
          await tx.registroAuditoria.create({
            data: {
              usuarioId: actor.id,
              rolUsuario: actor.rol ?? null,
              accion: 'ACTUALIZAR_RUTA',
              entidad: 'Ruta',
              entidadId: route.id,
              valoresAnteriores: {
                codigo: existingRoute.codigo,
                nombre: existingRoute.nombre,
                descripcion: existingRoute.descripcion,
                zona: existingRoute.zona,
                cobradorId: existingRoute.cobradorId,
                supervisorId: existingRoute.supervisorId,
                coordinadorId: existingRoute.coordinadorId,
              },
              valoresNuevos: {
                codigo: route.codigo,
                nombre: route.nombre,
                descripcion: route.descripcion,
                zona: route.zona,
                cobradorId: route.cobradorId,
                supervisorId: route.supervisorId,
                coordinadorId: route.coordinadorId,
              },
            },
          });
        }

        return route;
      });

      if (
        updateRouteDto.cobradorId &&
        updateRouteDto.cobradorId !== existingRoute.cobradorId
      ) {
        await this.notificacionesService.create({
          usuarioId: updateRouteDto.cobradorId,

          titulo: 'Ruta Asignada',

          mensaje: `Se te ha asignado la ruta ${updatedRoute.nombre} (${updatedRoute.codigo})`,

          tipo: 'RUTA',

          entidad: 'Ruta',

          entidadId: updatedRoute.id,
        });
      }

      this.notificacionesGateway.broadcastRutasActualizadas({
        accion: 'ACTUALIZAR',

        rutaId: updatedRoute.id,
      });

      this.notificacionesGateway.broadcastDashboardsActualizados({});

      return updatedRoute;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new ConflictException('El código de ruta ya existe');
        }

        if (error.code === 'P2003') {
          throw new BadRequestException(
            'Relación inválida con cobrador o supervisor',
          );
        }
      }

      throw error;
    }
  }

  async remove(id: string, actor?: RouteActor) {
    await this.assertSupervisorOwnRoute(id, actor);

    // Verificar si la ruta existe

    const existingRoute = await this.prisma.ruta.findFirst({
      where: {
        id,

        eliminadoEn: null,
      },

      include: {
        _count: {
          select: {
            asignaciones: {
              where: { activa: true },
            },

            cajas: {
              where: { activa: true },
            },
          },
        },
      },
    });

    if (!existingRoute) {
      throw new NotFoundException('Ruta no encontrada');
    }

    // Verificar si hay asignaciones activas

    if (existingRoute._count.asignaciones > 0) {
      throw new BadRequestException(
        'No se puede eliminar una ruta con clientes asignados',
      );
    }

    // Verificar si hay cajas activas

    if (existingRoute._count.cajas > 0) {
      throw new BadRequestException(
        'No se puede eliminar una ruta con cajas activas',
      );
    }

    try {
      // Soft delete

      const updatedRoute = await this.prisma.ruta.update({
        where: { id },

        data: {
          eliminadoEn: new Date(),

          activa: false,
        },
      });

      this.notificacionesGateway.broadcastRutasActualizadas({
        accion: 'ELIMINAR',

        rutaId: updatedRoute.id,
      });

      this.notificacionesGateway.broadcastDashboardsActualizados({});

      return { message: 'Ruta eliminada correctamente' };
    } catch (error) {
      throw new InternalServerErrorException('Error al eliminar la ruta');
    }
  }

  async toggleActive(id: string, actor?: RouteActor) {
    await this.assertSupervisorOwnRoute(id, actor);

    const existingRoute = await this.prisma.ruta.findFirst({
      where: {
        id,

        eliminadoEn: null,
      },
    });

    if (!existingRoute) {
      throw new NotFoundException('Ruta no encontrada');
    }

    try {
      const updatedRoute = await this.prisma.ruta.update({
        where: { id },

        data: {
          activa: !existingRoute.activa,
        },

        include: {
          cobrador: SELECT_USUARIO_DE_RUTA,
        },
      });

      if (updatedRoute.activa && updatedRoute.cobradorId) {
        await this.notificacionesService.create({
          usuarioId: updatedRoute.cobradorId,

          titulo: 'Ruta Activada',

          mensaje: `Tu ruta ${updatedRoute.nombre} ha sido activada`,

          tipo: 'RUTA',

          entidad: 'Ruta',

          entidadId: updatedRoute.id,
        });
      }

      this.notificacionesGateway.broadcastRutasActualizadas({
        accion: 'ACTUALIZAR',

        rutaId: updatedRoute.id,
      });

      this.notificacionesGateway.broadcastDashboardsActualizados({});

      return {
        ...updatedRoute,

        message: `Ruta ${updatedRoute.activa ? 'activada' : 'desactivada'} correctamente`,
      };
    } catch (error) {
      throw new InternalServerErrorException(
        'Error al cambiar el estado de la ruta',
      );
    }
  }

  /**
   * Las cifras del encabezado del listado de rutas.
   *
   * El calculo esta en `estadisticas-listado.ts`, con las otras lecturas del
   * listado: no dependia de nada del servicio mas que de Prisma. Se conserva
   * el metodo porque es el que llama el controlador.
   */
  async getStatistics() {
    return leerEstadisticasDeRutas(this.prisma);
  }

  async getCobradores() {
    try {
      const cobradores = await this.prisma.usuario.findMany({
        where: {
          rol: 'COBRADOR',

          estado: 'ACTIVO',

          eliminadoEn: null,
        },

        select: {
          id: true,

          nombres: true,

          apellidos: true,

          correo: true,

          telefono: true,
        },

        orderBy: { nombres: 'asc' },
      });

      /*
       * Cuantas rutas lleva cada uno y cuantos clientes tiene en total.
       *
       * Este endpoint no los mandaba, y la pantalla de ASIGNACION de rutas del
       * coordinador —la que decide a quien se le carga trabajo— los rellenaba
       * con `rutasAsignadas: 0`, `clientesTotales: 0` y `capacidadMaxima: 120`
       * escritos a mano. O sea que pintaba a TODOS los cobradores al 0% de
       * capacidad, libres, y el reparto se hacia sobre una cifra inventada. Un
       * cero se lee «no tiene nada», no «no se sabe».
       *
       * Dos consultas, no una por cobrador. Y los clientes se cuentan en un
       * `Set`, no sumando asignaciones: el indice unico parcial es
       * `(rutaId, clienteId) WHERE activa`, asi que un mismo cliente puede
       * estar activo en dos rutas distintas del mismo cobrador y sumarlas lo
       * contaria dos veces. Es la misma correccion que ya lleva
       * `clientesAsignados` en el listado de rutas.
       */
      const ids = cobradores.map((c) => c.id);

      const rutasDeCobradores = ids.length
        ? await this.prisma.ruta.findMany({
            where: { cobradorId: { in: ids }, eliminadoEn: null },
            select: { id: true, cobradorId: true },
          })
        : [];

      const cobradorPorRuta = new Map(
        rutasDeCobradores.map((r) => [r.id, r.cobradorId]),
      );

      const rutasPorCobrador = new Map<string, number>();
      rutasDeCobradores.forEach((r) => {
        rutasPorCobrador.set(
          r.cobradorId,
          (rutasPorCobrador.get(r.cobradorId) || 0) + 1,
        );
      });

      const asignaciones = cobradorPorRuta.size
        ? await this.prisma.asignacionRuta.findMany({
            where: {
              activa: true,
              rutaId: { in: [...cobradorPorRuta.keys()] },
            },
            select: { rutaId: true, clienteId: true },
          })
        : [];

      const clientesPorCobrador = new Map<string, Set<string>>();
      asignaciones.forEach((a) => {
        const cobradorId = cobradorPorRuta.get(a.rutaId);
        if (!cobradorId) return;
        const actual = clientesPorCobrador.get(cobradorId) || new Set<string>();
        actual.add(a.clienteId);
        clientesPorCobrador.set(cobradorId, actual);
      });

      return cobradores.map((c) => ({
        id: c.id,

        nombre: `${c.nombres} ${c.apellidos}`,

        correo: c.correo,

        telefono: c.telefono,

        rutasAsignadas: rutasPorCobrador.get(c.id) || 0,

        clientesTotales: clientesPorCobrador.get(c.id)?.size || 0,
      }));
    } catch (error) {
      throw new InternalServerErrorException('Error al obtener cobradores');
    }
  }

  async getSupervisores() {
    try {
      const supervisores = await this.prisma.usuario.findMany({
        where: {
          rol: 'SUPERVISOR',

          estado: 'ACTIVO',

          eliminadoEn: null,
        },

        select: {
          id: true,

          nombres: true,

          apellidos: true,

          correo: true,

          telefono: true,

          rol: true,
        },

        orderBy: { nombres: 'asc' },
      });

      return supervisores.map((s) => ({
        id: s.id,

        nombre: `${s.nombres} ${s.apellidos}`,

        correo: s.correo,

        telefono: s.telefono,

        rol: s.rol,
      }));
    } catch (error) {
      throw new InternalServerErrorException('Error al obtener supervisores');
    }
  }

  /**
   * Coordinadores activos, para elegir el de la ruta.
   *
   * Antes el coordinador solo se deducia por rol (veia TODAS las rutas) y no
   * quedaba registrado quien responde por cada una.
   */
  async getCoordinadores() {
    try {
      const coordinadores = await this.prisma.usuario.findMany({
        where: {
          rol: 'COORDINADOR',

          estado: 'ACTIVO',

          eliminadoEn: null,
        },

        select: {
          id: true,

          nombres: true,

          apellidos: true,

          correo: true,

          telefono: true,

          rol: true,
        },

        orderBy: { nombres: 'asc' },
      });

      return coordinadores.map((s) => ({
        id: s.id,

        nombre: `${s.nombres} ${s.apellidos}`,

        correo: s.correo,

        telefono: s.telefono,

        rol: s.rol,
      }));
    } catch (error) {
      throw new InternalServerErrorException('Error al obtener coordinadores');
    }
  }

  /**
   * Envuelve un fallo inesperado en un 500 con mensaje fijo, pero deja la
   * causa real en el log. Sin esto, mover o quitar clientes devolvía "Error
   * al mover el cliente" y no quedaba rastro de por qué.
   */
  private fallaInesperada(
    operacion: string,
    mensaje: string,
    error: unknown,
  ): never {
    if (error instanceof NotFoundException) throw error;

    this.logger.error(
      `${operacion} falló`,
      error instanceof Error ? error.stack : String(error),
    );

    throw new InternalServerErrorException(mensaje);
  }

  private sincronizarAsignacionesCliente(
    tx: TransaccionPrisma,
    clienteId: string,
  ) {
    return sincronizarAsignacionesCliente(tx, clienteId);
  }

  async assignClient(
    rutaId: string,
    clienteId: string,
    _cobradorId: string,
    actor?: RouteActor,
  ) {
    await this.assertSupervisorOwnRoute(rutaId, actor);

    try {
      // Verificar si la ruta existe

      const ruta = await this.prisma.ruta.findFirst({
        where: {
          id: rutaId,

          eliminadoEn: null,

          activa: true,
        },
      });

      if (!ruta) {
        throw new NotFoundException('Ruta no encontrada o inactiva');
      }

      // Verificar si el cliente existe

      const cliente = await this.prisma.cliente.findFirst({
        where: {
          id: clienteId,

          eliminadoEn: null,
        },
      });

      if (!cliente) {
        throw new NotFoundException('Cliente no encontrado');
      }

      const assignmentCobradorId = ruta.cobradorId;

      const asignacion = await this.prisma.$transaction(async (tx) => {
        // Asignar un CLIENTE a una ruta mueve todos sus creditos a esa ruta.
        // Para mover uno solo esta moveLoan.
        const movidos = await tx.prestamo.updateMany({
          where: { clienteId, eliminadoEn: null },
          data: { rutaId },
        });

        await this.sincronizarAsignacionesCliente(tx, clienteId);

        await tx.asignacionRuta.updateMany({
          where: { clienteId, rutaId, activa: true },
          data: { cobradorId: assignmentCobradorId },
        });

        if (actor?.id) {
          await tx.registroAuditoria.create({
            data: {
              usuarioId: actor.id,
              rolUsuario: actor.rol,
              accion: 'ASIGNAR_CLIENTE_RUTA',
              entidad: 'Cliente',
              entidadId: clienteId,
              valoresNuevos: {
                rutaId,
                creditosAsignados: movidos.count,
              },
            },
          });
        }

        const creada = await tx.asignacionRuta.findFirst({
          where: { clienteId, rutaId, activa: true },
          include: {
            cliente: {
              select: {
                id: true,
                nombres: true,
                apellidos: true,
                dni: true,
                telefono: true,
              },
            },
          },
        });

        // Aqui antes habia un findFirstOrThrow. Cuando el cliente no tiene
        // ningun credito no se crea asignacion -se derivan de los creditos,
        // ver sincronizar-asignaciones.ts-, asi que lanzaba el P2025 de Prisma
        // y el filtro global lo traducia a "El registro que intenta modificar
        // ya no existe. Puede que alguien lo haya eliminado mientras usted
        // trabajaba". El cliente SI existe: el coordinador se quedaba buscando
        // un borrado que nunca ocurrio.
        if (!creada) {
          throw new BadRequestException(
            'Este cliente todavía no tiene ningún crédito, y la ruta se asigna ' +
              'a través de los créditos. Cree primero el crédito indicando esta ' +
              'ruta, y el cliente aparecerá en ella.',
          );
        }

        return creada;
      });

      if (assignmentCobradorId) {
        await this.notificacionesService.create({
          usuarioId: assignmentCobradorId,

          titulo: 'Nuevo Cliente Asignado',

          mensaje: `Se ha asignado el cliente ${asignacion.cliente.nombres} ${asignacion.cliente.apellidos} a tu ruta ${ruta.nombre}`,

          tipo: 'CLIENTE',

          entidad: 'Cliente',

          entidadId: asignacion.clienteId,
        });
      }

      return asignacion;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new ConflictException(
            'El cliente ya está asignado a esta ruta',
          );
        }

        if (error.code === 'P2003') {
          throw new BadRequestException('Relación inválida');
        }
      }

      throw error;
    }
  }

  async removeClient(rutaId: string, clienteId: string, actor?: RouteActor) {
    await this.assertSupervisorOwnRoute(rutaId, actor);

    try {
      // Verificar si la asignación existe

      const asignacion = await this.prisma.asignacionRuta.findFirst({
        where: {
          rutaId,

          clienteId,

          activa: true,
        },
      });

      if (!asignacion) {
        throw new NotFoundException('Asignación no encontrada');
      }

      // Sacar de la ruta los creditos que el cliente tiene en ella; la
      // asignacion se apaga sola al no quedar ninguno.
      await this.prisma.$transaction(async (tx) => {
        const movidos = await tx.prestamo.updateMany({
          where: { clienteId, rutaId },
          data: { rutaId: null },
        });

        await this.sincronizarAsignacionesCliente(tx, clienteId);

        if (actor?.id) {
          await tx.registroAuditoria.create({
            data: {
              usuarioId: actor.id,
              rolUsuario: actor.rol,
              accion: 'REMOVER_CLIENTE_RUTA',
              entidad: 'Cliente',
              entidadId: clienteId,
              valoresAnteriores: { rutaId },
              valoresNuevos: { creditosRemovidos: movidos.count },
            },
          });
        }
      });

      // Reordenar las asignaciones restantes

      await this.reorderAssignments(rutaId);

      const ruta = await this.prisma.ruta.findUnique({
        where: { id: rutaId },

        select: { nombre: true, cobradorId: true },
      });

      const cliente = await this.prisma.cliente.findUnique({
        where: { id: clienteId },

        select: { nombres: true, apellidos: true },
      });

      if (ruta?.cobradorId) {
        await this.notificacionesService.create({
          usuarioId: ruta.cobradorId,

          titulo: 'Cliente Removido',

          mensaje: `El cliente ${cliente?.nombres} ${cliente?.apellidos} ha sido removido de tu ruta ${ruta.nombre}`,

          tipo: 'CLIENTE',
        });
      }

      return { message: 'Cliente removido de la ruta correctamente' };
    } catch (error) {
      this.fallaInesperada(
        `removeClient(rutaId=${rutaId}, clienteId=${clienteId})`,
        'Error al remover el cliente',
        error,
      );
    }
  }

  async moveClient(
    clientId: string,
    fromRutaId: string,
    toRutaId: string,
    actor?: RouteActor,
  ) {
    try {
      if (fromRutaId === toRutaId)
        throw new BadRequestException(
          'Seleccione una ruta de destino distinta.',
        );
      await this.assertSupervisorOwnRoute(fromRutaId, actor);
      await this.assertSupervisorOwnRoute(toRutaId, actor);
      // Verificar ambas rutas

      const [rutaOrigen, rutaDestino] = await Promise.all([
        this.prisma.ruta.findFirst({
          where: {
            id: fromRutaId,

            eliminadoEn: null,
          },
        }),

        this.prisma.ruta.findFirst({
          where: {
            id: toRutaId,

            eliminadoEn: null,
          },
        }),
      ]);

      if (!rutaOrigen || !rutaDestino) {
        throw new NotFoundException('Una o ambas rutas no existen');
      }
      if (!rutaDestino.activa)
        throw new BadRequestException('La ruta destino no está activa.');

      // Verificar la asignación actual

      const asignacionActual = await this.prisma.asignacionRuta.findFirst({
        where: {
          clienteId: clientId,

          rutaId: fromRutaId,

          activa: true,
        },
      });

      if (!asignacionActual) {
        throw new NotFoundException(
          'El cliente no está asignado a la ruta de origen',
        );
      }

      // BUG-15 FIX: Mover el cliente en una sola transacción que también actualiza el
      // cobradorId en los préstamos activos. Sin esto, los pagos del nuevo cobrador
      // no se reflejan correctamente en sus estadísticas de recaudo.
      await this.prisma.$transaction(async (tx) => {
        // Mover el cliente = mover los creditos que tiene en la ruta origen.
        // Los que tenga en otras rutas no se tocan.
        const movidos = await tx.prestamo.updateMany({
          where: { clienteId: clientId, rutaId: fromRutaId, eliminadoEn: null },
          data: {
            rutaId: toRutaId,
            version: { increment: 1 },
            estadoSincronizacion: 'PENDIENTE',
          },
        });
        if (movidos.count === 0)
          throw new ConflictException(
            'El cliente ya no tiene créditos en la ruta de origen.',
          );

        await tx.asignacionRuta.updateMany({
          where: { clienteId: clientId, rutaId: toRutaId },
          data: { cobradorId: rutaDestino.cobradorId },
        });

        await this.sincronizarAsignacionesCliente(tx, clientId);
        await tx.cliente.update({
          where: { id: clientId, eliminadoEn: null },
          data: {
            version: { increment: 1 },
            estadoSincronizacion: 'PENDIENTE',
          },
        });
        if (actor?.id) {
          await tx.registroAuditoria.create({
            data: {
              usuarioId: actor.id,
              rolUsuario: actor.rol,
              accion: 'TRASLADAR_CLIENTE',
              entidad: 'Cliente',
              entidadId: clientId,
              valoresAnteriores: { rutaOrigen: fromRutaId },
              valoresNuevos: {
                rutaDestino: toRutaId,
                creditosTrasladados: movidos.count,
              },
            },
          });
        }
      });

      // Un fallo al reordenar no debe presentar un traslado ya confirmado como fallido.
      const orden = await Promise.allSettled([
        this.reorderAssignments(fromRutaId),
        this.reorderAssignments(toRutaId),
      ]);
      if (orden.some((r) => r.status === 'rejected')) {
        this.logger.warn(
          'Traslado confirmado. No se pudo actualizar el orden de visita de ambas rutas.',
        );
      }
      this.notificacionesGateway.broadcastRutasActualizadas({
        accion: 'ACTUALIZAR',
        rutaId: fromRutaId,
      });
      this.notificacionesGateway.broadcastRutasActualizadas({
        accion: 'ACTUALIZAR',
        rutaId: toRutaId,
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({});

      if (rutaDestino.cobradorId) {
        const cliente = await this.prisma.cliente.findUnique({
          where: { id: clientId },

          select: { nombres: true, apellidos: true },
        });

        await this.notificacionesService
          .create({
            usuarioId: rutaDestino.cobradorId,

            titulo: 'Nuevo Cliente Trasladado',

            mensaje: `Se ha trasladado al cliente ${cliente?.nombres} ${cliente?.apellidos} a tu ruta ${rutaDestino.nombre}`,

            tipo: 'CLIENTE',
          })
          .catch(() =>
            this.logger.warn(
              'Traslado confirmado sin notificación al cobrador destino.',
            ),
          );
      }

      return { message: 'Cliente movido correctamente' };
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof BadRequestException ||
        error instanceof ConflictException
      )
        throw error;
      this.fallaInesperada(
        `moveClient(clientId=${clientId}, ${fromRutaId} -> ${toRutaId})`,
        'Error al mover el cliente',
        error,
      );
    }
  }

  /**

   * Mueve un crédito específico de un cliente a otra ruta.
   * La asignación operativa es por cliente, así que el cliente debe quedar
   * activo solo en la ruta destino.

   */

  async moveLoan(prestamoId: string, toRutaId: string, actor?: RouteActor) {
    try {
      const prestamo = await this.prisma.prestamo.findUnique({
        where: { id: prestamoId },

        select: {
          id: true,
          clienteId: true,
          frecuenciaPago: true,
          estado: true,
          rutaId: true,
        },
      });

      if (!prestamo) throw new NotFoundException('Préstamo no encontrado');

      /*
       * Mismo permiso que `moveClient`: un supervisor solo mueve cartera de o
       * hacia las rutas que supervisa. Sin esta guarda podía sacar un crédito
       * de una ruta ajena, o metérselo, cambiando el id en la petición.
       */
      if (prestamo.rutaId) {
        await this.assertSupervisorOwnRoute(prestamo.rutaId, actor);
      }
      await this.assertSupervisorOwnRoute(toRutaId, actor);

      const rutaDestino = await this.prisma.ruta.findFirst({
        where: { id: toRutaId, eliminadoEn: null },
      });

      if (!rutaDestino)
        throw new NotFoundException('Ruta destino no encontrada');
      // La misma regla que moveClient: una ruta apagada no tiene jornada ni
      // caja, asi que el credito quedaria fuera de toda cobranza.
      if (!rutaDestino.activa)
        throw new BadRequestException('La ruta destino no está activa.');

      await this.prisma.$transaction(async (tx) => {
        // Se mueve ESTE credito, no el cliente entero: sus demas creditos se
        // quedan en la ruta donde esten.
        await tx.prestamo.update({
          where: { id: prestamo.id },
          data: { rutaId: toRutaId },
        });

        await tx.asignacionRuta.updateMany({
          where: { clienteId: prestamo.clienteId, rutaId: toRutaId },
          data: { cobradorId: rutaDestino.cobradorId },
        });

        await this.sincronizarAsignacionesCliente(tx, prestamo.clienteId);

        if (actor?.id) {
          await tx.registroAuditoria.create({
            data: {
              usuarioId: actor.id,
              rolUsuario: actor.rol,
              accion: 'TRASLADAR_PRESTAMO',
              entidad: 'Prestamo',
              entidadId: prestamo.id,
              valoresAnteriores: { rutaId: prestamo.rutaId },
              valoresNuevos: {
                rutaId: toRutaId,
                clienteId: prestamo.clienteId,
              },
            },
          });
        }
      });

      this.notificacionesGateway.broadcastRutasActualizadas({
        accion: 'ACTUALIZAR',

        rutaId: toRutaId,
      });

      if (rutaDestino.cobradorId) {
        const cliente = await this.prisma.cliente.findUnique({
          where: { id: prestamo.clienteId },

          select: { nombres: true, apellidos: true },
        });

        await this.notificacionesService.create({
          usuarioId: rutaDestino.cobradorId,

          titulo: 'Nuevo Crédito en Ruta',

          mensaje: `Se ha asignado un nuevo crédito del cliente ${cliente?.nombres} ${cliente?.apellidos} a tu ruta ${rutaDestino.nombre}`,

          tipo: 'PRESTAMO',
        });
      }

      return { message: 'Crédito asignado a la nueva ruta correctamente' };
    } catch (error) {
      // Las validaciones de negocio (prestamo/ruta no existen, destino
      // inactiva, permisos) son 4xx con su motivo, no un 500 generico: sin
      // esto el cliente leia «Error al mover el credito» para cualquier
      // rechazo.
      if (
        error instanceof ForbiddenException ||
        error instanceof BadRequestException ||
        error instanceof NotFoundException ||
        error instanceof ConflictException
      )
        throw error;
      this.fallaInesperada(
        `moveLoan(prestamoId=${prestamoId}, toRutaId=${toRutaId})`,
        'Error al mover el crédito',
        error,
      );
    }
  }

  async reorderAssignments(rutaId: string) {
    try {
      const asignaciones = await this.prisma.asignacionRuta.findMany({
        where: { rutaId, activa: true },

        orderBy: { ordenVisita: 'asc' },
      });

      // Actualizar el orden secuencialmente

      const updates = asignaciones.map((asignacion, index) =>
        this.prisma.asignacionRuta.update({
          where: { id: asignacion.id },

          data: { ordenVisita: index + 1 },
        }),
      );

      await this.prisma.$transaction(updates);
    } catch (error) {
      throw new InternalServerErrorException('Error al reordenar asignaciones');
    }
  }

  async getDailyVisitsBatch(
    rutaIds: string[],
    fecha?: string,
    actor?: RouteActor,
  ): Promise<Record<string, unknown>> {
    const ids = [...new Set(rutaIds.map((id) => id.trim()).filter(Boolean))];
    if (!ids.length) return {};
    const alcance = this.isCollector(actor)
      ? { cobradorId: actor?.id || '__NO_ACTOR_ID__' }
      : this.isAssignedRouteSupervisor(actor)
        ? { supervisorId: actor?.id || '__NO_ACTOR_ID__' }
        : {};
    const visibles = await this.prisma.ruta.findMany({
      where: { id: { in: ids }, eliminadoEn: null, ...alcance },
      select: { id: true },
    });
    const dia = this.parseFechaOperativaBogotaKey(fecha);
    return Object.fromEntries(
      await this.proyectarRutas(
        visibles.map((r) => r.id),
        dia,
        (id, datos) => this.proyectarVisitas(id, dia, datos),
      ),
    );
  }

  /**
   * Proyecta la jornada de varias rutas, de 50 en 50.
   *
   * Una ruta que falla NO tumba las demas. El `getDailyVisitsBatch` anterior
   * tenia un `try/catch` por ruta con el motivo escrito —«una ruta que el actor
   * no puede ver no tumba el lote»— y el refactor lo perdio: el caso del
   * permiso ahora se resuelve en el `where`, pero cualquier OTRO fallo de una
   * sola ruta rechazaba la peticion entera, y el listado pide todas sus rutas
   * de una vez. Una ruta con datos raros dejaba TODAS las tarjetas en blanco.
   *
   * Lo que falla se anota en el log y esa ruta no aparece, que es lo que hacia
   * antes. Lo encontro `/code-review` sobre el commit del refactor.
   */
  private async proyectarRutas<T>(
    ids: string[],
    fechaKey: string,
    proyectar: (id: string, datos: DatosVisitas) => T,
    /**
     * Para quien solo necesita el resumen y la mora, no las cuotas.
     *
     * Lo pasa el LISTADO (`findAll`), que de toda la proyeccion usa unicamente
     * `resumen` y la mora: asi `cargarVisitas` trae 8 columnas de cada cuota en
     * vez de 15. Medido por tiempo de CPU del proceso, un 32% menos en la
     * consulta que es el 97% de este endpoint.
     *
     * `getDailyVisitsBatch`, el otro llamador, NO lo pasa: ese devuelve la
     * proyeccion entera al navegador del cobrador, con sus cuotas.
     */
    opciones?: Parameters<typeof cargarVisitas>[3],
    asignacionesPorRuta?: ReadonlyMap<string, number>,
  ) {
    const resultado = new Map<string, T>();
    // Con las cuotas resumidas se agrupa hasta el volumen ensayado, sin
    // sumar otras rutas a una jornada grande. El detalle conserva sus lotes.
    const listadoCompacto =
      opciones?.agregarCuotasEnPostgres && asignacionesPorRuta;
    let porPagina = 50;
    if (listadoCompacto) porPagina = 5;
    else if (opciones?.cuotasSoloParaElResumen) porPagina = 1;
    let inicio = 0;
    while (inicio < ids.length) {
      const pagina: string[] = [];
      let asignaciones = 0;
      while (inicio < ids.length && pagina.length < porPagina) {
        const id = ids[inicio];
        const cantidad = asignacionesPorRuta?.get(id) ?? 0;
        if (listadoCompacto && pagina.length && asignaciones + cantidad > 5000)
          break;
        pagina.push(id);
        asignaciones += cantidad;
        inicio++;
      }
      const obtener = await cargarVisitas(
        this.prisma,
        pagina,
        fechaKey,
        opciones,
      );
      for (const id of pagina) {
        try {
          resultado.set(id, proyectar(id, obtener(id)));
        } catch (error) {
          this.logger.warn(
            `No se pudo proyectar la jornada de la ruta ${id}: ${
              error instanceof Error ? error.message : 'desconocido'
            }`,
          );
        }
      }
    }
    return resultado;
  }

  /**
   * La jornada de una ruta a partir de los datos ya cargados.
   *
   * El calculo esta en `proyeccion-visitas.ts`: son 1.576 lineas que no tocan
   * la base de datos ni abren transaccion, asi que no tienen por que vivir en
   * el servicio. Se conserva este metodo porque sus llamadores y las pruebas
   * que lo espian lo piden por este nombre.
   */
  private proyectarVisitas(
    rutaId: string,
    fechaKey: string,
    datos: DatosVisitas,
  ) {
    return proyectarJornada(rutaId, fechaKey, datos);
  }

  async getDailyVisits(rutaId: string, fecha?: string, actor?: RouteActor) {
    await this.assertCollectorOwnRoute(rutaId, actor);
    await this.assertSupervisorOwnRoute(rutaId, actor);
    const fechaKey = this.parseFechaOperativaBogotaKey(fecha);
    const obtener = await cargarVisitas(this.prisma, [rutaId], fechaKey);
    return this.proyectarVisitas(rutaId, fechaKey, obtener(rutaId));
  }

  /**
   * Meta del dia de una visita: lo que habia que cobrarle ANTES de cobrar.
   *
   * Es `pendiente exigible + lo ya recaudado hoy`, no solo el pendiente. Si se
   * tomara solo el pendiente, cada abono le iria achicando la meta al cobrador y
   * su efectividad (recaudo / meta) saldria inflada. Misma regla que
   * `buildObligacionesOperativas`; las dos tienen que dar la misma cifra.
   *
   * El pendiente de cada prestamo se busca en el orden en que es mas confiable:
   * el valor ya calculado, el calculo desde las cuotas, la cuota objetivo y por
   * ultimo el monto nominal de la proxima cuota.
   */
  private computeMetaOperativaVisita(
    // `PrestamoOperativo` y `CuotaOperativa` ya existian en ruta-operational-rules.ts y
    // son justo lo que estos tres helpers reciben: se reutilizan en vez de declarar otro
    // tipo. La visita se pide por lo unico que se le lee aqui, sus creditos.
    visita: {
      prestamos?: PrestamoOperativo[] | null;
      recaudadoDelDia?: number | null;
    } | null,
    recaudoCliente = 0,
    fechaKey?: string,
  ): number {
    const pendienteExigible = (visita?.prestamos || []).reduce(
      (sum: number, prestamo: PrestamoOperativo) => {
        if (!isPrestamoOperativoRuta(prestamo)) return sum;

        if (prestamo?.montoMetaOperativaPendiente != null) {
          return sum + Number(prestamo.montoMetaOperativaPendiente || 0);
        }

        const cuotas = Array.isArray(prestamo?.cuotas) ? prestamo.cuotas : [];
        if (fechaKey && cuotas.length > 0) {
          return sum + computePendienteOperativoPrestamo(prestamo, fechaKey);
        }

        const objetivo = prestamo?.cuotaObjetivo;
        if (objetivo) {
          return sum + Number(objetivo.saldoExigibleEnFechaOperativa || 0);
        }
        return sum + Number(prestamo?.proximaCuota?.montoNominal || 0);
      },
      0,
    );

    const recaudo = Number(recaudoCliente || visita?.recaudadoDelDia || 0);
    return pendienteExigible + recaudo;
  }

  /**

   * Actualizar orden de clientes en una ruta (para drag & drop)

   */

  async updateClientOrder(
    rutaId: string,

    reorderData: Array<{ clienteId: string; orden: number }>,

    actor?: RouteActor,
  ) {
    // El orden se comprueba antes de todo: sin esto, un cuerpo sin `orden`
    // llegaba a `reorderData.map(...)` con `undefined` y reventaba. El `catch`
    // del final solo deja pasar `NotFoundException`, así que la persona recibía
    // un 500 «Error al actualizar el orden de clientes» —medido en la matriz de
    // rutas, con los cinco roles que pueden reordenar—. Una lista VACÍA sí es
    // válida: una ruta sin clientes no tiene nada que ordenar.
    if (!Array.isArray(reorderData)) {
      throw new BadRequestException(
        'Falta la lista de orden de los clientes (campo `orden`).',
      );
    }

    const malFormado = reorderData.find(
      (item) =>
        !item ||
        typeof item.clienteId !== 'string' ||
        !Number.isFinite(Number(item.orden)),
    );
    if (malFormado) {
      throw new BadRequestException(
        'Cada entrada del orden necesita `clienteId` y `orden` numérico.',
      );
    }

    try {
      await this.assertCollectorOwnRoute(rutaId, actor);
      await this.assertSupervisorOwnRoute(rutaId, actor);

      // Verificar que la ruta existe

      const ruta = await this.prisma.ruta.findUnique({
        where: { id: rutaId },
      });

      if (!ruta) {
        throw new NotFoundException('Ruta no encontrada');
      }

      // Actualizar el orden de cada cliente

      const updates = reorderData.map((item) =>
        this.prisma.asignacionRuta.updateMany({
          where: {
            rutaId,

            clienteId: item.clienteId,

            activa: true,
          },

          data: {
            ordenVisita: item.orden,
          },
        }),
      );

      await this.prisma.$transaction(updates);

      return {
        message: 'Orden actualizado correctamente',

        totalActualizados: reorderData.length,
      };
    } catch (error) {
      // Antes solo dejaba pasar `NotFoundException`, y dentro del `try` lo
      // primero que corre es `assertCollectorOwnRoute`, que lanza un prohibido
      // cuando un cobrador toca la ruta de otro. Ese «no es tu ruta» salía como
      // 500 «Error al actualizar el orden de clientes», que manda a buscar un
      // fallo del sistema donde lo que hubo fue un permiso.
      if (error instanceof HttpException) {
        throw error;
      }

      throw new InternalServerErrorException(
        'Error al actualizar el orden de clientes',
      );
    }
  }

  /**

   * Exportar ruta completa como Excel (.xlsx) o PDF

   * Incluye: datos del cobrador, todos los clientes con sus préstamos activos,

   * semáforo de mora, cuota próxima, saldo y columna "Cobrado" vacía para campo.

   */

  /**
   * La hoja de ruta del cobrador, en Excel o en PDF.
   *
   * El armado esta en `exportar-ruta.ts`. Aqui se queda lo que no puede salir
   * del servicio: la comprobacion de que quien pregunta puede ver esta ruta.
   */
  async exportarRuta(
    rutaId: string,
    formato: 'excel' | 'pdf',
    actor?: RouteActor,
  ): Promise<Buffer> {
    await this.assertCollectorOwnRoute(rutaId, actor);
    await this.assertSupervisorOwnRoute(rutaId, actor);
    return construirExportacionDeRuta(this.prisma, rutaId, formato);
  }

  /**
   * Historial operativo de visitas de un cliente.
   * Los cobradores solo pueden consultar registros de sus propias rutas.
   */
  async getHistorialVisitasCliente(
    clienteId: string,
    actor?: RouteActor,
    estadoVisita?: string,
    limit?: string,
  ) {
    const takeRaw = Number.parseInt(String(limit || '20'), 10);
    const take = Math.min(
      Math.max(Number.isFinite(takeRaw) ? takeRaw : 20, 1),
      50,
    );

    const where: Prisma.RegistroVisitaWhereInput = {
      clienteId,
    };

    const estado = String(estadoVisita || '').trim();
    if (estado) {
      where.estadoVisita = estado;
    }

    if (this.isCollector(actor)) {
      if (!actor?.id) {
        throw new ForbiddenException(
          'No tienes permiso para consultar este historial.',
        );
      }
      where.cobradorId = actor.id;
    } else if (
      String(actor?.rol || '').toUpperCase() === RolUsuario.SUPERVISOR &&
      actor?.id
    ) {
      // Sin este filtro el supervisor leia el historial de visitas de
      // cualquier cliente con solo conocer su id.
      where.ruta = { supervisorId: actor.id };
    }

    const registros = await this.prisma.registroVisita.findMany({
      where,
      orderBy: [{ fechaVisita: 'desc' }, { creadoEn: 'desc' }],
      take,
      select: {
        id: true,
        rutaId: true,
        clienteId: true,
        prestamoId: true,
        cobradorId: true,
        registradoPorId: true,
        fechaVisita: true,
        estadoVisita: true,
        notas: true,
        creadoEn: true,
        ruta: {
          select: {
            id: true,
            nombre: true,
            codigo: true,
          },
        },
        cobrador: {
          select: {
            id: true,
            nombres: true,
            apellidos: true,
          },
        },
      },
    });

    const idsRegistrados = [
      ...new Set(
        registros
          .map((r) => r.registradoPorId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const registradores = idsRegistrados.length
      ? await this.prisma.usuario.findMany({
          where: { id: { in: idsRegistrados } },
          select: { id: true, nombres: true, apellidos: true },
        })
      : [];
    const nombrePorId = new Map(
      registradores.map((u) => [
        u.id,
        `${u.nombres || ''} ${u.apellidos || ''}`.trim(),
      ]),
    );

    return registros.map((registro) => ({
      id: registro.id,
      rutaId: registro.rutaId,
      clienteId: registro.clienteId,
      prestamoId: registro.prestamoId,
      cobradorId: registro.cobradorId,
      fechaVisita: registro.fechaVisita,
      estadoVisita: registro.estadoVisita,
      notas: registro.notas,
      creadoEn: registro.creadoEn,
      ruta: registro.ruta,
      cobrador: registro.cobrador
        ? {
            id: registro.cobrador.id,
            nombre:
              `${registro.cobrador.nombres || ''} ${registro.cobrador.apellidos || ''}`.trim(),
          }
        : null,
      registradoPor: registro.registradoPorId
        ? {
            id: registro.registradoPorId,
            nombre: nombrePorId.get(registro.registradoPorId) || null,
          }
        : null,
    }));
  }

  /**
   * Registra una visita en la ruta para el día (ej: cliente ausente)
   */
  async registrarVisita(
    rutaId: string,
    clienteId: string,
    estadoVisita: string,
    notas: string,
    actor?: RouteActor,
    fechaOperativa?: string,
    origenGestion?: string,
  ) {
    /*
     * `estadoVisita` llega crudo del body (no hay DTO): sin lista blanca se
     * podia guardar cualquier texto y la jornada —que compara contra
     * 'ausente', 'pagado', 'reprogramado'…— lo leia como un estado mas.
     * La lista es la de los valores que el sistema mismo escribe.
     */
    const estado = String(estadoVisita || '').trim().toLowerCase();
    const ESTADOS_VISITA = new Set([
      'ausente',
      'pagado',
      'reprogramado',
      'gestionado',
      'pendiente',
      'anulada',
    ]);
    if (!ESTADOS_VISITA.has(estado)) {
      throw new BadRequestException(
        `Estado de visita no válido: ${String(estadoVisita)}.`,
      );
    }

    await this.assertCollectorOwnRoute(rutaId, actor);
    await this.assertSupervisorOwnRoute(rutaId, actor);

    const fechaKey = this.parseFechaOperativaBogotaKey(fechaOperativa);

    const ruta = await this.prisma.ruta.findFirst({
      where: { id: rutaId, eliminadoEn: null },
      select: { id: true, cobradorId: true },
    });

    if (!ruta) {
      throw new NotFoundException('Ruta no encontrada');
    }

    /*
     * La visita solo existe para un cliente DE la ruta. La jornada se arma
     * con las asignaciones activas (que a su vez salen de los creditos con
     * `rutaId`), pero se acepta tambien el credito directo: si la
     * sincronizacion de asignaciones aun no corrio, el cliente sigue siendo
     * de la ruta. Sin esta guarda se podia registrar la visita de cualquier
     * cliente del sistema sobre la ruta propia — un "ausente" o "pagado"
     * inventado que despues cuenta en la jornada y en el cierre.
     */
    const asignacion = await this.prisma.asignacionRuta.findFirst({
      where: { rutaId, clienteId, activa: true },
      select: { id: true },
    });
    if (!asignacion) {
      const creditoEnRuta = await this.prisma.prestamo.findFirst({
        where: { clienteId, rutaId, eliminadoEn: null },
        select: { id: true },
      });
      if (!creditoEnRuta) {
        throw new NotFoundException(
          'El cliente no pertenece a esta ruta.',
        );
      }
    }

    const notasFinales = origenGestion
      ? `[${origenGestion}] Regularizado por ${actor?.id || 'N/A'} - ${notas || ''}`.trim()
      : notas;

    // El upsert conserva solo el ultimo estado: la transicion se audita aqui
    // para que el historial de gestiones no se pierda al sobrescribir.
    const resultado = await this.prisma.$transaction(async (tx) => {
      const anterior = await tx.registroVisita.findUnique({
        where: {
          rutaId_clienteId_fechaVisita: {
            rutaId,
            clienteId,
            fechaVisita: fechaKey,
          },
        },
        select: { id: true, estadoVisita: true, notas: true, registradoPorId: true },
      });

      const visita = await tx.registroVisita.upsert({
        where: {
          rutaId_clienteId_fechaVisita: {
            rutaId,
            clienteId,
            fechaVisita: fechaKey,
          },
        },
        create: {
          rutaId,
          clienteId,
          cobradorId: ruta.cobradorId,
          registradoPorId: actor?.id || null,
          fechaVisita: fechaKey,
          estadoVisita: estado,
          notas: notasFinales,
        },
        update: {
          estadoVisita: estado,
          notas: notasFinales,
          registradoPorId: actor?.id || null,
        },
      });

      const estadoCambio = anterior?.estadoVisita !== estado;
      if (actor?.id && estadoCambio) {
        await tx.registroAuditoria.create({
          data: {
            usuarioId: actor.id,
            rolUsuario: actor.rol,
            accion: 'VISITA_REGISTRADA',
            entidad: 'RegistroVisita',
            entidadId: visita.id,
            valoresAnteriores: anterior
              ? {
                  rutaId,
                  clienteId,
                  fechaVisita: fechaKey,
                  estadoVisita: anterior.estadoVisita,
                  notas: anterior.notas,
                  registradoPorId: anterior.registradoPorId,
                }
              : undefined,
            valoresNuevos: {
              rutaId,
              clienteId,
              fechaVisita: fechaKey,
              estadoVisita: estado,
              notas: notasFinales,
              origenGestion: origenGestion ?? null,
            },
          },
        });
      }

      return visita;
    });

    // Emitir evento para sincronización en tiempo real
    this.notificacionesGateway.broadcastRutasActualizadas({
      accion: 'VISITA_REGISTRADA',
      rutaId,
      clienteId,
      estadoVisita: estado,
      notasVisita: resultado.notas,
      fechaVisita: resultado.fechaVisita,
    });

    return resultado;
  }

  /**
   * Anula una visita marcada como ausente en una jornada pasada.
   *
   * La usa el cierre pendiente: si la ausencia se registró por error, el
   * cliente vuelve a contar como pendiente de esa jornada y hay que
   * gestionarlo (o volver a marcarlo) antes de regularizar. Solo borra
   * registros cuyo estado sea ausencia — un 'pagado' o 'reprogramado' no
   * se toca por esta puerta.
   *
   * Mismo permiso que regularizar la jornada: es una corrección
   * administrativa sobre un día que ya pasó, no una operación de ruta.
   */
  async anularVisitaAusencia(
    rutaId: string,
    clienteId: string,
    fechaOperativa: string,
    actor?: RouteActor,
  ) {
    this.assertPuedeRegularizarJornada(actor);

    if (!fechaOperativa?.trim()) {
      throw new BadRequestException('fechaOperativa es requerida.');
    }
    const fechaKey = this.parseFechaOperativaBogotaKey(fechaOperativa);

    const visita = await this.prisma.registroVisita.findUnique({
      where: {
        rutaId_clienteId_fechaVisita: {
          rutaId,
          clienteId,
          fechaVisita: fechaKey,
        },
      },
    });

    if (!visita) {
      throw new NotFoundException('No existe una visita registrada para esa fecha.');
    }

    const estado = String(visita.estadoVisita || '').toLowerCase();
    if (estado !== 'ausente') {
      throw new BadRequestException(
        'Solo se puede anular una visita marcada como ausente.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.registroVisita.delete({ where: { id: visita.id } });

      if (actor?.id) {
        await tx.registroAuditoria.create({
          data: {
            usuarioId: actor.id,
            rolUsuario: actor.rol,
            accion: 'ANULAR_AUSENCIA',
            entidad: 'RegistroVisita',
            entidadId: visita.id,
            valoresAnteriores: {
              rutaId,
              clienteId,
              fechaVisita: fechaKey,
              estadoVisita: visita.estadoVisita,
              notas: visita.notas,
            },
          },
        });
      }
    });

    this.notificacionesGateway.broadcastRutasActualizadas({
      accion: 'VISITA_REGISTRADA',
      rutaId,
      clienteId,
      estadoVisita: 'anulada',
      fechaVisita: fechaKey,
    });

    return { mensaje: 'Ausencia anulada correctamente' };
  }

  /**
   * Cierra una jornada regularizada (cierre pendiente)
   *
   * Este método permite cerrar una jornada vieja que estaba pendiente de cierre,
   * actualizando el estado de la entidad RutaJornada a REGULARIZADA.
   */
  private assertPuedeRegularizarJornada(actor?: RouteActor) {
    const rol = String(actor?.rol || '').toUpperCase();

    const puedeRegularizar = [
      'ADMIN',
      'SUPER_ADMIN',
      'SUPER_ADMINISTRADOR',
      'COORDINADOR',
    ].includes(rol);

    if (!actor?.id || !puedeRegularizar) {
      throw new ForbiddenException(
        'No tienes permiso para cerrar jornadas regularizadas.',
      );
    }
  }

  /**
   * Cierra desde oficina una jornada pasada que el cobrador no cerro.
   *
   * Pasa cuando el cobrador se va sin hacer el cierre: la jornada queda en
   * PENDIENTE_CIERRE y bloquea la operacion normal. Solo roles de oficina pueden
   * regularizarla (ver `assertPuedeRegularizarJornada`), porque cerrar implica
   * aceptar el cuadre del dia en nombre de otro.
   *
   * Si quedaron clientes pendientes, ausentes o hubo descuadre se exigen
   * observaciones: alguien tiene que dejar escrito por que se cerro asi.
   */
  async cerrarJornadaRegularizada(
    rutaId: string,
    fechaOperativa: string,
    observaciones?: string,
    actor?: RouteActor,
  ) {
    this.assertPuedeRegularizarJornada(actor);

    // Validar que la ruta exista
    const ruta = await this.prisma.ruta.findFirst({
      where: { id: rutaId, eliminadoEn: null },
      select: { id: true, nombre: true },
    });

    if (!ruta) {
      throw new NotFoundException('Ruta no encontrada');
    }

    // Validar que la fechaOperativa esté en formato YYYY-MM-DD
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaOperativa)) {
      throw new BadRequestException(
        'fechaOperativa debe estar en formato YYYY-MM-DD',
      );
    }

    const cierrePendienteDetectado = (
      await this.getCierresPendientesRuta(rutaId, actor?.id)
    ).find((cierre) => cierre.fechaOperativa === fechaOperativa);

    // Validar que tenga observaciones si hay clientes pendientes, ausentes o descuadre
    const detalleDia = await this.getDailyVisits(rutaId, fechaOperativa, actor);

    const visitas = Array.isArray(detalleDia.visitas) ? detalleDia.visitas : [];
    const obligaciones = buildObligacionesOperativas(visitas);

    const obligacionesPendientes = obligaciones.filter((o) => {
      return o.estadoGestion === 'PENDIENTE';
    });

    const obligacionesAusentes = obligaciones.filter((o) => {
      return o.estadoGestion === 'AUSENTE';
    });

    const obligacionesPagaron = obligaciones.filter((o) => {
      return o.estadoGestion === 'PAGO_REGISTRADO';
    });

    const obligacionesGestionadas = obligaciones.filter((o) => {
      return o.estadoGestion !== 'PENDIENTE';
    });

    const clientesPendientes = visitas.filter((v) => {
      return resolveEstadoGestionCierrePendiente(v) === 'PENDIENTE';
    });

    const clientesAusentes = visitas.filter((v) => {
      return resolveEstadoGestionCierrePendiente(v) === 'AUSENTE';
    });

    const clientesPagaron = visitas.filter((v) => {
      return resolveEstadoGestionCierrePendiente(v) === 'PAGO_REGISTRADO';
    });

    const clientesGestionados = visitas.filter((v) => {
      return resolveEstadoGestionCierrePendiente(v) !== 'PENDIENTE';
    });

    const meta = Number(detalleDia.resumen?.meta || 0);

    const recaudoOperativo = Number(
      detalleDia.resumen?.recaudoOperativo || detalleDia.resumen?.recaudo || 0,
    );

    // La observación administrativa se exige por lo que quedó sin gestionar:
    // clientes sin visitar y ausencias. No por haber recaudado menos que la
    // meta, porque la meta es lo que había que cobrar en el día y quedar por
    // debajo es la situación normal de cualquier ruta, no una irregularidad.
    // Además el frontend nunca contempló esa condición, así que exigirla aquí
    // dejaba al coordinador sin salida: no se le pedía la observación en
    // pantalla y el cierre se rechazaba igual.
    // Se cuenta por obligaciones cuando la jornada las tiene, y si no, por
    // visitas. Es el mismo criterio que aplica la pantalla de cierre, para que
    // no pase que la UI deje cerrar y el backend lo rechace.
    const hayObligaciones = obligaciones.length > 0;
    const pendientesParaObservacion = hayObligaciones
      ? obligacionesPendientes.length
      : clientesPendientes.length;
    const ausentesParaObservacion = hayObligaciones
      ? obligacionesAusentes.length
      : clientesAusentes.length;

    const cierreAdministrativo =
      pendientesParaObservacion > 0 || ausentesParaObservacion > 0;

    const observacionesLimpias = observaciones?.trim();

    if (cierreAdministrativo && !observacionesLimpias) {
      throw new BadRequestException(
        'La jornada presenta pendientes, ausencias o descuadre de recaudo. Debe proporcionar una observación administrativa para cerrarla.',
      );
    }

    // Envolver en transacción
    const resultado = await this.prisma.$transaction(async (tx) => {
      // Validar que la jornada exista y esté pendiente de cierre
      const jornadaActual = await tx.rutaJornada.findUnique({
        where: {
          rutaId_fechaOperativa: {
            rutaId,
            fechaOperativa,
          },
        },
      });

      const jornadaRegularizable =
        jornadaActual ||
        (cierrePendienteDetectado?.cajaId
          ? await tx.rutaJornada.create({
              data: {
                rutaId,
                cajaId: cierrePendienteDetectado.cajaId,
                fechaOperativa,
                estado: 'PENDIENTE_CIERRE',
                activacionTransaccionId:
                  cierrePendienteDetectado.activacionId || null,
                activadaEn: cierrePendienteDetectado.fechaActivacion
                  ? new Date(cierrePendienteDetectado.fechaActivacion)
                  : new Date(`${fechaOperativa}T12:00:00-05:00`),
              },
            })
          : null);

      if (!jornadaRegularizable) {
        throw new NotFoundException('La jornada no existe');
      }

      if (jornadaRegularizable.estado !== 'PENDIENTE_CIERRE') {
        throw new ConflictException(
          'La jornada ya fue cerrada o regularizada.',
        );
      }

      // Actualizar el estado de la jornada a REGULARIZADA sin transacción financiera
      const updated = await tx.rutaJornada.updateMany({
        where: {
          id: jornadaRegularizable.id,
          estado: 'PENDIENTE_CIERRE',
        },
        data: {
          estado: 'REGULARIZADA',
          cierreTransaccionId: null,
          cerradaEn: new Date(),
          regularizadaEn: new Date(),
          regularizadaPorId: actor?.id,
        },
      });

      if (updated.count !== 1) {
        throw new ConflictException(
          'La jornada ya fue regularizada por otro usuario.',
        );
      }

      return {
        jornadaId: jornadaRegularizable.id,
      };
    });

    // Emitir evento para sincronización en tiempo real
    this.notificacionesGateway.broadcastRutasActualizadas({
      accion: 'JORNADA_CERRADA_REGULARIZADA',
      rutaId,
      fechaOperativa,
      jornadaId: resultado.jornadaId,
      observaciones: observacionesLimpias,
    });
    this.notificacionesGateway.broadcastJornadasActualizadas({
      accion: 'JORNADA_CERRADA_REGULARIZADA',
      rutaId,
      fechaOperativa,
      jornadaId: resultado.jornadaId,
    });

    // Calcular advertencias
    const advertencias: string[] = [];
    const cierrePendiente = await this.getCierrePendienteRuta(rutaId);

    // Aqui empezaba con `v.nombreCliente ||`, y esa alternativa no entra nunca:
    // `nombreCliente` no se escribe en ninguna visita, solo en los objetos de
    // SALIDA que este mismo metodo construye. Con `v: any` no habia forma de
    // verlo; al declarar el tipo, el compilador dijo que el campo no existe.
    const getNombreClienteVisita = (v: VisitaDelDia) =>
      `${v.cliente?.nombres || ''} ${v.cliente?.apellidos || ''}`.trim() ||
      'Cliente sin nombre';

    visitas.forEach((cliente) => {
      const estadoGestion = resolveEstadoGestionCierrePendiente(cliente);
      const tienePagoReal = Number(cliente.recaudadoDelDia || 0) > 0;

      if (estadoGestion === 'PAGO_REGISTRADO' && !tienePagoReal) {
        advertencias.push(
          `Visita pagada sin pago financiero asociado: ${getNombreClienteVisita(cliente)}`,
        );
      }
    });

    // Construir mensaje detallado
    const partes: string[] = [];

    if (obligacionesPendientes.length > 0) {
      partes.push(
        `${obligacionesPendientes.length} obligación(es) sin gestión`,
      );
    }

    if (obligacionesAusentes.length > 0) {
      partes.push(`${obligacionesAusentes.length} ausencia(s)`);
    }

    if (meta > 0 && recaudoOperativo < meta) {
      partes.push(
        `recaudo por debajo de la meta (${recaudoOperativo.toLocaleString('es-CO')} de ${meta.toLocaleString('es-CO')})`,
      );
    }

    const resumenCierre =
      partes.length > 0 ? partes.join(', ') : 'sin inconsistencias operativas';

    const tipoCierre = cierreAdministrativo
      ? 'ADMINISTRATIVO_CON_OBSERVACION'
      : 'REGULARIZACION_LIMPIA';

    // Obtener nombre del usuario desde la DB para cerradaPorNombre
    let cerradaPorNombre = 'Usuario del sistema';
    if (actor?.id) {
      const usuario = await this.prisma.usuario.findUnique({
        where: { id: actor.id },
        select: { nombres: true, apellidos: true, correo: true },
      });
      if (usuario) {
        cerradaPorNombre =
          `${usuario.nombres || ''} ${usuario.apellidos || ''}`.trim() ||
          usuario.correo ||
          'Usuario del sistema';
      }
    }

    const totalClientes = visitas.length;
    const recaudoContable = Number(detalleDia.resumen?.recaudoContable || 0);
    const recaudoRegularizado = Number(
      detalleDia.resumen?.recaudoRegularizado || 0,
    );
    const recaudoEfectivo = Number(detalleDia.resumen?.recaudoEfectivo || 0);
    const recaudoTransferencia = Number(
      detalleDia.resumen?.recaudoTransferencia || 0,
    );
    const recaudoContableEfectivo = Number(
      detalleDia.resumen?.recaudoContableEfectivo || 0,
    );
    const recaudoContableTransferencia = Number(
      detalleDia.resumen?.recaudoContableTransferencia || 0,
    );
    const recaudoRegularizadoEfectivo = Number(
      detalleDia.resumen?.recaudoRegularizadoEfectivo || 0,
    );
    const recaudoRegularizadoTransferencia = Number(
      detalleDia.resumen?.recaudoRegularizadoTransferencia || 0,
    );
    const gastosRuta = Number(detalleDia.resumen?.gastos || 0);
    const netoEfectivoRuta = Number(
      detalleDia.resumen?.netoEfectivoRuta ??
        Math.max(0, recaudoEfectivo - gastosRuta),
    );
    const cumplimiento =
      meta > 0 ? Math.round((recaudoOperativo / meta) * 100 * 10) / 10 : 0;
    const resumirClienteGestionado = (visita: VisitaDelDia) => {
      const cliente = visita?.cliente || {};
      const nombreCliente =
        getNombreClienteVisita(visita) ||
        [cliente.nombres, cliente.apellidos].filter(Boolean).join(' ') ||
        'Cliente sin nombre';

      return {
        clienteId: cliente.id || visita?.clienteId || null,
        nombreCliente,
        // El campo se llama `dni`, no `cedula`: ni el cliente ni la visita tienen
        // `cedula`, asi que las dos alternativas que rodeaban a `dni` eran
        // siempre undefined. Otra vez lo destapo el tipo.
        documento: cliente.dni || null,
        estadoGestion: resolveEstadoGestionCierrePendiente(visita),
        ordenVisita: visita?.ordenVisita ?? null,
        cuotaObjetivoId: visita?.cuotaObjetivoId ?? null,
        prestamoObjetivoId:
          visita?.prestamoObjetivoId || visita?.cuotaObjetivoPrestamoId || null,
        recaudado: Number(visita?.recaudadoDelDia || 0),
      };
    };

    const clientesGestionadosDetalle = clientesGestionados.map(
      resumirClienteGestionado,
    );
    const clientesPagaronDetalle = clientesPagaron.map(
      resumirClienteGestionado,
    );

    await this.notificacionesService.notifyRolesDeduped?.({
      roles: [
        RolUsuario.SUPER_ADMINISTRADOR,
        RolUsuario.ADMIN,
        RolUsuario.COORDINADOR,
        RolUsuario.SUPERVISOR,
      ],
      titulo: cierreAdministrativo
        ? 'Jornada cerrada con observación administrativa'
        : 'Jornada pendiente regularizada',
      mensaje: cierreAdministrativo
        ? `${ruta.nombre} · ${fechaOperativa}. Se cerró con observación administrativa por ${resumenCierre}.`
        : `${ruta.nombre} · ${fechaOperativa}. La jornada fue cerrada como regularizada.`,
      tipo: cierreAdministrativo ? 'WARNING' : 'INFO',
      entidad: 'RutaJornada',
      entidadId: resultado.jornadaId,
      dedupeKey: [
        'CIERRE_PENDIENTE',
        rutaId,
        fechaOperativa,
        'REGULARIZADA',
      ].join(':'),
      metadata: {
        tipoEvento: 'JORNADA_PENDIENTE_CERRADA',
        tipoCierre,
        rutaId,
        rutaNombre: ruta.nombre,
        fechaOperativa,
        fechaActivacion: cierrePendiente?.fechaActivacion ?? null,
        estadoAnterior: 'PENDIENTE_CIERRE',
        estadoNuevo: 'REGULARIZADA',
        cerradaPorId: actor?.id ?? null,
        cerradaPorNombre,
        observaciones: observacionesLimpias,
        totalClientes,
        clientesGestionados: clientesGestionados.length,
        clientesPagaron: clientesPagaron.length,
        clientesGestionadosDetalle,
        clientesPagaronDetalle,
        clientesAusentes: clientesAusentes.length,
        clientesPendientes: clientesPendientes.length,
        totalObligaciones: obligaciones.length,
        obligacionesGestionadas: obligacionesGestionadas.length,
        obligacionesPagaron: obligacionesPagaron.length,
        obligacionesAusentes: obligacionesAusentes.length,
        obligacionesPendientes: obligacionesPendientes.length,
        meta,
        recaudoOperativo,
        recaudoContable,
        recaudoRegularizado,
        recaudoEfectivo,
        recaudoTransferencia,
        recaudoContableEfectivo,
        recaudoContableTransferencia,
        recaudoRegularizadoEfectivo,
        recaudoRegularizadoTransferencia,
        gastosRuta,
        netoEfectivoRuta,
        cumplimiento,
        requiereRevision: cierreAdministrativo,
        advertencias,
      },
    });

    return {
      success: true,
      message: `Jornada ${fechaOperativa} cerrada exitosamente`,
      jornadaId: resultado.jornadaId,
      fechaOperativa,
      rutaId,
    };
  }

  /**
   * Detecta si una ruta tiene una jornada anterior pendiente de cierre
   *
   * Una ruta tiene cierre pendiente si:
   * - Existe una ACTIVACION_RUTA anterior a hoy
   * - No existe un CIERRE_RUTA posterior a esa activación
   */
  async getCierrePendienteRutaPublic(rutaId: string, actor?: RouteActor) {
    await this.assertCollectorOwnRoute(rutaId, actor);
    await this.assertSupervisorOwnRoute(rutaId, actor);
    return this.getCierrePendienteRuta(rutaId, actor?.id);
  }

  /**
   * Valida si el actor puede cerrar la jornada actual
   *
   * Lanza excepción si hay cierre pendiente anterior y el actor no puede regularizar
   */
  async assertPuedeCerrarJornadaActual(rutaId: string, actor?: RouteActor) {
    const cierrePendiente = await this.getCierrePendienteRuta(rutaId);

    if (!cierrePendiente?.pendienteCierre) return;

    const rol = String(actor?.rol || '').toUpperCase();
    const puedeRegularizar = [
      'ADMIN',
      'SUPER_ADMIN',
      'SUPER_ADMINISTRADOR',
      'COORDINADOR',
    ].includes(rol);

    if (!puedeRegularizar) {
      throw new ConflictException({
        code: 'RUTA_ANTERIOR_PENDIENTE_CIERRE',
        message:
          'Existe una jornada anterior pendiente de cierre. Debe regularizarse antes de cerrar la jornada actual.',
        cierrePendiente,
      });
    }
  }

  /**
   * Recalcula el cierre y la deuda del cobrador de una jornada pendiente.
   *
   * Se puede llamar muchas veces sobre la misma jornada (cada vez que se consulta
   * el cierre pendiente) y tiene que dar el mismo resultado. Por eso no crea a
   * ciegas: busca el CIERRE_RUTA y la DEUDA_COBRADOR de ese dia y los actualiza si
   * existen. Si ya no hay descuadre y habia una deuda registrada, la elimina: la
   * deuda refleja el cuadre de hoy, no el de la primera vez que se calculo.
   *
   * La DEUDA_COBRADOR es lo que el cobrador queda debiendo a la empresa: saldo
   * que quedo en su caja al cierre mas los faltantes.
   */
  private async actualizarDeudasJornadaPendiente(
    rutaId: string,
    // Lo que se lee de cada uno, nombrado por una sonda `never`: seis propiedades en
    // total, no las dos entidades enteras.
    jornada: {
      id: string;
      fechaOperativa: string;
      cierreTransaccionId?: string | null;
      ruta?: {
        cobradorId?: string | null;
        cobrador?: {
          nombres?: string | null;
          apellidos?: string | null;
        } | null;
      } | null;
    },
    cajaRuta: {
      id: string;
      saldoActual: Prisma.Decimal | number;
      responsableId?: string | null;
    },
    creadoPorId?: string,
    esUltimaJornada: boolean = true,
    db: Pick<TransaccionPrisma, 'transaccion' | 'rutaJornada'> = this.prisma,
  ) {
    // Revisar si ya existen transacciones para esta jornada
    const { startDate: fechaOperativaStart, endDate: fechaOperativaEnd } =
      getBogotaStartEndOfDayFromKey(jornada.fechaOperativa);

    const existingCierreRuta = await db.transaccion.findFirst({
      where: {
        cajaId: cajaRuta.id,
        tipoReferencia: 'CIERRE_RUTA',
        fechaTransaccion: {
          gte: fechaOperativaStart,
          lte: fechaOperativaEnd,
        },
      },
    });

    const existingDeudaCobrador = await db.transaccion.findFirst({
      where: {
        cajaId: cajaRuta.id,
        tipoReferencia: 'DEUDA_COBRADOR',
        fechaTransaccion: {
          gte: fechaOperativaStart,
          lte: fechaOperativaEnd,
        },
      },
    });

    // Traer el detalle del día para calcular meta, recaudo, etc.
    const detalleDia = await this.getDailyVisits(
      rutaId,
      jornada.fechaOperativa,
    );
    const resumen = detalleDia?.resumen || {};
    const visitas = detalleDia?.visitas || [];
    // Dos origenes con formas distintas: el detalle del dia (que trae
    // `recaudadoDelDia`) y el respaldo calculado (que trae `recaudado`). El tipo
    // declara los tres campos que el filtro lee, que es lo unico que hace falta.
    const obligaciones: Array<{
      estadoGestion?: string | null;
      recaudadoDelDia?: number;
      recaudado?: number;
    }> = Array.isArray(detalleDia?.obligaciones)
      ? detalleDia.obligaciones
      : buildObligacionesOperativas(visitas);

    const clientesFaltantes = obligaciones.filter((o) => {
      const estado = String(o.estadoGestion || '').toUpperCase();
      const recaudoVisita = Number(o.recaudadoDelDia || o.recaudado || 0);
      return (
        recaudoVisita <= 0 &&
        !estado.includes('PAGO') &&
        !estado.includes('AUSENTE') &&
        !estado.includes('REPROGRAM')
      );
    }).length;

    const recaudo = Number(resumen.recaudoOperativo || resumen.recaudo || 0);
    const meta = Number(resumen.meta || 0);
    const efectividad = meta > 0 ? Math.round((recaudo / meta) * 1000) / 10 : 0;
    const saldoAlCierre = esUltimaJornada
      ? Number(cajaRuta.saldoActual || 0)
      : 0;
    const deudaPorFaltantes = 0; // Se elimina la deuda por clientes/metas faltantes
    const deudaTotal = Math.max(deudaPorFaltantes + saldoAlCierre, 0);
    const hayDescuadre = deudaTotal > 0;

    const cobradorNombre =
      jornada.ruta?.cobrador?.nombres && jornada.ruta?.cobrador?.apellidos
        ? `${jornada.ruta.cobrador.nombres} ${jornada.ruta.cobrador.apellidos}`
        : 'Cobrador';

    const referenciaIdCierre = `RC:${recaudo}|MT:${meta}|EF:${efectividad}|CF:${clientesFaltantes}|CO:${cobradorNombre}|SD:${saldoAlCierre}`;

    const userId =
      creadoPorId || jornada.ruta?.cobradorId || cajaRuta.responsableId;
    if (!userId) {
      throw new Error(
        `No se pudo determinar el usuario creador (creadoPorId) para las transacciones del cierre de jornada ${jornada.fechaOperativa}.`,
      );
    }

    let cierreTransaccion = existingCierreRuta;
    if (existingCierreRuta) {
      // Actualizar el CIERRE_RUTA existente
      cierreTransaccion = await db.transaccion.update({
        where: { id: existingCierreRuta.id },
        data: {
          descripcion: hayDescuadre
            ? `Cierre de ruta con descuadre: ${deudaTotal.toLocaleString('es-CO')} pendientes (saldo en caja: ${saldoAlCierre.toLocaleString('es-CO')}, faltantes: ${deudaPorFaltantes.toLocaleString('es-CO')}). Recaudó: ${recaudo.toLocaleString('es-CO')}.`
            : `Cierre de ruta exitoso: sin saldo pendiente. Recaudó ${recaudo.toLocaleString('es-CO')} (${efectividad}% META).`,
          referenciaId: referenciaIdCierre,
        },
      });
    } else {
      // Crear una nueva transacción CIERRE_RUTA
      cierreTransaccion = await db.transaccion.create({
        data: {
          numeroTransaccion: `CR-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          cajaId: cajaRuta.id,
          tipo: 'TRANSFERENCIA',
          monto: 0,
          descripcion: hayDescuadre
            ? `Cierre de ruta con descuadre: ${deudaTotal.toLocaleString('es-CO')} pendientes (saldo en caja: ${saldoAlCierre.toLocaleString('es-CO')}, faltantes: ${deudaPorFaltantes.toLocaleString('es-CO')}). Recaudó: ${recaudo.toLocaleString('es-CO')}.`
            : `Cierre de ruta exitoso: sin saldo pendiente. Recaudó ${recaudo.toLocaleString('es-CO')} (${efectividad}% META).`,
          tipoReferencia: 'CIERRE_RUTA',
          referenciaId: referenciaIdCierre,
          creadoPorId: userId,
          fechaTransaccion: fechaOperativaEnd,
        },
      });
    }

    // Enlazar la RutaJornada con el cierreTransaccionId si hace falta
    if (!jornada.cierreTransaccionId && cierreTransaccion) {
      await db.rutaJornada.update({
        where: { id: jornada.id },
        data: { cierreTransaccionId: cierreTransaccion.id },
      });
    }

    // Si hay descuadre, crear o actualizar la transacción DEUDA_COBRADOR
    if (hayDescuadre) {
      const referenciaIdDeuda = `DD:${deudaTotal}|SD:${saldoAlCierre}|FD:${deudaPorFaltantes}|${referenciaIdCierre}`;

      if (existingDeudaCobrador) {
        // Actualizar la DEUDA_COBRADOR existente
        await db.transaccion.update({
          where: { id: existingDeudaCobrador.id },
          data: {
            monto: deudaTotal,
            descripcion: `Deuda del cobrador por cierre de ruta: ${deudaTotal.toLocaleString('es-CO')} (saldo en caja: ${saldoAlCierre.toLocaleString('es-CO')}, faltantes: ${deudaPorFaltantes.toLocaleString('es-CO')})`,
            referenciaId: referenciaIdDeuda,
          },
        });
      } else {
        // Crear una nueva DEUDA_COBRADOR
        await db.transaccion.create({
          data: {
            numeroTransaccion: `DC-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
            cajaId: cajaRuta.id,
            tipo: 'EGRESO',
            monto: deudaTotal,
            descripcion: `Deuda del cobrador por cierre de ruta: ${deudaTotal.toLocaleString('es-CO')} (saldo en caja: ${saldoAlCierre.toLocaleString('es-CO')}, faltantes: ${deudaPorFaltantes.toLocaleString('es-CO')})`,
            tipoReferencia: 'DEUDA_COBRADOR',
            referenciaId: referenciaIdDeuda,
            creadoPorId: userId,
            fechaTransaccion: fechaOperativaEnd,
          },
        });
      }
    } else if (existingDeudaCobrador) {
      // Si ya no hay descuadre pero existía una DEUDA_COBRADOR, eliminarla
      await db.transaccion.delete({
        where: { id: existingDeudaCobrador.id },
      });
    }
  }

  private async getCierresPendientesRuta(rutaId: string, creadoPorId?: string) {
    const ruta = await this.prisma.ruta.findFirst({
      where: { id: rutaId, eliminadoEn: null },
      include: {
        cobrador: {
          select: { id: true, nombres: true, apellidos: true },
        },
        cajas: {
          where: { tipo: 'RUTA', activa: true },
          select: { id: true, saldoActual: true },
          take: 1,
        },
      },
    });

    const cajaRuta = ruta?.cajas?.[0];
    if (!ruta || !cajaRuta?.id) return [];

    const hoyKey = getBogotaDayKey(new Date());
    const { startDate: inicioHoy } = getBogotaStartEndOfDayFromKey(hoyKey);

    /*
     * La transición de estado y el recálculo de deudas van en una sola
     * transacción con la ruta bloqueada: antes cada consulta podía escribir
     * fuera de transacción y dos pantallas abiertas a la vez podían crear dos
     * DEUDA_COBRADOR para el mismo día. El bloqueo serializa el trabajo por
     * ruta y la segunda consulta encuentra el resultado de la primera.
     */
    const jornadasPendientes = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "rutas" WHERE id = ${rutaId} FOR UPDATE`;

      // Las jornadas de dias anteriores que siguen ABIERTAS pasan a PENDIENTE_CIERRE
      await tx.rutaJornada.updateMany({
        where: {
          rutaId,
          estado: 'ABIERTA',
          fechaOperativa: { lt: hoyKey },
        },
        data: { estado: 'PENDIENTE_CIERRE' },
      });

      // Traer TODAS las jornadas en PENDIENTE_CIERRE
      const pendientes = await tx.rutaJornada.findMany({
        where: {
          rutaId,
          estado: 'PENDIENTE_CIERRE',
        },
        orderBy: {
          fechaOperativa: 'asc',
        },
      });

      // Recalcular las deudas de TODAS las jornadas pendientes
      for (let i = 0; i < pendientes.length; i++) {
        const jornada = pendientes[i];
        const jornadaWithRuta = {
          ...jornada,
          ruta: ruta,
        };
        const esUltima = i === pendientes.length - 1;
        await this.actualizarDeudasJornadaPendiente(
          rutaId,
          jornadaWithRuta,
          cajaRuta,
          creadoPorId,
          esUltima,
          tx,
        );
      }

      return pendientes;
    });

    const jornadasExistentes = await this.prisma.rutaJornada.findMany({
      where: {
        rutaId,
        fechaOperativa: { lt: hoyKey },
      },
      select: {
        fechaOperativa: true,
      },
    });

    const fechasJornadaExistente = new Set(
      jornadasExistentes.map((jornada) => jornada.fechaOperativa),
    );

    const cierresRuta = await this.prisma.transaccion.findMany({
      where: {
        cajaId: cajaRuta.id,
        tipoReferencia: 'CIERRE_RUTA',
        fechaTransaccion: { lt: inicioHoy },
      },
      select: {
        fechaTransaccion: true,
      },
    });

    const fechasCerradasPorTransaccion = new Set(
      cierresRuta.map((cierre) => getBogotaDayKey(cierre.fechaTransaccion)),
    );

    const activacionesSinJornada = await this.prisma.transaccion.findMany({
      where: {
        cajaId: cajaRuta.id,
        tipoReferencia: 'ACTIVACION_RUTA',
        fechaTransaccion: { lt: inicioHoy },
      },
      orderBy: { fechaTransaccion: 'asc' },
      select: {
        id: true,
        fechaTransaccion: true,
      },
    });

    const pendientesDesdeJornadas = jornadasPendientes.map((jornada) =>
      describirPendiente(
        ruta,
        cajaRuta.id,
        jornada.fechaOperativa,
        jornada.activadaEn,
        jornada.activacionTransaccionId,
        hoyKey,
      ),
    );

    const pendientesDesdeTransacciones = activacionesSinJornada
      .map((activacion) => {
        const fechaOperativa = getBogotaDayKey(activacion.fechaTransaccion);
        return { activacion, fechaOperativa };
      })
      .filter(({ fechaOperativa }) => {
        if (!fechaOperativa) return false;
        if (fechasJornadaExistente.has(fechaOperativa)) return false;
        return !fechasCerradasPorTransaccion.has(fechaOperativa);
      })
      .map(({ activacion, fechaOperativa }) =>
        describirPendiente(
          ruta,
          cajaRuta.id,
          fechaOperativa,
          activacion.fechaTransaccion,
          activacion.id,
          hoyKey,
          true,
        ),
      );

    return [...pendientesDesdeJornadas, ...pendientesDesdeTransacciones].sort(
      (a, b) => a.fechaOperativa.localeCompare(b.fechaOperativa),
    );
  }

  private async getCierrePendienteRuta(rutaId: string, creadoPorId?: string) {
    const pendientes = await this.getCierresPendientesRuta(rutaId, creadoPorId);
    return pendientes[0] || null;
  }

  /**
   * Que rutas ya se activaron hoy, en una sola consulta.
   *
   * La activacion de una ruta se registra como una transaccion de monto 0 con
   * `tipoReferencia: 'ACTIVACION_RUTA'` en la caja de la ruta (ver
   * `activarRutaHoy`), y de ella cuelga la `RutaJornada`. Buscar esas
   * transacciones del dia cubre de una vez las dos formas que mira
   * `getRutaActivadaHoy`: la que lleva la clave
   * `ACTIVACION_RUTA:<ruta>:<dia>` y las mas viejas que no la tienen, porque
   * todas son transacciones con esa referencia en esa caja ese dia.
   *
   * Domingo no hay jornada operativa, asi que no se pregunta: ese dia ninguna
   * ruta esta pendiente de activar.
   */
  // `protected`: cinco pruebas lo ejercitan directo y con `private` lo llamaban por
  // `(service as any).getActivacionHoyRutasMap(...)`, sin comprobar la firma.
  protected async getActivacionHoyRutasMap(
    rutaIds: string[],
  ): Promise<{ activadas: Set<string>; diaNoLaboral: boolean }> {
    if (!rutaIds.length || this.isDomingoBogota()) {
      return {
        activadas: new Set<string>(),
        diaNoLaboral: this.isDomingoBogota(),
      };
    }

    const cajas = await this.prisma.caja.findMany({
      where: { rutaId: { in: rutaIds }, tipo: 'RUTA', activa: true },
      select: { id: true, rutaId: true },
    });

    if (!cajas.length) {
      return { activadas: new Set<string>(), diaNoLaboral: false };
    }

    const rutaPorCaja = new Map<string, string>();
    for (const caja of cajas) {
      if (caja.rutaId) rutaPorCaja.set(caja.id, caja.rutaId);
    }

    const { inicio, fin } = this.getInicioFinHoy();
    const activaciones = await this.prisma.transaccion.findMany({
      where: {
        cajaId: { in: Array.from(rutaPorCaja.keys()) },
        tipoReferencia: 'ACTIVACION_RUTA',
        fechaTransaccion: { gte: inicio, lt: fin },
      },
      select: { cajaId: true },
    });

    const activadas = new Set<string>();
    for (const activacion of activaciones) {
      const rutaId = activacion.cajaId
        ? rutaPorCaja.get(activacion.cajaId)
        : undefined;
      if (rutaId) activadas.add(rutaId);
    }

    return { activadas, diaNoLaboral: false };
  }

  private getCierresPendientesRutasMap(
    rutas: Parameters<typeof leerCierresDelListado>[1],
  ) {
    return leerCierresDelListado(this.prisma, rutas, getBogotaDayKey());
  }

  // `string | null | undefined` y no `unknown`: los dos llamadores le pasan campos de
  // texto. Con `unknown`, eslint avisa con razon de que un `String(objeto)` daria
  // "[object Object]" y se guardaria como estado de gestion.

  async getCierrePendienteDetalle(rutaId: string, actor?: RouteActor) {
    await this.assertCollectorOwnRoute(rutaId, actor);
    await this.assertSupervisorOwnRoute(rutaId, actor);

    const jornadasPendientes = await this.getCierresPendientesRuta(
      rutaId,
      actor?.id,
    );

    if (!jornadasPendientes.length) {
      return {
        pendienteCierre: false,
        totalPendientes: 0,
        jornadas: [],
        message: 'La ruta no tiene jornadas pendientes de cierre.',
      };
    }

    const jornadas = await Promise.all(
      jornadasPendientes.map(async (cierrePendiente) => {
        const detalleDia = await this.getDailyVisits(
          rutaId,
          cierrePendiente.fechaOperativa,
          actor,
        );

        const visitas = Array.isArray(detalleDia?.visitas)
          ? detalleDia.visitas
          : [];

        const obligaciones = buildObligacionesOperativas(visitas);

        const metaOperativaJornada = obligaciones.reduce((sum: number, o) => {
          return sum + Number(o.metaPendiente || 0);
        }, 0);

        const recaudoOperativoJornada = obligaciones.reduce(
          (sum: number, o) => {
            return sum + Number(o.recaudado || 0);
          },
          0,
        );

        const recaudoOperativoFinal =
          recaudoOperativoJornada > 0
            ? recaudoOperativoJornada
            : Number(
                detalleDia.resumen?.recaudoOperativo ??
                  detalleDia.resumen?.recaudo ??
                  0,
              );

        const metaFinal =
          metaOperativaJornada > 0
            ? metaOperativaJornada
            : Number(detalleDia.resumen?.meta || 0);

        // Sin meta no es «cumplido al 100 %». Dos decimales, como antes.
        const cumplimientoSinRecortar = computeEficienciaRecaudo(
          recaudoOperativoFinal,
          metaFinal,
        );
        const cumplimiento =
          cumplimientoSinRecortar === null
            ? 0
            : Number(cumplimientoSinRecortar.toFixed(2));

        const obligacionesGestionadas = obligaciones.filter((o) => {
          return o.estadoGestion !== 'PENDIENTE';
        });

        const obligacionesPagaron = obligaciones.filter((o) => {
          return o.estadoGestion === 'PAGO_REGISTRADO';
        });

        const obligacionesAusentes = obligaciones.filter((o) => {
          return o.estadoGestion === 'AUSENTE';
        });

        const obligacionesPendientes = obligaciones.filter((o) => {
          return o.estadoGestion === 'PENDIENTE';
        });

        const clientesGestionados = visitas.filter((v) => {
          return resolveEstadoGestionCierrePendiente(v) !== 'PENDIENTE';
        });

        const clientesPagaron = visitas.filter((v) => {
          return resolveEstadoGestionCierrePendiente(v) === 'PAGO_REGISTRADO';
        });

        const clientesAusentes = visitas.filter((v) => {
          return resolveEstadoGestionCierrePendiente(v) === 'AUSENTE';
        });

        const clientesPendientes = visitas.filter((v) => {
          return resolveEstadoGestionCierrePendiente(v) === 'PENDIENTE';
        });

        const getSaldoOperativoJornada = (v: VisitaDelDia) => {
          return (v?.prestamos || []).reduce(
            (sum: number, prestamo: PrestamoDeVisita) => {
              if (prestamo?.montoMetaOperativaPendiente != null) {
                return sum + Number(prestamo.montoMetaOperativaPendiente || 0);
              }
              return (
                sum +
                Number(
                  prestamo?.cuotaObjetivo?.saldoExigibleEnFechaOperativa ||
                    prestamo?.proximaCuota?.montoNominal ||
                    0,
                )
              );
            },
            0,
          );
        };

        return {
          cierrePendiente,
          resumen: {
            fechaOperativa: cierrePendiente.fechaOperativa,
            fechaActivacion: cierrePendiente.fechaActivacion,
            diasPendiente: cierrePendiente.diasPendiente,
            rutaId: cierrePendiente.rutaId,
            rutaNombre: cierrePendiente.rutaNombre,
            cobradorId: cierrePendiente.cobradorId,
            cobradorNombre: cierrePendiente.cobradorNombre,

            meta: metaFinal,

            recaudo: detalleDia.resumen?.recaudo || 0,
            recaudoOperativo: recaudoOperativoFinal,
            cumplimiento,
            recaudoContable: detalleDia.resumen?.recaudoContable || 0,
            recaudoRegularizado: detalleDia.resumen?.recaudoRegularizado || 0,
            recaudoEfectivo: detalleDia.resumen?.recaudoEfectivo || 0,
            recaudoTransferencia: detalleDia.resumen?.recaudoTransferencia || 0,
            recaudoContableEfectivo:
              detalleDia.resumen?.recaudoContableEfectivo || 0,
            recaudoContableTransferencia:
              detalleDia.resumen?.recaudoContableTransferencia || 0,
            recaudoRegularizadoEfectivo:
              detalleDia.resumen?.recaudoRegularizadoEfectivo || 0,
            recaudoRegularizadoTransferencia:
              detalleDia.resumen?.recaudoRegularizadoTransferencia || 0,

            pendiente: Math.max(metaFinal - recaudoOperativoFinal, 0),

            gastos: detalleDia.resumen?.gastos || 0,
            netoEfectivoRuta: detalleDia.resumen?.netoEfectivoRuta || 0,
            efectividad: detalleDia.resumen?.efectividad || 0,

            totalClientes: visitas.length,
            clientesGestionados: clientesGestionados.length,
            clientesPagaron: clientesPagaron.length,
            clientesAusentes: clientesAusentes.length,
            clientesPendientes: clientesPendientes.length,
            totalObligaciones: obligaciones.length,
            obligacionesGestionadas: obligacionesGestionadas.length,
            obligacionesPagaron: obligacionesPagaron.length,
            obligacionesAusentes: obligacionesAusentes.length,
            obligacionesPendientes: obligacionesPendientes.length,
          },
          clientes: visitas.map((v) => ({
            asignacionId: v.asignacionId,
            ordenVisita: v.ordenVisita,
            clienteId: v.cliente?.id,
            nombreCliente:
              `${v.cliente?.nombres || ''} ${v.cliente?.apellidos || ''}`.trim(),
            dni: v.cliente?.dni,
            telefono: v.cliente?.telefono,
            direccion: v.cliente?.direccion,
            nivelRiesgo: v.cliente?.nivelRiesgo,

            estadoGestion: resolveEstadoGestionCierrePendiente(v),

            recaudadoDelDia: Number(v.recaudadoDelDia || 0),
            saldoOperativoJornada: getSaldoOperativoJornada(v),
            metaOperativaJornada:
              getSaldoOperativoJornada(v) + Number(v.recaudadoDelDia || 0),
            estadoVisita: v.estadoVisita || null,
            notasVisita: v.notasVisita || null,

            cuotaObjetivo: v.cuotaObjetivo || null,
            prestamoObjetivoId: v.prestamoObjetivoId || null,
            cuotaObjetivoId: v.cuotaObjetivoId || null,
            // Deprecado: mantener para compatibilidad temporal
            cuotaObjetivoPrestamoId: v.cuotaObjetivoPrestamoId || null,
            prestamos: v.prestamos || [],
          })),
          obligaciones: obligaciones.map((item) => ({
            asignacionId: item.visita.asignacionId,
            ordenVisita: item.visita.ordenVisita,
            cliente: item.visita.cliente,
            prestamo: item.prestamo,
            prestamoId: item.prestamo?.id || null,
            cuotaObjetivo: item.prestamo?.cuotaObjetivo || null,
            montoMoraAcumulada:
              item.prestamo?.cuotaObjetivo?.montoMoraAcumulada ??
              item.prestamo?.cuotaObjetivo?.saldoVencidoAcumulado ??
              0,
            saldoVencidoAcumulado:
              item.prestamo?.cuotaObjetivo?.saldoVencidoAcumulado ??
              item.prestamo?.cuotaObjetivo?.montoMoraAcumulada ??
              0,
            cuotasVencidas: item.prestamo?.cuotaObjetivo?.cuotasVencidas ?? 0,
            estadoGestion: item.estadoGestion,
            estadoVisita:
              item.prestamo?.estadoVisita || item.visita?.estadoVisita || null,
            notasVisita:
              item.prestamo?.notasVisita || item.visita?.notasVisita || null,
            recaudadoDelDia: item.recaudado,
            montoMetaOperativaPendiente: item.metaPendiente,
            estadoAprobacion: item.prestamo?.estadoAprobacion || null,
            estadoEfectoProvisional:
              item.prestamo?.estadoEfectoProvisional || null,
            esProvisional: Boolean(item.prestamo?.esProvisional),
            esRevertido: Boolean(item.prestamo?.esRevertido),
            etiquetaRevision: item.prestamo?.etiquetaRevision || null,
          })),
          accionesSugeridas: this.buildAccionesSugeridasCierrePendiente({
            meta: metaFinal,
            recaudo: recaudoOperativoFinal,
            clientesPendientes: obligacionesPendientes.length,
            clientesAusentes: obligacionesAusentes.length,
          }),
        };
      }),
    );

    return {
      pendienteCierre: true,
      totalPendientes: jornadas.length,
      jornadas,
    };
  }

  private buildAccionesSugeridasCierrePendiente(input: {
    meta: number;
    recaudo: number;
    clientesPendientes: number;
    clientesAusentes: number;
  }) {
    const acciones: string[] = [];

    if (input.clientesPendientes > 0) {
      acciones.push(
        `Revisar ${input.clientesPendientes} obligación(es) sin gestión registrada.`,
      );
    }

    if (input.clientesAusentes > 0) {
      acciones.push(
        `Validar ${input.clientesAusentes} ausencia(s) registradas antes de cerrar.`,
      );
    }

    if (input.recaudo > 0) {
      acciones.push(
        'Validar que el dinero recaudado haya sido entregado o conciliado.',
      );
    }

    if (input.meta > input.recaudo) {
      acciones.push(
        'Registrar observación de descuadre o justificar pendiente antes de regularizar.',
      );
    }

    if (!acciones.length) {
      acciones.push('La jornada parece lista para cierre administrativo.');
    }

    return acciones;
  }
}
