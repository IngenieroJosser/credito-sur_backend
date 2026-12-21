import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  aporteDeCuotaAMeta,
  computeEficienciaRecaudo,
  type CuotaParaMetaRecaudo,
  type PeriodoDeMeta,
} from '../reports/meta-recaudo';
import { rangoFechaLibro } from '../accounting/fecha-contable';
import { Prisma } from '@prisma/client';
import { differenceInDays } from 'date-fns';
import {
  EstadoAprobacion,
  EstadoCuota,
  EstadoPrestamo,
  RolUsuario,
  TipoAprobacion,
} from '@prisma/client';
import {
  calculateDateRange,
  getBogotaDayKey,
  getBogotaWeekday,
  getBogotaStartEndOfDay,
  TimeFilterPeriod as BogotaPeriod,
} from '../utils/date-utils';

/**
 * Una aprobacion con el nombre de quien la solicito.
 *
 * Las dos consultas del tablero —pendientes y actividad reciente— pedian el mismo
 * `include` escrito dos veces, y cinco metodos privados reciben esas filas. Las
 * cinco firmas decian `approval: any`, asi que nada garantizaba que la consulta
 * cargara `solicitadoPor`, que es justo lo que esos metodos leen para armar el
 * nombre de quien solicito.
 *
 * Con `Prisma.validator` el `include` y el tipo salen del mismo objeto, y las
 * consultas lo usan con `...aprobacionDelTablero`: ya no pueden separarse.
 */
const aprobacionDelTablero = Prisma.validator<Prisma.AprobacionDefaultArgs>()({
  include: {
    solicitadoPor: {
      select: {
        nombres: true,
        apellidos: true,
      },
    },
  },
});

type AprobacionDelTablero = Prisma.AprobacionGetPayload<
  typeof aprobacionDelTablero
>;

/**
 * Un punto de la grafica de tendencia del tablero.
 *
 * `value` es lo cobrado y `target` la meta de ese periodo; el frontend dibuja la
 * barra contra la linea con esos dos. Antes las firmas que lo manejan decian
 * `any[]`, asi que nada impedia que una rama empujara un campo con otro nombre y
 * la grafica saliera vacia sin que nadie se enterara.
 */
type PuntoTendencia = {
  label: string;
  value: number;
  target: number;
  diaNoLaboral?: boolean;
};

/**
 * Un prestamo del listado de mora, con el cliente, su ruta y sus cuotas abiertas.
 *
 * El `include` se saca de la consulta para que `mapDelinquentAccount` pueda
 * declarar lo que recibe. Antes decia `loan: any`, y ese metodo lee la ruta y el
 * cobrador a traves de `cliente.asignacionesRuta[0]`: si la consulta dejara de
 * cargar esa relacion, el nombre del cobrador saldria en blanco y nadie se
 * enteraria hasta verlo en pantalla.
 */
const prestamoEnMora = (cuotaVencida: Prisma.CuotaWhereInput) =>
  Prisma.validator<Prisma.PrestamoDefaultArgs>()({
    include: {
      cliente: {
        select: {
          nombres: true,
          apellidos: true,
          asignacionesRuta: {
            where: { activa: true },
            include: {
              ruta: { select: { nombre: true } },
              cobrador: { select: { nombres: true, apellidos: true } },
            },
            take: 1,
          },
        },
      },
      cuotas: {
        where: cuotaVencida,
        orderBy: { fechaVencimiento: 'asc' },
        take: 1,
      },
    },
  });

type PrestamoEnMora = Prisma.PrestamoGetPayload<
  ReturnType<typeof prestamoEnMora>
