import { formatCurrency } from '../utils/date-utils';
import {
  Injectable,
  Logger,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import {
  codigoDeError,
  mensajeDeError,
  pilaDeError,
} from '../common/error.util';
import { porQueNoEsDinero } from '../common/dinero.util';
import {
  Caja,
  EstadoCuota,
  EstadoPrestamo,
  EstadoAprobacion,
  Prisma,
  TipoAprobacion,
  TipoCaja,
  TipoTransaccion,
  RolUsuario,
} from '@prisma/client';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { resolverFechaEfectivaOperativa } from '../common/fecha-efectiva-operacion';
import { rangoFechaLibro } from './fecha-contable';
import { auditarSolicitudAprobacion } from '../common/auditoria-solicitud';
import {
  calculateDateRange,
  formatBogotaOffsetIso,
  getBogotaDayKey,
  getBogotaStartEndOfDay,
  getBogotaStartEndOfDayFromKey,
} from '../utils/date-utils';
import {
  generarExcelContable,
  generarPDFContable,
  CajaRow,
  TransaccionRow,
} from '../templates/exports/reporte-contable.template';
import {
  generarExcelGastos,
  generarPDFGastos,
  GastoRow,
  GastosTotales,
} from '../templates/exports/gastos-export.template';
import { LedgerService, ReferenceTypeContable } from './ledger.service';
import { randomUUID } from 'crypto';
import { unoDeLosPermitidos } from '../common/texto.util';
import { tokensNormalizadosDeBusqueda } from '../common/busqueda-por-palabras';

/**
 * Una fila del historial de cierres (`GET /accounting/cierres`).
 *
 * Es un tipo con casi todo opcional a proposito: la lista UNE cuatro formas distintas y
 * el consumidor las distingue por `tipo`.
 *
 *  - `ARQUEO` salido de `Transaccion` (referenciaId codificado `SS:..|ER:..|DF:..`).
 *    Es el unico que NO trae `cajaTipo`, asi que el filtro `soloRutas` lo descarta.
 *  - `CIERRE_RUTA`, con la meta en `saldoSistema` y el recaudo en `saldoReal`.
 *  - `CONSOLIDACION`.
 *  - `ARQUEO` salido de la tabla `Arqueo`, que es el mas rico: trae `cajaOrigen` y
 *    `cajaDestino` para el modal de detalle y la impresion.
 *
 * Antes era `any[]`, y por eso los tres filtros de abajo (`m.estado`, `m.cajaTipo`) no
 * estaban comprobados contra nada.
 */
export type CierreHistorialItem = {
  id: string;
  fecha: string;
  caja: string;
  responsable: string | null;
  diferencia: number;
  estado: string;
  descripcion: string | null;
  tipo: 'ARQUEO' | 'CIERRE_RUTA' | 'CONSOLIDACION';
  cajaId: string;
  cajaTipo?: TipoCaja;
  saldoSistema?: number;
  saldoReal?: number;
  referenciaId?: string | null;
  /** Solo `CIERRE_RUTA`. */
  deudaFisica?: number;
  efectividad?: number;
  clientesFaltantes?: number;
  /** Solo el `ARQUEO` de la tabla `Arqueo`. */
  fechaOperativa?: string;
  creadoPor?: string | null;
  recibidoPor?: string | null;
  saldoEsperado?: number;
  efectivoContado?: number;
  montoTransferido?: number;
  tipoDiferencia?: string | null;
  numeroComprobanteTraslado?: string | null;
  journalEntryId?: string | null;
  rutaId?: string | null;
  cajaOrigen?: {
    id: string;
    nombre: string;
    saldoAnterior: number;
    salida: number;
    saldoNuevo: number;
  };
  cajaDestino?: {
    nombre: string;
    ingreso: number;
    saldoNuevo: number | null;
  };
};

/**
 * Una transaccion del listado, con su caja y quien la creo.
 *
 * `mapTransaccionRow` decia `t: any` y lee `t.caja.nombre`, `t.caja.codigo` y el
 * nombre de `creadoPor`: si la consulta dejara de pedir esas relaciones, la tabla de
 * movimientos saldria con la caja en blanco y nadie se enteraria al compilar.
 *
 * Con `Prisma.validator` el include y el tipo son el mismo objeto.
 */
const transaccionDelListado = Prisma.validator<Prisma.TransaccionDefaultArgs>()(
  {
    include: {
      caja: {
        select: {
          nombre: true,
          codigo: true,
          tipo: true,
          rutaId: true,
          saldoActual: true,
        },
      },
      creadoPor: { select: { nombres: true, apellidos: true } },
    },
  },
);

type TransaccionDelListado = Prisma.TransaccionGetPayload<
  typeof transaccionDelListado
>;

const relacionesDeGasto = {
  cobrador: { select: { nombres: true, apellidos: true } },
  ruta: { select: { nombre: true } },
  caja: { select: { nombre: true } },
  categoria: { select: { nombre: true } },
} satisfies Prisma.GastoInclude;

@Injectable()
export class AccountingService {
  private readonly logger = new Logger(AccountingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificacionesService: NotificacionesService,
    private readonly notificacionesGateway: NotificacionesGateway,
    private readonly ledgerService: LedgerService,
  ) {}

  /**
   * Una sola escritura de auditoria para la contabilidad.
   *
   * Dentro de una transaccion se usa `tx` para que el evento quede confirmado
   * o revertido junto con la operacion; fuera de ella va por `auditService`.
   * El rol se resuelve aqui para no pedirle a cada controlador que lo mande:
   * es una consulta por operacion de escritura, que son pocas al dia.
   */
  private async auditarContable(
    db: TransaccionPrisma | PrismaService,
    data: {
      usuarioId?: string | null;
      accion: string;
      entidad: string;
      entidadId?: string | null;
      datosAnteriores?: Prisma.InputJsonValue | Record<string, unknown>;
      datosNuevos?: Prisma.InputJsonValue | Record<string, unknown>;
    },
  ) {
    let rolUsuario: RolUsuario | null = null;
    if (data.usuarioId) {
      const usuario = await db.usuario.findUnique({
        where: { id: data.usuarioId },
        select: { rol: true },
      });
      rolUsuario = usuario?.rol ?? null;
    }
    return db.registroAuditoria.create({
      data: {
        usuarioId: data.usuarioId ?? null,
        rolUsuario,
        accion: data.accion,
        entidad: data.entidad,
        entidadId: data.entidadId ?? null,
        valoresAnteriores: data.datosAnteriores ?? Prisma.JsonNull,
        valoresNuevos: data.datosNuevos ?? Prisma.JsonNull,
      },
    });
  }

  // Codigos reservados para las cajas que no se pueden eliminar
  private static readonly CODIGOS_DEFAULT = [
    'CAJA-PRINCIPAL',
    'CAJA-OFICINA',
    'CAJA-BANCO',
  ] as const;

  async onModuleInit() {
    await this.ensureCajasDefault();
  }

  private buildCodigoCajaRuta(codigoRuta: string) {
    const base = `CAJA-${codigoRuta}`;
    if (base.length <= 20) return base;
    // 20 chars máx: "CAJA-" (5) + 10 + "-" (1) + 4 = 20
    const start = codigoRuta.slice(0, 10);
    const end = codigoRuta.slice(-4);
    return `CAJA-${start}-${end}`;
  }

  private generarNumeroTransaccion(prefix = 'TRX') {
    return `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  }

  /**
   * Mapea una fila de Prisma (Transaccion + includes) al DTO de respuesta.
   * Centraliza la lógica duplicada entre getTransacciones y getTransaccionById.
   */
  private mapTransaccionRow(t: TransaccionDelListado) {
    return {
      id: t.id,
      numero: t.numeroTransaccion,
      fecha: formatBogotaOffsetIso(t.fechaTransaccion),
      tipo: t.tipo,
      monto: Number(t.monto),
      descripcion: t.descripcion,
      caja: t.caja.nombre,
      cajaId: t.cajaId,
      // Aqui iba `cajaOrigenId: t.cajaOrigenId ?? undefined`, y ese campo NO existe
      // en el modelo Transaccion, ni en ninguna tabla: la respuesta salia siempre con
      // la clave en undefined. Una transferencia se registra como DOS transacciones,
      // una por caja, y la del origen ya trae su `cajaId`: no hace falta un campo
      // aparte. El frontend tiene un filtro que lo compara
      // (app/admin/contable/page.tsx:1049) y esa mitad del `||` nunca se cumple, pero
      // es redundante: la otra mitad, por `cajaId`, ya lo cubre.
      tipoReferencia: t.tipoReferencia ?? undefined,
      referenciaId: t.referenciaId ?? undefined,
      responsable: `${t.creadoPor.nombres} ${t.creadoPor.apellidos}`,
      estado: 'APROBADO' as const,
      origen:
        t.caja.tipo === 'RUTA' && !t.caja.rutaId
          ? 'SUPERVISOR'
          : t.caja.tipo === 'RUTA'
            ? 'COBRADOR'
            : 'EMPRESA',
      categoria: t.tipoReferencia || 'GENERAL',
      rutaId: t.caja.rutaId,
      cajaSaldo: Number(t.caja.saldoActual),
    };
  }

  async asegurarCajaRuta(rutaId: string) {
    const ruta = await this.prisma.ruta.findFirst({
      where: { id: rutaId, eliminadoEn: null },
      select: { id: true, nombre: true, codigo: true, cobradorId: true },
    });

    if (!ruta) {
      throw new NotFoundException('Ruta no encontrada');
    }

    if (!ruta.cobradorId) {
      throw new BadRequestException('La ruta no tiene cobrador asignado');
    }

    const incluir = {
      responsable: { select: { id: true, nombres: true, apellidos: true } },
      ruta: { select: { id: true, nombre: true, codigo: true } },
    };

    // Sin filtrar por `activa`: si la caja de la ruta existe pero está
    // desactivada hay que reactivar esa misma, no crear otra. El código de
    // caja es único y determinista (CAJA-<codigoRuta>), así que crear una
    // segunda fallaría y la ruta se quedaría sin caja para siempre.
    const buscarYReactivar = async () => {
      const caja = await this.prisma.caja.findFirst({
        where: { rutaId: ruta.id, tipo: 'RUTA' },
        orderBy: [{ activa: 'desc' }, { creadoEn: 'asc' }],
        include: incluir,
      });

      if (!caja) return null;
      if (caja.activa) return caja;

      return this.prisma.caja.update({
        where: { id: caja.id },
        data: { activa: true, responsableId: ruta.cobradorId },
        include: incluir,
      });
    };

    const existente = await buscarYReactivar();
    if (existente) return existente;

    try {
      return await this.prisma.caja.create({
        data: {
          codigo: this.buildCodigoCajaRuta(ruta.codigo),
          nombre: `Caja ${ruta.nombre}`,
          tipo: 'RUTA',
          rutaId: ruta.id,
          responsableId: ruta.cobradorId,
          saldoActual: 0,
          activa: true,
        },
        include: incluir,
      });
    } catch (error) {
      // Otra petición la creó entre la búsqueda y el create.
      if (codigoDeError(error) !== 'P2002') throw error;

      const ganadora = await buscarYReactivar();
      if (!ganadora) throw error;

      return ganadora;
    }
  }

  async asegurarCajaSupervisor(supervisorId: string) {
    const supervisor = await this.prisma.usuario.findUnique({
      where: { id: supervisorId },
      select: { id: true, nombres: true, apellidos: true, rol: true },
    });

    if (!supervisor?.id) {
      throw new NotFoundException('Supervisor no encontrado');
    }

    if (supervisor.rol !== 'SUPERVISOR') {
      throw new BadRequestException('El usuario no es un supervisor');
    }

    const incluir = {
      responsable: { select: { id: true, nombres: true, apellidos: true } },
    } as const;

    // Cualquier caja del supervisor, activa o no: si existe una apagada hay
    // que reactivarla, porque su codigo (`CAJA-SUP-…`) es unico y crear otra
    // chocaria con P2002.
    const existente = await this.prisma.caja.findFirst({
      where: {
        tipo: 'RUTA',
        responsableId: supervisorId,
        rutaId: null,
      },
      include: incluir,
    });

    if (existente?.id) {
      if (existente.activa) return existente;
      return this.prisma.caja.update({
        where: { id: existente.id },
        data: { activa: true },
        include: incluir,
      });
    }

    const nombreSupervisor =
      `${supervisor.nombres} ${supervisor.apellidos}`.trim();
    const codigoCaja = `CAJA-SUP-${supervisorId.slice(0, 8).toUpperCase()}`;
    const nombreCaja = `Caja Supervisor - ${nombreSupervisor}`;

    try {
      const creada = await this.prisma.caja.create({
        data: {
          codigo: codigoCaja,
          nombre: nombreCaja,
          tipo: 'RUTA',
          rutaId: null,
          responsableId: supervisorId,
          saldoActual: 0,
          activa: true,
        },
        include: incluir,
      });

      this.logger.log(
        `Caja de supervisor creada: ${nombreCaja} (${codigoCaja}) para ${nombreSupervisor}`,
      );

      return creada;
    } catch (error) {
      // Otra petición la creó entre la búsqueda y el create.
      if (codigoDeError(error) !== 'P2002') throw error;
      const ganadora = await this.prisma.caja.findFirst({
        where: {
          tipo: 'RUTA',
          responsableId: supervisorId,
          rutaId: null,
        },
        include: incluir,
      });
      if (!ganadora) throw error;
      if (ganadora.activa) return ganadora;
      return this.prisma.caja.update({
        where: { id: ganadora.id },
        data: { activa: true },
        include: incluir,
      });
    }
  }

  private async asegurarCajasSupervisoresActivos() {
    const supervisores = await this.prisma.usuario.findMany({
      where: {
        rol: 'SUPERVISOR',
        estado: 'ACTIVO',
        eliminadoEn: null,
      },
      select: {
        id: true,
      },
    });

    for (const supervisor of supervisores) {
      await this.asegurarCajaSupervisor(supervisor.id);
    }
  }

  private async resolveActiveRouteCashContext(
    rutaId: string,
    actor?: { id?: string; rol?: string } | null,
  ) {
    const rol = String(actor?.rol || '').toUpperCase();

    // El alcance se aplica EN LA CONSULTA, no despues: asi la ruta ajena ni
    // siquiera aparece.
    //
    // El supervisor ya lo tenia; el cobrador no, y se midio ejecutando el
    // codigo con un doble que respeta el `where`: con rol COBRADOR salia
    // `{ id, eliminadoEn }` a secas, la ruta de otro se encontraba y la
    // solicitud se creaba. Como `registrarGasto` usa este mismo ayudante, lo
    // mismo valia para cargar un gasto a la caja de otro cobrador: esa caja
    // queda corta y el descuadre aparece en el cierre de quien no hizo nada.
    //
    // El COORDINADOR y los roles de oficina siguen sin filtro a proposito:
    // atienden cualquier ruta, y es una regla del negocio -el cliente que paga
    // en la sede, el coordinador que pide la base del dia-.
    const ruta = await this.prisma.ruta.findFirst({
      where: {
        id: rutaId,
        eliminadoEn: null,
        ...(rol === 'SUPERVISOR' && actor?.id
          ? { supervisorId: actor.id }
          : {}),
        ...(rol === 'COBRADOR' && actor?.id ? { cobradorId: actor.id } : {}),
      },
      select: {
        id: true,
        cobradorId: true,
        supervisorId: true,
      },
    });

    if (!ruta?.id) {
      throw new NotFoundException('Ruta no encontrada');
    }

    if (rol === 'SUPERVISOR' && actor?.id && ruta.supervisorId !== actor.id) {
      throw new ForbiddenException(
        'No tienes permiso para realizar operaciones en esta ruta supervisada.',
      );
    }

    if (rol === 'COBRADOR' && actor?.id && ruta.cobradorId !== actor.id) {
      throw new ForbiddenException(
        'No tienes permiso para realizar operaciones en esta ruta.',
      );
    }

    if (!ruta.cobradorId) {
      throw new BadRequestException('La ruta no tiene cobrador asignado');
    }

    // Si es supervisor, usar su caja propia
    if (rol === 'SUPERVISOR' && actor?.id) {
      const cajaSupervisor = await this.asegurarCajaSupervisor(actor.id);

      return {
        rutaId: ruta.id,
        cobradorId: actor.id,
        cajaRuta: cajaSupervisor,
      };
    }

    const cajaRuta = await this.prisma.caja.findFirst({
      where: {
        rutaId: ruta.id,
        tipo: 'RUTA',
        activa: true,
      },
    });

    if (!cajaRuta) {
      throw new NotFoundException('Caja de ruta no encontrada');
    }

    return {
      rutaId: ruta.id,
      cobradorId: ruta.cobradorId,
      cajaRuta,
    };
  }

  /**
   * Crea las cajas por defecto si no existen.
   * - Caja Principal: recibe consolidaciones de rutas.
   * - Caja de Oficina: para movimientos internos de la oficina.
   * El responsable inicial es el primer ADMIN o SUPER_ADMINISTRADOR activo.
   * La asignacion del responsable puede cambiarse en cualquier momento.
   */
  private async ensureCajasDefault() {
    try {
      const adminUser = await this.prisma.usuario.findFirst({
        where: {
          rol: { in: ['SUPER_ADMINISTRADOR', 'ADMIN'] },
          estado: 'ACTIVO',
          eliminadoEn: null,
        },
        orderBy: { creadoEn: 'asc' },
        select: { id: true },
      });

      if (!adminUser) {
        this.logger.warn(
          'No hay un usuario administrador activo para asignar las cajas por defecto. Se reintentara cuando exista uno.',
        );
        return;
      }

      const cajasDefault = [
        {
          codigo: 'CAJA-PRINCIPAL',
          nombre: 'Caja Principal',
          tipo: 'PRINCIPAL' as const,
        },
        {
          codigo: 'CAJA-OFICINA',
          nombre: 'Caja de Oficina',
          tipo: 'PRINCIPAL' as const,
        },
        {
          codigo: 'CAJA-BANCO',
          nombre: 'Caja Banco',
          tipo: 'PRINCIPAL' as const,
        },
      ];

      for (const def of cajasDefault) {
        const existe = await this.prisma.caja.findUnique({
          where: { codigo: def.codigo },
        });
        if (!existe) {
          await this.prisma.caja.create({
            data: {
              codigo: def.codigo,
              nombre: def.nombre,
              tipo: def.tipo,
              responsableId: adminUser.id,
              saldoActual: 0,
              activa: true,
            },
          });
          this.logger.log(
            `Caja por defecto creada: ${def.nombre} (${def.codigo})`,
          );
        } else {
          // Si ya existe, la normalizamos para garantizar que aparezca en listados (getCajas filtra activa=true)
          // y que tenga propiedades coherentes.
          if (
            !existe.activa ||
            existe.nombre !== def.nombre ||
            existe.tipo !== def.tipo
          ) {
            await this.prisma.caja.update({
              where: { id: existe.id },
              data: {
                nombre: def.nombre,
                tipo: def.tipo,
                activa: true,
              },
            });
            this.logger.log(
              `Caja por defecto normalizada: ${def.nombre} (${def.codigo})`,
            );
          }
        }
      }
    } catch (err) {
      this.logger.error(
        `Error al verificar cajas por defecto: ${mensajeDeError(err)}`,
      );
    }
  }

  // =====================
  // CAJAS
  // =====================

  async getRutaCerradaHoy(
    rutaId: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    // Aseguramos cajas por defecto también de forma lazy.
    await this.ensureCajasDefault();
    await this.assertActorPuedeVerRuta(rutaId, actor);

    const cajaRuta = await this.prisma.caja.findFirst({
      where: { rutaId, tipo: 'RUTA', activa: true },
      select: { id: true },
    });

    if (!cajaRuta?.id) {
      throw new NotFoundException('Caja de ruta no encontrada');
    }

    const { startDate: inicioHoy, endDate: finHoy } = getBogotaStartEndOfDay(
      new Date(),
    );

    const cierre = await this.prisma.transaccion.findFirst({
      where: {
        cajaId: cajaRuta.id,
        tipoReferencia: 'CIERRE_RUTA',
        fechaTransaccion: { gte: inicioHoy, lte: finHoy },
      },
      select: { id: true, fechaTransaccion: true },
    });

    return {
      rutaId,
      cerradaHoy: !!cierre?.id,
      cierreId: cierre?.id || null,
      fechaCierre: cierre?.fechaTransaccion
        ? formatBogotaOffsetIso(cierre.fechaTransaccion)
        : null,
    };
  }

  // Un cobrador solo puede ver las cajas de sus rutas (la que responsabiliza
  // el, o la de una ruta suya). Los demas roles ven todas.
  private scopeCajasPorActor(actor?: { id?: string; rol?: RolUsuario } | null) {
    const rol = String(actor?.rol || '').toUpperCase();
    if (!actor?.id) return {};

    if (rol === 'COBRADOR') {
      return {
        OR: [{ responsableId: actor.id }, { ruta: { cobradorId: actor.id } }],
      };
    }

    // El supervisor ve su caja de supervisor y las cajas de sus rutas.
    if (rol === 'SUPERVISOR') {
      return {
        OR: [{ responsableId: actor.id }, { ruta: { supervisorId: actor.id } }],
      };
    }

    return {};
  }

  /**
   * Un COBRADOR solo puede consultar el recaudo/cierre de SUS rutas y un
   * SUPERVISOR solo de las que supervisa. Los endpoints que reciben `rutaId`
   * por URL no tenian esta comprobacion: cambiando el id se leia el saldo y
   * los movimientos de la ruta de otro. Coordinador y oficina ven todo.
   */
  private async assertActorPuedeVerRuta(
    rutaId: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const rol = String(actor?.rol || '').toUpperCase();
    if (rol !== 'COBRADOR' && rol !== 'SUPERVISOR') return;
    if (!actor?.id) {
      throw new ForbiddenException('No tienes permiso para consultar esta ruta.');
    }

    const ruta = await this.prisma.ruta.findFirst({
      where: {
        id: rutaId,
        eliminadoEn: null,
        ...(rol === 'COBRADOR'
          ? { cobradorId: actor.id }
          : { supervisorId: actor.id }),
      },
      select: { id: true },
    });

    if (!ruta?.id) {
      throw new ForbiddenException(
        'No tienes permiso para consultar información de esta ruta.',
      );
    }
  }

  async getCajas(actor?: { id?: string; rol?: RolUsuario } | null) {
    // Aseguramos cajas por defecto también de forma lazy.
    // onModuleInit puede no crearlas si al momento de arrancar no existía un ADMIN/SUPER_ADMIN activo.
    await this.ensureCajasDefault();
    await this.asegurarCajasSupervisoresActivos();
    const cajas = await this.prisma.caja.findMany({
      where: { activa: true, ...this.scopeCajasPorActor(actor) },
      include: {
        responsable: {
          select: { id: true, nombres: true, apellidos: true },
        },
        ruta: {
          select: { id: true, nombre: true, codigo: true },
        },
        _count: {
          select: { transacciones: true },
        },
      },
      orderBy: { creadoEn: 'desc' },
    });

    const { startDate: _fechaInicio, endDate: _fechaFin } =
      getBogotaStartEndOfDay(new Date());

    /*
     * Las rutas de cada supervisor, en UNA consulta.
     *
     * Antes se pedian dentro del `map`: una consulta por cada caja de
     * supervisor, cada vez que alguien abre Gestion Contable. Son pocas cajas,
     * pero el patron es el que ya costo 8,6 segundos en la pantalla del punto
     * de venta, y aqui no cuesta nada evitarlo.
     */
    const responsablesDeCajaDeSupervisor = cajas
      .filter((c) => c.tipo === 'RUTA' && !c.rutaId && c.responsableId)
      .map((c) => c.responsableId);

    const rutasPorSupervisor = new Map<
      string,
      { id: string; nombre: string; codigo: string }[]
    >();

    if (responsablesDeCajaDeSupervisor.length > 0) {
      const rutasDeSupervisores = await this.prisma.ruta.findMany({
        where: {
          supervisorId: { in: responsablesDeCajaDeSupervisor },
          eliminadoEn: null,
        },
        select: { id: true, nombre: true, codigo: true, supervisorId: true },
      });

      rutasDeSupervisores.forEach((r) => {
        if (!r.supervisorId) return;
        const lista = rutasPorSupervisor.get(r.supervisorId) || [];
        lista.push({ id: r.id, nombre: r.nombre, codigo: r.codigo });
        rutasPorSupervisor.set(r.supervisorId, lista);
      });
    }

    const cajasConSaldo = await Promise.all(
      cajas.map(async (caja) => {
        let saldoCalculado = Number(caja.saldoActual);

        // Para cajas RUTA, el saldo debe reflejar el libro contable real (saldoActual).
        // El cálculo "recaudo - gastos" del día ignora TRANSFERENCIA (ej. RECOLECCION),
        // lo que hacía que al recolectar no se viera descontado en Gestión Contable.
        if (caja.tipo === 'RUTA') {
          saldoCalculado = Number(caja.saldoActual);
        }

        // Si es caja de supervisor (rutaId null), obtener rutas supervisadas
        // La forma del `select` de abajo: tres campos, no el modelo entero.
        const rutasSupervisadas =
          caja.tipo === 'RUTA' && !caja.rutaId && caja.responsableId
            ? rutasPorSupervisor.get(caja.responsableId) || []
            : [];

        return {
          id: caja.id,
          codigo: caja.codigo,
          nombre: caja.nombre,
          tipo: caja.tipo,
          rutaId: caja.rutaId,
          rutaNombre: caja.ruta?.nombre || null,
          responsable: caja.responsable
            ? `${caja.responsable.nombres} ${caja.responsable.apellidos}`
            : 'Sin asignar',
          responsableId: caja.responsableId,
          saldo: saldoCalculado,
          saldoMinimo: Number(caja.saldoMinimo),
          saldoMaximo: Number(caja.saldoMaximo),
          estado: caja.activa ? 'ABIERTA' : 'CERRADA',
          transacciones: caja._count.transacciones,
          ultimaActualizacion: formatBogotaOffsetIso(caja.actualizadoEn),
          rutasSupervisadas,
        };
      }),
    );

    return cajasConSaldo;
  }

  async getCajaById(
    id: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    // Mantener consistencia con getCajas(): garantizar defaults antes de responder.
    await this.ensureCajasDefault();
    const caja = await this.prisma.caja.findFirst({
      where: { id, activa: true, ...this.scopeCajasPorActor(actor) },
      include: {
        responsable: {
          select: { id: true, nombres: true, apellidos: true },
        },
        ruta: true,
        transacciones: {
          take: 20,
          orderBy: { fechaTransaccion: 'desc' },
          include: {
            creadoPor: { select: { nombres: true, apellidos: true } },
          },
        },
      },
    });

    if (!caja) {
      throw new NotFoundException('Caja no encontrada');
    }

    return {
      id: caja.id,
      codigo: caja.codigo,
      nombre: caja.nombre,
      tipo: caja.tipo,
      rutaId: caja.rutaId,
      rutaNombre: caja.ruta?.nombre || null,
      responsable: caja.responsable
        ? `${caja.responsable.nombres} ${caja.responsable.apellidos}`
        : 'Sin asignar',
      responsableId: caja.responsableId,
      saldo: Number(caja.saldoActual) || 0,
      saldoMinimo: Number(caja.saldoMinimo) || 0,
      saldoMaximo: Number(caja.saldoMaximo) || 0,
      estado: caja.activa ? 'ABIERTA' : 'CERRADA',
      /*
       * Cuando se ABRIO la caja, que no es lo mismo que cuando se toco por
       * ultima vez.
       *
       * No se mandaba, asi que el detalle ponia bajo «Fecha Apertura» el
       * valor de `ultimaActualizacion`: una caja abierta en agosto y usada
       * esta mañana decia que se abrio esta mañana.
       */
      creadaEn: formatBogotaOffsetIso(caja.creadoEn),
      ultimaActualizacion: formatBogotaOffsetIso(caja.actualizadoEn),
      transacciones: caja.transacciones,
    };
  }

  // =====================
  // GASTOS (SOLICITUD)
  // =====================

  async registrarGasto(data: {
    descripcion: string;
    monto: number;
    rutaId: string;
    cobradorId: string;
    solicitadoPorId: string;
    tipoAprobacion: TipoAprobacion;
    categoriaId?: string;
    esPersonal?: boolean;
    comprobanteUrl?: string;
    fotoRecibo?: string;
    idempotencyKey?: string;
    fechaEfectiva?: string | Date;
  }) {
    const fechaEfectiva = resolverFechaEfectivaOperativa(data.fechaEfectiva);
    const idempotencyKey = data.idempotencyKey?.toString().trim() || undefined;

    if (idempotencyKey) {
      const gastoExistente = await this.prisma.gasto.findFirst({
        where: { idempotencyKey },
      });
      if (gastoExistente) {
        return {
          success: true,
          gastoId: gastoExistente.id,
          idempotentReplay: true,
          message: 'Gasto ya registrado previamente',
        };
      }

      const aprobacionExistente = await this.prisma.aprobacion.findFirst({
        where: { idempotencyKey },
        select: { id: true, estado: true },
      });
      if (aprobacionExistente) {
        return {
          success: true,
          approvalId: aprobacionExistente.id,
          idempotentReplay: true,
          message: 'Solicitud de gasto ya enviada previamente',
        };
      }
    }

    // Buscar el solicitante para obtener su rol
    const solicitante = await this.prisma.usuario.findUnique({
      where: { id: data.solicitadoPorId },
      select: { id: true, nombres: true, apellidos: true, rol: true },
    });

    const actor = solicitante
      ? { id: solicitante.id, rol: solicitante.rol }
      : undefined;

    const { rutaId, cobradorId, cajaRuta } =
      await this.resolveActiveRouteCashContext(data.rutaId, actor);

    const nombreSolicitante = solicitante
      ? `${solicitante.nombres} ${solicitante.apellidos}`.trim()
      : 'Cobrador';

    const comprobanteGasto = data.comprobanteUrl || data.fotoRecibo || '';

    const crearAprobacionGasto = async (requiereComprobante: boolean) => {
      const aprobacion = await this.prisma.$transaction(async (tx) => {
        const creada = await tx.aprobacion.create({
          data: {
            tipoAprobacion: data.tipoAprobacion,
            idempotencyKey,
            referenciaId: cajaRuta.id,
            tablaReferencia: 'Gasto',
            solicitadoPorId: data.solicitadoPorId,
            estado: EstadoAprobacion.PENDIENTE,
            datosSolicitud: {
              rutaId,
              cobradorId,
              cajaId: cajaRuta.id,
              tipoGasto: data.esPersonal ? 'OTRO' : 'OPERATIVO',
              monto: data.monto,
              descripcion: data.descripcion,
              categoriaId: data.categoriaId,
              fotoRecibo: comprobanteGasto || undefined,
              requiereComprobante,
              fechaEfectiva: fechaEfectiva?.toISOString() || null,
              idempotencyKey: idempotencyKey || null,
            },
            montoSolicitud: data.monto,
          },
        });
        await auditarSolicitudAprobacion(tx, creada);
        return creada;
      });

      await this.notificacionesService.notifyApprovers({
        titulo: requiereComprobante
          ? 'Gasto Requiere Comprobante'
          : 'Nuevo Gasto Personal Requiere Aprobación',
        mensaje: `${nombreSolicitante} ha solicitado ${Number(data.monto).toLocaleString('es-CO', { style: 'currency', currency: 'COP' })} como ${data.esPersonal ? 'gasto personal' : 'gasto operativo'}.`,
        tipo: 'GASTO',
        entidad: 'Aprobacion',
        entidadId: aprobacion.id,
        metadata: {
          tipoAprobacion: 'GASTO',
          rutaId,
          cajaId: cajaRuta.id,
          cobradorId,
          monto: data.monto,
          descripcion: data.descripcion,
          solicitadoPor: nombreSolicitante,
          categoriaId: data.categoriaId,
          requiereComprobante,
        },
      });

      try {
        await this.notificacionesService.create({
          usuarioId: data.solicitadoPorId,
          titulo: 'Solicitud enviada',
          mensaje: requiereComprobante
            ? 'Tu gasto fue enviado a revisión porque requiere comprobante antes de afectar la caja.'
            : 'Tu solicitud de gasto personal fue enviada con éxito (pendiente).',
          tipo: 'INFORMATIVO',
          entidad: 'Aprobacion',
          entidadId: aprobacion.id,
          metadata: {
            tipoAprobacion: data.tipoAprobacion,
            rutaId,
            cajaId: cajaRuta.id,
          },
        });
      } catch (error) {
        // No se corta la operacion principal por esto, pero se deja
        // registrado: en silencio nadie se entera de que fallo.
        this.logger.warn('No se pudo notificar la solicitud de gasto', error);
      }

      this.notificacionesGateway.broadcastDashboardsActualizados({
        origen: 'GASTO',
        rutaId,
      });

      await this.auditarContable(this.prisma, {
        usuarioId: data.solicitadoPorId,
        accion: 'GASTO_SOLICITADO',
        entidad: 'Aprobacion',
        entidadId: aprobacion.id,
        datosNuevos: {
          aprobacionId: aprobacion.id,
          descripcion: data.descripcion,
          monto: data.monto,
          rutaId,
          cobradorId,
          solicitadoPorId: data.solicitadoPorId,
          esPersonal: data.esPersonal ?? false,
          requiereComprobante,
          fechaEfectiva: fechaEfectiva ?? null,
        },
      });

      return {
        success: true,
        message: requiereComprobante
          ? 'Gasto enviado a revisión: se requiere comprobante antes de afectar la caja'
          : 'Gasto registrado y enviado para aprobación del coordinador',
        approvalId: aprobacion.id,
      };
    };

    // Solo gastos personales sin comprobante no afectan caja hasta aprobación.
    // Gastos operativos de ruta siempre afectan caja inmediatamente como provisionales.
    if (data.esPersonal) {
      return crearAprobacionGasto(!comprobanteGasto);
    }

    // ======== 1. GASTO OPERATIVO (GASTO PROVISIONAL) ========
    // Afecta caja inmediatamente, pendiente de aprobación para reclasificación contable
    if (!data.esPersonal) {
      try {
        const { gastoId, approvalId } = await this.prisma.$transaction(
          async (tx) => {
            // 1. Crear Gasto como PROVISIONAL (PENDIENTE de aprobación)
            const newGasto = await tx.gasto.create({
              data: {
                numeroGasto: `G${Date.now()}-${randomUUID().slice(0, 8)}`,
                idempotencyKey,
                rutaId,
                cobradorId,
                cajaId: cajaRuta.id,
                tipoGasto: 'OPERATIVO',
                monto: data.monto,
                descripcion: data.descripcion,
                fotoRecibo: comprobanteGasto,
                categoriaId: data.categoriaId || undefined,
                estadoAprobacion: EstadoAprobacion.PENDIENTE,
                esProvisional: true,
                aplicadoEnCaja: true,
                fechaGasto: fechaEfectiva,
              },
            });

            // 2. Crear Aprobación pendiente
            const aprobacion = await tx.aprobacion.create({
              data: {
                tipoAprobacion: data.tipoAprobacion ?? TipoAprobacion.GASTO,
                idempotencyKey,
                referenciaId: newGasto.id,
                tablaReferencia: 'Gasto',
                solicitadoPorId: data.solicitadoPorId,
                estado: EstadoAprobacion.PENDIENTE,
                datosSolicitud: {
                  rutaId,
                  cobradorId,
                  cajaId: cajaRuta.id,
                  tipoGasto: 'OPERATIVO',
                  monto: data.monto,
                  descripcion: data.descripcion,
                  categoriaId: data.categoriaId,
                  fotoRecibo: comprobanteGasto,
                  esProvisional: true,
                  fechaEfectiva: fechaEfectiva?.toISOString() || null,
                  idempotencyKey: idempotencyKey || null,
                },
                montoSolicitud: data.monto,
              },
            });
            await auditarSolicitudAprobacion(tx, aprobacion);

            // 3. Registrar egreso en caja (el dinero ya salió de la caja del cobrador)
            await tx.transaccion.create({
              data: {
                numeroTransaccion: this.generarNumeroTransaccion('GTRX'),
                idempotencyKey: idempotencyKey
                  ? `${idempotencyKey}:trx`
                  : undefined,
                cajaId: cajaRuta.id,
                tipo: TipoTransaccion.EGRESO,
                monto: data.monto,
                descripcion: `Gasto provisional: ${data.descripcion}`,
                creadoPorId: data.solicitadoPorId,
                tipoReferencia: 'GASTO_PROVISIONAL',
                referenciaId: `PROVISIONAL:${newGasto.id}`,
                fechaTransaccion: fechaEfectiva,
              },
            });

            // 3.5. Validar cuentas contables requeridas antes del asiento
            const cuentasRequeridas = ['1.6.1', '1.2.1'];

            const cuentasExistentes = await tx.account.findMany({
              where: {
                code: { in: cuentasRequeridas },
                isActive: true,
              },
              select: { code: true },
            });

            const existentes = new Set(cuentasExistentes.map((c) => c.code));
            const faltantes = cuentasRequeridas.filter(
              (code) => !existentes.has(code),
            );

            if (faltantes.length > 0) {
              throw new BadRequestException(
                `Faltan cuentas contables requeridas para registrar gasto provisional: ${faltantes.join(', ')}`,
              );
            }

            // 4. Registrar asiento contable en cuenta puente (Gastos por legalizar)
            await this.ledgerService.registrarAsiento(
              {
                referenceType: 'GASTO',
                referenceId: `PROVISIONAL:${newGasto.id}`,
                description: `Gasto provisional: ${data.descripcion}`,
                createdBy: data.solicitadoPorId,
                lines: [
                  {
                    accountCode: '1.6.1', // Gastos por legalizar (cuenta puente)
                    debitAmount: Number(data.monto),
                  },
                  {
                    accountCode: '1.2.1', // Caja Ruta
                    creditAmount: Number(data.monto),
                    cajaId: cajaRuta.id,
                    cajaDelta: -Number(data.monto),
                  },
                ],
              },
              tx,
            );

            await this.auditarContable(tx, {
              usuarioId: data.solicitadoPorId,
              accion: 'GASTO_REGISTRADO',
              entidad: 'Gasto',
              entidadId: newGasto.id,
              datosNuevos: {
                gastoId: newGasto.id,
                numeroGasto: newGasto.numeroGasto,
                aprobacionId: aprobacion.id,
                descripcion: data.descripcion,
                monto: data.monto,
                rutaId,
                cobradorId,
                cajaId: cajaRuta.id,
                solicitadoPorId: data.solicitadoPorId,
                tipoGasto: 'OPERATIVO',
                esProvisional: true,
                fechaEfectiva: fechaEfectiva ?? null,
              },
            });

            return { gastoId: newGasto.id, approvalId: aprobacion.id };
          },
        );

        // Notificar aprobadores (no bloqueante)
        try {
          await this.notificacionesService.notifyApprovers({
            titulo: 'Nuevo Gasto Provisional Requiere Aprobación',
            mensaje: `${nombreSolicitante} ha registrado un gasto provisional por ${Number(data.monto).toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}. La caja ya fue afectada.`,
            tipo: 'GASTO',
            entidad: 'Aprobacion',
            entidadId: approvalId,
            metadata: {
              tipoAprobacion: 'GASTO',
              rutaId,
              cajaId: cajaRuta.id,
              cobradorId,
              monto: data.monto,
              descripcion: data.descripcion,
              solicitadoPor: nombreSolicitante,
              categoriaId: data.categoriaId,
              esProvisional: true,
            },
          });
        } catch (notificationError) {
          this.logger.warn(
            `[GASTO_PROVISIONAL] Gasto registrado, pero falló notifyApprovers: ${
              notificationError instanceof Error
                ? notificationError.message
                : JSON.stringify(notificationError)
            }`,
          );
        }

        try {
          this.notificacionesGateway.broadcastDashboardsActualizados({
            origen: 'GASTO',
            rutaId,
          });
        } catch (gatewayError) {
          this.logger.warn(
            `[GASTO_PROVISIONAL] Gasto registrado, pero falló broadcastDashboardsActualizados: ${
              gatewayError instanceof Error
                ? gatewayError.message
                : JSON.stringify(gatewayError)
            }`,
          );
        }

        // Notificar al solicitante (no bloqueante)
        try {
          await this.notificacionesService.create({
            usuarioId: data.solicitadoPorId,
            titulo: 'Gasto provisional registrado',
            mensaje:
              'Tu gasto fue registrado, descontado de caja y enviado a revisión.',
            tipo: 'INFORMATIVO',
            entidad: 'Aprobacion',
            entidadId: approvalId,
            metadata: {
              tipoAprobacion: 'GASTO',
              rutaId,
              cajaId: cajaRuta.id,
              gastoId,
              monto: data.monto,
              esProvisional: true,
            },
          });
        } catch (notificationError) {
          this.logger.warn(
            `[GASTO_PROVISIONAL] No se pudo notificar al solicitante: ${
              notificationError instanceof Error
                ? notificationError.message
                : JSON.stringify(notificationError)
            }`,
          );
        }

        return {
          success: true,
          message: 'Gasto provisional registrado y enviado para aprobación',
          gastoId,
          approvalId,
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : JSON.stringify(error);

        this.logger.error(
          '[GASTO_PROVISIONAL] Error registrando gasto',
          error instanceof Error ? error.stack : JSON.stringify(error),
        );

        throw new BadRequestException(`[GASTO_PROVISIONAL] ${message}`);
      }
    }
  }

  /**
   * Pedir la base de efectivo del dia.
   *
   * Lleva clave de idempotencia por la misma razon que el gasto: la cola
   * offline reintenta lo que no recibio respuesta, y si la peticion si llego al
   * servidor el reintento crea una SEGUNDA solicitud. Aprobar las dos no es un
   * duplicado cosmetico: cada aprobacion saca el monto de CAJA-OFICINA y lo
   * ingresa a la caja de ruta con su asiento de partida doble, asi que la base
   * se entrega dos veces y el descuadre aparece al cierre.
   *
   * La clave se estampa al ENCOLAR (`lib/offline/syncService.ts`), no en cada
   * reintento: por eso el segundo intento es el mismo que el primero.
   */
  async solicitarBase(data: {
    descripcion: string;
    monto: number;
    rutaId: string;
    cobradorId: string;
    solicitadoPorId: string;
    idempotencyKey?: string;
  }) {
    const idempotencyKey = data.idempotencyKey?.toString().trim() || undefined;

    if (idempotencyKey) {
      const aprobacionExistente = await this.prisma.aprobacion.findFirst({
        where: { idempotencyKey },
        select: { id: true },
      });
      if (aprobacionExistente) {
        return {
          success: true,
          approvalId: aprobacionExistente.id,
          idempotentReplay: true,
          message: 'Solicitud de base ya enviada previamente',
        };
      }
    }

    // Buscar el solicitante para obtener su rol y nombre
    const solicitante = await this.prisma.usuario.findUnique({
      where: { id: data.solicitadoPorId },
      select: {
        id: true,
        nombres: true,
        apellidos: true,
        rol: true,
      },
    });

    const actor = solicitante
      ? { id: solicitante.id, rol: solicitante.rol }
      : undefined;

    const {
      rutaId,
      cobradorId: responsableCajaId,
      cajaRuta,
    } = await this.resolveActiveRouteCashContext(data.rutaId, actor);

    const nombreSolicitante = solicitante
      ? `${solicitante.nombres || ''} ${solicitante.apellidos || ''}`.trim()
      : 'Usuario';

    const rolSolicitante = String(solicitante?.rol || '').toUpperCase();

    const aprobacion = await this.prisma.$transaction(async (tx) => {
      const creada = await tx.aprobacion.create({
        data: {
          tipoAprobacion: TipoAprobacion.SOLICITUD_BASE_EFECTIVO,
          idempotencyKey,
          referenciaId: cajaRuta.id,
          tablaReferencia: 'Caja',
          solicitadoPorId: data.solicitadoPorId,
          estado: EstadoAprobacion.PENDIENTE,
          datosSolicitud: {
            rutaId,
            cajaId: cajaRuta.id,

            // Responsable real de la caja que recibirá la base
            cobradorId: responsableCajaId,
            responsableCajaId,

            // Solicitante real visible en revisiones/notificaciones
            solicitadoPorId: data.solicitadoPorId,
            solicitadoPor: nombreSolicitante,
            solicitadoPorNombre: nombreSolicitante,
            solicitadoPorRol: rolSolicitante,

            monto: data.monto,
            descripcion: data.descripcion,
          },
          montoSolicitud: data.monto,
        },
      });
      await auditarSolicitudAprobacion(tx, creada);
      return creada;
    });

    await this.notificacionesService.notifyApprovers({
      titulo: 'Nueva Solicitud de Base de Efectivo',
      mensaje: `${nombreSolicitante} (${rolSolicitante}) ha solicitado una base de efectivo por ${Number(
        data.monto,
      ).toLocaleString('es-CO', {
        style: 'currency',
        currency: 'COP',
      })}.`,
      tipo: 'SOLICITUD_DINERO',
      entidad: 'Aprobacion',
      entidadId: aprobacion.id,
      metadata: {
        tipoAprobacion: 'SOLICITUD_BASE_EFECTIVO',
        rutaId,
        cajaId: cajaRuta.id,

        // Caja afectada
        cobradorId: responsableCajaId,
        responsableCajaId,

        // Solicitante visible
        solicitadoPorId: data.solicitadoPorId,
        solicitadoPor: nombreSolicitante,
        solicitadoPorNombre: nombreSolicitante,
        solicitadoPorRol: rolSolicitante,

        monto: data.monto,
        descripcion: data.descripcion,
      },
    });

    try {
      await this.notificacionesService.create({
        usuarioId: data.solicitadoPorId,
        titulo: 'Solicitud enviada',
        mensaje:
          'Tu solicitud fue enviada con éxito y quedó pendiente de aprobación.',
        tipo: 'INFORMATIVO',
        entidad: 'Aprobacion',
        entidadId: aprobacion.id,
        metadata: {
          tipoAprobacion: 'SOLICITUD_BASE_EFECTIVO',
          rutaId,
          cajaId: cajaRuta.id,
          solicitadoPorId: data.solicitadoPorId,
          solicitadoPor: nombreSolicitante,
          solicitadoPorRol: rolSolicitante,
        },
      });
    } catch (error) {
      // No se corta la operacion principal por esto, pero se deja
      // registrado: en silencio nadie se entera de que fallo.
      this.logger.warn('No se pudo notificar la solicitud', error);
    }

    this.notificacionesGateway.broadcastDashboardsActualizados({
      origen: 'BASE',
      rutaId,
    });

    await this.auditarContable(this.prisma, {
      usuarioId: data.solicitadoPorId,
      accion: 'SOLICITUD_BASE_REGISTRADA',
      entidad: 'Aprobacion',
      entidadId: aprobacion.id,
      datosNuevos: {
        aprobacionId: aprobacion.id,
        descripcion: data.descripcion,
        monto: data.monto,
        rutaId,
        cajaId: cajaRuta.id,
        responsableCajaId,
        solicitadoPorId: data.solicitadoPorId,
      },
    });

    return {
      success: true,
      message: 'Solicitud de base registrada y enviada para aprobación',
      approvalId: aprobacion.id,
    };
  }

  async createCaja(
    data: {
      nombre: string;
      tipo: TipoCaja;
      rutaId?: string;
      responsableId: string;
      saldoInicial?: number;
    },
    userId: string,
  ) {
    try {
      // Permitir cajas RUTA solo para supervisor sin rutaId asignada
      if (data.tipo === 'RUTA') {
        if (data.rutaId) {
          throw new ForbiddenException(
            'Las cajas de ruta se crean automáticamente al crear la ruta. Si falta, use la opción de reparar/asegurar la caja de la ruta.',
          );
        }

        // Validar que el responsable sea supervisor para cajas RUTA sin rutaId
        const responsable = await this.prisma.usuario.findUnique({
          where: { id: data.responsableId },
          select: { rol: true },
        });

        if (!responsable || responsable.rol !== 'SUPERVISOR') {
          throw new ForbiddenException(
            'Las cajas de tipo RUTA sin ruta asignada solo pueden ser creadas para supervisores.',
          );
        }
      }

      // 1. Validar Usuario actual y Permisos
      const currentUser = await this.prisma.usuario.findUnique({
        where: { id: userId },
        select: { id: true, rol: true },
      });

      if (!currentUser) {
        throw new UnauthorizedException(
          'Usuario no válido para realizar esta acción',
        );
      }

      const rolesPermitidosCrearCaja = [
        'ADMIN',
        'SUPER_ADMINISTRADOR',
        'CONTADOR',
        'COORDINADOR',
      ];

      if (
        (data.tipo === 'PRINCIPAL' || data.tipo === 'RUTA') &&
        !rolesPermitidosCrearCaja.includes(currentUser.rol)
      ) {
        throw new ForbiddenException('No tienes permisos para crear cajas.');
      }

      // 2. Validar que el responsable exista
      const responsable = await this.prisma.usuario.findUnique({
        where: { id: data.responsableId },
      });

      if (!responsable) {
        throw new BadRequestException(
          'El responsable asignado no es un usuario válido',
        );
      }

      // Se usa 'undefined' para asegurar que rutaId vacío sea ignorado
      const rutaIdSanitizado = data.rutaId ? data.rutaId : undefined;

      // Generar código único basándose en el último creado
      const lastCaja = await this.prisma.caja.findFirst({
        orderBy: { creadoEn: 'desc' },
      });

      let nextNum = 1;
      if (lastCaja && lastCaja.codigo.startsWith('CAJA-')) {
        const lastNum = parseInt(lastCaja.codigo.split('-')[1]);
        if (!isNaN(lastNum)) {
          nextNum = lastNum + 1;
        }
      }

      const codigo = `CAJA-${nextNum.toString().padStart(4, '0')}`;

      return await this.prisma.$transaction(async (tx) => {
        // 1. Crear la Caja
        const nuevaCaja = await tx.caja.create({
          data: {
            codigo,
            nombre: data.nombre,
            tipo: data.tipo,
            rutaId: rutaIdSanitizado,
            responsableId: data.responsableId,
            saldoActual: 0,
          },
          include: {
            responsable: { select: { nombres: true, apellidos: true } },
          },
        });

        // 2. Si hay saldo inicial > 0, registrar el movimiento de apertura
        if (data.saldoInicial && data.saldoInicial > 0) {
          const numeroTransaccion = this.generarNumeroTransaccion();

          await tx.transaccion.create({
            data: {
              numeroTransaccion,
              cajaId: nuevaCaja.id,
              tipo: TipoTransaccion.INGRESO,
              monto: data.saldoInicial,
              descripcion: 'Saldo Inicial de Apertura de Caja',
              creadoPorId: userId, // El usuario que crea la caja es quien registra el saldo inicial
              tipoReferencia: 'APERTURA_CAJA',
              referenciaId: nuevaCaja.codigo,
            },
          });

          await this.ledgerService.registrarAsiento(
            {
              referenceType: 'APERTURA',
              referenceId: nuevaCaja.id,
              description: `Saldo inicial de apertura de caja ${nuevaCaja.nombre}`,
              isOpening: true,
              createdBy: userId,
              lines: [
                {
                  accountCode:
                    nuevaCaja.tipo === 'RUTA'
                      ? '1.2.1'
                      : nuevaCaja.codigo === 'CAJA-BANCO'
                        ? '1.1.2'
                        : '1.1.1',
                  debitAmount: data.saldoInicial,
                  cajaId: nuevaCaja.id,
                  cajaDelta: +data.saldoInicial,
                },
                {
                  accountCode: '2.1',
                  creditAmount: data.saldoInicial,
                },
              ],
            },
            tx,
          );
        }

        await this.auditarContable(tx, {
          usuarioId: userId,
          accion: 'CAJA_CREADA',
          entidad: 'Caja',
          entidadId: nuevaCaja.id,
          datosNuevos: {
            codigo: nuevaCaja.codigo,
            nombre: nuevaCaja.nombre,
            tipo: nuevaCaja.tipo,
            rutaId: nuevaCaja.rutaId,
            responsableId: nuevaCaja.responsableId,
            saldoInicial: data.saldoInicial ?? 0,
          },
        });

        return nuevaCaja;
      });
    } catch (error) {
      this.logger.error(
        `Error creando caja: ${mensajeDeError(error)}`,
        pilaDeError(error),
      );
      if (
        error instanceof BadRequestException ||
        error instanceof ForbiddenException ||
        error instanceof UnauthorizedException
      ) {
        throw error;
      }
      // Si es un error de base de datos específico (ej: input syntax for uuid), devolvemos BadRequest
      if (
        codigoDeError(error) === 'P2023' ||
        (error instanceof Error && error.message.includes('uuid'))
      ) {
        throw new BadRequestException(
          'Formato de ID inválido (UUID requerido). Verifique responsableId o rutaId.',
        );
      }

      throw new BadRequestException(
        `No se pudo crear la caja: ${mensajeDeError(error)}`,
      );
    }
  }

  async updateCaja(
    id: string,
    data: {
      nombre?: string;
      responsableId?: string;
      activa?: boolean;
      saldoActual?: number;
    },
    actor?: { id?: string; rol?: RolUsuario },
  ) {
    const caja = await this.prisma.caja.findUnique({ where: { id } });
    if (!caja) throw new NotFoundException('Caja no encontrada');

    if (data.saldoActual !== undefined) {
      throw new BadRequestException(
        'El saldo de una caja no se puede editar directamente. Registre un asiento de AJUSTE para modificarlo.',
      );
    }

    const esCajaSistema = (
      AccountingService.CODIGOS_DEFAULT as readonly string[]
    ).includes(caja.codigo);

    // Las cajas por defecto NO pueden desactivarse ni renombrarse, solo cambiar responsable
    if (esCajaSistema) {
      if (data.activa === false) {
        throw new ForbiddenException(
          `La caja "${caja.nombre}" es una caja del sistema y no puede desactivarse.`,
        );
      }
      if (data.nombre && data.nombre !== caja.nombre) {
        throw new ForbiddenException(
          `El nombre de la caja "${caja.nombre}" no puede modificarse.`,
        );
      }
      // Solo se permite actualizar el responsable; los saldos se ajustan por ledger.
      return this.prisma.$transaction(async (tx) => {
        const actualizada = await tx.caja.update({
          where: { id },
          data: {
            responsableId: data.responsableId,
          },
        });
        if (actor?.id && data.responsableId !== caja.responsableId) {
          await this.auditarContable(tx, {
            usuarioId: actor.id,
            accion: 'CAJA_RESPONSABLE_CAMBIADO',
            entidad: 'Caja',
            entidadId: id,
            datosAnteriores: { responsableId: caja.responsableId },
            datosNuevos: { responsableId: data.responsableId },
          });
        }
        return actualizada;
      });
    }

    return this.prisma.$transaction(async (tx) => {
      const actualizada = await tx.caja.update({
        where: { id },
        data,
      });
      if (actor?.id) {
        const cambios: Record<string, { anterior: unknown; nuevo: unknown }> =
          {};
        for (const campo of ['nombre', 'responsableId', 'activa'] as const) {
          const nuevo = data[campo];
          if (nuevo !== undefined && caja[campo] !== nuevo) {
            cambios[campo] = { anterior: caja[campo], nuevo };
          }
        }
        if (Object.keys(cambios).length > 0) {
          await this.auditarContable(tx, {
            usuarioId: actor.id,
            accion: 'CAJA_ACTUALIZADA',
            entidad: 'Caja',
            entidadId: id,
            datosAnteriores: cambios,
            datosNuevos: {
              codigo: actualizada.codigo,
              nombre: actualizada.nombre,
              tipo: actualizada.tipo,
              activa: actualizada.activa,
            },
          });
        }
      }
      return actualizada;
    });
  }

  async deleteCaja(id: string, actor?: { id?: string; rol?: RolUsuario }) {
    const caja = await this.prisma.caja.findUnique({ where: { id } });
    if (!caja) throw new NotFoundException('Caja no encontrada');

    if (
      (AccountingService.CODIGOS_DEFAULT as readonly string[]).includes(
        caja.codigo,
      )
    ) {
      throw new ForbiddenException(
        `La caja "${caja.nombre}" es una caja del sistema y no puede eliminarse. Solo puede reasignarse su responsable.`,
      );
    }

    // Verificar que no tenga transacciones activas recientes (ultimas 24h)
    const txRecientes = await this.prisma.transaccion.count({
      where: {
        cajaId: id,
        fechaTransaccion: { gte: new Date(Date.now() - 86_400_000) },
      },
    });
    if (txRecientes > 0) {
      throw new BadRequestException(
        `La caja tiene ${txRecientes} transacciones en las ultimas 24 horas. Espere antes de eliminarla o desactivela primero.`,
      );
    }

    // Desactivar en lugar de borrar fisicamente para conservar historial
    return this.prisma.$transaction(async (tx) => {
      const desactivada = await tx.caja.update({
        where: { id },
        data: { activa: false },
      });
      if (actor?.id) {
        await this.auditarContable(tx, {
          usuarioId: actor.id,
          accion: 'CAJA_ELIMINADA',
          entidad: 'Caja',
          entidadId: id,
          datosAnteriores: {
            codigo: caja.codigo,
            nombre: caja.nombre,
            tipo: caja.tipo,
            activa: caja.activa,
          },
          datosNuevos: { activa: false },
        });
      }
      return desactivada;
    });
  }

  // =====================
  // TRANSACCIONES / MOVIMIENTOS
  // =====================

  async getMovimientosLedger(filtros: {
    fechaInicio?: string;
    fechaFin?: string;
    tipo?: string;
    cajaId?: string;
    accountCode?: string;
    accountPrefix?: string;
    vistaEgreso?: string;
    page?: number;
    limit?: number;
  }) {
    const {
      fechaInicio,
      fechaFin,
      tipo,
      cajaId,
      accountCode,
      accountPrefix,
      vistaEgreso,
      page = 1,
      limit = 50,
    } = filtros;
    const skip = (page - 1) * limit;
    const where: Prisma.JournalEntryWhereInput = {};
    // Son condiciones de Prisma sobre `lines`: el tipo lo da la propia libreria, y asi
    // un campo mal escrito se ve aqui en vez de producir un filtro que no filtra.
    const lineFilters: Prisma.JournalLineWhereInput[] = [];

    if (tipo && tipo !== 'TODOS') {
      // `tipo` entra como texto desde la query. Antes iba directo a Prisma, que lanza si
      // no es un miembro del enum: un valor inventado daba 500 en vez de una respuesta
      // limpia. Ahora se comprueba contra el enum y lo que no encaja se ignora, igual que
      // el filtro de nivel de riesgo en clients.service.
      const referencia = unoDeLosPermitidos(
        tipo,
        Object.values(ReferenceTypeContable),
      );
      if (referencia) where.referenceType = referencia;
    }
    if (fechaInicio || fechaFin) {
      const rango: { gte?: Date; lte?: Date } = {};
      if (fechaInicio) {
        const inicioKey = fechaInicio.includes('T')
          ? fechaInicio.split('T')[0]
          : fechaInicio;
        rango.gte = getBogotaStartEndOfDayFromKey(inicioKey).startDate;
      }
      if (fechaFin) {
        const finKey = fechaFin.includes('T')
          ? fechaFin.split('T')[0]
          : fechaFin;
        rango.lte = getBogotaStartEndOfDayFromKey(finKey).endDate;
      }
      // El libro se ordena por fecha contable efectiva; los asientos sin
      // ella (históricos y operaciones del momento) caen a createdAt.
      where.OR = [
        { fechaContable: rango },
        { AND: [{ fechaContable: null }, { createdAt: rango }] },
      ];
    }
    if (cajaId) {
      lineFilters.push({ cajaId });
    }
    if (vistaEgreso === 'SALIDAS_CAJA') {
      lineFilters.push({ cajaId: { not: null }, creditAmount: { gt: 0 } });
    } else if (vistaEgreso === 'GASTOS' || vistaEgreso === 'COSTOS') {
      // En resultados la cuenta de gasto o costo es normalmente la contrapartida de la caja.
      // No se exige que ambas pertenezcan a la misma línea.
      where.AND = [{ lines: { some: { account: { type: vistaEgreso } } } }];
    } else if (vistaEgreso) {
      throw new BadRequestException(
        'La vista de egresos debe ser gastos, costos o salidas de caja.',
      );
    }
    if (accountCode) {
      lineFilters.push({ accountCode });
    } else if (accountPrefix) {
      lineFilters.push({ accountCode: { startsWith: accountPrefix } });
    }
    if (lineFilters.length === 1) {
      where.lines = { some: lineFilters[0] };
    } else if (lineFilters.length > 1) {
      where.lines = { some: { AND: lineFilters } };
    }

    const [entries, total] = await Promise.all([
      this.prisma.journalEntry.findMany({
        where,
        include: {
          lines: {
            include: {
              account: { select: { code: true, name: true, type: true } },
              caja: {
                select: { id: true, nombre: true, codigo: true, tipo: true },
              },
            },
            orderBy: { accountCode: 'asc' },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.journalEntry.count({ where }),
    ]);

    const pagoIds = entries
      .filter(
        (entry) => String(entry.referenceType || '').toUpperCase() === 'PAGO',
      )
      .map((entry) => String(entry.referenceId || '').trim())
      .filter(Boolean);
    const pagosRegularizados = pagoIds.length
      ? await this.prisma.pago.findMany({
          where: {
            id: { in: pagoIds },
            origenGestion: 'CIERRE_PENDIENTE',
          },
          select: {
            id: true,
            origenGestion: true,
            fechaOperativaRuta: true,
          },
        })
      : [];
    const pagoRegularizadoPorId = new Map<
      string,
      {
        id: string;
        origenGestion: string | null;
        fechaOperativaRuta: string | null;
      }
    >(pagosRegularizados.map((p) => [p.id, p]));

    const data = entries.map((entry) => {
      const pagoRegularizado = pagoRegularizadoPorId.get(entry.referenceId);
      const totalDebito = entry.lines.reduce(
        (sum: number, line) => sum + Number(line.debitAmount || 0),
        0,
      );
      const totalCredito = entry.lines.reduce(
        (sum: number, line) => sum + Number(line.creditAmount || 0),
        0,
      );
      const lineasCaja = cajaId
        ? entry.lines.filter((line) => line.cajaId === cajaId)
        : entry.lines.filter((line) => line.cajaId);
      const debitoCaja = lineasCaja.reduce(
        (sum: number, line) => sum + Number(line.debitAmount || 0),
        0,
      );
      const creditoCaja = lineasCaja.reduce(
        (sum: number, line) => sum + Number(line.creditAmount || 0),
        0,
      );
      const impactoCaja = debitoCaja - creditoCaja;
      const resultadoIngresos = entry.lines.reduce(
        (sum: number, line) =>
          String(line.accountCode || '').startsWith('3.')
            ? sum +
              Number(line.creditAmount || 0) -
              Number(line.debitAmount || 0)
            : sum,
        0,
      );
      /*
       * ── Los componentes, por separado y además del neto ────────────────
       *
       * `impactoResultado` es un neto, y un neto esconde de qué está hecho:
       * una venta de artículo reconoce INGRESO (3.4) y COSTO (5.1) en el mismo
       * asiento, y al restarlos sólo queda el margen. La pantalla, que además
       * recibía una sola `accountCode` -la primera 3.x que encontrara-,
       * clasificaba el asiento entero como ingreso y el costo desaparecía: no
       * faltaba de la utilidad, pero no había dónde leerlo.
       *
       * Así que el movimiento lleva los tres componentes. `impactoResultado`
       * se queda igual, calculado a partir de ellos, para no mover el suelo a
       * lo que ya lo consume: `direction`, las tarjetas y los reportes.
       */
      const sumaPorPrefijo = (prefijo: string, debeMenosHaber: boolean) =>
        entry.lines.reduce((sum: number, line) => {
          if (!String(line.accountCode || '').startsWith(prefijo)) return sum;
          const debe = Number(line.debitAmount || 0);
          const haber = Number(line.creditAmount || 0);
          return sum + (debeMenosHaber ? debe - haber : haber - debe);
        }, 0);

      const costoDeVentas = sumaPorPrefijo('5.', true);
      const gastosOperativos = sumaPorPrefijo('4.', true);
      const resultadoEgresosCostos = gastosOperativos + costoDeVentas;
      const impactoResultado = resultadoIngresos - resultadoEgresosCostos;
      const cuentaPrincipal =
        (entry.referenceType === 'AJUSTE' && impactoCaja !== 0
          ? lineasCaja[0]
          : null) ||
        entry.lines.find((line) =>
          String(line.accountCode || '').startsWith('3.'),
        ) ||
        entry.lines.find((line) =>
          String(line.accountCode || '').startsWith('4.'),
        ) ||
        entry.lines.find((line) =>
          String(line.accountCode || '').startsWith('5.'),
        ) ||
        entry.lines.find((line) => line.cajaId) ||
        entry.lines[0];

      return {
        id: entry.id,
        fecha: formatBogotaOffsetIso(entry.fechaContable ?? entry.createdAt),
        tipo: entry.referenceType,
        referenciaId: entry.referenceId,
        descripcion: entry.description,
        creadoPorId: entry.createdBy,
        totalDebito,
        totalCredito,
        direction:
          impactoCaja > 0
            ? 'IN'
            : impactoCaja < 0
              ? 'OUT'
              : impactoResultado >= 0
                ? 'IN'
                : 'OUT',
        impactoCaja,
        impactoResultado,
        /*
         * El desglose del neto de arriba. Un asiento de venta de artículo
         * trae `ingresos` y `costoDeVentas` a la vez, y así la pantalla puede
         * enseñar los dos en vez de quedarse con la clasificación de la
         * cuenta principal.
         */
        resultado: {
          ingresos: resultadoIngresos,
          costoDeVentas,
          gastosOperativos,
        },
        accountCode: cuentaPrincipal?.accountCode || null,
        accountName:
          cuentaPrincipal?.account?.name ||
          cuentaPrincipal?.accountCode ||
          null,
        origenGestion: pagoRegularizado?.origenGestion || null,
        fechaOperativaRuta: pagoRegularizado?.fechaOperativaRuta || null,
        caja: lineasCaja[0]?.caja?.nombre || null,
        cajaId: lineasCaja[0]?.cajaId || null,
        cuadrado: Math.abs(totalDebito - totalCredito) < 0.01,
        lineas: entry.lines.map((line) => ({
          id: line.id,
          accountCode: line.accountCode,
          accountName: line.account?.name || line.accountCode,
          accountType: line.account?.type,
          debitAmount: Number(line.debitAmount || 0),
          creditAmount: Number(line.creditAmount || 0),
          cajaId: line.cajaId,
          caja: line.caja?.nombre || null,
          direction: line.cajaId
            ? Number(line.debitAmount || 0) >= Number(line.creditAmount || 0)
              ? 'IN'
              : 'OUT'
            : null,
        })),
      };
    });

    const pagination = {
      total,
      pagina: page,
      limite: limit,
      totalPaginas: Math.ceil(total / limit),
    };

    return {
      data,
      paginacion: pagination,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async getTransacciones(filtros: {
    cajaId?: string;
    tipo?: TipoTransaccion;
    fechaInicio?: string;
    fechaFin?: string;
    page?: number;
    limit?: number;
  }) {
    try {
      const {
        cajaId,
        tipo,
        fechaInicio,
        fechaFin,
        page = 1,
        limit = 50,
      } = filtros;
      const skip = (page - 1) * limit;

      const where: Prisma.TransaccionWhereInput = {};

      // Se eliminó el filtro que excluía consolidaciones para mostrarlas en movimientos recientes

      if (cajaId) {
        where.cajaId = cajaId;
        if (tipo) where.tipo = tipo;
      } else if (
        tipo === TipoTransaccion.INGRESO ||
        tipo === TipoTransaccion.EGRESO
      ) {
        // Filtro global por tipo explícito (historial de ingresos/egresos del módulo contable)
        where.tipo = tipo;
        // Para ingresos globales, excluir transacciones internas que no son recaudo real
        if (tipo === TipoTransaccion.INGRESO) {
          where.NOT = {
            tipoReferencia: {
              in: [
                'SOLICITUD_BASE',
                'SOLICITUD_BASE_EFECTIVO',
                'APERTURA_CAJA',
              ],
            },
          };
        }
      } else {
        // Movimientos recientes (global): mostrar solo movimientos entre cajas.
        // Además, ocultar la "doble partida" de transferencias mostrando solo el lado TRX-IN.
        where.tipo = TipoTransaccion.TRANSFERENCIA;
        where.numeroTransaccion = { startsWith: 'TRX-IN' };
      }
      if (fechaInicio || fechaFin) {
        const { startDate, endDate } = calculateDateRange(
          'custom',
          fechaInicio
            ? fechaInicio.includes('T')
              ? fechaInicio.split('T')[0]
              : fechaInicio
            : undefined,
          fechaFin
            ? fechaFin.includes('T')
              ? fechaFin.split('T')[0]
              : fechaFin
            : undefined,
        );
        where.fechaTransaccion = {
          gte: startDate,
          lte: endDate,
        };
      }

      // Si el tipo es 'INGRESO', queremos incluir tanto INGRESOS reales como TRANSFERENCIAS TRX-IN
      // que representan recolecciones de ruta (para que el listado coincida con el dashboard)
      if (where.tipo === TipoTransaccion.INGRESO && !cajaId) {
        delete where.tipo;
        where.OR = [
          { tipo: TipoTransaccion.INGRESO },
          {
            tipo: TipoTransaccion.TRANSFERENCIA,
            numeroTransaccion: { startsWith: 'TRX-IN' },
          },
        ];
        // Seguir excluyendo bases si es ingreso global
        where.NOT = {
          tipoReferencia: {
            in: ['SOLICITUD_BASE', 'SOLICITUD_BASE_EFECTIVO', 'APERTURA_CAJA'],
          },
        };
      }

      const [transacciones, total] = await Promise.all([
        this.prisma.transaccion.findMany({
          where,
          skip,
          take: limit,
          ...transaccionDelListado,
          orderBy: { fechaTransaccion: 'desc' },
        }),
        this.prisma.transaccion.count({ where }),
      ]);

      return {
        data: transacciones.map((t) => this.mapTransaccionRow(t)),
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      };
    } catch (error) {
      this.logger.error(
        `Error fetching transacciones: ${mensajeDeError(error)}`,
        pilaDeError(error),
      );
      throw error;
    }
  }

  async getTransaccionById(id: string) {
    try {
      const t = await this.prisma.transaccion.findUnique({
        where: { id },
        ...transaccionDelListado,
      });

      if (!t) throw new NotFoundException('Transacción no encontrada');

      return this.mapTransaccionRow(t);
    } catch (error) {
      this.logger.error(
        `Error fetching transaccion by id: ${mensajeDeError(error)}`,
        pilaDeError(error),
      );
      throw error;
    }
  }

  /**
   * Obtener saldo disponible de una ruta (recaudo del día - gastos)
   */
  async getSaldoDisponibleRuta(
    rutaId: string,
    fecha?: string,
    fechaInicio?: string,
    fechaFin?: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    await this.assertActorPuedeVerRuta(rutaId, actor);

    let rangeStart: Date;
    let rangeEnd: Date;

    if (fechaInicio && fechaFin) {
      // Interpretar YYYY-MM-DD como día Colombia
      const startKey = /^\d{4}-\d{2}-\d{2}$/.test(fechaInicio)
        ? fechaInicio
        : getBogotaDayKey(new Date(fechaInicio));
      const endKey = /^\d{4}-\d{2}-\d{2}$/.test(fechaFin)
        ? fechaFin
        : getBogotaDayKey(new Date(fechaFin));
      rangeStart = getBogotaStartEndOfDayFromKey(startKey).startDate;
      rangeEnd = getBogotaStartEndOfDayFromKey(endKey).endDate;
    } else {
      const key = fecha
        ? /^\d{4}-\d{2}-\d{2}$/.test(fecha)
          ? fecha
          : getBogotaDayKey(new Date(fecha))
        : getBogotaDayKey(new Date());
      ({ startDate: rangeStart, endDate: rangeEnd } =
        getBogotaStartEndOfDayFromKey(key));
    }

    const caja = await this.prisma.caja.findFirst({
      where: {
        rutaId,
        tipo: 'RUTA',
        activa: true,
      },
      select: {
        id: true,
        saldoActual: true,
      },
    });

    if (!caja) {
      // Retornar ceros si no hay caja, para evitar errores en el dashboard
      return {
        rutaId,
        recaudoDelDia: 0,
        cobranzaDelDia: 0,
        gastosDelDia: 0,
        baseEfectivo: 0,
        desembolsos: 0,
        saldoDisponible: 0,
        fechaInicio: formatBogotaOffsetIso(rangeStart),
        fechaFin: formatBogotaOffsetIso(rangeEnd),
      };
    }

    // 1. Obtener todas las transacciones del período para esta caja
    const transacciones = await this.prisma.transaccion.findMany({
      where: {
        cajaId: caja.id,
        fechaTransaccion: {
          gte: rangeStart,
          lte: rangeEnd,
        },
      },
      select: {
        monto: true,
        tipo: true,
        tipoReferencia: true,
        referenciaId: true,
        descripcion: true,
      },
    });

    // 2. Clasificar y sumar transacciones
    let gastosOperativos = 0;
    let desembolsos = 0;
    let otrosIngresos = 0;
    let otrosEgresos = 0;
    const recaudosPorReferencia: Record<string, number> = {};

    transacciones.forEach((t) => {
      const monto = Number(t.monto);
      const descripcion = String(t.descripcion || '').toLowerCase();
      if (t.tipo === 'INGRESO') {
        if (t.tipoReferencia === 'PAGO') {
          if (t.referenciaId) {
            recaudosPorReferencia[t.referenciaId] =
              (recaudosPorReferencia[t.referenciaId] || 0) + monto;
          }
        } else if (
          t.tipoReferencia === 'SOLICITUD_BASE_EFECTIVO' ||
          t.tipoReferencia === 'SOLICITUD_BASE' ||
          t.tipoReferencia === 'APERTURA_CAJA' ||
          descripcion.includes('apertura de caja') ||
          descripcion.includes('base de efectivo')
        ) {
          // La base ya forma parte del saldo de la caja; no es ingreso operativo.
        } else {
          otrosIngresos += monto;
        }
      } else if (t.tipo === 'EGRESO') {
        // Estos movimientos son eventos internos de control / contabilidad y no deben verse como "egresos" operativos
        // en el rendimiento diario de la ruta.
        if (
          t.tipoReferencia === 'DEUDA_COBRADOR' ||
          t.tipoReferencia === 'CIERRE_RUTA' ||
          t.tipoReferencia === 'ACTIVACION_RUTA'
        ) {
          return;
        }

        if (t.tipoReferencia === 'GASTO') {
          gastosOperativos += monto;
        } else if (t.tipoReferencia === 'GASTO_PROVISIONAL') {
          // Gastos provisionales no cuentan como gastos operativos hasta aprobarse
          otrosEgresos += monto;
        } else if (
          t.tipoReferencia === 'PRESTAMO' ||
          descripcion.includes('desembolso') ||
          descripcion.includes('préstamo')
        ) {
          desembolsos += monto;
        } else {
          otrosEgresos += monto;
        }
      } else if (t.tipo === 'TRANSFERENCIA') {
        // Las transferencias (TRX-IN/TRX-OUT) NO deben contarse como "gastos" del día.
        // Son movimientos internos entre cajas y contablemente ya se reflejan en saldoActual.
        return;
      }
    });

    // 3. Cobranza REAL del período: siempre desde la tabla Pago para incluir
    // pagos por transferencia (CAJA-BANCO) y efectivo (caja ruta), sin doble conteo.
    let cobranzaPagos = 0;
    const asignaciones = await this.prisma.asignacionRuta.findMany({
      where: { rutaId, activa: true },
      select: { clienteId: true },
    });
    const clienteIds = asignaciones.map((a) => a.clienteId);

    if (clienteIds.length > 0) {
      const pagosList = await this.prisma.pago.findMany({
        where: {
          reversion: null,
          clienteId: { in: clienteIds },
          fechaPago: {
            gte: rangeStart,
            lte: rangeEnd,
          },
        },
        select: {
          montoTotal: true,
          prestamoId: true,
        },
      });

      pagosList.forEach((p) => {
        const m = Number(p.montoTotal);
        cobranzaPagos += m;
        if (p.prestamoId) {
          recaudosPorReferencia[p.prestamoId] =
            (recaudosPorReferencia[p.prestamoId] || 0) + m;
        }
      });
    }

    const totalCobranza = cobranzaPagos;
    const totalRecaudoAll = totalCobranza + otrosIngresos;
    const totalGastos = gastosOperativos + otrosEgresos;
    const saldoNetoPeriodo = totalRecaudoAll - totalGastos - desembolsos;

    // 4. Calcular gastos desde la tabla Gasto para tener información precisa de aprobación
    let gastosAprobados = 0;
    let gastosPendientes = 0;

    const gastos = await this.prisma.gasto.findMany({
      where: {
        rutaId,
        fechaGasto: {
          gte: rangeStart,
          lte: rangeEnd,
        },
        tipoGasto: 'OPERATIVO',
      },
      select: {
        monto: true,
        estadoAprobacion: true,
        resultadoRevisionGasto: true,
        esProvisional: true,
        aplicadoEnCaja: true,
      },
    });

    gastos.forEach((g) => {
      const monto = Number(g.monto);
      if (
        g.estadoAprobacion === 'APROBADO' &&
        g.resultadoRevisionGasto === 'APROBADO_OPERATIVO'
      ) {
        gastosAprobados += monto;
      } else if (
        g.estadoAprobacion === 'PENDIENTE' &&
        g.esProvisional === true &&
        g.aplicadoEnCaja === true
      ) {
        gastosPendientes += monto;
      }
    });

    return {
      rutaId,
      cajaId: caja.id,
      fecha: formatBogotaOffsetIso(rangeStart),

      saldoDisponible: Number(caja.saldoActual),
      saldoCaja: Number(caja.saldoActual),
      baseEfectivo: Number(caja.saldoActual),

      recaudoDelDia: totalCobranza,
      cobranzaDelDia: totalCobranza,
      recaudosPorReferencia,

      // Gastos operativos aprobados desde tabla Gasto
      gastosDelDia: gastosAprobados,

      // Gastos pendientes de revisión desde tabla Gasto
      egresosProvisionales: gastosPendientes,

      // Total de salidas reales de caja del período
      totalEgresosCaja: gastosOperativos + otrosEgresos + desembolsos,

      desembolsos,
      netoPeriodo: saldoNetoPeriodo,

      fechaInicio: formatBogotaOffsetIso(rangeStart),
      fechaFin: formatBogotaOffsetIso(rangeEnd),
    };
  }

  /**
   * Obtener saldo disponible de la caja de un supervisor
   */
  async getSaldoDisponibleSupervisor(
    supervisorId: string,
    fecha?: string,
    fechaInicio?: string,
    fechaFin?: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    // Un supervisor solo consulta SU propia caja: el id va en la URL y sin
    // esta comprobacion leia el saldo de cualquier otro supervisor.
    if (
      String(actor?.rol || '').toUpperCase() === 'SUPERVISOR' &&
      actor?.id !== supervisorId
    ) {
      throw new ForbiddenException(
        'No tienes permiso para consultar el saldo de otro supervisor.',
      );
    }

    let rangeStart: Date;
    let rangeEnd: Date;

    if (fechaInicio && fechaFin) {
      const startKey = /^\d{4}-\d{2}-\d{2}$/.test(fechaInicio)
        ? fechaInicio
        : getBogotaDayKey(new Date(fechaInicio));
      const endKey = /^\d{4}-\d{2}-\d{2}$/.test(fechaFin)
        ? fechaFin
        : getBogotaDayKey(new Date(fechaFin));
      rangeStart = getBogotaStartEndOfDayFromKey(startKey).startDate;
      rangeEnd = getBogotaStartEndOfDayFromKey(endKey).endDate;
    } else {
      const key = fecha
        ? /^\d{4}-\d{2}-\d{2}$/.test(fecha)
          ? fecha
          : getBogotaDayKey(new Date(fecha))
        : getBogotaDayKey(new Date());
      ({ startDate: rangeStart, endDate: rangeEnd } =
        getBogotaStartEndOfDayFromKey(key));
    }

    // Buscar la caja del supervisor (tipo RUTA, rutaId null, responsableId = supervisorId)
    const caja = await this.prisma.caja.findFirst({
      where: {
        tipo: 'RUTA',
        rutaId: null,
        responsableId: supervisorId,
        activa: true,
      },
      select: {
        id: true,
        saldoActual: true,
      },
    });

    if (!caja) {
      return {
        rutaId: null,
        cajaId: null,
        recaudoDelDia: 0,
        cobranzaDelDia: 0,
        gastosDelDia: 0,
        baseEfectivo: 0,
        desembolsos: 0,
        saldoDisponible: 0,
        saldoCaja: 0,
        fechaInicio: formatBogotaOffsetIso(rangeStart),
        fechaFin: formatBogotaOffsetIso(rangeEnd),
      };
    }

    // Obtener transacciones del período para esta caja
    const transacciones = await this.prisma.transaccion.findMany({
      where: {
        cajaId: caja.id,
        fechaTransaccion: {
          gte: rangeStart,
          lte: rangeEnd,
        },
      },
      select: {
        monto: true,
        tipo: true,
        tipoReferencia: true,
        descripcion: true,
      },
    });

    // Clasificar y sumar transacciones
    let cobranzaTrx = 0;
    let gastosOperativos = 0;
    let desembolsos = 0;
    let otrosIngresos = 0;
    let otrosEgresos = 0;

    transacciones.forEach((t) => {
      const monto = Number(t.monto);
      const descripcion = String(t.descripcion || '').toLowerCase();
      if (t.tipo === 'INGRESO') {
        if (t.tipoReferencia === 'PAGO') {
          cobranzaTrx += monto;
        } else if (
          t.tipoReferencia === 'SOLICITUD_BASE_EFECTIVO' ||
          t.tipoReferencia === 'SOLICITUD_BASE' ||
          t.tipoReferencia === 'APERTURA_CAJA' ||
          descripcion.includes('apertura de caja') ||
          descripcion.includes('base de efectivo')
        ) {
          // La base ya forma parte del saldo de la caja; no es ingreso operativo.
        } else {
          otrosIngresos += monto;
        }
      } else if (t.tipo === 'EGRESO') {
        if (
          t.tipoReferencia === 'DEUDA_COBRADOR' ||
          t.tipoReferencia === 'CIERRE_RUTA' ||
          t.tipoReferencia === 'ACTIVACION_RUTA'
        ) {
          return;
        }

        if (t.tipoReferencia === 'GASTO') {
          gastosOperativos += monto;
        } else if (
          t.tipoReferencia === 'PRESTAMO' ||
          descripcion.includes('desembolso') ||
          descripcion.includes('préstamo')
        ) {
          desembolsos += monto;
        } else {
          otrosEgresos += monto;
        }
      } else if (t.tipo === 'TRANSFERENCIA') {
        return;
      }
    });

    // Para supervisor, la cobranza se calcula desde transacciones tipo PAGO
    // ya que no tiene una ruta específica asignada
    const totalCobranza = cobranzaTrx;
    const totalRecaudoAll = totalCobranza + otrosIngresos;
    const totalGastos = gastosOperativos + otrosEgresos;
    const saldoNetoPeriodo = totalRecaudoAll - totalGastos - desembolsos;

    // Calcular gastos desde la tabla Gasto para el supervisor
    let gastosAprobados = 0;
    let gastosPendientes = 0;

    const gastos = await this.prisma.gasto.findMany({
      where: {
        cobradorId: supervisorId,
        fechaGasto: {
          gte: rangeStart,
          lte: rangeEnd,
        },
        tipoGasto: 'OPERATIVO',
      },
      select: {
        monto: true,
        estadoAprobacion: true,
        resultadoRevisionGasto: true,
        esProvisional: true,
        aplicadoEnCaja: true,
      },
    });

    gastos.forEach((g) => {
      const monto = Number(g.monto);
      if (
        g.estadoAprobacion === 'APROBADO' &&
        g.resultadoRevisionGasto === 'APROBADO_OPERATIVO'
      ) {
        gastosAprobados += monto;
      } else if (
        g.estadoAprobacion === 'PENDIENTE' &&
        g.esProvisional === true &&
        g.aplicadoEnCaja === true
      ) {
        gastosPendientes += monto;
      }
    });

    return {
      rutaId: null,
      cajaId: caja.id,
      fecha: formatBogotaOffsetIso(rangeStart),
      saldoDisponible: Number(caja.saldoActual),
      saldoCaja: Number(caja.saldoActual),
      baseEfectivo: Number(caja.saldoActual),
      recaudoDelDia: totalCobranza,
      cobranzaDelDia: totalCobranza,
      gastosDelDia: gastosAprobados,
      egresosProvisionales: gastosPendientes,
      totalEgresosCaja: gastosOperativos + otrosEgresos + desembolsos,
      desembolsos,
      netoPeriodo: saldoNetoPeriodo,
      fechaInicio: formatBogotaOffsetIso(rangeStart),
      fechaFin: formatBogotaOffsetIso(rangeEnd),
    };
  }

  async createTransaccion(data: {
    cajaId: string;
    tipo: TipoTransaccion;
    monto: number;
    descripcion: string;
    creadoPorId: string;
    tipoReferencia?: string;
    referenciaId?: string;
    cajaOrigenId?: string;
    accountCode?: string;
    idempotencyKey?: string;
    fechaEfectiva?: string | Date;
  }) {
    // El importe se comprueba antes de cualquier otra cosa: la dirección del
    // movimiento la lleva `tipo`, no el signo de `monto`. Con un monto
    // negativo, la única validación de cifra que había —`data.monto >
    // saldoDisponible`, más abajo— se cumple sola, y el movimiento entraba al
    // revés: un EGRESO de −3.000.000 SUBÍA el saldo de la caja en tres
    // millones. Medido contra la base de pruebas, respondía 201.
    const motivo = porQueNoEsDinero(data.monto);
    if (motivo) {
      throw new BadRequestException(`El monto de la transacción ${motivo}.`);
    }

    /*
     * `tipo` llega sin DTO (el body del controller es un objeto plano), asi
     * que el enum de Prisma es lo unico que lo frenaba — con un 500. Y peor:
     * `TRANSFERENCIA` sin `cajaOrigenId` caia en la rama normal, donde
     * `isIngreso` es falso y se trataba como EGRESO en el ledger, pero la
     * validacion de saldo de arriba solo corre con `tipo === 'EGRESO'`. O
     * sea: una «transferencia» de un solo lado hacia salir plata de una caja
     * sin mirar cuanto tenia y sin destino donde entrar.
     */
    const TIPOS_VALIDOS = new Set<string>([
      TipoTransaccion.INGRESO,
      TipoTransaccion.EGRESO,
      TipoTransaccion.TRANSFERENCIA,
    ]);
    if (!TIPOS_VALIDOS.has(String(data.tipo))) {
      throw new BadRequestException(
        `El tipo de transacción debe ser INGRESO, EGRESO o TRANSFERENCIA (llegó "${String(data.tipo)}").`,
      );
    }
    if (data.tipo === TipoTransaccion.TRANSFERENCIA && !data.cajaOrigenId) {
      throw new BadRequestException(
        'Una transferencia requiere cajaOrigenId: sin ella el movimiento sale de una caja y no entra en ninguna.',
      );
    }

    // Fecha efectiva: la que reportan los informes (fechaTransaccion), a
    // diferencia de `creadoEn` que es cuándo se digitó. Si no se informa,
    // queda el default `now()` de siempre.
    const fechaEfectiva = resolverFechaEfectivaOperativa(data.fechaEfectiva);

    const idempotencyKey = data.idempotencyKey?.toString().trim() || undefined;
    if (idempotencyKey) {
      const transaccionExistente = await this.prisma.transaccion.findFirst({
        where: { idempotencyKey },
      });
      if (transaccionExistente) {
        return {
          ...transaccionExistente,
          idempotentReplay: true,
        };
      }
    }

    const numeroTransaccion = this.generarNumeroTransaccion();

    // Actualizar saldo de la caja (Destino)
    const caja = await this.prisma.caja.findUnique({
      where: { id: data.cajaId },
      include: { ruta: true },
    });
    if (!caja) throw new NotFoundException('Caja no encontrada');

    // VALIDACIÓN: Si es un egreso de caja de ruta, verificar saldo disponible
    if (data.tipo === 'EGRESO' && caja.tipo === 'RUTA') {
      if (caja.rutaId) {
        // Caja de ruta normal: validar saldo disponible del día
        const saldoInfo = await this.getSaldoDisponibleRuta(caja.rutaId);
        if (data.monto > saldoInfo.saldoDisponible) {
          throw new BadRequestException(
            `Saldo insuficiente. Disponible: $${saldoInfo.saldoDisponible.toLocaleString()}, Recaudo del día: $${saldoInfo.recaudoDelDia.toLocaleString()}, Gastos del día: $${saldoInfo.gastosDelDia.toLocaleString()}`,
          );
        }

        // Regla de negocio: los egresos realizados por el cobrador en su ruta se consideran deuda del cobrador
        // (cuenta por cobrar), por lo que no deben afectar la utilidad del negocio.
        if (!data.tipoReferencia) {
          data.tipoReferencia = 'DEUDA_COBRADOR';
        }
      } else {
        // Caja de supervisor (rutaId null): validar saldo actual de la caja
        const saldoDisponible = Number(caja.saldoActual || 0);
        if (data.monto > saldoDisponible) {
          throw new BadRequestException(
            `Saldo insuficiente. Disponible: $${saldoDisponible.toLocaleString('es-CO')}`,
          );
        }
        // Para supervisor, no asumir automáticamente DEUDA_COBRADOR
      }
    }

    // Caso Especial: Si hay caja origen, es una transferencia/consolidación
    if (data.cajaOrigenId) {
      const cajaOrigen = await this.prisma.caja.findUnique({
        where: { id: data.cajaOrigenId },
      });
      if (!cajaOrigen) throw new NotFoundException('Caja origen no encontrada');

      const numeroReferencia = `CONS-${Date.now().toString().slice(-6)}`;
      const cajaOrigenId = data.cajaOrigenId; // Capturar para TS

      return this.prisma.$transaction(async (tx) => {
        // 1. Salida de la caja origen
        await tx.transaccion.create({
          data: {
            numeroTransaccion: this.generarNumeroTransaccion('TRX-OUT'),
            idempotencyKey: idempotencyKey
              ? `${idempotencyKey}:out`
              : undefined,
            cajaId: cajaOrigenId,
            tipo: TipoTransaccion.TRANSFERENCIA,
            monto: data.monto,
            descripcion: `Transferencia enviada a ${caja.nombre}`,
            creadoPorId: data.creadoPorId,
            tipoReferencia: 'TRANSFERENCIA_INTERNA',
            referenciaId: numeroReferencia,
            fechaTransaccion: fechaEfectiva,
          },
        });

        // 2. Entrada a la caja destino
        const transaccion = await tx.transaccion.create({
          data: {
            numeroTransaccion: this.generarNumeroTransaccion('TRX-IN'),
            idempotencyKey,
            cajaId: data.cajaId,
            tipo: TipoTransaccion.TRANSFERENCIA,
            monto: data.monto,
            descripcion: `Transferencia recibida de ${cajaOrigen.nombre}`,
            creadoPorId: data.creadoPorId,
            tipoReferencia: 'TRANSFERENCIA_INTERNA',
            referenciaId: numeroReferencia,
            fechaTransaccion: fechaEfectiva,
          },
        });

        // 3. Registrar asiento contable de consolidación (Ledger mueve los saldos)
        const accountCodeDestino =
          caja.codigo === 'CAJA-BANCO' ? '1.1.2' : '1.1.1';
        await this.ledgerService.registrarConsolidacion(
          {
            referenceId: numeroReferencia,
            monto: data.monto,
            cajaOrigenId: data.cajaOrigenId as string,
            cajaDestinoId: data.cajaId,
            accountCodeDestino,
            createdBy: data.creadoPorId,
          },
          tx,
        );

        await this.auditarContable(tx, {
          usuarioId: data.creadoPorId,
          accion: 'MOVIMIENTO_REGISTRADO',
          entidad: 'Transaccion',
          entidadId: transaccion.id,
          datosNuevos: {
            numeroTransaccion: transaccion.numeroTransaccion,
            tipo: 'TRANSFERENCIA',
            monto: data.monto,
            cajaOrigenId: data.cajaOrigenId,
            cajaDestinoId: data.cajaId,
            referenciaId: numeroReferencia,
            fechaEfectiva: fechaEfectiva ?? null,
          },
        });

        return transaccion;
      });
    }

    const transaccion = await this.prisma.$transaction(async (tx) => {
      // 1. Crear transacción histórica
      const t = await tx.transaccion.create({
        data: {
          numeroTransaccion,
          idempotencyKey,
          cajaId: data.cajaId,
          tipo: data.tipo,
          monto: data.monto,
          descripcion: data.descripcion,
          creadoPorId: data.creadoPorId,
          tipoReferencia: data.tipoReferencia,
          referenciaId: data.referenciaId,
          fechaTransaccion: fechaEfectiva,
        },
      });

      // 2. Registrar asiento contable (Ledger mueve el saldo de la caja)
      const isIngreso = data.tipo === 'INGRESO';
      const validReferenceTypes = new Set<ReferenceTypeContable>([
        'PAGO',
        'DESEMBOLSO',
        'GASTO',
        'VENTA_ARTICULO',
        'BASE',
        'CONSOLIDACION',
        'ARQUEO',
        'ABONO_DEUDA',
        'APERTURA',
        'AJUSTE',
        'CASTIGO_CARTERA',
        'INGRESO',
        'EGRESO',
      ]);
      const refUpper = String(data.tipoReferencia || '').toUpperCase();
      const refType: ReferenceTypeContable = validReferenceTypes.has(
        refUpper as ReferenceTypeContable,
      )
        ? (refUpper as ReferenceTypeContable)
        : isIngreso
          ? 'INGRESO'
          : 'EGRESO';

      // La categoría que se elige en pantalla decide la cuenta.
      //
      // La pantalla de cajas ofrece "Aporte de Capital", "Retiro de
      // Utilidades", "Entrega Base a Cobrador"… pero solo mandaba la etiqueta,
      // sin cuenta, así que todo terminaba en las genéricas: cualquier ingreso
      // se anotaba como 3.3 Otros Ingresos. La plata que el dueño mete al
      // negocio se registraba como una ganancia, e inflaba la utilidad desde
      // el primer día. Un retiro de utilidades se anotaba como gasto
      // administrativo, y la reducía otra vez.
      //
      // Aquí se traduce cada categoría a la cuenta que le corresponde. Sigue
      // mandando `accountCode` si quien llama lo indica.
      const CUENTA_POR_CATEGORIA: Record<string, string> = {
        // Ingresos
        APORTE_CAPITAL: '2.1', // Capital del Propietario: no es una ganancia
        AJUSTE_POSITIVO: '2.4', // Ajustes Pendientes: hay que explicarlo después
        OTROS_INGRESOS: '3.3',
        // Egresos
        GASTO_OPERATIVO: '4.1',
        GASTO_ADMINISTRATIVO: '4.2',
        BASE_COBRADOR: '1.4.1', // No es gasto: es plata que el cobrador debe
        RETIRO_UTILIDADES: '2.2', // Sale del patrimonio, no es un gasto
        AJUSTE_NEGATIVO: '2.4',
        DEUDA_COBRADOR: '1.4.1',
      };

      const contrapartidaDefecto = isIngreso
        ? '3.3'
        : refUpper === 'DEUDA_COBRADOR'
          ? '1.4.1'
          : caja.tipo === 'RUTA'
            ? '4.1'
            : '4.2';

      const accountCodeContrapartida =
        data.accountCode ||
        CUENTA_POR_CATEGORIA[refUpper] ||
        contrapartidaDefecto;

      await this.ledgerService.registrarAsiento(
        {
          referenceType: refType,
          referenceId: data.referenciaId || t.id,
          description: data.descripcion,
          createdBy: data.creadoPorId,
          lines: [
            {
              accountCode: isIngreso
                ? caja.tipo === 'RUTA'
                  ? '1.2.1'
                  : caja.codigo === 'CAJA-BANCO'
                    ? '1.1.2'
                    : '1.1.1'
                : accountCodeContrapartida,
              debitAmount: data.monto,
              ...(isIngreso
                ? {
                    cajaId: data.cajaId,
                    cajaDelta: +data.monto,
                  }
                : {}),
            },
            {
              accountCode: isIngreso
                ? accountCodeContrapartida
                : caja.tipo === 'RUTA'
                  ? '1.2.1'
                  : caja.codigo === 'CAJA-BANCO'
                    ? '1.1.2'
                    : '1.1.1',
              creditAmount: data.monto,
              ...(!isIngreso
                ? {
                    cajaId: data.cajaId,
                    cajaDelta: -data.monto,
                  }
                : {}),
            },
          ],
        },
        tx,
      );

      await this.auditarContable(tx, {
        usuarioId: data.creadoPorId,
        accion: 'MOVIMIENTO_REGISTRADO',
        entidad: 'Transaccion',
        entidadId: t.id,
        datosNuevos: {
          numeroTransaccion: t.numeroTransaccion,
          tipo: data.tipo,
          monto: data.monto,
          cajaId: data.cajaId,
          descripcion: data.descripcion,
          tipoReferencia: data.tipoReferencia ?? null,
          referenciaId: data.referenciaId ?? null,
          fechaEfectiva: fechaEfectiva ?? null,
        },
      });

      return t;
    });

    try {
      if (data.tipo === 'EGRESO' && caja.tipo === 'RUTA') {
        await this.notificacionesService.notifyCoordinator({
          titulo: 'Gasto Registrado en Ruta',
          mensaje: `Se registró un gasto de ${data.monto.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })} en la ruta ${caja.ruta?.nombre || 'Sin ruta'} (Caja: ${caja.nombre})`,
          tipo: 'SISTEMA',
          entidad: 'TRANSACCION',
          entidadId: transaccion.id,
          metadata: {
            rutaId: caja.rutaId,
            cajaId: data.cajaId,
            tipoTransaccion: data.tipo,
            descripcion: data.descripcion,
          },
        });
      }
    } catch (error) {
      this.logger.error('Error enviando notificación de gasto:', error);
    }

    return transaccion;
  }

  async consolidarCaja(
    cajaOrigenId: string,
    administradorId: string,
    montoRecolectar?: number,
    idempotencyKey?: string,
  ) {
    // 1. Validar Caja Origen existe
    const cajaOrigen = await this.prisma.caja.findUnique({
      where: { id: cajaOrigenId },
      include: { ruta: { select: { nombre: true, id: true } } },
    });
    if (!cajaOrigen) throw new NotFoundException('Caja origen no encontrada');

    // 2. Buscar Caja de Oficina como destino
    const cajaDestino =
      (await this.prisma.caja.findFirst({
        where: {
          OR: [
            { codigo: 'CAJA-OFICINA' },
            {
              tipo: TipoCaja.PRINCIPAL,
              activa: true,
              NOT: { codigo: 'CAJA-PRINCIPAL' },
            },
          ],
        },
        orderBy: { creadoEn: 'asc' },
      })) ??
      (await this.prisma.caja.findFirst({
        where: { tipo: TipoCaja.PRINCIPAL, activa: true },
        orderBy: { creadoEn: 'asc' },
      }));

    if (!cajaDestino)
      throw new BadRequestException('No existe una Caja de Oficina activa');
    if (cajaDestino.id === cajaOrigen.id)
      throw new BadRequestException(
        'No se puede recolectar desde la caja destino',
      );

    // 3. Exigir idempotencyKey para evitar doble ejecución
    if (!idempotencyKey?.trim()) {
      throw new BadRequestException(
        'La recolección requiere idempotencyKey para evitar doble ejecución.',
      );
    }

    const idempotencyKeyFinal = idempotencyKey.trim();

    // 4. Validar si ya existe una recolección con el mismo idempotencyKey (antes de validar saldo)
    const existingTrxOut = await this.prisma.transaccion.findFirst({
      where: {
        tipo: TipoTransaccion.TRANSFERENCIA,
        tipoReferencia: 'RECOLECCION',
        numeroTransaccion: { startsWith: 'TRX-OUT' },
        idempotencyKey: `${idempotencyKeyFinal}:OUT`,
      },
      orderBy: { fechaTransaccion: 'desc' },
    });

    if (existingTrxOut) {
      // Retornar la consolidación existente sin duplicar movimiento
      const existingTrxIn = await this.prisma.transaccion.findFirst({
        where: {
          tipo: TipoTransaccion.TRANSFERENCIA,
          tipoReferencia: 'RECOLECCION',
          referenciaId: existingTrxOut.referenciaId,
          numeroTransaccion: { startsWith: 'TRX-IN' },
        },
      });

      return {
        origen: cajaOrigen.nombre,
        destino: cajaDestino.nombre,
        monto: Number(existingTrxOut.monto),
        numeroRef: existingTrxOut.referenciaId,
        transacciones: existingTrxIn
          ? [existingTrxOut.id, existingTrxIn.id]
          : [existingTrxOut.id],
        idempotente: true,
      };
    }

    // 5. Validar saldo (solo si no es replay)
    const saldoDisponible = Number(cajaOrigen.saldoActual);
    const montoATransferirSolicitado =
      montoRecolectar && montoRecolectar > 0
        ? montoRecolectar
        : saldoDisponible;

    if (montoATransferirSolicitado <= 0) {
      throw new BadRequestException(
        'El monto a recolectar debe ser mayor a cero',
      );
    }
    if (montoATransferirSolicitado > saldoDisponible) {
      throw new BadRequestException(
        `El monto (${montoATransferirSolicitado}) supera el saldo disponible (${saldoDisponible})`,
      );
    }

    const numeroRef = this.generarNumeroTransaccion('RECOL');
    const esTotal = montoATransferirSolicitado === saldoDisponible;
    const rutaNombre = cajaOrigen.ruta?.nombre || cajaOrigen.nombre;

    // 6. Ejecutar Transaccion Atomica
    const resultado = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "cajas" WHERE id = ${cajaOrigen.id} FOR UPDATE`;

      const cajaOrigenActual = await tx.caja.findUnique({
        where: { id: cajaOrigen.id },
        include: { ruta: { select: { nombre: true, id: true } } },
      });
      if (!cajaOrigenActual)
        throw new NotFoundException('Caja origen no encontrada');

      const saldoDisponibleActual = Number(cajaOrigenActual.saldoActual);
      const montoATransferir =
        montoRecolectar && montoRecolectar > 0
          ? montoRecolectar
          : saldoDisponibleActual;

      if (montoATransferir <= 0) {
        throw new BadRequestException(
          'El monto a recolectar debe ser mayor a cero',
        );
      }
      if (montoATransferir > saldoDisponibleActual) {
        throw new BadRequestException(
          `El monto (${montoATransferir}) supera el saldo disponible (${saldoDisponibleActual})`,
        );
      }

      const egreso = await tx.transaccion.create({
        data: {
          numeroTransaccion: this.generarNumeroTransaccion('TRX-OUT'),
          idempotencyKey: `${idempotencyKeyFinal}:OUT`,
          cajaId: cajaOrigen.id,
          tipo: TipoTransaccion.TRANSFERENCIA,
          monto: montoATransferir,
          descripcion: `Recoleccion ${esTotal ? 'total' : 'parcial'} enviada a ${cajaDestino.nombre}`,
          creadoPorId: administradorId,
          tipoReferencia: 'RECOLECCION',
          referenciaId: numeroRef,
        },
      });

      const ingreso = await tx.transaccion.create({
        data: {
          numeroTransaccion: this.generarNumeroTransaccion('TRX-IN'),
          idempotencyKey: `${idempotencyKeyFinal}:IN`,
          cajaId: cajaDestino.id,
          tipo: TipoTransaccion.TRANSFERENCIA,
          monto: montoATransferir,
          descripcion: `Recoleccion recibida de ${rutaNombre}`,
          creadoPorId: administradorId,
          tipoReferencia: 'RECOLECCION',
          referenciaId: numeroRef,
        },
      });

      // Asiento contable de Partida Doble (Ledger mueve los saldos)
      const accountCodeDestino =
        cajaDestino.codigo === 'CAJA-BANCO' ? '1.1.2' : '1.1.1';
      await this.ledgerService.registrarConsolidacion(
        {
          referenceId: numeroRef,
          monto: montoATransferir,
          cajaOrigenId: cajaOrigen.id,
          cajaDestinoId: cajaDestino.id,
          accountCodeDestino,
          createdBy: administradorId,
        },
        tx,
      );

      await this.auditarContable(tx, {
        usuarioId: administradorId,
        accion: 'RECOLECCION_REGISTRADA',
        entidad: 'Transaccion',
        entidadId: ingreso.id,
        datosNuevos: {
          numeroRef,
          monto: montoATransferir,
          cajaOrigenId: cajaOrigen.id,
          cajaDestinoId: cajaDestino.id,
          cajaOrigenNombre: cajaOrigen.nombre,
          cajaDestinoNombre: cajaDestino.nombre,
          esTotal,
          transaccionSalidaId: egreso.id,
          transaccionEntradaId: ingreso.id,
        },
      });

      return { egreso, ingreso, montoATransferir };
    });

    // 4. Notificacion puramente informativa (no va a revisiones)
    try {
      const montoFmt = resultado.montoATransferir.toLocaleString('es-CO', {
        style: 'currency',
        currency: 'COP',
      });
      await this.notificacionesService.notifyCoordinator({
        titulo: 'Recoleccion de Dinero Registrada',
        mensaje: `Se recolectaron ${montoFmt} de la ruta "${rutaNombre}" hacia ${cajaDestino.nombre}. Referencia: ${numeroRef}.`,
        tipo: 'SISTEMA',
        entidad: 'Transaccion',
        entidadId: resultado.ingreso.id,
        metadata: {
          cajaOrigenId: cajaOrigen.id,
          cajaDestinoId: cajaDestino.id,
          monto: resultado.montoATransferir,
          numeroRef,
          administradorId,
          esTotal,
        },
      });
    } catch (notifErr) {
      this.logger.warn(
        'No se pudo enviar notificacion de recoleccion:',
        notifErr,
      );
    }

    // 5. Auditoria
    this.logger.log(
      `[RECOLECCION] ${numeroRef} | Admin: ${administradorId} | Origen: ${cajaOrigen.nombre} (${cajaOrigenId}) | Destino: ${cajaDestino.nombre} | Monto: ${resultado.montoATransferir} | Tipo: ${esTotal ? 'TOTAL' : 'PARCIAL'}`,
    );

    return {
      origen: cajaOrigen.nombre,
      destino: cajaDestino.nombre,
      monto: resultado.montoATransferir,
      numeroRef,
      transacciones: [resultado.egreso.id, resultado.ingreso.id],
    };
  }

  // =====================
  // SALDO DE UNA CAJA EN UN RANGO
  // =====================

  /**
   * El saldo previo y el total registrado de una caja en un rango de fechas.
   *
   * ── Por qué existe ─────────────────────────────────────────────────────
   *
   * La pantalla contable calculaba estas dos cifras **en el navegador**: se
   * bajaba hasta 5.000 asientos del libro (`getMovimientosLedger({ limit:
   * 5000 })`) y los sumaba. Dos problemas:
   *
   *  1. Si la caja tiene más de 5.000 asientos, el saldo previo sale **corto y
   *     sin decirlo**. Medido en desarrollo: la caja más activa va por 301, así
   *     que el tope está lejos, pero el libro es append-only y solo crece.
   *  2. Bajar miles de asientos con sus líneas para obtener dos números.
   *
   * ── La cuenta es la MISMA ──────────────────────────────────────────────
   *
   * Lo que hacía el navegador, línea por línea:
   *
   *     delta(asiento) = Σ (debitAmount − creditAmount) de las líneas de ESTA caja
   *     saldoPrevio    = Σ delta de los asientos con día < inicio
   *     totalRegistrado= Σ delta de los asientos dentro de [inicio, fin]
   *
   * y el «día» es el día de **Bogotá** de la fecha contable —
   * `COALESCE(fechaContable, createdAt)`, la misma fecha que entrega el
   * listado en `fecha`— porque la pantalla se queda con su parte `YYYY-MM-DD`.
   * `createdAt`/`fechaContable` son `timestamp without time zone` que guarda
   * UTC, así que se convierte a Bogotá antes de sacar la fecha.
   *
   * Sumar las líneas directamente da lo mismo que sumar por asiento y luego
   * sumar los asientos: la suma es asociativa y el filtro por día es el mismo
   * para todas las líneas de un asiento.
   *
   * Sin `inicio` no hay saldo previo —no hay «antes del rango»—, que es lo que
   * hacía el `if (!inicioKey) return acc` del navegador.
   */
  async getSaldoDeCajaEnRango(cajaId: string, inicio?: string, fin?: string) {
    const desde = (inicio || '').trim();
    const hasta = (fin || '').trim();

    const filas = await this.prisma.$queryRaw<
      { saldoPrevio: number; totalRegistrado: number }[]
    >`
      SELECT
        COALESCE(SUM(
          CASE WHEN ${desde} <> '' AND dia < ${desde} THEN delta ELSE 0 END
        ), 0)::float8 AS "saldoPrevio",
        COALESCE(SUM(
          CASE WHEN (${desde} = '' OR dia >= ${desde})
                AND (${hasta} = '' OR dia <= ${hasta})
               THEN delta ELSE 0 END
        ), 0)::float8 AS "totalRegistrado"
      FROM (
        SELECT
          to_char(
            (COALESCE(a."fechaContable", a."createdAt") AT TIME ZONE 'UTC' AT TIME ZONE 'America/Bogota')::date,
            'YYYY-MM-DD'
          ) AS dia,
          -- COALESCE en las dos, igual que el Number(x || 0) del navegador:
          -- una de las dos columnas es NULL en la mayoria de las lineas, y en
          -- SQL la resta con un NULL da NULL, no el otro operando. Sin esto el
          -- delta del dia entero salia nulo y la suma daba cero. Lo encontro
          -- la comparacion contra la cuenta que hace hoy la pantalla.
          -- (Sin acentos graves: este SQL vive dentro de una plantilla.)
          SUM(
            COALESCE(l."debitAmount", 0) - COALESCE(l."creditAmount", 0)
          ) AS delta
        FROM asientos_lineas l
        JOIN asientos_contables a ON a.id = l."journalEntryId"
        WHERE l."cajaId" = ${cajaId}
        GROUP BY 1
      ) t
    `;

    const fila = filas[0];
    return {
      saldoPrevio: Number(fila?.saldoPrevio ?? 0),
      totalRegistrado: Number(fila?.totalRegistrado ?? 0),
      inicio: desde || null,
      fin: hasta || null,
    };
  }

  // =====================
  // DESGLOSE CAJA (Efectivo vs Transferencia)
  // =====================

  /**
   * Devuelve el desglose de pagos de una caja de ruta separando
   * efectivo de transferencia para el cierre de caja del día.
   * Consulta la tabla Pago directamente para obtener el metodoPago.
   */
  async getDesglosePagosCaja(cajaId: string, fecha?: string) {
    const caja = await this.prisma.caja.findUnique({
      where: { id: cajaId },
      select: { rutaId: true, nombre: true, tipo: true },
    });
    if (!caja) {
      return { efectivo: 0, transferencia: 0, total: 0, fecha: null };
    }

    const baseDate = fecha
      ? new Date(fecha.includes('T') ? fecha : `${fecha}T00:00:00`)
      : new Date();
    const fechaKey = getBogotaDayKey(baseDate);
    const { startDate: rangeStart, endDate: rangeEnd } =
      getBogotaStartEndOfDayFromKey(fechaKey);

    // Si es caja de supervisor (rutaId null), calcular desde transacciones
    if (!caja.rutaId) {
      const transaccionesPago = await this.prisma.transaccion.findMany({
        where: {
          cajaId,
          tipoReferencia: 'PAGO',
          tipo: 'INGRESO',
          fechaTransaccion: {
            gte: rangeStart,
            lte: rangeEnd,
          },
        },
        select: {
          monto: true,
        },
      });

      const efectivo = transaccionesPago.reduce(
        (sum, t) => sum + Number(t.monto || 0),
        0,
      );

      return {
        efectivo,
        transferencia: 0,
        total: efectivo,
        fecha: formatBogotaOffsetIso(rangeStart),
        cajaNombre: caja.nombre,
      };
    }

    // Obtener los clienteIds asignados a esta ruta
    const asignaciones = await this.prisma.asignacionRuta.findMany({
      where: { rutaId: caja.rutaId, activa: true },
      select: { clienteId: true },
    });

    if (asignaciones.length === 0) {
      return {
        efectivo: 0,
        transferencia: 0,
        total: 0,
        fecha: formatBogotaOffsetIso(rangeStart),
      };
    }

    const clienteIds = asignaciones.map((a) => a.clienteId);

    const pagos = await this.prisma.pago.findMany({
      where: {
        reversion: null,
        clienteId: { in: clienteIds },
        fechaPago: { gte: rangeStart, lte: rangeEnd },
      },
      select: { montoTotal: true, metodoPago: true },
    });

    let efectivo = 0;
    let transferencia = 0;

    for (const p of pagos) {
      const monto = Number(p.montoTotal || 0);
      if (p.metodoPago === 'TRANSFERENCIA') {
        transferencia += monto;
      } else {
        efectivo += monto;
      }
    }

    return {
      efectivo,
      transferencia,
      total: efectivo + transferencia,
      fecha: formatBogotaOffsetIso(rangeStart),
      cajaNombre: caja.nombre,
    };
  }

  // =====================
  // RESUMEN FINANCIERO
  // =====================

  async getResumenFinanciero(fechaInicio?: string, fechaFin?: string) {
    const { startDate: inicioHoy, endDate: finHoy } = calculateDateRange(
      'custom',
      fechaInicio
        ? fechaInicio.includes('T')
          ? fechaInicio.split('T')[0]
          : fechaInicio
        : undefined,
      fechaFin
        ? fechaFin.includes('T')
          ? fechaFin.split('T')[0]
          : fechaFin
        : undefined,
    );

    const ledgerDuration = finHoy.getTime() - inicioHoy.getTime();
    const ledgerInicioAnterior = new Date(
      inicioHoy.getTime() - ledgerDuration - 1,
    );
    const ledgerFinAnterior = new Date(inicioHoy.getTime() - 1);

    // Obtener los ids de pagos regularizados para excluirlos de la cobranza
    const regularizedPagoIds = await this.prisma.pago
      .findMany({
        where: {
          origenGestion: 'CIERRE_PENDIENTE',
        },
        select: { id: true },
      })
      .then((pagos) => pagos.map((p) => p.id));

    // Helper for non-regularized cobranza
    const ledgerCobranzaNoRegularizadaWhere = (
      start: Date,
      end: Date,
    ): Prisma.JournalLineWhereInput => ({
      OR: [
        { accountCode: { startsWith: '1.1' } },
        { accountCode: { startsWith: '1.2' } },
      ],
      debitAmount: { gt: 0 },
      journalEntry: {
        isOpening: false,
        referenceType: 'PAGO',
        OR: rangoFechaLibro(start, end),
        ...(regularizedPagoIds.length
          ? {
              NOT: {
                referenceId: { in: regularizedPagoIds },
              },
            }
          : {}),
      },
    });

    // El retorno se anota a proposito: sin la anotacion el literal se infiere
    // solo (`in: string[]`, por ejemplo) y Prisma no comprueba que los valores
    // existan en el enum ni que los campos sean del modelo.
    const ledgerPeriodWhere = (
      start: Date,
      end: Date,
      accountPrefix: string,
    ): Prisma.JournalLineWhereInput => ({
      accountCode: { startsWith: accountPrefix },
      journalEntry: {
        isOpening: false,
        OR: rangoFechaLibro(start, end),
      },
    });
    const ledgerIncomeOperativoWhere = (
      start: Date,
      end: Date,
    ): Prisma.JournalLineWhereInput => ({
      accountCode: { startsWith: '3.' },
      NOT: [
        { accountCode: { startsWith: '3.3' } },
        { accountCode: { startsWith: '3.4' } },
      ],
      journalEntry: {
        isOpening: false,
        OR: rangoFechaLibro(start, end),
      },
    });
    const ledgerCashIncomeWhere = (
      start: Date,
      end: Date,
    ): Prisma.JournalLineWhereInput => ({
      OR: [
        { accountCode: { startsWith: '1.1' } },
        { accountCode: { startsWith: '1.2' } },
      ],
      debitAmount: { gt: 0 },
      journalEntry: {
        isOpening: false,
        referenceType: { in: ['PAGO', 'INGRESO', 'VENTA_ARTICULO'] },
        OR: rangoFechaLibro(start, end),
      },
    });
    const cuotaInicialIngresoWhere = (
      start: Date,
      end: Date,
    ): Prisma.TransaccionWhereInput => ({
      fechaTransaccion: { gte: start, lte: end },
      tipo: TipoTransaccion.INGRESO,
      tipoReferencia: { in: ['CUOTA_INICIAL', 'RESTAURACION_CUOTA_INICIAL'] },
    });
    const cuotaInicialReversoWhere = (start: Date, end: Date) => ({
      fechaTransaccion: { gte: start, lte: end },
      tipo: TipoTransaccion.EGRESO,
      tipoReferencia: 'REVERSO_CUOTA_INICIAL',
    });

    const [
      ingresosCajaHoyLedger,
      ingresosHoyLedger,
      interesesHoyLedger,
      moraHoyLedger,
      otrosIngresosHoyLedger,
      articulosHoyLedger,
      gastosHoyLedger,
      costosHoyLedger,
      deudaCobradorLedger,
      cobranzaHoyLedger,
      cobranzaAyerLedger,
      ingresosAyerLedger,
      gastosAyerLedger,
      costosAyerLedger,
      totalCajasLedger,
      totalRutasCountLedger,
      rutasAbiertasCountLedger,
      rutasPendientesConsolidacionLedger,
      consolidacionesHoyLedger,
      cajasAbiertasCountLedger,
      cuotaInicialHoyIngresoAggLedger,
      cuotaInicialHoyReversoAggLedger,
      cuotaInicialAyerIngresoAggLedger,
      cuotaInicialAyerReversoAggLedger,
      carteraActivaPrestamos,
    ] = await Promise.all([
      this.prisma.journalLine.aggregate({
        where: ledgerCashIncomeWhere(inicioHoy, finHoy),
        _sum: { debitAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerIncomeOperativoWhere(inicioHoy, finHoy),
        _sum: { creditAmount: true, debitAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerPeriodWhere(inicioHoy, finHoy, '3.1'),
        _sum: { creditAmount: true, debitAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerPeriodWhere(inicioHoy, finHoy, '3.2'),
        _sum: { creditAmount: true, debitAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerPeriodWhere(inicioHoy, finHoy, '3.3'),
        _sum: { creditAmount: true, debitAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerPeriodWhere(inicioHoy, finHoy, '3.4'),
        _sum: { creditAmount: true, debitAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerPeriodWhere(inicioHoy, finHoy, '4.'),
        _sum: { debitAmount: true, creditAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerPeriodWhere(inicioHoy, finHoy, '5.'),
        _sum: { debitAmount: true, creditAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: { accountCode: { startsWith: '1.4' } },
        _sum: { debitAmount: true, creditAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerCobranzaNoRegularizadaWhere(inicioHoy, finHoy),
        _sum: { debitAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerCobranzaNoRegularizadaWhere(
          ledgerInicioAnterior,
          ledgerFinAnterior,
        ),
        _sum: { debitAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerIncomeOperativoWhere(
          ledgerInicioAnterior,
          ledgerFinAnterior,
        ),
        _sum: { creditAmount: true, debitAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerPeriodWhere(ledgerInicioAnterior, ledgerFinAnterior, '4.'),
        _sum: { debitAmount: true, creditAmount: true },
      }),
      this.prisma.journalLine.aggregate({
        where: ledgerPeriodWhere(ledgerInicioAnterior, ledgerFinAnterior, '5.'),
        _sum: { debitAmount: true, creditAmount: true },
      }),
      this.prisma.caja.aggregate({
        where: { activa: true },
        _sum: { saldoActual: true },
      }),
      this.prisma.caja.count({
        where: { tipo: 'RUTA', activa: true, rutaId: { not: null } },
      }),
      this.prisma.caja.count({
        where: {
          tipo: 'RUTA',
          activa: true,
          rutaId: { not: null },
          NOT: {
            transacciones: {
              some: {
                tipoReferencia: 'CIERRE_RUTA',
                fechaTransaccion: { gte: inicioHoy, lte: finHoy },
              },
            },
          },
        },
      }),
      this.prisma.caja.count({
        where: {
          tipo: 'RUTA',
          activa: true,
          rutaId: { not: null },
          NOT: {
            transacciones: {
              some: {
                tipoReferencia: 'CIERRE_RUTA',
                fechaTransaccion: { gte: inicioHoy, lte: finHoy },
              },
            },
          },
        },
      }),
      this.prisma.caja.count({
        where: {
          tipo: 'RUTA',
          activa: true,
          rutaId: { not: null },
          transacciones: {
            some: {
              tipoReferencia: 'CIERRE_RUTA',
              fechaTransaccion: { gte: inicioHoy, lte: finHoy },
            },
          },
        },
      }),
      this.prisma.caja.count({ where: { activa: true } }),
      this.prisma.transaccion.aggregate({
        where: cuotaInicialIngresoWhere(inicioHoy, finHoy),
        _sum: { monto: true },
      }),
      this.prisma.transaccion.aggregate({
        where: cuotaInicialReversoWhere(inicioHoy, finHoy),
        _sum: { monto: true },
      }),
      this.prisma.transaccion.aggregate({
        where: cuotaInicialIngresoWhere(
          ledgerInicioAnterior,
          ledgerFinAnterior,
        ),
        _sum: { monto: true },
      }),
      this.prisma.transaccion.aggregate({
        where: cuotaInicialReversoWhere(
          ledgerInicioAnterior,
          ledgerFinAnterior,
        ),
        _sum: { monto: true },
      }),
      this.prisma.prestamo.aggregate({
        where: {
          eliminadoEn: null,
          saldoPendiente: { gt: 0 },
          estado: { notIn: ['BORRADOR', 'PENDIENTE_APROBACION', 'PAGADO'] },
        },
        _sum: { saldoPendiente: true },
      }),
    ]);

    const ingresosCajaLedger = Number(
      ingresosCajaHoyLedger._sum.debitAmount || 0,
    );
    const ingresosLedger =
      Number(ingresosHoyLedger._sum.creditAmount || 0) -
      Number(ingresosHoyLedger._sum.debitAmount || 0);
    const interesesLedger =
      Number(interesesHoyLedger._sum.creditAmount || 0) -
      Number(interesesHoyLedger._sum.debitAmount || 0);
    const moraLedger =
      Number(moraHoyLedger._sum.creditAmount || 0) -
      Number(moraHoyLedger._sum.debitAmount || 0);
    const otrosIngresosLedger =
      Number(otrosIngresosHoyLedger._sum.creditAmount || 0) -
      Number(otrosIngresosHoyLedger._sum.debitAmount || 0);
    const articulosLedger =
      Number(articulosHoyLedger._sum.creditAmount || 0) -
      Number(articulosHoyLedger._sum.debitAmount || 0);
    const egresosLedger =
      Number(gastosHoyLedger._sum.debitAmount || 0) -
      Number(gastosHoyLedger._sum.creditAmount || 0);
    const costosLedger =
      Number(costosHoyLedger._sum.debitAmount || 0) -
      Number(costosHoyLedger._sum.creditAmount || 0);
    const cobranzaLedger = Number(cobranzaHoyLedger._sum.debitAmount || 0);
    const cobranzaAyerLedgerVal = Number(
      cobranzaAyerLedger._sum.debitAmount || 0,
    );
    const ingresosAyerLedgerVal =
      Number(ingresosAyerLedger?._sum?.creditAmount || 0) -
      Number(ingresosAyerLedger?._sum?.debitAmount || 0);
    const egresosAyerLedgerVal =
      Number(gastosAyerLedger?._sum?.debitAmount || 0) -
      Number(gastosAyerLedger?._sum?.creditAmount || 0);
    const costosAyerLedgerVal =
      Number(costosAyerLedger?._sum?.debitAmount || 0) -
      Number(costosAyerLedger?._sum?.creditAmount || 0);
    const cuotaInicialLedger =
      Number(cuotaInicialHoyIngresoAggLedger._sum.monto || 0) -
      Number(cuotaInicialHoyReversoAggLedger._sum.monto || 0);
    const cuotaInicialAyerLedgerVal =
      Number(cuotaInicialAyerIngresoAggLedger._sum.monto || 0) -
      Number(cuotaInicialAyerReversoAggLedger._sum.monto || 0);
    const capitalEnCallePrestamos = Number(
      carteraActivaPrestamos._sum.saldoPendiente || 0,
    );
    const deudaCobradorLedgerVal =
      Number(deudaCobradorLedger._sum.debitAmount || 0) -
      Number(deudaCobradorLedger._sum.creditAmount || 0);

    const calcularDiferenciaLedger = (actual: number, anterior: number) => {
      if (anterior === 0) return actual > 0 ? 100 : 0;
      return Number((((actual - anterior) / anterior) * 100).toFixed(2));
    };

    // ── Provisión de Cartera ───────────────────────────────────────────────────
    // Calculada sobre el saldo pendiente ACTUAL de préstamos en distintos
    // estados de incumplimiento (independiente del rango de fechas del reporte).
    // Tasas estándar para microcréditos Colombia:
    //   EN_MORA     → 20 %  (1-90 días, en recuperación)
    //   INCUMPLIDO  → 60 %  (90-180 días, alto riesgo)
    //   PERDIDA     → 100 % (>180 días / irrecuperable)
    const { startDate: hoyInicioProvisionBogota } = getBogotaStartEndOfDay(
      new Date(),
    );
    const cuotaVencidaOperativaScope: Prisma.PrestamoWhereInput = {
      cuotas: {
        some: {
          estado: {
            in: [
              EstadoCuota.PENDIENTE,
              EstadoCuota.PARCIAL,
              EstadoCuota.VENCIDA,
            ],
          },
          OR: [
            {
              fechaVencimientoProrroga: null,
              fechaVencimiento: { lt: hoyInicioProvisionBogota },
            },
            {
              fechaVencimientoProrroga: { lt: hoyInicioProvisionBogota },
            },
          ],
        },
      },
    };
    const carteraEnMoraWhere: Prisma.PrestamoWhereInput = {
      eliminadoEn: null,
      saldoPendiente: { gt: 0 },
      estado: {
        notIn: [
          EstadoPrestamo.BORRADOR,
          EstadoPrestamo.PENDIENTE_APROBACION,
          EstadoPrestamo.PAGADO,
          EstadoPrestamo.INCUMPLIDO,
          EstadoPrestamo.PERDIDA,
        ],
      },
      OR: [{ estado: EstadoPrestamo.EN_MORA }, cuotaVencidaOperativaScope],
    };

    const [carteraEnMoraAgg, carteraIncumplidaAgg, carteraPerdidaAgg] =
      await Promise.all([
        this.prisma.prestamo.aggregate({
          where: carteraEnMoraWhere,
          _sum: { saldoPendiente: true, monto: true, capitalPagado: true },
        }),
        this.prisma.prestamo.aggregate({
          where: { estado: EstadoPrestamo.INCUMPLIDO, eliminadoEn: null },
          _sum: { saldoPendiente: true, monto: true, capitalPagado: true },
        }),
        this.prisma.prestamo.aggregate({
          where: { estado: EstadoPrestamo.PERDIDA, eliminadoEn: null },
          _sum: { saldoPendiente: true, monto: true, capitalPagado: true },
        }),
      ]);

    const saldoEnMora = Number(carteraEnMoraAgg._sum.saldoPendiente || 0);
    const saldoIncumplido = Number(
      carteraIncumplidaAgg._sum.saldoPendiente || 0,
    );
    const saldoPerdida = Number(carteraPerdidaAgg._sum.saldoPendiente || 0);
    const cartaraTotalMora = saldoEnMora + saldoIncumplido + saldoPerdida;

    // La provision cubre el riesgo de no recuperar lo PRESTADO, asi que la base
    // es el capital expuesto (monto - capital ya pagado), no el saldo total.
    // Antes se calculaba sobre saldoPendiente, que incluye el interes todavia no
    // devengado: se reservaba plata contra un ingreso que nunca se reconocio, y
    // eso inflaba la perdida. El interes se gana con el tiempo; si no se cobra,
    // simplemente no se registra como ingreso, no hace falta provisionarlo.
    const capitalEnRiesgo = (agg: {
      _sum: { monto: unknown; capitalPagado: unknown };
    }) =>
      Math.max(
        0,
        Number(agg._sum.monto || 0) - Number(agg._sum.capitalPagado || 0),
      );

    const capitalEnMora = capitalEnRiesgo(carteraEnMoraAgg);
    const capitalIncumplido = capitalEnRiesgo(carteraIncumplidaAgg);
    const capitalPerdida = capitalEnRiesgo(carteraPerdidaAgg);

    const provisionEnMora = capitalEnMora * 0.2;
    const provisionIncumplida = capitalIncumplido * 0.6;
    const provisionPerdida = capitalPerdida * 1.0;
    const provisionTotal =
      provisionEnMora + provisionIncumplida + provisionPerdida;

    // Gasto de provision DEL PERIODO.
    //
    // provisionTotal de arriba es un saldo: la reserva que hoy necesita toda la
    // cartera. Restarselo al resultado del periodo mezclaba un saldo acumulado
    // con un flujo, y hacia que el mismo importe se restara en Hoy, en Mes y en
    // Anio, y que se repitiera cada dia aunque no pasara nada nuevo.
    //
    // La reserva de un credito nace cuando se le vence la cuota impaga mas
    // antigua, asi que ese vencimiento decide a que periodo pertenece el gasto.
    const prestamosProvisionables = await this.prisma.prestamo.findMany({
      where: {
        OR: [
          carteraEnMoraWhere,
          { estado: EstadoPrestamo.INCUMPLIDO, eliminadoEn: null },
          { estado: EstadoPrestamo.PERDIDA, eliminadoEn: null },
        ],
      },
      select: {
        estado: true,
        monto: true,
        capitalPagado: true,
        cuotas: {
          where: {
            estado: {
              in: [
                EstadoCuota.PENDIENTE,
                EstadoCuota.PARCIAL,
                EstadoCuota.VENCIDA,
              ],
            },
          },
          orderBy: { fechaVencimiento: 'asc' },
          take: 1,
          select: { fechaVencimiento: true, fechaVencimientoProrroga: true },
        },
      },
    });

    const tasaProvision = (estado: EstadoPrestamo) =>
      estado === EstadoPrestamo.PERDIDA
        ? 1
        : estado === EstadoPrestamo.INCUMPLIDO
          ? 0.6
          : 0.2;

    const provisionPeriodo = prestamosProvisionables.reduce(
      (total, prestamo) => {
        const cuota = prestamo.cuotas[0];
        if (!cuota) return total;
        const vencimiento =
          cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento;
        if (vencimiento < inicioHoy || vencimiento > finHoy) return total;
        const capital = Math.max(
          0,
          Number(prestamo.monto) - Number(prestamo.capitalPagado),
        );
        return total + capital * tasaProvision(prestamo.estado);
      },
      0,
    );

    const esUnSoloDiaLedger = ledgerDuration < 24 * 60 * 60 * 1000;
    const porcentajeCierreLedger =
      totalRutasCountLedger > 0
        ? Math.round((consolidacionesHoyLedger / totalRutasCountLedger) * 100)
        : 0;
    const margenArticulosLedger = articulosLedger - costosLedger;
    const ingresosDevengadosLedger =
      interesesLedger + moraLedger + margenArticulosLedger;
    // Utilidad Operativa devengada = Interés + Mora + Margen de artículos − Gastos Operativos.
    // Aportes, inyecciones de capital y otros ingresos externos no son ganancia operativa.
    const utilidadOperativaLedger = ingresosDevengadosLedger - egresosLedger;
    // Utilidad Neta = Utilidad Operativa − Provisión de Cartera
    const utilidadNetaLedger = utilidadOperativaLedger - provisionPeriodo;

    return {
      // Ingreso de cartera del periodo. No incluye cartera futura, cuota inicial, artículos ni otros ingresos externos.
      ingresosHoy: ingresosLedger,
      // Entrada física de caja, útil para conciliación de efectivo.
      entradasCajaHoy: ingresosCajaLedger,
      // Ingreso contable devengado para margen/utilidad.
      ingresosDevengadosHoy: ingresosDevengadosLedger,
      egresosHoy: egresosLedger,
      costosVentasHoy: costosLedger,
      trasladosInternosHoy: 0,
      cuotaInicialHoy: cuotaInicialLedger,
      cobranzaHoy: cobranzaLedger,
      deudaCobradorHoy: deudaCobradorLedgerVal,
      margenArticulosHoy: margenArticulosLedger,
      ingresosArticulosHoy: articulosLedger,
      interesHoy: interesesLedger,
      moraHoy: moraLedger,
      otrosIngresosHoy: otrosIngresosLedger,
      utilidadOperativa: utilidadOperativaLedger,
      provisionCarteraEnMora: provisionEnMora,
      provisionCarteraIncumplida: provisionIncumplida,
      provisionCarteraPerdida: provisionPerdida,
      provisionCarteraTotal: provisionTotal,
      // Reserva que nacio en el periodo: es la que entra al resultado.
      // provisionCarteraTotal sigue siendo el saldo acumulado de la cartera.
      provisionCarteraPeriodo: provisionPeriodo,
      carteraTotalEnMora: cartaraTotalMora,
      saldoCarteraEnMora: saldoEnMora,
      saldoCarteraIncumplida: saldoIncumplido,
      saldoCarteraPerdida: saldoPerdida,
      utilidadReal: utilidadNetaLedger,
      gananciaNeta: utilidadNetaLedger,
      capitalEnCalle: capitalEnCallePrestamos,
      saldoCajas: Number(totalCajasLedger._sum.saldoActual || 0),
      cajasAbiertasCount: cajasAbiertasCountLedger,
      rutasTotales: totalRutasCountLedger,
      rutasAbiertas: rutasAbiertasCountLedger,
      rutasPendientesConsolidacion: rutasPendientesConsolidacionLedger,
      consolidacionesHoy: consolidacionesHoyLedger,
      porcentajeCierre: porcentajeCierreLedger,
      fecha: formatBogotaOffsetIso(inicioHoy),
      porcentajeIngresosVsAyer: esUnSoloDiaLedger
        ? calcularDiferenciaLedger(ingresosLedger, ingresosAyerLedgerVal)
        : null,
      porcentajeEgresosVsAyer: esUnSoloDiaLedger
        ? calcularDiferenciaLedger(
            egresosLedger + costosLedger,
            egresosAyerLedgerVal + costosAyerLedgerVal,
          )
        : null,
      porcentajeCobranzaVsAyer: esUnSoloDiaLedger
        ? calcularDiferenciaLedger(cobranzaLedger, cobranzaAyerLedgerVal)
        : null,
      porcentajeDeudaCobradorVsAyer: null,
      porcentajeMargenArticulosVsAyer: null,
      porcentajeTrasladosVsAyer: null,
      porcentajeCuotaInicialVsAyer: esUnSoloDiaLedger
        ? calcularDiferenciaLedger(
            cuotaInicialLedger,
            cuotaInicialAyerLedgerVal,
          )
        : null,
      esIngresoPositivo: esUnSoloDiaLedger
        ? ingresosLedger >= ingresosAyerLedgerVal
        : true,
      esEgresoPositivo: esUnSoloDiaLedger
        ? egresosLedger + costosLedger <=
          egresosAyerLedgerVal + costosAyerLedgerVal
        : true,
      esCobranzaPositivo: esUnSoloDiaLedger
        ? cobranzaLedger >= cobranzaAyerLedgerVal
        : true,
      esDeudaCobradorPositivo: true,
      esMargenArticulosPositivo: true,
      esTrasladoPositivo: true,
    };
  }

  // =====================
  // CIERRES
  // =====================

  async getHistorialCierres(
    filtros?: {
      tipo?: 'ARQUEO' | 'CONSOLIDACION';
      cajaId?: string;
      soloRutas?: boolean;
      estado?: 'CUADRADA' | 'DESCUADRADA';
      fechaInicio?: string;
      fechaFin?: string;
    },
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    // El supervisor ve solo los arqueos/cierres de SUS cajas (las de sus
    // rutas y la suya propia); antes el endpoint le devolvia el arqueo de
    // todas las cajas de la empresa.
    const ambitoCajas = this.scopeCajasPorActor(actor);
    const whereTransaccion: Prisma.TransaccionWhereInput = {};
    const whereArqueo: Prisma.ArqueoCajaWhereInput = {};
    // Igual: condiciones de Prisma sobre Transaccion, para un OR.
    const orTransaccion: Prisma.TransaccionWhereInput[] = [];
    const tipo = filtros?.tipo;
    if (!tipo || tipo === undefined) {
      orTransaccion.push({
        tipoReferencia: 'CONSOLIDACION',
        tipo: 'TRANSFERENCIA',
      });
      orTransaccion.push({ tipoReferencia: 'ARQUEO' });
      orTransaccion.push({ tipoReferencia: 'CIERRE_RUTA' });
    } else if (tipo === 'CONSOLIDACION') {
      orTransaccion.push({
        tipoReferencia: 'CONSOLIDACION',
        tipo: 'TRANSFERENCIA',
      });
    }
    whereTransaccion.OR = orTransaccion;
    if (Object.keys(ambitoCajas).length > 0) {
      whereTransaccion.caja = ambitoCajas;
      whereArqueo.caja = ambitoCajas;
    }
    if (filtros?.cajaId) {
      whereTransaccion.cajaId = filtros.cajaId;
      whereArqueo.cajaId = filtros.cajaId;
    }
    if (filtros?.fechaInicio || filtros?.fechaFin) {
      whereTransaccion.fechaTransaccion = {};
      whereArqueo.creadoEn = {};
      if (filtros.fechaInicio) {
        whereTransaccion.fechaTransaccion.gte = new Date(filtros.fechaInicio);
        whereArqueo.creadoEn.gte = new Date(filtros.fechaInicio);
      }
      if (filtros.fechaFin) {
        whereTransaccion.fechaTransaccion.lte = new Date(filtros.fechaFin);
        whereArqueo.creadoEn.lte = new Date(filtros.fechaFin);
      }
    }
    const [transacciones, arqueos] = await Promise.all([
      this.prisma.transaccion.findMany({
        where: whereTransaccion,
        include: {
          caja: { select: { nombre: true, tipo: true } },
          creadoPor: { select: { nombres: true, apellidos: true } },
        },
        orderBy: { fechaTransaccion: 'desc' },
        take: 100,
      }),
      tipo === undefined || tipo === 'ARQUEO'
        ? this.prisma.arqueoCaja.findMany({
            where: whereArqueo,
            include: {
              caja: true,
              responsable: { select: { nombres: true, apellidos: true } },
              creadoPor: { select: { nombres: true, apellidos: true } },
              recibidoPor: { select: { nombres: true, apellidos: true } },
            },
            orderBy: { creadoEn: 'desc' },
            take: 100,
          })
        : [],
    ]);

    let mapped: CierreHistorialItem[] = [];

    // Mapear las transacciones
    mapped = transacciones.map((t) => {
      if (t.tipoReferencia === 'ARQUEO') {
        let saldoSistema = 0;
        let efectivoReal = 0;
        let diferencia = Number(t.monto);
        try {
          const parts = (t.referenciaId || '').split('|');
          for (const p of parts) {
            const [k, v] = p.split(':');
            if (k === 'SS') saldoSistema = Number(v);
            if (k === 'ER') efectivoReal = Number(v);
            if (k === 'DF') diferencia = Number(v);
          }
        } catch (_) {
          void 0;
        }
        return {
          id: t.id,
          fecha: formatBogotaOffsetIso(t.fechaTransaccion),
          caja: t.caja.nombre,
          responsable: `${t.creadoPor.nombres} ${t.creadoPor.apellidos}`,
          saldoSistema,
          saldoReal: efectivoReal,
          diferencia,
          estado: diferencia === 0 ? 'CUADRADA' : 'DESCUADRADA',
          descripcion: t.descripcion,
          tipo: 'ARQUEO',
          referenciaId: t.referenciaId,
          cajaId: t.cajaId,
        };
      }
      if (t.tipoReferencia === 'CIERRE_RUTA') {
        let recaudo = Number(t.monto);
        let meta = 0;
        let efectividad = 0;
        let clientesFaltantes = 0;
        let saldoAlCierre = 0;
        let cobradorNombre = t.creadoPor
          ? `${t.creadoPor.nombres} ${t.creadoPor.apellidos}`
          : 'Sistema';
        try {
          const parts = (t.referenciaId || '').split('|');
          for (const p of parts) {
            const idx = p.indexOf(':');
            const k = p.slice(0, idx);
            const v = p.slice(idx + 1);
            if (k === 'RC') recaudo = Number(v);
            if (k === 'MT') meta = Number(v);
            if (k === 'EF') efectividad = Number(v);
            if (k === 'CF') clientesFaltantes = Number(v);
            if (k === 'SD') saldoAlCierre = Number(v);
            if (k === 'CO') cobradorNombre = v;
          }
        } catch (_) {
          void 0;
        }
        const deudaPorFaltantes =
          clientesFaltantes > 0
            ? Math.max(Number(meta || 0) - Number(recaudo || 0), 0)
            : 0;
        const descuadre = deudaPorFaltantes > 0 || saldoAlCierre > 0;
        return {
          id: t.id,
          fecha: formatBogotaOffsetIso(t.fechaTransaccion),
          caja: t.caja.nombre,
          cajaTipo: t.caja.tipo,
          responsable: cobradorNombre,
          saldoSistema: meta,
          saldoReal: recaudo,
          deudaFisica: saldoAlCierre,
          diferencia: recaudo - meta,
          estado: descuadre ? 'DESCUADRADA' : 'CUADRADA',
          descripcion: t.descripcion,
          tipo: 'CIERRE_RUTA',
          efectividad,
          clientesFaltantes,
          referenciaId: t.referenciaId,
          cajaId: t.cajaId,
        };
      }
      return {
        id: t.id,
        fecha: formatBogotaOffsetIso(t.fechaTransaccion),
        caja: t.caja.nombre,
        responsable: `${t.creadoPor.nombres} ${t.creadoPor.apellidos}`,
        saldoSistema: Number(t.monto),
        saldoReal: Number(t.monto),
        diferencia: 0,
        estado: 'CUADRADA',
        cajaTipo: t.caja.tipo,
        descripcion: t.descripcion,
        tipo: 'CONSOLIDACION',
        referenciaId: t.referenciaId,
        cajaId: t.cajaId,
      };
    });

    // Mapear los arqueos
    const mappedArqueos: CierreHistorialItem[] = arqueos.map((a) => {
      return {
        id: a.id,
        fecha: formatBogotaOffsetIso(a.creadoEn),
        fechaOperativa: a.fechaOperativa,
        caja: a.caja.nombre,
        cajaTipo: a.caja.tipo,
        responsable: a.responsable
          ? `${a.responsable.nombres} ${a.responsable.apellidos}`
          : null,
        creadoPor: a.creadoPor
          ? `${a.creadoPor.nombres} ${a.creadoPor.apellidos}`
          : null,
        recibidoPor: a.recibidoPor
          ? `${a.recibidoPor.nombres} ${a.recibidoPor.apellidos}`
          : null,
        saldoEsperado: Number(a.saldoEsperado),
        efectivoContado: Number(a.efectivoContado),
        diferencia: Number(a.diferencia),
        montoTransferido: Number(a.montoTransferido),
        tipoDiferencia: a.tipoDiferencia,
        estado:
          a.estado === 'CONFIRMADO'
            ? Number(a.diferencia) === 0
              ? 'CUADRADA'
              : 'DESCUADRADA'
            : 'PENDIENTE',
        descripcion: a.observaciones || 'Arqueo de caja',
        tipo: 'ARQUEO',
        numeroComprobanteTraslado: a.numeroComprobanteTraslado,
        journalEntryId: a.journalEntryId,
        cajaId: a.cajaId,
        rutaId: a.rutaId,
        // Incluir campos para el modal de detalle y la impresión
        cajaOrigen: {
          id: a.cajaId,
          nombre: a.caja.nombre,
          saldoAnterior: Number(a.saldoEsperado),
          salida: Number(a.saldoEsperado),
          saldoNuevo: Number(a.saldoEsperado) - Number(a.montoTransferido || 0),
        },
        cajaDestino: {
          nombre: 'Caja Principal',
          ingreso: Number(a.montoTransferido),
          saldoNuevo: null,
        },
      };
    });

    // Unir y ordenar por fecha descendente
    mapped = [...mapped, ...mappedArqueos]
      .sort((a, b) => {
        return new Date(b.fecha).getTime() - new Date(a.fecha).getTime();
      })
      .slice(0, 200);

    // Filtro opcional por estado
    if (filtros?.estado) {
      if (filtros.estado === 'DESCUADRADA') {
        mapped = mapped.filter((m) => m.estado === 'DESCUADRADA');
      } else if (filtros.estado === 'CUADRADA') {
        mapped = mapped.filter((m) => m.estado === 'CUADRADA');
      }
    }
    // Filtro opcional: solo cajas de rutas (cobradores)
    if (filtros?.soloRutas) {
      mapped = mapped.filter((m) => m.cajaTipo === 'RUTA');
    }
    return mapped;
  }

  private async assertNoOfflinePendienteAntesArqueo(
    // Solo se lee `responsableId`: se declara ese y nada mas. Pedir la Caja completa
    // obligaria a los llamadores a traerla entera para nada.
    caja: { responsableId?: string | null } | null | undefined,
    cierreTimestamp: Date,
  ) {
    // Guarda de tipo y no `.filter(Boolean)`: ese no estrecha, y el arreglo seguia
    // siendo `(string | null | undefined)[]` donde Prisma pide `string[]`. Es la tercera
    // vez que aparece este mismo patron en el repo.
    const usuarioIds = [caja?.responsableId].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    const pendingSyncCount = await this.prisma.colaSincronizacion.count({
      where: {
        estado: { in: ['PENDIENTE', 'ERROR', 'CONFLICTO'] },
        creadoEn: { lte: cierreTimestamp },
        ...(usuarioIds.length ? { usuarioCreadorId: { in: usuarioIds } } : {}),
      },
    });

    const pendingConflictCount = await this.prisma.syncConflict.count({
      where: {
        estadoResolucion: 'PENDIENTE',
        creadoEn: { lte: cierreTimestamp },
        ...(usuarioIds.length ? { creadoPorId: { in: usuarioIds } } : {}),
      },
    });

    if (pendingSyncCount > 0 || pendingConflictCount > 0) {
      throw new BadRequestException(
        `No se puede registrar el arqueo: existen ${pendingSyncCount + pendingConflictCount} registros offline/conflictos pendientes anteriores al cierre.`,
      );
    }
  }

  private async getCandidatosSobranteRuta(caja: Caja, cierreTimestamp: Date) {
    if (!caja?.rutaId) {
      return [];
    }

    const diaKey = getBogotaDayKey(cierreTimestamp);
    const { startDate: inicioHoy, endDate: finHoy } =
      getBogotaStartEndOfDayFromKey(diaKey);
    const inicioAyer = new Date(inicioHoy.getTime() - 86_400_000);

    const cuotas = await this.prisma.cuota.findMany({
      where: {
        fechaVencimiento: { gte: inicioAyer, lte: finHoy },
        estado: { in: ['PENDIENTE', 'VENCIDA', 'PARCIAL'] },
        prestamo: {
          estado: { in: ['ACTIVO', 'EN_MORA'] },
          eliminadoEn: null,
          rutaId: caja.rutaId,
        },
      },
      include: {
        prestamo: {
          select: {
            id: true,
            numeroPrestamo: true,
            cliente: {
              select: { id: true, nombres: true, apellidos: true },
            },
            pagos: {
              where: { reversion: null },
              orderBy: { fechaPago: 'desc' },
              take: 1,
              select: { fechaPago: true },
            },
          },
        },
      },
      orderBy: { fechaVencimiento: 'asc' },
      take: 25,
    });

    return cuotas
      .filter((cuota) => {
        const ultimoPago = cuota?.prestamo?.pagos?.[0]?.fechaPago;
        return (
          !ultimoPago || new Date(ultimoPago).getTime() < inicioHoy.getTime()
        );
      })
      .map((cuota) => ({
        cuotaId: cuota.id,
        numeroCuota: cuota.numeroCuota,
        fechaVencimiento: formatBogotaOffsetIso(cuota.fechaVencimiento),
        monto: Number(cuota.monto || 0),
        montoPagado: Number(cuota.montoPagado || 0),
        saldoCuota: Math.max(
          0,
          Number(cuota.monto || 0) - Number(cuota.montoPagado || 0),
        ),
        prestamoId: cuota.prestamo.id,
        numeroPrestamo: cuota.prestamo.numeroPrestamo,
        clienteId: cuota.prestamo.cliente.id,
        cliente:
          `${cuota.prestamo.cliente.nombres} ${cuota.prestamo.cliente.apellidos}`.trim(),
      }));
  }

  async registrarArqueo(
    cajaId: string,
    data: {
      efectivoReal: number;
      saldoSistema: number;
      diferencia: number;
      observaciones?: string;
    },
    userId: string,
  ) {
    const caja = await this.prisma.caja.findUnique({ where: { id: cajaId } });
    if (!caja) throw new NotFoundException('Caja no encontrada');

    // El arqueo es un ajuste de dinero real: el sistema NO puede fiarse del
    // `diferencia`/`saldoSistema` que manda el cliente — con esos campos un
    // rol de oficina podia crear un INGRESO o EGRESO arbitrario en cualquier
    // caja. El efectivo contado si es dato del arqueador (es lo que hay en el
    // cajon), pero la diferencia se calcula aqui contra el saldo real.
    const efectivoReal = Number(data.efectivoReal);
    const saldoSistema = Number(caja.saldoActual);
    if (!Number.isFinite(efectivoReal) || efectivoReal < 0) {
      throw new BadRequestException('El efectivo contado debe ser un número mayor o igual a cero.');
    }
    if (!Number.isFinite(saldoSistema)) {
      throw new BadRequestException('La caja no tiene un saldo válido para arquear.');
    }
    const diferencia = efectivoReal - saldoSistema;

    const cierreTimestamp = new Date();
    await this.assertNoOfflinePendienteAntesArqueo(caja, cierreTimestamp);

    const montoAjuste = Math.abs(diferencia);
    const referenciaId = `SS:${saldoSistema}|ER:${efectivoReal}|DF:${diferencia}`;
    const descripcionBase = 'Arqueo de Caja';
    const descripcion = data.observaciones
      ? `${descripcionBase}: ${data.observaciones}`
      : descripcionBase;

    // Si no hay diferencia, registramos evento neutro para historial (monto 0)
    if (montoAjuste === 0) {
      return this.prisma.$transaction(async (tx) => {
        const transaccion = await tx.transaccion.create({
          data: {
            numeroTransaccion: this.generarNumeroTransaccion('ARQ'),
            cajaId,
            tipo: TipoTransaccion.TRANSFERENCIA,
            monto: 0,
            descripcion,
            creadoPorId: userId,
            tipoReferencia: 'ARQUEO',
            referenciaId,
          },
        });
        await this.auditarContable(tx, {
          usuarioId: userId,
          accion: 'ARQUEO_REGISTRADO',
          entidad: 'Caja',
          entidadId: cajaId,
          datosNuevos: {
            transaccionId: transaccion.id,
            efectivoReal,
            saldoSistema,
            diferencia: 0,
            observaciones: data.observaciones ?? null,
          },
        });
        return transaccion;
      });
    }

    const candidatosSobrante =
      diferencia > 0
        ? await this.getCandidatosSobranteRuta(caja, cierreTimestamp)
        : [];

    // Con diferencia: registrar ajuste como ingreso/egreso para cuadrar
    const tipoAjuste =
      diferencia > 0
        ? TipoTransaccion.INGRESO
        : TipoTransaccion.EGRESO;

    return this.prisma.$transaction(async (tx) => {
      // 1. Crear transacción histórica
      const transaccion = await tx.transaccion.create({
        data: {
          numeroTransaccion: this.generarNumeroTransaccion('ARQ'),
          cajaId,
          tipo: tipoAjuste,
          monto: montoAjuste,
          descripcion,
          creadoPorId: userId,
          tipoReferencia: 'ARQUEO',
          referenciaId,
        },
      });

      // 2. Registrar asiento contable y ajustar saldo
      await this.ledgerService.registrarArqueoDescuadre(
        {
          arqueoId: transaccion.id,
          diferencia,
          cajaId,
          createdBy: userId,
        },
        tx,
      );

      await this.auditarContable(tx, {
        usuarioId: userId,
        accion: 'ARQUEO_REGISTRADO',
        entidad: 'Caja',
        entidadId: cajaId,
        datosNuevos: {
          transaccionId: transaccion.id,
          efectivoReal,
          saldoSistema,
          diferencia,
          tipoAjuste,
          observaciones: data.observaciones ?? null,
        },
      });

      return {
        ...transaccion,
        ...(diferencia > 0
          ? {
              alertaSobrante: {
                mensaje:
                  'Hay sobrante de efectivo. Revise posibles clientes en mora reciente de esta ruta.',
                candidatos: candidatosSobrante,
              },
            }
          : {}),
      };
    });
  }

  // =====================
  // GASTOS
  // =====================

  private presentarGasto(
    g: Prisma.GastoGetPayload<{ include: typeof relacionesDeGasto }>,
    registradoPor: { id: string; nombres: string; apellidos: string } | null,
  ) {
    return {
      id: g.id,
      numero: g.numeroGasto,
      fecha: formatBogotaOffsetIso(g.fechaGasto),
      tipo: g.tipoGasto,
      monto: Number(g.monto),
      descripcion: g.descripcion,
      cobradorId: g.cobradorId,
      cobrador: `${g.cobrador.nombres} ${g.cobrador.apellidos}`,
      registradoPor,
      ruta: g.ruta?.nombre || 'Sin ruta',
      caja: g.caja.nombre,
      categoriaId: g.categoriaId || null,
      categoria: g.categoria?.nombre || null,
      estado: g.estadoAprobacion,
      esProvisional: g.esProvisional,
      resultadoRevisionGasto: g.resultadoRevisionGasto,
    };
  }

  async getGastos(
    filtros: {
      rutaId?: string;
      estado?: string;
      page?: number;
      limit?: number;
      fechaInicio?: string;
      fechaFin?: string;
      esProvisional?: boolean;
      search?: string;
    },
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const { page = 1, limit = 50 } = filtros;
    const skip = (page - 1) * limit;

    const where = this.whereDeGastos(filtros, actor);

    const [gastos, total, agregado] = await Promise.all([
      this.prisma.gasto.findMany({
        where,
        skip,
        take: limit,
        include: relacionesDeGasto,
        // Desempate por id: dos gastos con la misma fecha no pueden
        // saltarse ni repetirse entre páginas.
        orderBy: [{ fechaGasto: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.gasto.count({ where }),
      // Suma del conjunto filtrado completo, para que el total de la
      // pantalla hable de todos los gastos y no solo de la página.
      this.prisma.gasto.aggregate({ where, _sum: { monto: true } }),
    ]);

    /**
     * Quien registro el gasto de verdad. `Gasto.cobradorId` es el cobrador
     * de la ruta —el gasto se le imputa a el— aunque lo haya digitado oficina
     * o el supervisor. El actor real quedo en la transaccion de egreso
     * (`creadoPorId`), que referencia el gasto por id directo o con el
     * prefijo 'PROVISIONAL:' mientras espera aprobacion.
     */
    const registradosPor = await this.registradosPorDeGastos(gastos);

    return {
      data: gastos.map((g) => this.presentarGasto(g, registradosPor.get(g.id) ?? null)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      totales: { montoTotal: Number(agregado._sum.monto ?? 0) },
    };
  }

  /**
   * Gastos agrupados por cobrador para la pestaña «Gastos» del historial:
   * la pantalla muestra un bloque por cobrador con su total y sus gastos
   * más recientes, y pagina por GRUPOS (no por gastos sueltos) para que el
   * agrupamiento y los subtotales sigan siendo del conjunto filtrado
   * completo.
   *
   * `total` del meta cuenta grupos; `totales` resume TODOS los gastos que
   * cumplen los filtros (monto y cantidad), no solo los de la página.
   */
  async getGastosPorCobrador(
    filtros: {
      rutaId?: string;
      estado?: string;
      fechaInicio?: string;
      fechaFin?: string;
      esProvisional?: boolean;
      search?: string;
      page?: number;
      limit?: number;
    },
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const page = Math.max(1, Number(filtros.page) || 1);
    const limit = Math.min(Math.max(1, Number(filtros.limit) || 10), 50);
    const skip = (page - 1) * limit;
    const where = this.whereDeGastos(filtros, actor);

    const [todosLosGrupos, agregado] = await Promise.all([
      this.prisma.gasto.groupBy({
        by: ['cobradorId'],
        where,
        _count: { _all: true, rutaId: true },
        _min: { rutaId: true },
        _max: { rutaId: true },
        _sum: { monto: true },
        // Orden determinista: mayor total primero, y el id desempata.
        orderBy: [{ _sum: { monto: 'desc' } }, { cobradorId: 'asc' }],
      }),
      this.prisma.gasto.aggregate({
        where,
        _sum: { monto: true },
        _count: { _all: true },
      }),
    ]);

    const totalGrupos = todosLosGrupos.length;
    const grupos = todosLosGrupos.slice(skip, skip + limit);

    /**
     * Los gastos de cada grupo de la página, acotados a los 10 más
     * recientes: la pantalla pinta como máximo 5 y el «+N más» usa el
     * `count` del grupo, que sí es el total real.
     */
    const gastosPorGrupo = await Promise.all(
      grupos.map((grupo) =>
        this.prisma.gasto.findMany({
          where: { AND: [where, { cobradorId: grupo.cobradorId }] },
          include: relacionesDeGasto,
          orderBy: [{ fechaGasto: 'desc' }, { id: 'desc' }],
          take: 10,
        }),
      ),
    );

    const todosLosGastos = gastosPorGrupo.flat();
    const registradosPor = await this.registradosPorDeGastos(todosLosGastos);

    const data = grupos.map((grupo, indice) => {
      const gastos = gastosPorGrupo[indice];
      const primero = gastos[0];
      // El detalle está truncado; la ruta del último gasto no representa al grupo.
      const mezclaRutas = grupo._min.rutaId !== grupo._max.rutaId ||
        (grupo._count.rutaId > 0 && grupo._count.rutaId < grupo._count._all);
      return {
        cobradorId: grupo.cobradorId,
        cobrador: primero
          ? `${primero.cobrador.nombres} ${primero.cobrador.apellidos}`
          : grupo.cobradorId,
        ruta: mezclaRutas ? 'Varias rutas' : primero?.ruta?.nombre || 'Sin ruta',
        total: Number(grupo._sum.monto ?? 0),
        count: grupo._count._all,
        gastos: gastos.map((g) => this.presentarGasto(g, registradosPor.get(g.id) ?? null)),
      };
    });

    return {
      data,
      meta: {
        total: totalGrupos,
        page,
        limit,
        totalPages: Math.ceil(totalGrupos / limit),
      },
      totales: {
        montoTotal: Number(agregado._sum.monto ?? 0),
        registros: agregado._count._all,
      },
    };
  }

  private whereDeGastos(
    filtros: {
      rutaId?: string;
      estado?: string;
      fechaInicio?: string;
      fechaFin?: string;
      esProvisional?: boolean;
      search?: string;
    },
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Prisma.GastoWhereInput {
    const { rutaId, estado, fechaInicio, fechaFin, esProvisional, search } = filtros;
    const where: Prisma.GastoWhereInput = {};
    // El supervisor solo ve los gastos de las rutas que supervisa; antes el
    // endpoint le devolvia la cartera de gastos de toda la empresa.
    if (String(actor?.rol || '').toUpperCase() === RolUsuario.SUPERVISOR) {
      where.ruta = actor?.id
        ? { supervisorId: actor.id }
        : { id: '__SIN_ACTOR__' };
    }
    if (rutaId) where.rutaId = rutaId;
    if (estado) {
      // Mismo caso: texto de la query hacia un enum de Prisma.
      const estadoValido = unoDeLosPermitidos(
        estado,
        Object.values(EstadoAprobacion),
      );
      if (estadoValido) where.estadoAprobacion = estadoValido;
    }
    if (esProvisional !== undefined) where.esProvisional = esProvisional;
    Object.assign(where, this.rangoFechasGasto(fechaInicio, fechaFin));

    // Cada palabra del texto contra `busquedaNorm` (número, descripción,
    // cobrador, ruta o categoría), ya normalizado en la base.
    const busqueda = tokensNormalizadosDeBusqueda(String(search || ''));
    if (busqueda.length > 0) {
      const condiciones = busqueda.map((token) => ({
        OR: [
          { busquedaNorm: { contains: token } },
          { cobrador: { busquedaNorm: { contains: token } } },
          { ruta: { busquedaNorm: { contains: token } } },
          { categoria: { busquedaNorm: { contains: token } } },
        ],
      }));
      const previas: Prisma.GastoWhereInput[] = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [...previas, ...condiciones];
    }
    return where;
  }

  /** AAAA-MM-DD es día Bogotá, no medianoche UTC (que sería el día anterior). */
  private rangoFechasGasto(
    fechaInicio?: string,
    fechaFin?: string,
  ): Prisma.GastoWhereInput {
    if (!fechaInicio && !fechaFin) return {};
    const fechaGasto: Prisma.DateTimeFilter = {};
    if (fechaInicio) {
      const startKey = /^\d{4}-\d{2}-\d{2}$/.test(fechaInicio)
        ? fechaInicio
        : getBogotaDayKey(new Date(fechaInicio));
      fechaGasto.gte = getBogotaStartEndOfDayFromKey(startKey).startDate;
    }
    if (fechaFin) {
      const endKey = /^\d{4}-\d{2}-\d{2}$/.test(fechaFin)
        ? fechaFin
        : getBogotaDayKey(new Date(fechaFin));
      fechaGasto.lte = getBogotaStartEndOfDayFromKey(endKey).endDate;
    }
    return { fechaGasto };
  }

  private async registradosPorDeGastos(
    gastos: Array<{ id: string }>,
  ): Promise<Map<string, { id: string; nombres: string; apellidos: string }>> {
    const idsGasto = gastos.map((g) => g.id);
    const registradosPor = new Map<
      string,
      { id: string; nombres: string; apellidos: string }
    >();
    if (!idsGasto.length) return registradosPor;

    const transaccionesGasto = await this.prisma.transaccion.findMany({
      where: {
        tipo: 'EGRESO',
        tipoReferencia: { in: ['GASTO', 'GASTO_PROVISIONAL'] },
        referenciaId: {
          in: [...idsGasto, ...idsGasto.map((id) => `PROVISIONAL:${id}`)],
        },
      },
      select: {
        referenciaId: true,
        creadoPor: {
          select: { id: true, nombres: true, apellidos: true },
        },
      },
    });
    for (const tx of transaccionesGasto) {
      if (!tx.referenciaId || !tx.creadoPor) continue;
      const gastoId = tx.referenciaId.replace(/^PROVISIONAL:/, '');
      if (!registradosPor.has(gastoId)) {
        registradosPor.set(gastoId, tx.creadoPor);
      }
    }
    return registradosPor;
  }

  async exportAccountingReport(
    format: 'excel' | 'pdf',
  ): Promise<{ data: Buffer; contentType: string; filename: string }> {
    const [cajas, journalEntries] = await Promise.all([
      this.prisma.caja.findMany({
        where: { activa: true },
        include: {
          responsable: { select: { nombres: true, apellidos: true } },
          ruta: { select: { nombre: true } },
        },
        orderBy: { creadoEn: 'desc' },
      }),
      this.prisma.journalEntry.findMany({
        include: {
          lines: {
            include: {
              account: { select: { name: true } },
            },
            orderBy: { accountCode: 'asc' },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 500,
      }),
    ]);

    const usuarioIds = [
      ...new Set(
        journalEntries.map((entry) => entry.createdBy).filter(Boolean),
      ),
    ];
    const cajaIds = [
      ...new Set(
        journalEntries
          .flatMap((entry) => entry.lines || [])
          .map((line) => line.cajaId)
          .filter((cajaId): cajaId is string => Boolean(cajaId)),
      ),
    ];

    const [usuarios, cajasMovimientos] = await Promise.all([
      usuarioIds.length
        ? this.prisma.usuario.findMany({
            where: { id: { in: usuarioIds } },
            select: { id: true, nombres: true, apellidos: true },
          })
        : Promise.resolve([]),
      cajaIds.length
        ? this.prisma.caja.findMany({
            where: { id: { in: cajaIds } },
            select: { id: true, nombre: true, tipo: true },
          })
        : Promise.resolve([]),
    ]);

    const usuariosMap = new Map(
      usuarios.map((u): [string, string] => [
        u.id,
        `${u.nombres} ${u.apellidos}`,
      ]),
    );
    const cajasMap = new Map<
      string,
      { id: string; nombre: string; tipo: TipoCaja }
    >(
      cajasMovimientos.map(
        (c): [string, { id: string; nombre: string; tipo: TipoCaja }] => [
          c.id,
          c,
        ],
      ),
    );

    const fecha = getBogotaDayKey(new Date());

    const filasCjas: CajaRow[] = cajas.map((c) => ({
      nombre: c.nombre,
      codigo: c.codigo,
      tipo: c.tipo,
      responsable: c.responsable
        ? `${c.responsable.nombres} ${c.responsable.apellidos}`
        : 'Sin asignar',
      ruta: c.ruta?.nombre || 'N/A',
      saldo: Number(c.saldoActual),
      tipoCaja:
        c.tipo === 'RUTA' && !c.rutaId
          ? 'SUPERVISOR'
          : c.tipo === 'RUTA'
            ? 'COBRADOR'
            : c.codigo === 'CAJA-PRINCIPAL'
              ? 'PRINCIPAL'
              : 'EMPRESA',
    }));

    const filasTransacciones: TransaccionRow[] = journalEntries.map((entry) => {
      const totalDebito = (entry.lines || []).reduce(
        (sum: number, line) => sum + Number(line.debitAmount || 0),
        0,
      );
      const cajasEntry = (entry.lines || [])
        .map((line) => (line.cajaId ? cajasMap.get(line.cajaId)?.nombre : null))
        .filter(Boolean);
      const cuentas = (entry.lines || [])
        .map((line) => `${line.accountCode} ${line.account?.name || ''}`.trim())
        .join(' / ');

      return {
        fecha: entry.fechaContable ?? entry.createdAt,
        tipo: entry.referenceType,
        monto: totalDebito,
        descripcion: entry.description || cuentas,
        caja: [...new Set(cajasEntry)].join(', '),
        usuario: usuariosMap.get(entry.createdBy) || entry.createdBy || '',
        tipoCaja: '',
        estadoAprobacion: 'APROBADO',
        metodoPago: '',
      };
    });

    if (format === 'excel')
      return generarExcelContable(filasCjas, filasTransacciones, fecha);
    if (format === 'pdf')
      return generarPDFContable(filasCjas, filasTransacciones, fecha);

    throw new BadRequestException(
      `Formato de exportacion no valido: ${format ?? 'ninguno'}. Use "excel" o "pdf".`,
    );
  }

  async exportGastos(
    format: 'excel' | 'pdf',
    filters: {
      rutaId?: string;
      fechaInicio?: string;
      fechaFin?: string;
      search?: string;
    },
  ): Promise<{ data: Buffer; contentType: string; filename: string }> {
    // Mismo `where` del listado: ruta, período y búsqueda por palabras.
    const where = this.whereDeGastos({
      rutaId: filters.rutaId,
      fechaInicio: filters.fechaInicio,
      fechaFin: filters.fechaFin,
      search: filters.search,
    });

    /**
     * Lotes de 2.000 hasta agotar el conjunto filtrado: antes `take: 5000`
     * cortaba en silencio cualquier exportación más grande.
     */
    type GastoExport = Prisma.GastoGetPayload<{
      include: {
        cobrador: { select: { nombres: true; apellidos: true } };
        ruta: { select: { nombre: true } };
        categoria: { select: { nombre: true } };
      };
    }>;
    const gastos: GastoExport[] = [];
    const TAMANO_LOTE = 2000;
    for (let salto = 0; ; salto += TAMANO_LOTE) {
      const lote = await this.prisma.gasto.findMany({
        where,
        include: {
          cobrador: { select: { nombres: true, apellidos: true } },
          ruta: { select: { nombre: true } },
          categoria: { select: { nombre: true } },
        },
        orderBy: [{ fechaGasto: 'desc' }, { id: 'desc' }],
        skip: salto,
        take: TAMANO_LOTE,
      });
      gastos.push(...lote);
      if (lote.length < TAMANO_LOTE) break;
    }

    const filasGastos: GastoRow[] = gastos.map((g) => ({
      numero: g.numeroGasto,
      fecha: formatBogotaOffsetIso(g.fechaGasto),
      cobrador: `${g.cobrador.nombres} ${g.cobrador.apellidos}`,
      ruta: g.ruta?.nombre || 'Sin ruta',
      tipo: g.tipoGasto,
      categoria: g.categoria?.nombre || null,
      descripcion: g.descripcion,
      monto: Number(g.monto),
      estado: g.estadoAprobacion,
    }));

    const totales: GastosTotales = {
      totalGastos: filasGastos.reduce((sum, g) => sum + g.monto, 0),
      cantidadGastos: filasGastos.length,
      totalOperativos: filasGastos
        .filter((g) => g.tipo === 'OPERATIVO')
        .reduce((sum, g) => sum + g.monto, 0),
      totalPersonales: filasGastos
        .filter((g) => g.tipo === 'PERSONAL')
        .reduce((sum, g) => sum + g.monto, 0),
    };

    const fecha = getBogotaDayKey(new Date());

    if (format === 'excel')
      return generarExcelGastos(filasGastos, totales, fecha);
    if (format === 'pdf') return generarPDFGastos(filasGastos, totales, fecha);

    throw new BadRequestException(
      `Formato de exportacion no valido: ${format ?? 'ninguno'}. Use "excel" o "pdf".`,
    );
  }

  /**
   * =====================================================
   * DEUDAS DE COBRADORES
   * =====================================================
   * Consolida las deudas de cada cobrador a nivel de persona,
   * no de caja. Las fuentes son:
   *   1. Gastos con tipoGasto = 'PERSONAL' aprobados (adelantos de nómina).
   *   2. Diferencias negativas en arqueos (diferencia < 0 = cobrador debe plata).
   * =====================================================
   */
  async getDeudoresCobrador() {
    const debtLines = await this.prisma.journalLine.findMany({
      where: { accountCode: { startsWith: '1.4' } },
      include: {
        journalEntry: {
          select: {
            id: true,
            referenceType: true,
            referenceId: true,
            description: true,
            createdAt: true,
            fechaContable: true,
          },
        },
      },
      orderBy: { journalEntry: { createdAt: 'desc' } },
    });

    // También buscar deudas registradas directamente en Transaccion (cierre de ruta vía gateway)
    // Incluye CIERRE_RUTA para capturar cierres previos que no generaron DEUDA_COBRADOR
    const deudaTransacciones = await this.prisma.transaccion.findMany({
      where: {
        tipoReferencia: {
          in: ['DEUDA_COBRADOR', 'ABONO_DEUDA', 'CIERRE_RUTA'],
        },
      },
      select: {
        id: true,
        cajaId: true,
        monto: true,
        descripcion: true,
        tipoReferencia: true,
        referenciaId: true,
        fechaTransaccion: true,
        tipo: true,
        caja: {
          select: {
            ruta: { select: { cobradorId: true } },
            responsable: { select: { id: true, rol: true } },
          },
        },
      },
      orderBy: { fechaTransaccion: 'desc' },
    });

    const deudaMap = new Map<
      string,
      { descuadres: number; gastosPersonales: number; totalEventos: number }
    >();
    const eventosMap = new Map<
      string,
      Array<{
        id: string;
        tipoReferencia: string;
        monto: number;
        fecha: Date;
        cajaId: string;
        referenciaId?: string;
        descripcion?: string;
      }>
    >();

    const ensureDebt = (cobradorId: string) => {
      const prev = deudaMap.get(cobradorId) || {
        descuadres: 0,
        gastosPersonales: 0,
        totalEventos: 0,
      };
      deudaMap.set(cobradorId, prev);
      return prev;
    };

    // 1. Procesar líneas del ledger (flujo contable normal)
    if (debtLines.length > 0) {
      const arqueoReferenceIds = [
        ...new Set(
          debtLines
            .filter((line) => line.journalEntry?.referenceType === 'ARQUEO')
            .map((line) => line.journalEntry?.referenceId)
            .filter(Boolean),
        ),
      ];

      const arqueoTransacciones = arqueoReferenceIds.length
        ? await this.prisma.transaccion.findMany({
            where: { id: { in: arqueoReferenceIds } },
            select: {
              id: true,
              cajaId: true,
              descripcion: true,
              caja: {
                select: {
                  ruta: { select: { cobradorId: true } },
                  responsableId: true,
                  responsable: { select: { id: true, rol: true } },
                },
              },
            },
          })
        : [];

      const transaccionMap = new Map(arqueoTransacciones.map((t) => [t.id, t]));

      for (const line of debtLines) {
        const entry = line.journalEntry;
        if (!entry) continue;

        let cobradorId: string | null = null;
        let cajaId = '';
        let descripcion = entry.description || '';

        if (entry.referenceType === 'ABONO_DEUDA') {
          cobradorId = String(entry.referenceId || '').split('|')[0] || null;
        } else if (entry.referenceType === 'ARQUEO') {
          const trx = transaccionMap.get(entry.referenceId);
          cobradorId =
            trx?.caja?.ruta?.cobradorId ||
            (trx?.caja?.responsable?.rol === 'SUPERVISOR'
              ? trx.caja.responsableId
              : null);
          cajaId = trx?.cajaId || '';
          descripcion = descripcion || trx?.descripcion || '';
        }

        if (!cobradorId) continue;

        const debit = Number(line.debitAmount || 0);
        const credit = Number(line.creditAmount || 0);
        const delta = debit - credit;
        const prev = ensureDebt(cobradorId);
        prev.descuadres += delta;
        prev.totalEventos += 1;
        deudaMap.set(cobradorId, prev);

        const arr = eventosMap.get(cobradorId) || [];
        arr.push({
          id: entry.id,
          tipoReferencia: String(entry.referenceType),
          monto: Math.abs(delta),
          fecha: entry.fechaContable ?? entry.createdAt,
          cajaId,
          referenciaId: entry.referenceId,
          descripcion,
        });
        eventosMap.set(cobradorId, arr);
      }
    }

    // 2. Procesar transacciones directas de DEUDA_COBRADOR / ABONO_DEUDA / CIERRE_RUTA
    // Solo contar las que NO tienen entrada correspondiente en el ledger (evitar doble conteo)
    // Aqui habia una comparacion IMPOSIBLE, y la destapo el compilador al quitar el
    // `(line: any)`: `referenceType === 'DEUDA_COBRADOR'`. Ese valor no existe en el enum
    // `ReferenceTypeContable` (PAGO, DESEMBOLSO, GASTO, VENTA_ARTICULO, BASE,
    // CONSOLIDACION, ARQUEO, ABONO_DEUDA, APERTURA, AJUSTE, CASTIGO_CARTERA, INGRESO,
    // EGRESO). Donde si existe es en `Transaccion.tipoReferencia`, que es texto libre: son
    // DOS campos con nombres parecidos y la comparacion se escribio contra el que no era.
    // Solo la segunda mitad podia cumplirse.
    //
    // OJO, queda una pregunta que no se resuelve leyendo: `debtLines` trae TODAS las
    // lineas de cuentas 1.4, con cualquier referenceType. Si la CREACION de una deuda
    // tambien se asienta en el ledger —con AJUSTE, EGRESO o el que sea—, su referenciaId
    // no entra en este Set y la transaccion directa equivalente se cuenta por segunda vez.
    // Hay que confirmar con que tipo se asienta una deuda para saber si hay doble conteo o
    // si esta mitad solo sobraba.
    const ledgerRefIds = new Set(
      debtLines
        .filter((line) => line.journalEntry?.referenceType === 'ABONO_DEUDA')
        .map((line) => line.journalEntry?.referenceId)
        .filter(Boolean),
    );

    // Track which CIERRE_RUTA ids already have a corresponding DEUDA_COBRADOR (avoid double count)
    const cierreIdsConDeuda = new Set(
      deudaTransacciones
        .filter(
          (t) =>
            String(t.tipoReferencia) === 'DEUDA_COBRADOR' && t.referenciaId,
        )
        .map((t) => {
          // Extraer el referenciaId del cierre del campo DD del DEUDA_COBRADOR
          const match = String(t.referenciaId || '').match(
            /DD:\d+\|SD:\d+\|FD:\d+\|(.+)/,
          );
          return match ? match[1] : null;
        })
        .filter(Boolean),
    );

    // Obtener saldos actuales de cajas de ruta activas de cada cobrador
    const cajasRuta = await this.prisma.caja.findMany({
      where: { tipo: 'RUTA', activa: true },
      select: {
        id: true,
        saldoActual: true,
        responsableId: true,
        responsable: {
          select: {
            id: true,
            rol: true,
          },
        },
        ruta: {
          select: {
            cobradorId: true,
          },
        },
      },
    });

    const processedReferences = new Set<string>();
    const cajasProcesadas = new Set<string>();

    for (const trx of deudaTransacciones) {
      const tipoRef = String(trx.tipoReferencia);
      const isAbono = tipoRef === 'ABONO_DEUDA';
      const isCierreRuta = tipoRef === 'CIERRE_RUTA';
      let cobradorId: string | null = null;
      let montoDeuda = 0;
      let esFormatoCierre = false;
      let saldoAlCierre = 0;

      if (
        isCierreRuta &&
        trx.referenciaId &&
        cierreIdsConDeuda.has(trx.referenciaId)
      ) {
        continue; // Omitir el cierre de ruta redundante si ya existe una DEUDA_COBRADOR correspondiente
      }

      if (isAbono) {
        // ABONO_DEUDA: referenciaId = "cobradorId|nombre"
        cobradorId = String(trx.referenciaId || '').split('|')[0] || null;
        montoDeuda = Number(trx.monto || 0);
      } else {
        // DEUDA_COBRADOR / CIERRE_RUTA: obtener cobradorId desde la caja/ruta
        cobradorId = trx?.caja?.ruta?.cobradorId || null;

        // Si no hay ruta (caja de supervisor), usar responsableId
        if (!cobradorId && trx?.caja?.responsable?.rol === 'SUPERVISOR') {
          cobradorId = trx.caja.responsable.id;
        }

        // Evitar duplicados por concurrencia
        if (trx.referenciaId) {
          if (processedReferences.has(trx.referenciaId)) {
            continue;
          }
          processedReferences.add(trx.referenciaId);
        }

        saldoAlCierre = Number(trx.monto || 0);
        if (trx.referenciaId) {
          const sdMatch = String(trx.referenciaId).match(/SD:(\d+)/);
          if (sdMatch) {
            saldoAlCierre = Number(sdMatch[1]);
            esFormatoCierre = true;
          } else if (isCierreRuta) {
            esFormatoCierre = true;
          }
        } else if (isCierreRuta) {
          esFormatoCierre = true;
        }

        if (esFormatoCierre) {
          if (cajasProcesadas.has(trx.cajaId)) {
            continue; // Solo queremos el cierre de caja de ruta más reciente en el historial/total
          }
          cajasProcesadas.add(trx.cajaId);
        }

        montoDeuda = esFormatoCierre ? saldoAlCierre : Number(trx.monto || 0);
      }

      if (!cobradorId) continue;

      // Si ya existe en el ledger con el mismo referenciaId, no contar dos veces
      if (trx.referenciaId && ledgerRefIds.has(trx.referenciaId)) continue;

      if (montoDeuda <= 0 && !isAbono) continue;

      const delta = isAbono ? -montoDeuda : montoDeuda;
      const prev = ensureDebt(cobradorId);

      // La deuda de un cierre cuenta siempre, tenga o no la caja abierta.
      //
      // Antes se omitía cuando la caja de ruta seguía activa, porque al final
      // se le sumaba a la deuda el saldo actual de esa caja y el cierre habría
      // quedado contado dos veces. Ese saldo se dejó de sumar al separar la
      // custodia de la deuda: el efectivo que el cobrador tiene en la mano se
      // informa aparte, en `efectivoBajoCustodia`, porque es dinero de la
      // empresa bajo su cuidado y no algo que deba. Pero la omisión se quedó
      // sin su contrapartida, así que la deuda de un cierre anterior
      // desaparecía del informe mientras el cobrador siguiera trabajando, y
      // con ella la línea 1.4.1 del balance, que se arma con estos totales.
      prev.descuadres += delta;

      prev.totalEventos += 1;
      deudaMap.set(cobradorId, prev);

      const arr = eventosMap.get(cobradorId) || [];
      arr.push({
        id: trx.id,
        tipoReferencia: tipoRef,
        monto: Math.abs(delta),
        fecha: trx.fechaTransaccion,
        cajaId: trx.cajaId || '',
        // La columna es nullable y el campo del tipo es opcional.
        referenciaId: trx.referenciaId ?? undefined,
        descripcion: trx.descripcion || '',
      });
      eventosMap.set(cobradorId, arr);
    }

    const saldosCajasMap = new Map<string, number>();
    for (const caja of cajasRuta) {
      const cid =
        caja.ruta?.cobradorId ||
        (caja.responsable?.rol === 'SUPERVISOR' ? caja.responsableId : null);

      if (cid) {
        const actual = saldosCajasMap.get(cid) || 0;
        saldosCajasMap.set(cid, actual + Number(caja.saldoActual || 0));
      }
    }

    // Asegurar que todos los cobradores con saldo estén en deudaMap
    for (const cid of saldosCajasMap.keys()) {
      ensureDebt(cid);
    }

    const finalCobradorIds = [...deudaMap.keys()];
    if (finalCobradorIds.length === 0) return [];

    const cobradores = await this.prisma.usuario.findMany({
      where: { id: { in: finalCobradorIds } },
      select: { id: true, nombres: true, apellidos: true, rol: true },
    });
    const cobradorMap = new Map(cobradores.map((c) => [c.id, c]));

    return Array.from(deudaMap.entries())
      .map(([cobradorId, deuda]) => {
        const cobrador = cobradorMap.get(cobradorId);
        const saldoCajaActual = saldosCajasMap.get(cobradorId) || 0;

        // Deuda real solo viene de ledger 1.4.x y eventos DEUDA_COBRADOR/ABONO_DEUDA/CIERRE_RUTA
        // NO incluye saldo de caja actual (eso es efectivo bajo custodia, no deuda)
        const descuadres = Math.max(
          0,
          Math.round(Number(deuda.descuadres || 0)),
        );
        const gastosPersonales = Math.max(
          0,
          Math.round(Number(deuda.gastosPersonales || 0)),
        );
        const deudaReal = descuadres + gastosPersonales;
        const efectivoBajoCustodia = saldoCajaActual;

        return {
          cobradorId,
          nombreCobrador: cobrador
            ? `${cobrador.nombres} ${cobrador.apellidos}`
            : 'Desconocido',
          rol: cobrador?.rol || 'COBRADOR',
          totalDeuda: deudaReal,
          gastosPersonales,
          descuadres,
          efectivoBajoCustodia,
          totalEventos: deuda.totalEventos,
          eventos: (eventosMap.get(cobradorId) || []).slice(0, 25),
        };
      })
      .filter(
        (d) =>
          Number(d.totalDeuda || 0) > 0 ||
          Number(d.efectivoBajoCustodia || 0) > 0,
      )
      .sort(
        (a, b) =>
          b.efectivoBajoCustodia - a.efectivoBajoCustodia ||
          b.totalDeuda - a.totalDeuda,
      );
  }

  /**
   * =====================================================
   * REGISTRAR ABONO (PAGO FÍSICO DE DEUDA DE COBRADOR)
   * =====================================================
   */
  async registrarAbonoDeuda(
    cobradorId: string,
    monto: number,
    nota: string,
    userId: string,
    cajaIdDestino?: string,
    idempotencyKey?: string,
  ) {
    const cobrador = await this.prisma.usuario.findUnique({
      where: { id: cobradorId },
    });
    if (!cobrador) throw new NotFoundException('Cobrador no encontrado');

    const montoClean = Number(monto || 0);
    if (!(montoClean > 0)) throw new BadRequestException('Monto inválido');
    const motivoMonto = porQueNoEsDinero(montoClean);
    if (motivoMonto) {
      throw new BadRequestException(`El monto del abono ${motivoMonto}.`);
    }

    // Idempotencia: si este abono ya se registró (mismo idempotencyKey, p. ej.
    // un reintento tras sincronizar offline), devolvemos el existente sin
    // duplicar el movimiento de dinero.
    if (idempotencyKey) {
      const existente = await this.prisma.transaccion.findUnique({
        where: { idempotencyKey },
      });
      if (existente) return existente;
    }

    /*
     * El abono solo existe para cancelar una deuda real. Sin esta guarda
     * cualquier rol de oficina podia "pagar" la deuda de un usuario que no
     * debe nada —o de uno que ni siquiera es de ruta— y el sistema registraba
     * un INGRESO en caja y un credito a 1.4.1: plata que aparece de la nada
     * en los reportes de recaudo y una cuenta por cobrar en negativo.
     *
     * El tope es la misma deuda que muestra `GET /deudas-cobradores` y que el
     * modal del frontend ya respeta (`monto <= totalDeuda`); aqui se repite
     * contra llamadas directas a la API.
     */
    const deudores = await this.getDeudoresCobrador();
    const deudaPendiente =
      deudores.find((d) => d.cobradorId === cobradorId)?.totalDeuda ?? 0;
    if (!(deudaPendiente >= montoClean)) {
      throw new BadRequestException(
        deudaPendiente <= 0
          ? 'Este usuario no tiene deuda pendiente que abonar'
          : `El abono de ${formatCurrency(montoClean)} supera la deuda pendiente de ${formatCurrency(deudaPendiente)}`,
      );
    }

    // 1. Resolver caja destino (por defecto Caja Principal)
    let cajaDestino = null;
    if (cajaIdDestino) {
      cajaDestino = await this.prisma.caja.findUnique({
        where: { id: cajaIdDestino },
      });
      if (!cajaDestino)
        throw new NotFoundException('Caja destino no encontrada');
      // Un abono no puede engordar una caja apagada: el dinero tiene que
      // entrar a una caja que opera.
      if (!cajaDestino.activa) {
        throw new BadRequestException('La caja destino no está activa');
      }
    } else {
      cajaDestino = await this.prisma.caja.findFirst({
        where: { codigo: 'CAJA-OFICINA', activa: true },
      });
      if (!cajaDestino) {
        cajaDestino = await this.prisma.caja.findFirst({
          where: { codigo: 'CAJA-PRINCIPAL', activa: true },
        });
      }
      if (!cajaDestino)
        throw new BadRequestException(
          'No existe Caja Oficina/Caja Principal para registrar el ingreso',
        );
    }

    // 2. Ejecutar transacción contable
    try {
      return await this.prisma.$transaction(async (tx) => {
        // a. Crear la transacción INGRESO (histórico)
        const transaccion = await tx.transaccion.create({
          data: {
            numeroTransaccion: this.generarNumeroTransaccion('ABN'),
            cajaId: cajaDestino.id,
            tipo: TipoTransaccion.INGRESO,
            monto: montoClean,
            descripcion: `Abono de deuda pendiente - Cobrador: ${cobrador.nombres} ${cobrador.apellidos}${nota ? ' - ' + nota : ''}`,
            creadoPorId: userId,
            tipoReferencia: 'ABONO_DEUDA',
            referenciaId: `${cobradorId}|${cobrador.nombres} ${cobrador.apellidos}`,
            idempotencyKey: idempotencyKey || null,
          },
        });

        // b. Registrar asiento contable (Ledger mueve el saldo de la caja)
        await this.ledgerService.registrarAbonoDeuda(
          {
            cobradorId,
            monto: montoClean,
            cajaId: cajaDestino.id,
            accountCode: cajaDestino.tipo === 'RUTA' ? '1.2.1' : '1.1.1',
            createdBy: userId,
          },
          tx,
        );

        await this.auditarContable(tx, {
          usuarioId: userId,
          accion: 'ABONO_DEUDA_REGISTRADO',
          entidad: 'Transaccion',
          entidadId: transaccion.id,
          datosNuevos: {
            transaccionId: transaccion.id,
            numeroTransaccion: transaccion.numeroTransaccion,
            cobradorId,
            cobradorNombre: `${cobrador.nombres} ${cobrador.apellidos}`,
            monto: montoClean,
            cajaDestinoId: cajaDestino.id,
            nota: nota || null,
          },
        });

        return transaccion;
      });
    } catch (error) {
      // Carrera de idempotencia: otro reintento idéntico ganó. La restricción
      // única del idempotencyKey hizo rollback de todo; devolvemos el existente.
      if (codigoDeError(error) === 'P2002' && idempotencyKey) {
        const existente = await this.prisma.transaccion.findUnique({
          where: { idempotencyKey },
        });
        if (existente) return existente;
      }
      throw error;
    }
  }

  async repararCajaOficinaIngresosMalAsignados(params?: {
    dryRun?: boolean;
    actor?: { id?: string; rol?: RolUsuario };
  }) {
    const dryRun = Boolean(params?.dryRun);

    const existenAsientos = await this.prisma.journalEntry.count();
    if (existenAsientos > 0 && !dryRun) {
      throw new BadRequestException(
        'Esta reparación solo puede ejecutarse en datos pre-Ledger. ' +
          'El libro mayor ya tiene asientos. Use dryRun=true para auditar sin modificar.',
      );
    }

    const cajaOficina = await this.prisma.caja.findFirst({
      where: { activa: true, codigo: 'CAJA-OFICINA' },
      select: { id: true, codigo: true },
    });
    if (!cajaOficina) throw new NotFoundException('Caja Oficina no encontrada');

    const cajasOrigen = await this.prisma.caja.findMany({
      where: {
        activa: true,
        codigo: { in: ['CAJA-PRINCIPAL', 'CAJA-BANCO'] },
      },
      select: { id: true, codigo: true },
    });

    const cajasOrigenIds = cajasOrigen.map((c) => c.id);
    if (!cajasOrigenIds.length) {
      return {
        dryRun,
        cajaOficinaId: cajaOficina.id,
        movimientosEncontrados: 0,
        movimientosMovidos: 0,
        deltaPorCaja: {},
      };
    }

    const refs = ['CUOTA_INICIAL', 'ABONO_DEUDA'] as const;

    const transacciones = await this.prisma.transaccion.findMany({
      where: {
        cajaId: { in: cajasOrigenIds },
        tipoReferencia: { in: refs as unknown as string[] },
      },
      select: {
        id: true,
        cajaId: true,
        tipo: true,
        monto: true,
        tipoReferencia: true,
      },
      orderBy: { fechaTransaccion: 'asc' },
    });

    const deltaPorCaja: Record<string, Prisma.Decimal> = {};
    const deltaOficina = new Prisma.Decimal(0);
    let deltaOficinaAcc = deltaOficina;

    for (const t of transacciones) {
      const monto = new Prisma.Decimal(t.monto);
      const tipo = String(t.tipo || '').toUpperCase();

      let deltaOrigen = new Prisma.Decimal(0);
      let deltaDestino = new Prisma.Decimal(0);

      if (tipo === 'INGRESO') {
        deltaOrigen = monto.mul(-1);
        deltaDestino = monto;
      } else if (tipo === 'EGRESO') {
        deltaOrigen = monto;
        deltaDestino = monto.mul(-1);
      } else {
        continue;
      }

      deltaPorCaja[t.cajaId] = (
        deltaPorCaja[t.cajaId] || new Prisma.Decimal(0)
      ).add(deltaOrigen);
      deltaOficinaAcc = deltaOficinaAcc.add(deltaDestino);
    }

    deltaPorCaja[cajaOficina.id] = (
      deltaPorCaja[cajaOficina.id] || new Prisma.Decimal(0)
    ).add(deltaOficinaAcc);

    if (dryRun) {
      return {
        dryRun,
        cajaOficinaId: cajaOficina.id,
        movimientosEncontrados: transacciones.length,
        movimientosMovidos: 0,
        deltaPorCaja: Object.fromEntries(
          Object.entries(deltaPorCaja).map(([k, v]) => [k, v.toNumber()]),
        ),
        transaccionesIds: transacciones.map((t) => t.id),
      };
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.transaccion.updateMany({
        where: {
          cajaId: { in: cajasOrigenIds },
          tipoReferencia: { in: refs as unknown as string[] },
        },
        data: { cajaId: cajaOficina.id },
      });

      for (const [cajaId, delta] of Object.entries(deltaPorCaja)) {
        if (delta.isZero()) continue;
        await tx.caja.update({
          where: { id: cajaId },
          data: {
            saldoActual: {
              increment: delta,
            },
          },
        });
      }

      if (params?.actor?.id) {
        await this.auditarContable(tx, {
          usuarioId: params.actor.id,
          accion: 'REPARACION_CAJA_OFICINA_APLICADA',
          entidad: 'Sistema',
          entidadId: null,
          datosNuevos: {
            cajaOficinaId: cajaOficina.id,
            movimientosMovidos: transacciones.length,
            deltaPorCaja: Object.fromEntries(
              Object.entries(deltaPorCaja).map(([k, v]) => [k, v.toNumber()]),
            ),
          },
        });
      }
    });

    return {
      dryRun,
      cajaOficinaId: cajaOficina.id,
      movimientosEncontrados: transacciones.length,
      movimientosMovidos: transacciones.length,
      deltaPorCaja: Object.fromEntries(
        Object.entries(deltaPorCaja).map(([k, v]) => [k, v.toNumber()]),
      ),
    };
  }

  async migrarHistoricoLedger(params: { dryRun: boolean; userId: string }) {
    const firstEntry = await this.prisma.journalEntry.findFirst({
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });

    const fechaCorte = firstEntry?.createdAt ?? null;
    const where: Prisma.TransaccionWhereInput = {};
    if (fechaCorte) {
      where.fechaTransaccion = { lt: fechaCorte };
    }

    const transacciones = await this.prisma.transaccion.findMany({
      where,
      include: {
        caja: { select: { id: true, codigo: true, tipo: true, nombre: true } },
      },
      orderBy: { fechaTransaccion: 'asc' },
      take: 10000,
    });

    const existingEntries = await this.prisma.journalEntry.findMany({
      select: { referenceType: true, referenceId: true },
    });
    const existingKeys = new Set(
      existingEntries.map((e) => `${e.referenceType}:${e.referenceId}`),
    );

    const mapReferenceType = (
      tipoReferencia?: string | null,
      _tipo?: string,
    ) => {
      const ref = String(tipoReferencia || '').toUpperCase();
      if (ref === 'PAGO' || ref === 'ABONO') return 'PAGO';
      if (ref === 'GASTO') return 'GASTO';
      if (ref === 'PRESTAMO') return 'DESEMBOLSO';
      if (ref === 'RECOLECCION' || ref === 'CONSOLIDACION')
        return 'CONSOLIDACION';
      if (ref === 'SOLICITUD_BASE' || ref === 'SOLICITUD_BASE_EFECTIVO')
        return 'BASE';
      if (ref === 'ABONO_DEUDA') return 'ABONO_DEUDA';
      if (ref === 'ARQUEO') return 'ARQUEO';
      if (ref === 'CUOTA_INICIAL') return 'AJUSTE';
      return 'AJUSTE';
    };

    // La forma se declara en vez de dejarla en `any[]`: es lo que el bucle de abajo
    // mete, y `transaccionId` es la llave con la que se vuelve a buscar la transaccion
    // mas adelante.
    const candidatos: Array<{
      transaccionId: string;
      referenceType: ReferenceTypeContable;
      referenceId: string;
      tipo: TipoTransaccion;
      tipoReferencia: string | null;
      cajaId: string;
      caja?: string;
      monto: number;
      fechaTransaccion: Date;
    }> = [];
    let omitidosPorAsientoExistente = 0;
    let omitidosSinReferencia = 0;
    let omitidosNoSoportados = 0;

    for (const t of transacciones) {
      const referenceType = mapReferenceType(t.tipoReferencia, t.tipo);
      const referenceId = t.referenciaId || t.id;
      if (!referenceId) {
        omitidosSinReferencia++;
        continue;
      }

      if (existingKeys.has(`${referenceType}:${referenceId}`)) {
        omitidosPorAsientoExistente++;
        continue;
      }

      if (String(t.tipo).toUpperCase() === 'TRANSFERENCIA') {
        omitidosNoSoportados++;
        continue;
      }

      candidatos.push({
        transaccionId: t.id,
        referenceType,
        referenceId,
        tipo: t.tipo,
        tipoReferencia: t.tipoReferencia,
        cajaId: t.cajaId,
        caja: t.caja?.nombre,
        monto: Number(t.monto || 0),
        fechaTransaccion: t.fechaTransaccion,
      });
    }

    if (!params.dryRun) {
      await this.prisma.$transaction(async (tx) => {
        for (const c of candidatos) {
          const transaccion = transacciones.find(
            (t) => t.id === c.transaccionId,
          );
          if (!transaccion) continue;

          const monto = Number(transaccion.monto || 0);
          if (!(monto > 0)) continue;

          const cajaAccount =
            transaccion.caja?.tipo === 'RUTA'
              ? '1.2.1'
              : transaccion.caja?.codigo === 'CAJA-BANCO'
                ? '1.1.2'
                : '1.1.1';
          const isIngreso =
            String(transaccion.tipo).toUpperCase() === 'INGRESO';
          const contrapartida =
            c.referenceType === 'ABONO_DEUDA'
              ? '1.4.1'
              : isIngreso
                ? '3.3'
                : transaccion.caja?.tipo === 'RUTA'
                  ? '4.1'
                  : '4.2';

          await this.ledgerService.registrarAsiento(
            {
              referenceType: c.referenceType,
              referenceId: c.referenceId,
              description: `[Migración histórica] ${transaccion.descripcion || c.tipoReferencia || c.tipo}`,
              createdBy: params.userId,
              lines: isIngreso
                ? [
                    {
                      accountCode: cajaAccount,
                      debitAmount: monto,
                      cajaId: transaccion.cajaId,
                      cajaDelta: 0,
                    },
                    {
                      accountCode: contrapartida,
                      creditAmount: monto,
                    },
                  ]
                : [
                    {
                      accountCode: contrapartida,
                      debitAmount: monto,
                    },
                    {
                      accountCode: cajaAccount,
                      creditAmount: monto,
                      cajaId: transaccion.cajaId,
                      cajaDelta: 0,
                    },
                  ],
            },
            tx,
          );
        }
      });
    }

    const totalMontoCandidatos = candidatos.reduce(
      (sum, c) => sum + Number(c.monto || 0),
      0,
    );

    if (!params.dryRun) {
      await this.auditarContable(this.prisma, {
        usuarioId: params.userId,
        accion: 'MIGRACION_LEDGER_APLICADA',
        entidad: 'JournalEntry',
        entidadId: null,
        datosNuevos: {
          fechaCorte: fechaCorte ? fechaCorte.toISOString() : null,
          totalHistoricoLeido: transacciones.length,
          totalCandidatos: candidatos.length,
          totalMontoCandidatos,
          aplicados: candidatos.length,
        },
      });
    }

    return {
      dryRun: params.dryRun,
      fechaCorte: fechaCorte ? fechaCorte.toISOString() : null,
      totalHistoricoLeido: transacciones.length,
      totalCandidatos: candidatos.length,
      totalMontoCandidatos,
      omitidosPorAsientoExistente,
      omitidosSinReferencia,
      omitidosNoSoportados,
      aplicados: params.dryRun ? 0 : candidatos.length,
      candidatos: candidatos.slice(0, 100),
    };
  }

  /**
   * Asiento de Apertura (Día Cero)
   * Migra los saldos actuales de Cajas y Cartera al libro mayor.
   * SOLO puede ejecutarse si el libro está vacío.
   */
  /**
   * Pone la cuenta de inventario al día con la mercancía que hay en bodega.
   *
   * Durante mucho tiempo registrar stock no tocaba el libro: la cuenta 1.5 solo
   * se acreditaba al vender —contra el costo del artículo— así que bajaba con
   * cada venta y no subía nunca. Terminó en negativo, un activo imposible, con
   * la bodega llena. El asiento de apertura tampoco la incluyó.
   *
   * Desde que entrar mercancía genera su asiento, el problema no se repite,
   * pero el hueco que quedó no se cierra solo: hace falta un asiento que
   * reconozca de una vez el inventario que ya estaba ahí.
   *
   * La contrapartida es el capital del propietario, el mismo criterio de la
   * apertura: esa mercancía se compró con plata que no salió de ninguna caja
   * del sistema.
   *
   * `dryRun` calcula y no escribe, para poder mirar la cifra antes.
   */
  /**
   * Quita los centavos que quedaron guardados. El peso colombiano no tiene
   * centavos: no hay moneda que valga menos de un peso, así que un saldo con
   * decimales no se puede contar en un arqueo y el residuo se arrastra.
   *
   * La guarda del libro impide que entren nuevos, pero no limpia lo anterior.
   *
   * Reglas, para no cambiar lo que nadie debe ni descuadrar un asiento:
   *   - Las cuotas ya cobradas (PAGADA o PARCIAL) no se tocan.
   *   - Al redondear las cuotas de un crédito, el resto se deja en la última
   *     cuota pendiente, de forma que la suma siga siendo el total del crédito.
   *   - Capital e interés se ajustan para que sigan sumando la cuota.
   *   - Las líneas de asiento se redondean solo si el asiento sigue cuadrando.
   *
   * Sin `aplicar` solo informa de lo que haría.
   */
  async regularizarCentavos(usuarioId: string, dryRun = true) {
    // Los parametros de una consulta cruda son valores sueltos y las filas que vuelven
    // tienen una forma que Prisma no puede conocer. Con un generico, cada llamada
    // declara lo que su SELECT devuelve —las dos de aqui traen solo `id`— en vez de
    // heredar `any` y que nadie compruebe nada.
    const q = <T>(sql: string, ...args: unknown[]) =>
      this.prisma.$queryRawUnsafe(sql, ...args) as Promise<T[]>;

    const { cambiosCuotas, omitidos } =
      await this.regularizarCentavosDeCuotas(q, dryRun);
    const { revisados, lineasArregladas, omitidos: asientosOmitidos } =
      await this.regularizarCentavosDeAsientos(q, dryRun);

    if (!dryRun) {
      await this.auditarContable(this.prisma, {
        usuarioId,
        accion: 'REGULARIZACION_CENTAVOS_APLICADA',
        entidad: 'Sistema',
        entidadId: null,
        datosNuevos: {
          creditos: cambiosCuotas.length,
          asientosRevisados: revisados,
          lineasArregladas,
        },
      });
    }

    return {
      aplicado: !dryRun,
      cuotas: {
        creditos: cambiosCuotas.length,
        detalle: cambiosCuotas,
        omitidos,
      },
      asientos: {
        revisados,
        lineasArregladas,
        omitidosPorQuedarDescuadrados: asientosOmitidos.length,
      },
      usuarioId,
    };
  }

  private async regularizarCentavosDeCuotas(
    q: <T>(sql: string, ...args: unknown[]) => Promise<T[]>,
    dryRun: boolean,
  ) {
    // ── Cuotas ────────────────────────────────────────────────────────────
    const prestamos = await q<{ id: string }>(`
      SELECT DISTINCT c."prestamoId" AS id
      FROM cuotas c
      WHERE c.monto % 1 <> 0
         OR c."montoCapital" % 1 <> 0
         OR c."montoInteres" % 1 <> 0
         OR c.monto <> c."montoCapital" + c."montoInteres"
    `);

    const cambiosCuotas: Array<{
      prestamo: string;
      cuotas: number;
      totalAntes: number;
      totalDespues: number;
    }> = [];
    const omitidos: string[] = [];

    for (const { id } of prestamos) {
      const cuotas = await this.prisma.cuota.findMany({
        where: { prestamoId: id },
        orderBy: { numeroCuota: 'asc' },
      });
      const prestamo = await this.prisma.prestamo.findUnique({
        where: { id },
        select: { numeroPrestamo: true },
      });

      const totalAntes = cuotas.reduce((a, c) => a + Number(c.monto), 0);
      const objetivo = Math.round(totalAntes);

      const editables = cuotas.filter(
        (c) => !['PAGADA', 'PARCIAL'].includes(String(c.estado)),
      );
      if (editables.length === 0) {
        omitidos.push(
          `${prestamo?.numeroPrestamo}: todas las cuotas están cobradas`,
        );
        continue;
      }

      const nuevos = new Map<string, number>();
      for (const c of cuotas) {
        nuevos.set(
          c.id,
          ['PAGADA', 'PARCIAL'].includes(String(c.estado))
            ? Number(c.monto)
            : Math.round(Number(c.monto)),
        );
      }

      // El resto va a la última cuota pendiente, para que la suma siga
      // siendo el total del crédito.
      const ultima = editables[editables.length - 1];
      const suma = [...nuevos.values()].reduce((a, b) => a + b, 0);
      nuevos.set(ultima.id, (nuevos.get(ultima.id) ?? 0) + (objetivo - suma));

      const totalDespues = [...nuevos.values()].reduce((a, b) => a + b, 0);

      if (!dryRun) {
        // Las cuotas de un crédito se reescriben todas o ninguna.
        //
        // El reparto pone el resto en la ÚLTIMA cuota pendiente para que la
        // suma siga siendo el total. Como escrituras sueltas, un fallo antes de
        // esa última dejaba el crédito descuadrado justo por ese resto —lo
        // contrario de lo que viene a hacer— y la siguiente corrida recalcula
        // `objetivo` desde el estado ya tocado, así que ese peso no vuelve.
        await this.prisma.$transaction(
          async (tx) => {
            for (const c of cuotas) {
              const monto = nuevos.get(c.id)!;
              if (monto === Number(c.monto) && Number(c.montoCapital) % 1 === 0)
                continue;

              const capital = Math.round(Number(c.montoCapital));
              await tx.cuota.update({
                where: { id: c.id },
                data: {
                  monto,
                  montoCapital: Math.min(capital, monto),
                  // El interés absorbe el ajuste para que capital + interés
                  // siga siendo la cuota.
                  montoInteres: monto - Math.min(capital, monto),
                },
              });
            }
          },
          { maxWait: 15_000, timeout: 60_000 },
        );
      }

      cambiosCuotas.push({
        prestamo: prestamo?.numeroPrestamo ?? id,
        cuotas: cuotas.length,
        totalAntes,
        totalDespues,
      });
    }

    return { cambiosCuotas, omitidos };
  }

  private async regularizarCentavosDeAsientos(
    q: <T>(sql: string, ...args: unknown[]) => Promise<T[]>,
    dryRun: boolean,
  ) {
    // ── Líneas de asiento ─────────────────────────────────────────────────
    const asientos = await q<{ id: string }>(`
      SELECT e.id
      FROM asientos_contables e
      JOIN asientos_lineas l ON l."journalEntryId" = e.id
      GROUP BY e.id
      HAVING SUM(CASE WHEN COALESCE(l."debitAmount",0) % 1 <> 0
                       OR COALESCE(l."creditAmount",0) % 1 <> 0
                  THEN 1 ELSE 0 END) > 0
    `);

    let lineasArregladas = 0;
    const asientosOmitidos: string[] = [];

    for (const { id } of asientos) {
      const lineas = await this.prisma.journalLine.findMany({
        where: { journalEntryId: id },
      });
      const neto = lineas.reduce(
        (a, l) =>
          a +
          Math.round(Number(l.debitAmount ?? 0)) -
          Math.round(Number(l.creditAmount ?? 0)),
        0,
      );

      // Si al redondear el asiento dejaría de cuadrar, no se toca: es peor
      // un asiento torcido que unos centavos.
      if (neto !== 0) {
        asientosOmitidos.push(id);
        continue;
      }

      if (!dryRun) {
        // Las líneas de un asiento se redondean todas o ninguna: redondear solo
        // algunas deja el asiento sin cuadrar, que es lo que el `continue` de
        // arriba se niega a hacer a propósito («es peor un asiento torcido que
        // unos centavos»). Sueltas, un fallo a mitad producía exactamente eso.
        await this.prisma.$transaction(
          async (tx) => {
            for (const l of lineas) {
              await tx.journalLine.update({
                where: { id: l.id },
                data: {
                  debitAmount:
                    l.debitAmount === null
                      ? null
                      : Math.round(Number(l.debitAmount)),
                  creditAmount:
                    l.creditAmount === null
                      ? null
                      : Math.round(Number(l.creditAmount)),
                },
              });
            }
          },
          { maxWait: 15_000, timeout: 60_000 },
        );
      }
      lineasArregladas += lineas.length;
    }

    return {
      revisados: asientos.length,
      lineasArregladas,
      omitidos: asientosOmitidos,
    };
  }

  /**
   * Pone el saldo de cada caja de acuerdo con lo que dice el libro.
   *
   * El libro es la fuente de verdad: `saldoActual` es una copia que se va
   * actualizando a mano y puede quedarse atrás si algo se borra o falla a
   * medias. Aquí no se escribe ningún asiento nuevo, solo se corrige la copia.
   *
   * Sin `aplicar` solo informa de las diferencias.
   */
  async repararSaldosCaja(usuarioId: string, dryRun = true) {
    const informe = await this.ledgerService.verificarIntegridadCajas();
    const descuadradas = informe.filter((c) => !c.correct);

    if (!dryRun) {
      for (const caja of descuadradas) {
        // En forma de incremento: escribir `saldoActual` directamente está
        // prohibido por la guarda de PrismaService, y con razón.
        await this.prisma.caja.update({
          where: { id: caja.cajaId },
          data: { saldoActual: { increment: -caja.diferencia } },
        });
      }
    }

    if (!dryRun && descuadradas.length > 0) {
      await this.auditarContable(this.prisma, {
        usuarioId,
        accion: 'REPARACION_SALDOS_CAJA_APLICADA',
        entidad: 'Sistema',
        entidadId: null,
        datosNuevos: {
          revisadas: informe.length,
          descuadradas: descuadradas.map((c) => ({
            caja: c.nombre,
            saldoCaja: c.saldoCaja,
            saldoLibro: c.saldoLibro,
            diferencia: c.diferencia,
          })),
        },
      });
    }

    return {
      aplicado: !dryRun,
      revisadas: informe.length,
      descuadradas: descuadradas.map((c) => ({
        caja: c.nombre,
        saldoCaja: c.saldoCaja,
        saldoLibro: c.saldoLibro,
        diferencia: c.diferencia,
      })),
      usuarioId,
    };
  }

  async regularizarInventario(userId: string, dryRun = true) {
    const productos = await this.prisma.producto.findMany({
      where: { eliminadoEn: null },
      select: { codigo: true, stock: true, costo: true },
    });

    const valorBodega = productos.reduce(
      (suma, p) =>
        suma + Math.round(Number(p.stock || 0) * Number(p.costo || 0)),
      0,
    );

    const lineas = await this.prisma.journalLine.aggregate({
      where: { accountCode: { startsWith: '1.5' } },
      _sum: { debitAmount: true, creditAmount: true },
    });
    const saldoLibro =
      Number(lineas._sum.debitAmount ?? 0) -
      Number(lineas._sum.creditAmount ?? 0);

    // Lo que falta por reconocer. Puede ser negativo si el libro quedara por
    // encima de la bodega, y entonces el asiento va al revés.
    const ajuste = Math.round(valorBodega - saldoLibro);

    const resumen = {
      valorBodega,
      saldoLibro,
      ajuste,
      articulos: productos.length,
      aplicado: false,
    };

    if (dryRun || ajuste === 0) return resumen;

    const entra = ajuste > 0;
    const monto = Math.abs(ajuste);

    await this.ledgerService.registrarAsiento({
      referenceType: 'AJUSTE',
      referenceId: `REGULARIZACION_INVENTARIO:${new Date().toISOString().slice(0, 10)}`,
      description:
        `Regularización de inventario: se reconoce la mercancía en bodega ` +
        `(${formatCurrency(valorBodega)}) frente al saldo del libro (${formatCurrency(saldoLibro)})`,
      createdBy: userId,
      lines: [
        {
          accountCode: '1.5',
          ...(entra ? { debitAmount: monto } : { creditAmount: monto }),
        },
        {
          accountCode: '2.1',
          ...(entra ? { creditAmount: monto } : { debitAmount: monto }),
        },
      ],
    });

    await this.auditarContable(this.prisma, {
      usuarioId: userId,
      accion: 'REGULARIZACION_INVENTARIO_APLICADA',
      entidad: 'Sistema',
      entidadId: null,
      datosNuevos: {
        ...resumen,
        ajuste,
      },
    });

    return { ...resumen, aplicado: true };
  }

  async ejecutarAperturaContable(userId: string) {
    const existingEntries = await this.prisma.journalEntry.count();
    if (existingEntries > 0) {
      throw new BadRequestException(
        'El libro contable ya contiene registros. No se puede realizar la apertura.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Obtener saldos de Cajas
      const cajas = await tx.caja.findMany({ where: { activa: true } });
      const lineasCajas = cajas
        .map((c) => ({
          accountCode:
            c.tipo === 'RUTA'
              ? '1.2.1'
              : c.codigo === 'CAJA-BANCO'
                ? '1.1.2'
                : '1.1.1',
          debitAmount: Number(c.saldoActual),
          cajaId: c.id,
          cajaDelta: 0, // El saldo ya existe en la tabla Caja, no queremos incrementarlo doble
        }))
        .filter((l) => l.debitAmount > 0);

      // 2. Obtener Cartera Vigente (Capital pendiente)
      const prestamos = await tx.prestamo.findMany({
        where: { estado: { in: ['ACTIVO', 'EN_MORA'] }, eliminadoEn: null },
        select: { saldoPendiente: true },
      });

      const totalCartera = prestamos.reduce(
        (acc, p) => acc + Number(p.saldoPendiente || 0),
        0,
      );

      const lineaCartera = {
        accountCode: '1.3.1',
        debitAmount: totalCartera,
      };

      // 3. Obtener Deuda Cobradores
      const deudores = await this.getDeudoresCobrador();
      let totalDeudaCobradores = 0;
      deudores.forEach((d) => (totalDeudaCobradores += d.totalDeuda));

      const lineaDeuda = {
        accountCode: '1.4.1',
        debitAmount: totalDeudaCobradores,
      };

      // 4. Sumar todo para el Patrimonio (Contrapartida)
      const totalDebitos =
        lineasCajas.reduce((acc, l) => acc + (l.debitAmount || 0), 0) +
        (lineaCartera.debitAmount || 0) +
        (lineaDeuda.debitAmount || 0);

      if (totalDebitos === 0) {
        throw new BadRequestException(
          'No hay saldos positivos para realizar la apertura.',
        );
      }

      // La forma se anota en el array y no en `lines`: las lineas no traen todas
      // las dos columnas de importe, y el `filter` de abajo las lee las dos.
      const lineasAsiento: Array<{
        accountCode: string;
        debitAmount?: number;
        creditAmount?: number;
        cajaId?: string;
        cajaDelta?: number;
      }> = [
        ...lineasCajas,
        lineaCartera,
        lineaDeuda,
        {
          accountCode: '2.1', // Capital Social / Patrimonio
          creditAmount: totalDebitos,
        },
      ];

      const lines = lineasAsiento.filter(
        (l) => (l.debitAmount || 0) > 0 || (l.creditAmount || 0) > 0,
      );

      // 5. Registrar Asiento
      const asiento = await this.ledgerService.registrarAsiento(
        {
          referenceType: 'APERTURA',
          referenceId: 'DAY-ZERO',
          description:
            'Asiento de apertura: Migración de saldos iniciales a Partida Doble',
          isOpening: true,
          createdBy: userId,
          lines,
        },
        tx,
      );

      await this.auditarContable(tx, {
        usuarioId: userId,
        accion: 'APERTURA_CONTABLE_EJECUTADA',
        entidad: 'JournalEntry',
        entidadId: asiento?.id ?? null,
        datosNuevos: {
          totalDebitos,
          cajas: lineasCajas.length,
          cartera: totalCartera,
          deudaCobradores: totalDeudaCobradores,
        },
      });

      return asiento;
    });
  }
}