>;

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);

  /**
   * Ámbito del supervisor: solo lo que toca las rutas que supervisa
   * (`ruta.supervisorId = él`) más los pagos que él mismo registró en su caja.
   * Sin esto el tablero le pintaba la empresa entera: recaudo, mora y cartera
   * globales mientras el resto del sistema lo acota a sus rutas.
   */
  private esSupervisor(actor?: { id?: string; rol?: RolUsuario } | null) {
    return (
      String(actor?.rol || '').toUpperCase() === RolUsuario.SUPERVISOR &&
      !!actor?.id
    );
  }

  private ambitoPrestamo(actor?: { id?: string; rol?: RolUsuario } | null) {
    if (!this.esSupervisor(actor)) return {};
    return {
      ruta: {
        is: { supervisorId: String(actor!.id), eliminadoEn: null },
      },
    };
  }

  /**
   * JOIN condicional a `rutas` para acotar la tendencia del supervisor a las
   * rutas que supervisa. Devuelve `Prisma.empty` para el resto de roles.
   */
  private joinRutaSupervisorSql(actor?: {
    id?: string;
    rol?: RolUsuario;
  }): Prisma.Sql {
    if (!this.esSupervisor(actor)) return Prisma.empty;
    return Prisma.sql`JOIN rutas r ON r.id = p."rutaId"
      AND r."supervisorId" = ${String(actor!.id)}
      AND r."eliminadoEn" IS NULL`;
  }

  private ambitoPago(actor?: { id?: string; rol?: RolUsuario } | null) {
    if (!this.esSupervisor(actor)) return {};
    return {
      OR: [
        {
          ruta: {
            is: { supervisorId: String(actor!.id), eliminadoEn: null },
          },
        },
        { cobradorId: String(actor!.id) },
      ],
    };
  }

  constructor(private prisma: PrismaService) {}

  /**
   * La meta de recaudo del periodo con la definicion canonica
   * (`reports/meta-recaudo.ts`), la misma que usan los reportes operativos.
   *
   * Antes el tablero sumaba `cuota.monto` con `fechaVencimiento` dentro del
   * rango, que es OTRA formula: no descuenta lo cobrado antes del periodo,
   * no mira la fecha efectiva (una prorroga no mueve la cuota de periodo) y
   * no arrastra la mora anterior. El mismo dia podia decir dos eficiencias
   * distintas segun la pantalla que se mirara.
   *
   * Devuelve el total y el desglose por cobrador de ruta en una sola pasada:
   * la regla se aplica cuota a cuota (`aporteDeCuotaAMeta`) y se acumula en
   * los dos cortes. El `where` es un superconjunto — decide la regla, no el
   * SQL, igual que en `reports.service`.
   */
  private async metasRecaudoDelPeriodo(
    startDate: Date,
    endDate: Date,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Promise<{ total: number; porCobrador: Map<string, number> }> {
    const periodo: PeriodoDeMeta = {
      inicio: getBogotaDayKey(startDate),
      fin: getBogotaDayKey(endDate),
    };

    const cuotas = await this.prisma.cuota.findMany({
      where: {
        prestamo: {
          eliminadoEn: null,
          estado: {
            in: [
              EstadoPrestamo.ACTIVO,
              EstadoPrestamo.EN_MORA,
              EstadoPrestamo.PAGADO,
            ],
          },
          ...this.ambitoPrestamo(actor),
        },
        AND: [
          {
            OR: [
              { fechaVencimiento: { lte: endDate } },
              { fechaVencimientoProrroga: { lte: endDate } },
            ],
          },
          {
            OR: [
              {
                estado: {
                  in: [
                    EstadoCuota.PENDIENTE,
                    EstadoCuota.PARCIAL,
                    EstadoCuota.VENCIDA,
                    EstadoCuota.PRORROGADA,
                  ],
                },
              },
              {
                estado: EstadoCuota.PAGADA,
                fechaPago: { gte: startDate, lte: endDate },
              },
            ],
          },
        ],
      },
      select: {
        id: true,
        estado: true,
        monto: true,
        montoPagado: true,
        fechaPago: true,
        fechaVencimiento: true,
        fechaVencimientoProrroga: true,
        prestamo: {
          select: {
            cargaHistoricaEn: true,
            ruta: { select: { cobradorId: true } },
          },
        },
      },
    });

    // Lo cobrado a estas cuotas ANTES del periodo, pago a pago: es lo unico
    // que la regla resta. Mismo recorte que en reports.service.
    const cuotasConAlgoCobrado = cuotas
      .filter((cuota) => Number(cuota.montoPagado || 0) > 0)
      .map((cuota) => cuota.id);
    const aplicacionesPorCuota = new Map<
      string,
      Array<{ fecha: Date; monto: number }>
    >();
    if (cuotasConAlgoCobrado.length > 0) {
      const detalles = await this.prisma.detallePago.findMany({
        where: {
          cuotaId: { in: cuotasConAlgoCobrado },
          pago: { fechaPago: { lt: startDate }, reversion: null },
        },
        select: {
          cuotaId: true,
          monto: true,
          pago: { select: { fechaPago: true } },
        },
      });
      for (const detalle of detalles) {
        const lista = aplicacionesPorCuota.get(detalle.cuotaId) || [];
        lista.push({
          fecha: detalle.pago.fechaPago,
          monto: Number(detalle.monto || 0),
        });
        aplicacionesPorCuota.set(detalle.cuotaId, lista);
      }
    }

    let total = 0;
    const porCobrador = new Map<string, number>();
    for (const cuota of cuotas) {
      const paraRegla: CuotaParaMetaRecaudo & { id: string } = {
        id: cuota.id,
        estado: cuota.estado,
        monto: cuota.monto,
        montoPagado: cuota.montoPagado,
        fechaPago: cuota.fechaPago,
        fechaVencimiento: cuota.fechaVencimiento,
        fechaVencimientoProrroga: cuota.fechaVencimientoProrroga,
        cargaHistoricaEn: cuota.prestamo.cargaHistoricaEn,
        aplicaciones: aplicacionesPorCuota.get(cuota.id) || [],
      };
      const aporte = aporteDeCuotaAMeta(paraRegla, periodo);
      if (aporte <= 0) continue;
      total += aporte;
      const cobradorId = cuota.prestamo.ruta?.cobradorId;
      if (cobradorId) {
        porCobrador.set(
          cobradorId,
          (porCobrador.get(cobradorId) || 0) + aporte,
        );
      }
    }
    return { total, porCobrador };
  }

  async getDashboardData(
    timeFilter: string,
    actor?: { id?: string; rol?: RolUsuario },
  ) {
    try {
      const { startDate, endDate } =
        this.calculateDateRangeFromFilter(timeFilter);
      const { startDate: hoyInicioBogota } = getBogotaStartEndOfDay(new Date());
      const hoyKeyBogota = getBogotaDayKey(new Date());
      const ambitoPrestamo = this.ambitoPrestamo(actor);
      const ambitoPago = this.ambitoPago(actor);

      // 1. Métricas principales.
      //
      // Las aprobaciones pendientes van SIN filtro de período, por la misma
      // razón que la mora de aquí abajo: una solicitud pendiente es un estado
      // ACTUAL, no un suceso del período. La que entró el mes pasado sigue
      // esperando hoy.
      //
      // Medido el 2026-11-19 contra la base de desarrollo: con el período por
      // defecto («mes») esto daba 1, y la pantalla de aprobaciones mostraba 39
      // —20 clientes nuevos, 9 solicitudes de base, 4 créditos, 4 gastos, una
      // reprogramación y un pago por transferencia—. Y este número no se pinta
      // como una estadística del mes: es la INSIGNIA de aviso de una tarjeta de
      // acceso rápido, en el panel del admin y en el del coordinador, donde un
      // «1» se lee «tienes una cosa esperando». Con «hoy» seleccionado habría
      // dicho 0 teniendo 39.
      const pendingApprovals = await this.prisma.aprobacion.count({
        where: { estado: EstadoAprobacion.PENDIENTE },
      });

      // Cuentas en mora: sin filtro de período porque la mora es un estado ACTUAL del préstamo,
      // no depende de cuándo se creó. Un préstamo creado hace 6 meses puede estar en mora hoy.
      // Importante: evitar falsos positivos por fechas guardadas en UTC (cuotas que vencen HOY).

      // Calcular capital prestado del período (suma de montos de préstamos aprobados/efectivos)
      const capitalPrestado = await this.prisma.prestamo.aggregate({
        where: {
          creadoEn: { gte: startDate, lte: endDate },
          estado: {
            in: [
              EstadoPrestamo.ACTIVO,
              EstadoPrestamo.PAGADO,
              EstadoPrestamo.EN_MORA,
            ],
          },
          eliminadoEn: null,
          ...ambitoPrestamo,
        },
        _sum: {
          monto: true,
        },
      });

      // Recaudo del período: fuente contable oficial desde ledger.
      // Se toma únicamente cobranza de pagos (PAGO) contra cajas/bancos.
      const recaudoTotal = await this.getLedgerCobranzaTotal(
        startDate,
        endDate,
        actor,
      );

      // Eficiencia: recaudo / meta con la definicion canonica de meta
      // (`metasRecaudoDelPeriodo`, la misma de los reportes operativos). Las
      // cuotas iniciales se reportan aparte en contabilidad y no inflan la
      // cobranza de pagos. El resultado se reutiliza abajo para la meta por
      // cobrador de «Cobradores destacados»: una sola pasada por cuota.
      const metasRecaudo = await this.metasRecaudoDelPeriodo(
        startDate,
        endDate,
        actor,
      );
      const metaTotal = metasRecaudo.total;
      // Regla canonica: `src/reports/meta-recaudo.ts`. Aqui habia las dos
      // cosas que el cierre prohibe a la vez: `Math.min(100, ...)` recortaba
      // —recaudar el 150 % de la meta se veia como 100 %— y
      // `recaudoTotal > 0 ? 100` inventaba el 100 % cuando no habia meta.
      // El campo del panel es numerico, asi que el «sin meta» cae en 0.
      const efficiency = computeEficienciaRecaudo(recaudoTotal, metaTotal) ?? 0;

      // Total de pagos en el período
      const totalPagos = await this.prisma.pago.count({
        where: {
          reversion: null,
          fechaPago: { gte: startDate, lte: endDate },
          ...ambitoPago,
        },
      });

      const loanCompletion = await this.getLoanCompletionMetrics(actor);

      // El efectivo que están pidiendo las rutas, con su PROPIA consulta.
      //
      // Se sumaba recorriendo `pendingApprovalsList`, que lleva `take: 5`
      // porque es la lista que se PINTA. O sea que esta cifra de dinero era «lo
      // que suman las solicitudes de base que estén entre las cinco
      // aprobaciones más recientes»: un techo silencioso sobre un número que se
      // lee como el total.
      //
      // Medido el 2026-11-19: el panel decía 0 y había 9 solicitudes de base
      // pendientes por 450.000. Se comprobó antes de cambiarlo que la columna
      // `montoSolicitud` coincide con el `monto` del JSON en las 9, que es el
      // valor que se pintaba.
      const baseSolicitadaPendiente = await this.prisma.aprobacion.aggregate({
        where: {
          estado: EstadoAprobacion.PENDIENTE,
          tipoAprobacion: TipoAprobacion.SOLICITUD_BASE_EFECTIVO,
        },
        _sum: { montoSolicitud: true },
      });

      // 2. Las cinco pendientes más recientes, sin filtro de período por lo
      // mismo: la lista tiene que enseñar lo que de verdad está esperando, o
      // contradice a su propia insignia.
      const pendingApprovalsList = await this.prisma.aprobacion.findMany({
        where: { estado: EstadoAprobacion.PENDIENTE },
        ...aprobacionDelTablero,
        orderBy: { creadoEn: 'desc' },
        take: 5,
      });

      const limiteDeMoraUtc = new Date(`${hoyKeyBogota}T00:00:00.000Z`);
      const abiertos = [
        EstadoCuota.PENDIENTE,
        EstadoCuota.PARCIAL,
        EstadoCuota.VENCIDA,
      ];
      const vencida: Prisma.CuotaWhereInput = {
        estado: { in: abiertos },
        OR: [
          { fechaVencimientoProrroga: { lt: limiteDeMoraUtc } },
          {
            fechaVencimientoProrroga: null,
            fechaVencimiento: { lt: limiteDeMoraUtc },
          },
        ],
      };
      // Filtrar antes de limitar; una prórroga futura no ocupa un puesto de la muestra.
      const delinquentAccountsList = await this.prisma.prestamo.findMany({
        where: {
          eliminadoEn: null,
          estado: { in: [EstadoPrestamo.ACTIVO, EstadoPrestamo.EN_MORA] },
          ...ambitoPrestamo,
          OR: [
            { estado: EstadoPrestamo.EN_MORA },
            {
              cuotas: {
                some: {
                  estado: { in: abiertos },
                  fechaVencimiento: { lt: hoyInicioBogota },
                },
              },
            },
          ],
          cuotas: { some: vencida },
        },
        ...prestamoEnMora(vencida),
        orderBy: { id: 'asc' },
        take: 10,
      });

      /**
       * Cuantas cuentas estan en mora. Se CUENTA en la base, no en memoria.
       *
       * ── Lo que decia antes, y era mentira ─────────────────────────────────
       *
       * Esto era un `findMany` de hasta **500** creditos —`take: 500`, con el
       * comentario «mantenemos un limite razonable para no degradar el
       * dashboard»— y cada uno con hasta **50** de sus cuotas (`take: 50`, sin
       * `orderBy`), que luego se filtraban en memoria contando los creditos con
       * alguna cuota vencida de verdad.
       *
       * O sea que el numero **no podia pasar de 500**. Medido contra la base de
       * carga, donde hay 3.000 creditos con cuota vencida impaga:
       *
       *     el tablero decia:  500
       *     la base dice:    3.000
       *
       * Y 500 es una cifra lo bastante creible para que nadie la dude. Es la
       * peor clase de fallo: no falla, miente. El segundo tope era igual de
       * silencioso: con `take: 50` y sin orden, un credito con muchas cuotas
       * impagas podia no traer la vencida y salir del conteo.
       *
       * ── La regla, replicada tal cual ──────────────────────────────────────
       *
       * Un credito cuenta si no esta borrado, esta ACTIVO o EN_MORA, pasa el
       * mismo pre-filtro de antes (estar EN_MORA, o tener una cuota impaga con
       * `fechaVencimiento` anterior a hoy) y ademas tiene al menos una cuota
       * impaga cuya fecha EFECTIVA —la prorroga si la hay, si no el
       * vencimiento— es anterior a hoy. Ese segundo `EXISTS` es el que antes se
       * hacia en memoria, y es el que respeta las prorrogas.
       *
       * El limite se compara contra la medianoche UTC de la clave de hoy porque
       * eso es exactamente lo que hacia `utcDateKey(eff) < hoyKeyBogota`:
       * comparar la fecha UTC de la cuota con la clave del dia de Bogota. Es un
       * desajuste que ya estaba —mezcla una fecha UTC con un dia de Bogota— y
       * **no se cambia aqui**: esto arregla el recorte, no la regla. Queda
       * anotado como cosa aparte.
       */
      /**
       * La cartera pendiente ENTERA, que es contra lo que se mide la mora.
       *
       * La pantalla dividia el monto en mora entre `capitalPrestado`, que esta
       * filtrado POR PERIODO, mientras que la mora es un estado ACTUAL.
       * Medido con la base de carga: con «hoy» el capital del periodo es 0 -y
       * salia un «> 0% del capital» que no dice nada- y con mes o año salia
       * **115,5%**, que como porcentaje del capital no significa nada.
       *
       * La cartera pendiente no depende del periodo, y la mora es un
       * subconjunto suyo, asi que el porcentaje nunca pasa de 100. Es el
       * indicador estandar: «% de cartera en mora».
       */
      const carteraPendienteRes = await this.prisma.prestamo.aggregate({
        where: {
          eliminadoEn: null,
          estado: { in: [EstadoPrestamo.ACTIVO, EstadoPrestamo.EN_MORA] },
          ...ambitoPrestamo,
        },
        _sum: { saldoPendiente: true },
      });
      const carteraPendiente = Number(
        carteraPendienteRes._sum.saldoPendiente ?? 0,
      );

      const [{ total: delinquentAccounts, monto: delinquentAmount }] =
        await this.prisma.$queryRaw<{ total: number; monto: number }[]>`
        SELECT count(*)::int AS total,
               -- El MONTO con la misma regla que el conteo.
               --
               -- La pantalla lo sacaba sumando la lista de detalle,
               -- que esta recortada a DIEZ filas. Con mas de diez
               -- cuentas en mora el importe era la suma de diez mientras el
               -- contador decia el total: dos cifras de la misma tarjeta que
               -- no se corresponden.
               COALESCE(SUM(p."saldoPendiente"), 0)::float8 AS monto
        FROM "Prestamo" p
        WHERE p."eliminadoEn" IS NULL
          AND p.estado IN ('ACTIVO', 'EN_MORA')
          AND (
            p.estado = 'EN_MORA'
            OR EXISTS (
              SELECT 1 FROM cuotas q
              WHERE q."prestamoId" = p.id
                AND q.estado IN ('PENDIENTE', 'PARCIAL', 'VENCIDA')
                AND q."fechaVencimiento" < ${hoyInicioBogota}
            )
          )
          AND EXISTS (
            SELECT 1 FROM cuotas q2
            WHERE q2."prestamoId" = p.id
              AND q2.estado IN ('PENDIENTE', 'PARCIAL', 'VENCIDA')
              AND COALESCE(
                    q2."fechaVencimientoProrroga",
                    q2."fechaVencimiento"
                  ) < ${limiteDeMoraUtc}
          )
          ${
            this.esSupervisor(actor)
              ? Prisma.sql`AND EXISTS (
                  SELECT 1 FROM rutas r
                  WHERE r.id = p."rutaId"
                    AND r."supervisorId" = ${String(actor!.id)}
                    AND r."eliminadoEn" IS NULL
                )`
              : Prisma.empty
          }
      `;

      // 4. Obtener actividad reciente (últimas aprobaciones procesadas) - filtradas por período
      const recentActivityList = await this.prisma.aprobacion.findMany({
        where: {
          estado: {
            in: [EstadoAprobacion.APROBADO, EstadoAprobacion.RECHAZADO],
          },
          actualizadoEn: { gte: startDate, lte: endDate },
        },
        ...aprobacionDelTablero,
        orderBy: { actualizadoEn: 'desc' },
        take: 5,
      });

      // 5. Datos de tendencia (últimos 7 días)
      const trendData = await this.getTrendData(timeFilter, actor);

      // 6. Top 5 Cobradores (filtrado por período) - Filtrado por Rol
      const topCollectorsRaw = await this.prisma.pago.groupBy({
        by: ['cobradorId'],
        _sum: { montoTotal: true },
        where: {
          reversion: null,
          fechaPago: { gte: startDate, lte: endDate },
          cobrador: { rol: { in: ['COBRADOR', 'SUPERVISOR', 'COORDINADOR'] } },
          ...ambitoPago,
        },
        orderBy: [{ _sum: { montoTotal: 'desc' } }, { cobradorId: 'asc' }],
        take: 5,
      });

      // Enriquecer con datos de usuario y filtrar
      // La forma se declara, no se deja implicita: un `const x = []` a secas queda
      // como `any[]` implicito, que es lo mismo que habia antes con otro nombre.
      // Esto es lo que mete el bucle de abajo, y `trend` es una de dos palabras
      // porque el frontend las usa para elegir la flecha.
      const topCollectorsList: Array<{
        name: string;
        collected: number;
        efficiency: number | null;
        trend: 'up' | 'down';
      }> = [];

      if (topCollectorsRaw.length > 0) {
        const cobradorIds = topCollectorsRaw
          .map((item) => item.cobradorId)
          .filter((id): id is string => !!id);

        // Una sola query para los datos de todos los cobradores del top.
        // Antes: 2 queries por cobrador × 5 = 10 queries (N+1).
        const usuariosMap = await this.prisma.usuario
          .findMany({
            where: { id: { in: cobradorIds } },
            select: { id: true, nombres: true, apellidos: true },
          })
          .then(
            (rows) =>
              new Map(rows.map((u) => [u.id, `${u.nombres} ${u.apellidos}`])),
          );

        // La meta por cobrador ya viene calculada con la regla canonica en
        // `metasRecaudo` (arriba): una sola pasada por cuota, acumulada por
        // cobradorId y ya filtrada por el ambito del actor. Antes era un
        // $queryRaw que sumaba `cuota.monto` con `fechaVencimiento` en el
        // rango —otra formula— y ademas recortaba la eficiencia a 100 e
        // inventaba 100 cuando la meta era cero.
        for (const item of topCollectorsRaw) {
          if (!item.cobradorId) continue;
          const name = usuariosMap.get(item.cobradorId);
          if (!name) continue;
          const montoMeta =
            metasRecaudo.porCobrador.get(item.cobradorId) ?? 0;
          const collected = Number(item._sum.montoTotal ?? 0);
          const efficiency = computeEficienciaRecaudo(collected, montoMeta);
          topCollectorsList.push({
            name,
            collected,
            // `null` = «sin meta»: el cobrador no tenia nada que cobrar en el
            // periodo, que no es un 0 % ni un 100 % inventado.
            efficiency:
              efficiency === null ? null : parseFloat(efficiency.toFixed(1)),
            trend: efficiency !== null && efficiency >= 90 ? 'up' : 'down',
          });
        }
      }

      const result = {
        metrics: {
          pendingApprovals,
          delinquentAccounts,
          delinquentAmount: Number(delinquentAmount ?? 0),
          carteraPendiente,
          requestedBase: Number(
            baseSolicitadaPendiente._sum?.montoSolicitud || 0,
          ),
          efficiency: parseFloat(efficiency.toFixed(1)),
          capitalPrestado: Number(capitalPrestado._sum?.monto || 0),
          recaudo: recaudoTotal,
          totalPagos,
          loanCompletion,
        },
        trend: trendData,
        pendingApprovals: pendingApprovalsList.map((item) =>
          this.mapApproval(item),
        ),
        delinquentAccounts: delinquentAccountsList.map((item) =>
          this.mapDelinquentAccount(item, hoyInicioBogota),
        ),
        recentActivity: recentActivityList.map((item) =>
          this.mapRecentActivity(item),
        ),
        topCollectors: topCollectorsList,
      };

      return result;
    } catch (error) {
      /*
       * El tablero FALLA si no puede calcular. No devuelve ceros.
       *
       * Antes aqui habia «retornar datos de fallback en caso de error»: un
       * objeto con `delinquentAccounts: 0`, `capitalPrestado: 0`, `recaudo: 0`
       * y la grafica vacia. O sea que ante cualquier fallo de consulta el dueño
       * veia un negocio **sin cartera, sin cobranza y sin mora**, y la pantalla
       * no tenia forma de distinguirlo de un dia tranquilo.
       *
       * Es la regla del proyecto: «un cero en dinero no es un hueco». Un `$ 0`
       * se lee «no debe nada» y un contador en cero se lee «no hay nada
       * pendiente». Ya costo un incidente con la grafica de evolucion mensual,
       * que pintaba doce meses de ingresos en cero habiendo 7.883.331 de
       * cobranza.
       *
       * El error sube al `ErroresClarosFilter` global, que traduce los de base
       * de datos y da un codigo de referencia para los desconocidos. Y las dos
       * pantallas que consumen esto -`/admin` y `/coordinador`- ahora muestran
       * el fallo en vez de quedarse en blanco.
       */
      this.logger.error(
        'Error obteniendo datos del dashboard',
        error instanceof Error ? error.stack : error,
      );
      throw error;
    }
  }

  private async getLoanCompletionMetrics(actor?: {
    id?: string;
    rol?: RolUsuario;
  }) {
    const isSupervisor =
      String(actor?.rol || '').toUpperCase() === RolUsuario.SUPERVISOR &&
      !!actor?.id;

    const supervisedRouteScope = isSupervisor
      ? {
          ruta: {
            is: {
              supervisorId: String(actor?.id),
              eliminadoEn: null,
            },
          },
        }
      : {};

    const baseWhere = {
      eliminadoEn: null,
      ...supervisedRouteScope,
    };

    const [pagados, activos] = await Promise.all([
      this.prisma.prestamo.count({
        where: {
          ...baseWhere,
          estado: EstadoPrestamo.PAGADO,
        },
      }),
      this.prisma.prestamo.count({
        where: {
          ...baseWhere,
          estado: { in: [EstadoPrestamo.ACTIVO, EstadoPrestamo.EN_MORA] },
          saldoPendiente: { gt: 0 },
        },
      }),
    ]);

    const total = pagados + activos;
    const porcentaje =
      total > 0 ? Number(((pagados / total) * 100).toFixed(1)) : 0;

    return {
      pagados,
      activos,
      total,
      porcentaje,
    };
  }

  async getTrendData(
    timeFilter: string,
    actor?: { id?: string; rol?: RolUsuario },
  ): Promise<PuntoTendencia[]> {
    try {
      // Usar el mismo cálculo de fechas que getDashboardData para consistencia
      const { startDate, endDate } =
        this.calculateDateRangeFromFilter(timeFilter);
      let groupBy: 'day' | 'week' | 'month' = 'day';

      // Determinar cómo agrupar según el filtro de período
      switch (timeFilter) {
        case 'today':
          groupBy = 'day';
          break;
        case 'week':
          groupBy = 'day';
          break;
        case 'month':
          groupBy = 'day';
          break;
        case 'year':
          groupBy = 'month'; // Año → agrupa por mes (12 barras)
          break;
        default:
          groupBy = 'day';
      }

      const processedData = await this.processTrendData(
        startDate,
        endDate,
        groupBy,
        actor,
      );

      return processedData;
    } catch (error) {
      /*
       * La grafica de tendencia tampoco se inventa.
       *
       * Antes: `// En caso de error, devolver datos de muestra` y un `[]`. Una
       * grafica vacia se lee «no hubo cobranza en el periodo», que es justo el
       * defecto §P21 que ya costo un incidente: el dueño vio ingresos cero en
       * los doce meses del año habiendo 7.883.331 cobrados.
       *
       * Se deja subir. Si esta consulta falla, la base esta en problemas y el
       * resto del tablero tampoco es de fiar: mas vale decirlo que pintar una
       * grafica plana que parece un dato.
       */
      this.logger.error(
        'Error calculando la tendencia del tablero',
        error instanceof Error ? error.stack : error,
      );
      throw error;
    }
  }

  private async processTrendData(
    startDate: Date,
    endDate: Date,
    groupBy: 'day' | 'week' | 'month',
    actor?: { id?: string; rol?: RolUsuario },
  ) {
    const result: PuntoTendencia[] = [];

    // Nota: el valor de cobros debe salir del ledger contable.
    // Para mantener consistencia con RoutesService (metaDelDia), el objetivo toma:
    // - Meta nominal: 1 cuota por préstamo (la más antigua en criterio) cuya fechaVencimiento <= inicio del día.
    // La cuota inicial queda fuera de esta tendencia porque contabilidad la expone separada de cobranza.

    // 1) Cobros contables dentro del rango
    const where = await this.getLedgerCobranzaWhere(startDate, endDate, actor);
    const ledgerCobros = await this.prisma.journalLine.findMany({
      where,
      select: {
        debitAmount: true,
        journalEntry: {
          select: { createdAt: true, fechaContable: true },
        },
      },
    });

    // Agrupar por día Bogotá según la fecha contable efectiva
    // (fechaContable ?? createdAt), la misma que muestra el libro.
    const pagosPorDiaKey = new Map<string, number>();
    for (const line of ledgerCobros) {
      const fechaAsiento =
        line?.journalEntry?.fechaContable ?? line?.journalEntry?.createdAt;
      if (!fechaAsiento) continue;
      const { startDate: dStart } = getBogotaStartEndOfDay(
        new Date(fechaAsiento),
      );
      const key = dStart.toISOString();
      pagosPorDiaKey.set(
        key,
        (pagosPorDiaKey.get(key) || 0) + Number(line.debitAmount || 0),
      );
    }

    // 2) Meta nominal diaria (target)
    // Regla consistente con RoutesService/daily-visits:
    // - Por préstamo, contar 1 cuota si:
    //   a) Existe una cuota NO pagada (pendiente/parcial/vencida/prorrogada) con fechaVencimiento <= inicio del día
    //      -> tomar la más antigua.
    //   b) Si NO existe deuda hasta ese día, contar una cuota PAGADA en ESE día (fechaPago en el día)
    //      -> tomar la más antigua por fechaVencimiento para determinismo.
    const { startDate: _endDayStartUTC, endDate: endDayEndUTC } =
      getBogotaStartEndOfDay(endDate);

    /**
     * Las cuotas que pueden ser el objetivo de algun dia del periodo.
     *
     * ── Lo que cargaba, y lo que cuesta ──────────────────────────────────
     *
     * Esto traia TODAS las cuotas impagas de la historia hasta el fin del
     * rango. Medido con una sonda dentro de `getDashboardData`, sobre la base
     * de carga (2.000 clientes, 3.000 creditos, 90.000 cuotas):
     *
     *     SONDA /dashboard  trendData=1516ms  ... SUMA=1630ms
     *
     * O sea que de todo el tablero, **la grafica de tendencia era el 90%**; las
     * otras catorce consultas juntas sumaban unos 100 ms. (De paso: por eso no
     * se paralelizaron las catorce, que era el plan inicial. No habria cambiado
     * nada.)
     *
     * ── Por que basta con muchas menos ───────────────────────────────────
     *
     * El bucle de abajo, para cada dia, recorre estas cuotas en orden y se
     * queda con **la primera de cada credito** que a esa fecha estuviera
     * vencida y sin pagar. De las treinta cuotas impagas que puede tener un
     * credito, **solo la mas antigua puede salir elegida nunca**: en cuanto
     * entra, `if (cuotaObjetivoPorPrestamo.has(pid)) continue` descarta el
     * resto.
     *
     * La excepcion es la cuota PARCIAL ya cubierta: si su pendiente es 0 se
     * salta y pasa el turno a la siguiente. Por eso el `DISTINCT ON` pide la
     * mas antigua **que tenga pendiente**, no la mas antigua a secas.
     *
     * Y las PAGADA del rango se siguen trayendo enteras: una de ellas puede ser
     * mas antigua que la impaga y, para un dia anterior a su pago, es la que
     * corresponde. Son pocas.
     *
     * Medido con la base de carga: de **60.000 filas a 3.000**.
     *
     * ── Lo que ya no se pide ─────────────────────────────────────────────
     *
     * `prestamo: { select: { frecuenciaPago: true } }` se seleccionaba y **no
     * se usaba en ningun sitio** de esta funcion: obligaba a una union por
     * cada fila para nada.
     */
    const cuotasObjetivoCandidatas = await this.prisma.$queryRaw<
      {
        prestamoId: string;
        fechaVencimiento: Date;
        monto: unknown;
        montoPagado: unknown;
        estado: EstadoCuota;
        fechaPago: Date | null;
      }[]
    >`
      (
        SELECT DISTINCT ON (q."prestamoId")
               q."prestamoId"        AS "prestamoId",
               q."fechaVencimiento"  AS "fechaVencimiento",
               q."monto"             AS "monto",
               q."montoPagado"       AS "montoPagado",
               q."estado"            AS "estado",
               q."fechaPago"         AS "fechaPago"
        FROM cuotas q
        JOIN "Prestamo" p ON p.id = q."prestamoId"
        ${this.joinRutaSupervisorSql(actor)}
        WHERE p."eliminadoEn" IS NULL
          AND p.estado IN ('ACTIVO', 'EN_MORA', 'PAGADO')
          AND q."fechaVencimiento" <= ${endDayEndUTC}
          AND q.estado IN ('PENDIENTE', 'PARCIAL', 'VENCIDA', 'PRORROGADA')
          AND (q.estado <> 'PARCIAL' OR (q."monto" - q."montoPagado") > 0)
        ORDER BY q."prestamoId", q."fechaVencimiento" ASC
      )
      UNION ALL
      (
        SELECT q."prestamoId", q."fechaVencimiento", q."monto",
               q."montoPagado", q."estado", q."fechaPago"
        FROM cuotas q
        JOIN "Prestamo" p ON p.id = q."prestamoId"
        ${this.joinRutaSupervisorSql(actor)}
        WHERE p."eliminadoEn" IS NULL
          AND p.estado IN ('ACTIVO', 'EN_MORA', 'PAGADO')
          AND q."fechaVencimiento" <= ${endDayEndUTC}
          AND q.estado = 'PAGADA'
          AND q."fechaPago" >= ${startDate}
      )
      ORDER BY 1, 2 ASC
    `;

    /*
     * El mismo nombre de antes para no tocar las dos ramas que lo recorren, y
     * los numeros ya convertidos: `$queryRaw` devuelve los `Decimal` como
     * string y el bucle hacia `Number(...)` igualmente.
     */
    const cuotasNoPagadasHastaFin = cuotasObjetivoCandidatas.map((c) => ({
      prestamoId: c.prestamoId,
      fechaVencimiento: c.fechaVencimiento,
      monto: Number(c.monto ?? 0),
      montoPagado: Number(c.montoPagado ?? 0),
      estado: c.estado,
      fechaPago: c.fechaPago,
    }));

    /**
     * Las claves de dia, calculadas UNA vez y compartidas por las dos ramas.
     *
     * Estaba dentro de la rama diaria, asi que la mensual -la de «Año»- no lo
     * usaba y recalculaba por cuota y por dia.
     */
    const cuotasPreparadas = cuotasNoPagadasHastaFin
      .filter((c) => c.prestamoId)
      .map((c) => ({
        prestamoId: String(c.prestamoId),
        vtoKey: getBogotaDayKey(new Date(c.fechaVencimiento)),
        estado: c.estado,
        pagoTime: c.fechaPago ? new Date(c.fechaPago).getTime() : null,
        monto: Number(c.monto || 0),
        montoPagado: Number(c.montoPagado || 0),
      }));

    if (groupBy === 'day') {
      // Agrupar por día
      const daysDiff = Math.ceil(
        (endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24),
      );
      const daysOfWeek = ['Dom', 'Lun', 'Mar', 'Mie', 'Jue', 'Vie', 'Sab'];

      // Limitar a máximo 30 días
      const maxDays = Math.min(daysDiff, 30);

      /**
       * Lo que de cada cuota NO depende del día, calculado una sola vez.
       *
       * El bucle de abajo recorre las cuotas una vez por cada día del período,
       * y dentro llamaba a `getBogotaDayKey(new Date(c.fechaVencimiento))` en
       * cada pasada. Con 30 días y 63.712 cuotas eso son 1,9 MILLONES de
       * llamadas para calcular 63.712 valores distintos.
       *
       * Medido: `/dashboard` tardaba 10,2 segundos con 5.024 clientes y 8.014
       * créditos, y de ahí solo 0,5 s eran base de datos —una única consulta de
       * 63.712 filas—. El resto era esto.
       *
       * Y antes de cachear los formateadores de `Intl` en `date-utils` era
       * peor: a 62 µs por llamada, 1,9 millones son casi dos minutos, que es
       * por lo que el primer barrido con volumen ni recibió respuesta.
       *
       * La clave de día de un vencimiento no cambia según el día que se esté
       * pintando, así que se calcula una vez y se reutiliza. El resto de la
       * lógica del bucle se queda igual: lo que SÍ depende del día —si ya
       * estaba pagada a esa fecha— sigue dentro.
       */

      for (let i = 0; i <= maxDays; i++) {
        const currentDate = new Date(startDate);
        currentDate.setUTCDate(startDate.getUTCDate() + i);

        // No procesar días futuros
        if (currentDate > endDate) break;

        const { startDate: dayStartBogota, endDate: dayEndBogota } =
          getBogotaStartEndOfDay(currentDate);
        const dayKey = dayStartBogota.toISOString();
        const cutoffTime = dayEndBogota.getTime();
        // La clave del dia que se esta pintando, no la de hoy: el bucle
        // recorre el periodo entero y cada vuelta compara los vencimientos
        // contra ESE dia. Se llamaba `hoyBogotaKey` y se leia como un bug.
        const diaKeyBogota = getBogotaDayKey(currentDate);

        const pagos = pagosPorDiaKey.get(dayKey) || 0;
        const total = pagos;
        const dia = getBogotaWeekday(currentDate);
        const mes = currentDate.toLocaleDateString('es-CO', {
          timeZone: 'America/Bogota',
          month: 'short',
        });
        const label = `${daysOfWeek[dia]} ${Number(diaKeyBogota.slice(-2))}/${mes}`;
        // El libro conserva el cobro aunque no haya jornada de ruta.
        if (dia === 0) {
          result.push({ label, value: total, target: 0, diaNoLaboral: true });
          continue;
        }

        // Calcular meta operativa del día: una cuota objetivo por préstamo
        const cuotaObjetivoPorPrestamo = new Map<string, number>();

        for (const c of cuotasPreparadas) {
          if (c.vtoKey > diaKeyBogota) continue; // Not yet due as of this day

          // Was it paid on or before this day?
          if (c.estado === EstadoCuota.PAGADA && c.pagoTime !== null) {
            if (c.pagoTime <= cutoffTime) {
              continue; // It was already paid by the end of this day
            }
          }

          const pid = c.prestamoId;

          // Solo tomar una cuota por préstamo (la primera válida para este día)
          if (cuotaObjetivoPorPrestamo.has(pid)) continue;

          const montoFull = c.monto;
          const montoPagado = c.montoPagado;
          const montoPendiente =
            c.estado === EstadoCuota.PARCIAL
              ? Math.max(0, montoFull - montoPagado)
              : montoFull;

          if (montoPendiente <= 0) continue;

          cuotaObjetivoPorPrestamo.set(pid, montoPendiente);
        }

        const target = Array.from(cuotaObjetivoPorPrestamo.values()).reduce(
          (sum, value) => sum + Number(value || 0),
          0,
        );

        result.push({
          label,
          value: total,
          target,
        });
      }
    } else if (groupBy === 'week') {
      // Este modo no se usa actualmente (week agrupa en días), pero lo dejamos consistente.
      // Si en el futuro se activa, se debe definir meta semanal como suma de metas diarias.
      return [];
    } else if (groupBy === 'month') {
      // Agrupar por mes sumando valores diarios (value y target)
      const monthMapValue = new Map<string, number>();
      const monthMapTarget = new Map<string, number>();

      // Recorremos días dentro del rango para agregar de forma consistente (máx 366 días en year)
      const cursor = new Date(startDate);
      const { startDate: cStart } = getBogotaStartEndOfDay(cursor);
      cursor.setTime(cStart.getTime());

      while (cursor <= endDate) {
        const { startDate: dayStartBogota, endDate: dayEndBogota } =
          getBogotaStartEndOfDay(cursor);
        const dayKey = dayStartBogota.toISOString();
        const cutoffTime = dayEndBogota.getTime();
        const diaKeyBogota = getBogotaDayKey(cursor);
        const monthKey = diaKeyBogota.slice(0, 7);

        const pagos = pagosPorDiaKey.get(dayKey) || 0;
        monthMapValue.set(monthKey, (monthMapValue.get(monthKey) || 0) + pagos);
        cursor.setUTCDate(cursor.getUTCDate() + 1);
        if (getBogotaWeekday(dayStartBogota) === 0) continue;

        // Calcular meta operativa del día: una cuota objetivo por préstamo
        const cuotaObjetivoPorPrestamo = new Map<string, number>();

        /*
         * Con las claves YA calculadas, igual que la rama diaria.
         *
         * Aquí se llamaba a `getBogotaDayKey(new Date(c.fechaVencimiento))`
         * por cada cuota y por cada día del rango. Con «Año» son hasta 366
         * días: incluso con las cuotas reducidas a una por crédito eso serían
         * ~1,1 millones de llamadas a `Intl` para calcular 3.000 valores
         * distintos. El arreglo existía desde antes pero solo se había
         * aplicado a la rama de días.
         */
        for (const c of cuotasPreparadas) {
          if (c.vtoKey > diaKeyBogota) continue;

          if (c.estado === EstadoCuota.PAGADA && c.pagoTime !== null) {
            if (c.pagoTime <= cutoffTime) continue;
          }

          const pid = c.prestamoId;

          // Solo tomar una cuota por préstamo (la primera válida para este día)
          if (cuotaObjetivoPorPrestamo.has(pid)) continue;

          const montoPendiente =
            c.estado === EstadoCuota.PARCIAL
              ? Math.max(0, c.monto - c.montoPagado)
              : c.monto;

          if (montoPendiente <= 0) continue;

          cuotaObjetivoPorPrestamo.set(pid, montoPendiente);
        }

        const target = Array.from(cuotaObjetivoPorPrestamo.values()).reduce(
          (sum, value) => sum + Number(value || 0),
          0,
        );

        monthMapTarget.set(
          monthKey,
          (monthMapTarget.get(monthKey) || 0) + target,
        );

      }

      // Generar puntos de tendencia por mes dentro del rango
      for (const [key, total] of monthMapValue) {
        const target = monthMapTarget.get(key) || 0;

        const monthName = new Date(key + '-01T12:00:00Z').toLocaleDateString('es-CO', {
          timeZone: 'America/Bogota',
          month: 'short',
        });
        const label = `${monthName} ${key.slice(0, 4)}`;

        result.push({
          label,
          value: total,
          target,
        });

      }
    }

    return result;
  }

  private getSampleTrendData(): PuntoTendencia[] {
    // Devolvemos array vacío para evitar datos ficticios en producción
    return [];
  }

  // El retorno se anota a proposito: sin la anotacion el literal se infiere
  // solo y Prisma no comprueba los campos ni los valores de enum, y encima el
  // resultado del aggregate que lo usa se degradaba a `{}`.
  private async getLedgerCobranzaWhere(
    startDate: Date,
    endDate: Date,
    actor?: { id?: string; rol?: RolUsuario },
  ): Promise<Prisma.JournalLineWhereInput> {
    // Primero, los ids de todos los pagos regularizados
    const regularizedPagoIds = await this.prisma.pago
      .findMany({
        where: { origenGestion: 'CIERRE_PENDIENTE' },
        select: { id: true },
      })
      .then((pagos) => pagos.map((p) => p.id));

    // Para el supervisor la cobranza del ledger se acota a los pagos de sus
    // rutas (o registrados por él): el asiento referencia el pago por id, así
    // que el filtro entra por `journalEntry.referenceId`.
    const pagosAmbitoIds = this.esSupervisor(actor)
      ? await this.prisma.pago
          .findMany({
            where: { reversion: null, ...this.ambitoPago(actor) },
            select: { id: true },
          })
          .then((pagos) => pagos.map((p) => p.id))
      : null;

    return {
      OR: [
        { accountCode: { startsWith: '1.1' } },
        { accountCode: { startsWith: '1.2' } },
      ],
      debitAmount: { gt: 0 },
      journalEntry: {
        isOpening: false,
        referenceType: 'PAGO',
        OR: rangoFechaLibro(startDate, endDate),
        NOT: {
          referenceId: { in: regularizedPagoIds },
        },
        ...(pagosAmbitoIds
          ? { referenceId: { in: pagosAmbitoIds } }
          : {}),
      },
    };
  }

  private async getLedgerCobranzaTotal(
    startDate: Date,
    endDate: Date,
    actor?: { id?: string; rol?: RolUsuario },
  ): Promise<number> {
    const where = await this.getLedgerCobranzaWhere(startDate, endDate, actor);
    const res = await this.prisma.journalLine.aggregate({
      where,
      _sum: { debitAmount: true },
    });
    return Number(res._sum.debitAmount || 0);
  }

  private mapApproval(approval: AprobacionDelTablero) {
    return {
      id: approval.id,
      type: this.mapApprovalType(approval.tipoAprobacion),
      description: this.getApprovalDescription(approval.tipoAprobacion),
      requestedBy: `${approval.solicitadoPor.nombres} ${approval.solicitadoPor.apellidos}`,
      time: new Date(approval.creadoEn).toLocaleTimeString('es-ES', {
        hour: '2-digit',
        minute: '2-digit',
      }),
      details: this.getApprovalDetails(approval),
      status: 'pending' as const,
      priority: this.determinePriority(approval.tipoAprobacion),
      amount: this.extractAmountFromApproval(approval),
    };
  }

  private mapApprovalType(tipo: TipoAprobacion): string {
    const map: Record<string, string> = {
      NUEVO_CLIENTE: 'cliente',
      NUEVO_PRESTAMO: 'credito',
      GASTO: 'gasto',
      SOLICITUD_BASE_EFECTIVO: 'base-dinero',
      PRORROGA_PAGO: 'prorroga',
    };
    return map[tipo] || 'cliente';
  }

  private getApprovalDescription(tipo: string): string {
    const map: Record<string, string> = {
      NUEVO_CLIENTE: 'Nuevo cliente',
      NUEVO_PRESTAMO: 'Solicitud de crédito',
      GASTO: 'Gasto operativo',
      SOLICITUD_BASE_EFECTIVO: 'Base de efectivo',
      PRORROGA_PAGO: 'Prórroga de cuota',
    };
    return map[tipo] || 'Aprobación pendiente';
  }

  private getApprovalDetails(approval: AprobacionDelTablero): string {
    try {
      const data =
        typeof approval.datosSolicitud === 'string'
          ? JSON.parse(approval.datosSolicitud)
          : approval.datosSolicitud;

      switch (approval.tipoAprobacion) {
        case 'NUEVO_CLIENTE':
          return `${data.nombres || ''} ${data.apellidos || ''} - ${data.dni || 'Sin DNI'}`;
        case 'NUEVO_PRESTAMO':
          return `${data.producto || 'Producto no especificado'} - ${data.plazo || 0} meses`;
        case 'GASTO':
          return `${data.descripcion || 'Gasto sin descripción'}`;
        case 'SOLICITUD_BASE_EFECTIVO':
          return `Para cambio a clientes`;
        case 'PRORROGA_PAGO':
          return `Reprogramación hasta ${data.nuevaFecha || 'fecha no especificada'}`;
        default:
          return 'Detalles no disponibles';
      }
    } catch (error) {
      return 'Error al obtener detalles';
    }
  }

  private determinePriority(tipo: string): 'high' | 'medium' | 'low' {
    const highPriority = ['NUEVO_PRESTAMO', 'SOLICITUD_BASE_EFECTIVO'];
    const mediumPriority = ['NUEVO_CLIENTE', 'PRORROGA_PAGO'];

    if (highPriority.includes(tipo)) return 'high';
    if (mediumPriority.includes(tipo)) return 'medium';
    return 'low';
  }

  private extractAmountFromApproval(
    approval: AprobacionDelTablero,
  ): number | undefined {
    try {
      const data =
        typeof approval.datosSolicitud === 'string'
          ? JSON.parse(approval.datosSolicitud)
          : approval.datosSolicitud;

      if (data.monto) return parseFloat(data.monto);
      return undefined;
    } catch (error) {
      return undefined;
    }
  }

  private mapDelinquentAccount(loan: PrestamoEnMora, hoyInicioBogota: Date) {
    const cuotaVencida = loan.cuotas[0];
    const eff = cuotaVencida
      ? cuotaVencida?.fechaVencimientoProrroga
        ? new Date(cuotaVencida.fechaVencimientoProrroga)
        : new Date(cuotaVencida.fechaVencimiento)
      : null;

    const daysLate =
      eff && !isNaN(eff.getTime())
        ? Math.max(0, differenceInDays(hoyInicioBogota, eff))
        : 0;

    const asignacion = loan.cliente.asignacionesRuta?.[0];
    const collectorName = asignacion?.cobrador
      ? `${asignacion.cobrador.nombres} ${asignacion.cobrador.apellidos}`
      : 'No asignado';
    const routeName = asignacion?.ruta?.nombre || 'General';

    return {
      id: loan.id,
      client: `${loan.cliente.nombres} ${loan.cliente.apellidos}`,
      daysLate,
      amountDue: parseFloat(loan.saldoPendiente.toString()),
      collector: collectorName,
      route: routeName,
      status: this.determineDelinquentStatus(daysLate),
    };
  }

  private determineDelinquentStatus(daysLate: number): string {
    if (daysLate > 15) return 'critical';
    if (daysLate > 8) return 'moderate';
    return 'mild';
  }

  private mapRecentActivity(approval: AprobacionDelTablero) {
    return {
      id: approval.id,
      client: `${approval.solicitadoPor.nombres} ${approval.solicitadoPor.apellidos}`,
      action: this.getRecentActivityAction(
        approval.tipoAprobacion,
        approval.estado,
      ),
      amount: this.getRecentActivityAmount(approval),
      time: new Date(approval.actualizadoEn).toLocaleTimeString('es-ES', {
        hour: '2-digit',
        minute: '2-digit',
      }),
      status:
        approval.estado === EstadoAprobacion.APROBADO ? 'approved' : 'alert',
    };
  }

  private getRecentActivityAction(
    tipo: TipoAprobacion,
    estado: EstadoAprobacion,
  ): string {
    const actionMap: Record<string, string> = {
      NUEVO_CLIENTE: 'Cliente aprobado',
      NUEVO_PRESTAMO: 'Crédito aprobado',
      GASTO: 'Gasto aprobado',
      SOLICITUD_BASE_EFECTIVO: 'Base de efectivo aprobada',
      PRORROGA_PAGO: 'Prórroga autorizada',
    };

    const baseAction = actionMap[tipo] || 'Aprobación procesada';
    return estado === EstadoAprobacion.APROBADO
      ? baseAction
      : `${baseAction} rechazada`;
  }

  private getRecentActivityAmount(approval: AprobacionDelTablero): string {
    try {
      const data =
        typeof approval.datosSolicitud === 'string'
          ? JSON.parse(approval.datosSolicitud)
          : approval.datosSolicitud;

      if (data.monto) {
        return new Intl.NumberFormat('es-ES', {
          style: 'currency',
          currency: 'COP',
          minimumFractionDigits: 0,
        }).format(Number(data.monto));
      }
      return '-';
    } catch (error) {
      return '-';
    }
  }

  /**
   * Calcula el rango de fechas según el filtro de período (Sincronizado con Bogotá)
   */
  private calculateDateRangeFromFilter(timeFilter: string): {
    startDate: Date;
    endDate: Date;
  } {
    const period = (
      ['today', 'week', 'month', 'year'].includes(timeFilter)
        ? timeFilter
        : 'month'
    ) as BogotaPeriod;

    const { startDate, endDate } = calculateDateRange(period);
    return { startDate, endDate };
  }
}
