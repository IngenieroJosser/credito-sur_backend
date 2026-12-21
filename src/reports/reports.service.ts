import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { auditarSolicitudAprobacion } from '../common/auditoria-solicitud';
import { EstadoAprobacion, RolUsuario, Prisma } from '@prisma/client';
import { tokensNormalizadosDeBusqueda } from '../common/busqueda-por-palabras';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import {
  PrestamosMoraFiltrosDto,
  TotalesMoraDto,
  PrestamoMoraDto,
} from './dto/prestamo-mora.dto';
import { PrestamosMoraResponseDto } from './dto/responses.dto';
import { differenceInDays, format } from 'date-fns';
import {
  TotalesVencidasDto,
  DecisionCastigoDto,
  CuentasVencidasFiltrosDto,
} from './dto/cuentas-vencidas.dto';
import { CuentasVencidasResponseDto } from './dto/responses-cuentas-vencidas.dto';
import { TipoAprobacion, EstadoPrestamo } from '@prisma/client';
import {
  ReportPeriod,
  GetOperationalReportDto,
} from './dto/get-operational-report.dto';
import {
  OperationalReportResponse,
  RoutePerformanceDetail,
} from './dto/responses-routes.dto';
import {
  computeEficienciaRecaudo,
  computeMetaRecaudoPeriodo,
  type CuotaParaMetaRecaudo,
  type PeriodoDeMeta,
} from './meta-recaudo';
import {
  TimeFilterPeriod,
  calculateDateRange,
  getBogotaDayKey,
  getBogotaStartEndOfDay,
  getBogotaStartEndOfDayFromKey,
} from '../utils/date-utils';
import { calcularDiasMoraOperativos } from '../loans/mora.service';
import { RoutesService } from '../routes/routes.service';
import {
  generarExcelMora,
  generarPDFMora,
  MoraRow,
  MoraTotales,
} from '../templates/exports/cuentas-mora.template';
import {
  generarExcelVencidas,
  generarPDFVencidas,
  VencidasRow,
  VencidasTotales,
} from '../templates/exports/cuentas-vencidas.template';
import {
  generarExcelOperativo,
  generarPDFOperativo,
  OperativoRow,
  OperativoResumen,
} from '../templates/exports/reporte-operativo.template';
import {
  generarExcelFinanciero,
  generarPDFFinanciero,
} from '../templates/exports/reporte-financiero.template';

@Injectable()
export class ReportsService {
  private agregarBusqueda(where: Prisma.PrestamoWhereInput, busqueda?: string) {
    const tokens = tokensNormalizadosDeBusqueda(busqueda ?? '');
    if (!tokens.length) return;

    // Mantener los filtros previos, incluido el OR de estados.
    const previas = where.AND ?? [];
    where.AND = [
      ...(Array.isArray(previas) ? previas : [previas]),
      ...tokens.map((token) => ({
        OR: [
          { busquedaNorm: { contains: token } },
          { cliente: { busquedaNorm: { contains: token } } },
        ],
      })),
    ];
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificacionesService: NotificacionesService,
    private readonly routesService: RoutesService,
  ) {}

  async getFinancialSummary(startDate: Date, endDate: Date) {
    const { endDate: end } = getBogotaStartEndOfDay(endDate);

    const ingresosResult = await this.prisma.pago.aggregate({
      _sum: { montoTotal: true },
      where: {
        reversion: null,
        fechaPago: {
          gte: startDate,
          lte: end,
        },
      },
    });

    const egresosResult = await this.prisma.gasto.aggregate({
      _sum: { monto: true },
      where: {
        fechaGasto: {
          gte: startDate,
          lte: end,
        },
        estadoAprobacion: EstadoAprobacion.APROBADO,
      },
    });

    const ingresos = Number(ingresosResult._sum.montoTotal || 0);
    const egresos = Number(egresosResult._sum.monto || 0);
    const utilidad = ingresos - egresos;
    const margen = ingresos > 0 ? (utilidad / ingresos) * 100 : 0;

    return {
      ingresos,
      egresos,
      utilidad,
      margen: Number(margen.toFixed(2)),
    };
  }

  async getMonthlyEvolution(year: number) {
    // El rango y la agrupación deben usar el mismo calendario, también en servidores UTC.
    const { startDate: startOfYear } = getBogotaStartEndOfDayFromKey(
      `${year}-01-01`,
    );
    const { endDate: endOfYear } = getBogotaStartEndOfDayFromKey(
      `${year}-12-31`,
    );

    const pagos = await this.prisma.pago.findMany({
      where: {
        reversion: null,
        fechaPago: { gte: startOfYear, lte: endOfYear },
        /*
         * Excluir los de cierre pendiente SIN perder los de siempre.
         *
         * Esto era `NOT: { origenGestion: 'CIERRE_PENDIENTE' }`, y en SQL
         * `NOT (columna = 'X')` vale UNKNOWN cuando la columna es NULL, asi que
         * la fila NO pasa. `origenGestion` es nulo en el cobro normal de la
         * calle —medido: 84 de 85 pagos—, de modo que ese `NOT` dejaba fuera
         * CASI TODOS los pagos.
         *
         * Lo que veia el dueno: el grafico de evolucion mensual del reporte
         * financiero mostraba ingresos 0 en los DOCE meses y solo egresos, o
         * sea un negocio que pierde dinero todos los meses, habiendo 7.883.331
         * de cobranza en la base.
         *
         * Los otros siete sitios del backend que filtran por `origenGestion` ya
         * usaban esta forma; este se quedo atras.
         */
        OR: [
          { origenGestion: null },
          { origenGestion: { not: 'CIERRE_PENDIENTE' } },
        ],
      },
      select: { fechaPago: true, montoTotal: true },
    });

    const gastos = await this.prisma.gasto.findMany({
      where: {
        fechaGasto: { gte: startOfYear, lte: endOfYear },
        estadoAprobacion: EstadoAprobacion.APROBADO,
      },
      select: { fechaGasto: true, monto: true },
    });

    const months = Array.from({ length: 12 }, (_, i) => ({
      mes: new Date(Date.UTC(year, i, 15, 17, 0, 0)).toLocaleString('es-ES', {
        month: 'short',
        timeZone: 'America/Bogota',
      }),
      ingresos: 0,
      egresos: 0,
      utilidad: 0,
    }));

    // El mes de cada fila, tambien en Bogota: `getBogotaDayKey` da
    // `YYYY-MM-DD` ya convertido, y de ahi sale el indice del mes.
    const mesBogota = (fecha: Date) =>
      Number(getBogotaDayKey(fecha).slice(5, 7)) - 1;

    pagos.forEach((p) => {
      const month = mesBogota(p.fechaPago);
      if (month < 0 || month > 11) return;
      months[month].ingresos += Number(p.montoTotal);
    });

    gastos.forEach((g) => {
      const month = mesBogota(g.fechaGasto);
      if (month < 0 || month > 11) return;
      months[month].egresos += Number(g.monto);
    });

    months.forEach((m) => {
      m.utilidad = m.ingresos - m.egresos;
    });

    return months;
  }

  async getExpenseDistribution(startDate: Date, endDate: Date) {
    const { endDate: end } = getBogotaStartEndOfDay(endDate);

    const gastos = await this.prisma.gasto.groupBy({
      by: ['tipoGasto'],
      _sum: { monto: true },
      where: {
        fechaGasto: { gte: startDate, lte: end },
        estadoAprobacion: EstadoAprobacion.APROBADO,
      },
    });

    return gastos.map((g) => ({
      categoria: g.tipoGasto,
      monto: Number(g._sum.monto || 0),
    }));
  }

  async getFinancialTargets() {
    const envValue =
      process.env.REPORTS_META_MARGEN ||
      process.env.META_MARGEN ||
      process.env.NEXT_PUBLIC_META_MARGEN;
    if (
      typeof envValue === 'undefined' ||
      envValue === null ||
      envValue === ''
    ) {
      return { metaMargen: null };
    }
    const parsed = parseFloat(envValue);
    const metaMargen = Number.isFinite(parsed) ? parsed : null;
    return { metaMargen };
  }

  /**
   * Filtro de ruta según el rol del actor, para restringir los reportes a lo
   * que le corresponde SIN alterar los cálculos: solo acota el conjunto.
   *
   * - Supervisor: solo las rutas que supervisa.
   * - Cobrador: solo las suyas (asignación activa o cobrador de la ruta).
   * - Admin, coordinador, superadmin (o sin actor): sin filtro, ven todo.
   *
   * Se aplica sobre consultas de Préstamo (`{ ruta: { is: ... } }`).
   */
  private filtroRutaScopePrestamo(
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Prisma.PrestamoWhereInput {
    const rol = String(actor?.rol || '').toUpperCase();
    if (!actor?.id) return {};
    if (rol === RolUsuario.SUPERVISOR) {
      return { ruta: { is: { supervisorId: actor.id } } };
    }
    if (rol === RolUsuario.COBRADOR) {
      return {
        ruta: {
          is: {
            OR: [
              { cobradorId: actor.id },
              {
                asignaciones: { some: { activa: true, cobradorId: actor.id } },
              },
            ],
          },
        },
      };
    }
    return {};
  }

  async obtenerPrestamosEnMora(
    filtros: PrestamosMoraFiltrosDto,
    pagina: number = 1,
    limite: number = 50,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Promise<PrestamosMoraResponseDto> {
    const skip = (pagina - 1) * limite;

    const { startDate: hoyInicioBogota } = getBogotaStartEndOfDay(new Date());
    const hoyKeyBogota = getBogotaDayKey(new Date());

    const utcDateKey = (d: Date): string => {
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const day = String(d.getUTCDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    };

    const whereConditions: Prisma.PrestamoWhereInput = {
      estado: { in: ['EN_MORA', 'ACTIVO'] },
      // Mismo caso que en cuentas vencidas: sin esto, un credito archivado
      // reaparecia en el reporte de mora.
      eliminadoEn: null,
      // Respaldo defensivo: si un cliente fue archivado antes del fix en cascada,
      // sus creditos no deben aparecer en mora.
      cliente: { eliminadoEn: null },
      // El supervisor/cobrador solo ve la mora de sus rutas.
      ...this.filtroRutaScopePrestamo(actor),
    };

    // Nota importante:
    // No dependemos únicamente de que el job marque la cuota como VENCIDA.
    // Para el reporte (y para que sea consistente con ruta/dashboard), consideramos
    // cuotas no pagadas (PENDIENTE/PARCIAL/VENCIDA) y validamos en memoria con
    // la fecha efectiva (prórroga si existe) contra la llave Bogotá.
    whereConditions.OR = [
      { estado: 'EN_MORA' },
      {
        cuotas: {
          some: {
            estado: { in: ['PENDIENTE', 'PARCIAL', 'VENCIDA'] },
            // Filtro preliminar por fecha (evita traer demasiadas filas). Luego se valida en memoria
            // con la fecha efectiva (prórroga si existe) y la llave Bogotá.
            fechaVencimiento: { lt: hoyInicioBogota },
          },
        },
      },
    ];

    // Aplicar filtros
    this.agregarBusqueda(whereConditions, filtros.busqueda);

    if (filtros.nivelRiesgo) {
      // Se anota el objeto: `cliente` es un `XOR` de Prisma (filtro de relacion o filtro de
      // campos), y sin la anotacion tsc elige la rama del filtro de relacion, donde
      // `nivelRiesgo` no existe.
      const filtroCliente: Prisma.ClienteWhereInput = {
        ...whereConditions.cliente,
        nivelRiesgo: filtros.nivelRiesgo,
      };
      whereConditions.cliente = filtroCliente;
    }

    if (filtros.rutaId) {
      const clientesRuta = await this.prisma.asignacionRuta.findMany({
        where: {
          rutaId: filtros.rutaId,
          activa: true,
        },
        select: { clienteId: true },
      });

      const clienteIds = clientesRuta.map((cr) => cr.clienteId);
      whereConditions.clienteId = { in: clienteIds };
    }

    if (filtros.cobradorId) {
      const rutasCobrador = await this.prisma.ruta.findMany({
        where: {
          cobradorId: filtros.cobradorId,
          activa: true,
        },
        select: { id: true },
      });

      const rutaIds = rutasCobrador.map((rc) => rc.id);
      const clientesRuta = await this.prisma.asignacionRuta.findMany({
        where: {
          rutaId: { in: rutaIds },
          activa: true,
        },
        select: { clienteId: true },
      });

      const clienteIds = clientesRuta.map((cr) => cr.clienteId);
      whereConditions.clienteId = { in: clienteIds };
    }

    /*
     * Se traen TODOS los candidatos y la pagina se corta al final, despues del
     * filtro en memoria.
     *
     * Antes la consulta paginaba con `skip`/`take: limite` y el filtro de
     * `tieneMoraReal` se aplicaba DESPUES, sobre esas 50 filas. De ahi salian
     * tres cosas torcidas:
     *
     *  - `total` era el numero de supervivientes de la pagina, no del conjunto,
     *    asi que el paginador decia que habia una sola pagina;
     *  - los `totales` —deuda en riesgo y casos criticos— sumaban solo esas 50
     *    filas: con la cartera real del cliente, la pantalla habria mostrado
     *    MENOS dinero del que hay, sin avisar de nada;
     *  - y las paginas salian de tamaños distintos, porque las filas se
     *    descartaban despues de cortar.
     *
     * El contador que si mira el conjunto completo ya estaba escrito —un
     * `count` guardado en `_totalRaw`, con el guion bajo de «no se usa»— y se
     * tiraba a la basura.
     *
     * No se nota con pocos datos: hoy, en la base de desarrollo, son 41 filas
     * contra un limite de 50. Se nota el dia de la importacion.
     */
    const prestamos = await this.prisma.prestamo.findMany({
      where: whereConditions,
      include: {
        cliente: true,
        /*
         * La ruta DEL CREDITO, con su cobrador.
         *
         * Antes estas dos columnas salian de un
         * `asignacionRuta.findFirst({ clienteId })` dentro del `map` —una
         * consulta por fila— y describian la ruta del CLIENTE. Para un credito
         * sin ruta eso significa mostrarlo en la ruta de su dueño y, peor, con
         * el nombre de un cobrador que no lo tiene en su jornada.
         */
        ruta: { include: { cobrador: true } },
        cuotas: {
          where: {
            estado: { in: ['PENDIENTE', 'PARCIAL', 'VENCIDA'] },
          },
          orderBy: {
            fechaVencimiento: 'asc',
          },
        },
        pagos: {
          where: { reversion: null },
          orderBy: {
            fechaPago: 'desc',
          },
          take: 1,
        },
        extensiones: {
          orderBy: { id: 'desc' },
          take: 1,
        },
      },
      orderBy: [
        {
          cliente: {
            nivelRiesgo: 'desc',
          },
        },
        {
          saldoPendiente: 'desc',
        },
      ],
    });

    // Enriquecer datos con información de ruta y cobrador
    const prestamosEnriquecidosRaw = await Promise.all(
      // El tipo de retorno se DECLARA, no se castea al final: asi un campo que el DTO no
      // tenga -o que el DTO pida y no se mande- deja de compilar. El `as PrestamoMoraDto`
      // que habia abajo dejaba pasar tres campos de prorroga sin declarar.
      prestamos.map(async (prestamo): Promise<PrestamoMoraDto | null> => {
        // Obtener asignación de ruta activa del cliente
        const cuotas = prestamo?.cuotas || [];
        const cuotasVencidas = cuotas.filter((c) => {
          const eff = c?.fechaVencimientoProrroga
            ? new Date(c.fechaVencimientoProrroga)
            : new Date(c.fechaVencimiento);
          if (!eff || isNaN(eff.getTime())) return false;
          const key = utcDateKey(eff);
          return !!key && key < hoyKeyBogota;
        });

        // El tipo del acumulador se DERIVA del arreglo, con
        // `(typeof cuotasVencidas)[number]`, en vez de repetirlo como `any` dos veces.
        type CuotaVencida = (typeof cuotasVencidas)[number];
        const cuotaMasAntigua = cuotasVencidas.reduce(
          (acc, c) => {
            const eff = c?.fechaVencimientoProrroga
              ? new Date(c.fechaVencimientoProrroga)
              : new Date(c.fechaVencimiento);
            if (!acc) return { cuota: c, eff };
            return eff < acc.eff ? { cuota: c, eff } : acc;
          },
          null as null | { cuota: CuotaVencida; eff: Date },
        );

        /*
         * Los días de mora salen de `calcularDiasMoraOperativos`, la MISMA
         * función que usa el proceso de mora, la situación financiera del
         * cliente y el listado de clientes. Antes este reporte tenía aquí su
         * propia cuenta —clave UTC del vencimiento y fechas a mediodía Bogotá—
         * y podía dar un día más que el resto del sistema para la misma cuota.
         */
        const diasMora = cuotaMasAntigua
          ? calcularDiasMoraOperativos(
              cuotaMasAntigua.eff,
              new Date(),
              prestamo?.frecuenciaPago,
            )
          : 0;

        // Calcular monto de mora (suma de intereses de mora de cuotas vencidas)
        const montoMora = cuotasVencidas.reduce(
          (sum, cuota) => sum + cuota.montoInteresMora.toNumber(),
          0,
        );

        // Obtener último pago
        const ultimoPago = prestamo.pagos[0];

        // Prorroga activa: la extension mas reciente
        const extension = prestamo.extensiones?.[0];
        const fechaProrroga = extension?.nuevaFechaVencimiento
          ? format(new Date(extension.nuevaFechaVencimiento), 'yyyy-MM-dd')
          : undefined;
        const diasProrroga = extension?.nuevaFechaVencimiento
          ? Math.ceil(
              (new Date(extension.nuevaFechaVencimiento).getTime() -
                Date.now()) /
                (1000 * 60 * 60 * 24),
            )
          : undefined;

        const tieneMoraReal =
          cuotasVencidas.length > 0 || diasMora > 0 || montoMora > 0;
        // Excluir falsos positivos (incluye casos donde el préstamo quedó EN_MORA
        // por un error histórico o por cuotas que vencen HOY).
        if (!tieneMoraReal) return null;

        return {
          id: prestamo.id,
          numeroPrestamo: prestamo.numeroPrestamo,
          clienteId: prestamo.clienteId,
          cliente: {
            id: prestamo.clienteId,
            nombre: `${prestamo.cliente.nombres} ${prestamo.cliente.apellidos}`,
            documento: prestamo.cliente.dni,
            telefono: prestamo.cliente.telefono,
            direccion: prestamo.cliente.direccion || '',
          },
          diasMora,
          montoMora,
          montoTotalDeuda: prestamo.saldoPendiente.toNumber(),
          montoOriginal: prestamo.monto.toNumber(),
          cuotasVencidas: cuotasVencidas.length,
          ruta: prestamo.ruta?.nombre || 'Sin asignar',
          cobrador: prestamo.ruta?.cobrador
            ? `${prestamo.ruta.cobrador.nombres} ${prestamo.ruta.cobrador.apellidos}`
            : 'Sin asignar',
          nivelRiesgo: prestamo.cliente.nivelRiesgo,
          estado: prestamo.estado,
          ultimoPago: ultimoPago
            ? format(ultimoPago.fechaPago, 'yyyy-MM-dd')
            : undefined,
          fechaVencimiento: format(prestamo.fechaFin, 'yyyy-MM-dd'),
          // Extension de pago (prorroga)
          fechaProrroga,
          diasProrroga,
          tieneProrroga: !!extension,
        };
      }),
    );

    // El `filter(Boolean)` no le quita el `null` al tipo: hace falta el guarda. Antes
    // habia un `as PrestamoMoraDto[]`, que ademas tapaba que al objeto de arriba le
    // faltaban tres campos por declarar en el DTO (los de prorroga).
    const prestamosEnriquecidos = prestamosEnriquecidosRaw.filter(
      (p): p is NonNullable<typeof p> => p !== null,
    );
    const total = prestamosEnriquecidos.length;

    // Calcular totales
    const totalMora = prestamosEnriquecidos.reduce(
      (sum, p) => sum + p.montoMora,
      0,
    );
    const totalDeuda = prestamosEnriquecidos.reduce(
      (sum, p) => sum + p.montoTotalDeuda,
      0,
    );
    const totalCasosCriticos = prestamosEnriquecidos.filter(
      (p) => p.nivelRiesgo === 'ROJO' || p.nivelRiesgo === 'LISTA_NEGRA',
    ).length;

    const totales: TotalesMoraDto = {
      totalMora,
      totalDeuda,
      totalCasosCriticos,
      totalRegistros: total,
    };

    // La pagina se corta aqui: `total` y `totales` ya miran el conjunto
    // completo, que es lo que hace que el paginador y las cifras de dinero
    // digan la verdad con mas de una pagina de morosos.
    const paginaDePrestamos = prestamosEnriquecidos.slice(skip, skip + limite);

    return {
      prestamos: paginaDePrestamos,
      totales,
      total,
      pagina,
      limite,
    };
  }

  async generarReporteMora(
    filtros: PrestamosMoraFiltrosDto,
    formato: 'excel' | 'pdf',
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Promise<{ data: Buffer; contentType: string; filename: string }> {
    // 1. Solo consulta de BD. El actor viaja al listado: exportar no puede
    // ser la puerta trasera del filtro por ruta que el GET ya aplica.
    const data = await this.obtenerPrestamosEnMora(filtros, 1, 10000, actor);
    const prestamos = data.prestamos;
    const fecha = getBogotaDayKey(new Date());

    // 2. Mapeo al tipo del template
    const filas: MoraRow[] = prestamos.map((p) => ({
      numeroPrestamo: p.numeroPrestamo || '',
      cliente: p.cliente?.nombre || '',
      documento: p.cliente?.documento || '',
      diasMora: p.diasMora || 0,
      montoMora: p.montoMora || 0,
      montoTotalDeuda: p.montoTotalDeuda || 0,
      cuotasVencidas: p.cuotasVencidas || 0,
      ruta: p.ruta || '',
      cobrador: p.cobrador || '',
      nivelRiesgo: p.nivelRiesgo || '',
      ultimoPago: p.ultimoPago,
    }));

    const totales: MoraTotales = {
      totalMora: data.totales.totalMora || 0,
      totalDeuda: data.totales.totalDeuda || 0,
      totalCasosCriticos: data.totales.totalCasosCriticos || 0,
      totalRegistros: data.totales.totalRegistros || 0,
    };

    // 3. Delegamos al template
    if (formato === 'excel') return generarExcelMora(filas, totales, fecha);
    if (formato === 'pdf') return generarPDFMora(filas, totales, fecha);

    throw new BadRequestException(
      `Formato de exportacion no valido: ${formato ?? 'ninguno'}. Use "excel" o "pdf".`,
    );
  }

  async obtenerEstadisticasMora(
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    // El supervisor/cobrador solo cuenta la mora de sus rutas.
    const scope = this.filtroRutaScopePrestamo(actor);
    const [
      totalPrestamosMora,
      prestamosRojos,
      prestamosListaNegra,
      moraAcumulada,
      deudaTotal,
    ] = await Promise.all([
      this.prisma.prestamo.count({
        where: { estado: 'EN_MORA', ...scope },
      }),
      this.prisma.prestamo.count({
        where: {
          estado: 'EN_MORA',
          cliente: {
            nivelRiesgo: 'ROJO',
          },
          ...scope,
        },
      }),
      this.prisma.prestamo.count({
        where: {
          estado: 'EN_MORA',
          cliente: {
            nivelRiesgo: 'LISTA_NEGRA',
          },
          ...scope,
        },
      }),
      this.prisma.cuota.aggregate({
        where: {
          estado: 'VENCIDA',
          prestamo: {
            estado: 'EN_MORA',
            ...scope,
          },
        },
        _sum: {
          montoInteresMora: true,
        },
      }),
      this.prisma.prestamo.aggregate({
        where: { estado: 'EN_MORA', ...scope },
        _sum: {
          saldoPendiente: true,
        },
      }),
    ]);

    return {
      totalPrestamosMora,
      casosCriticos: prestamosRojos + prestamosListaNegra,
      moraAcumulada: moraAcumulada._sum.montoInteresMora?.toNumber() || 0,
      deudaTotal: deudaTotal._sum.saldoPendiente?.toNumber() || 0,
    };
  }

  async obtenerCuentasVencidas(
    filtros: CuentasVencidasFiltrosDto,
    pagina: number = 1,
    limite: number = 50,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Promise<CuentasVencidasResponseDto> {
    const skip = (pagina - 1) * limite;
    const hoy = new Date();

    const whereConditions: Prisma.PrestamoWhereInput = {
      fechaFin: { lt: hoy },
      estado: { in: ['EN_MORA', 'INCUMPLIDO', 'PERDIDA'] },
      saldoPendiente: { gt: 0 },
      // Un credito archivado/eliminado (deleteLoan y archiveLoan dejan eliminadoEn)
      // seguia saliendo aqui porque faltaba este filtro: la pantalla mostraba
      // deudas que el usuario ya habia borrado.
      eliminadoEn: null,
      // Respaldo defensivo para creditos huerfanos de clientes archivados antes del fix.
      cliente: { eliminadoEn: null },
      // El supervisor/cobrador solo ve las vencidas de sus rutas.
      ...this.filtroRutaScopePrestamo(actor),
    };

    this.agregarBusqueda(whereConditions, filtros.busqueda);

    if (filtros.nivelRiesgo) {
      // Se anota el objeto: `cliente` es un `XOR` de Prisma (filtro de relacion o filtro de
      // campos), y sin la anotacion tsc elige la rama del filtro de relacion, donde
      // `nivelRiesgo` no existe.
      const filtroCliente: Prisma.ClienteWhereInput = {
        ...whereConditions.cliente,
        nivelRiesgo: filtros.nivelRiesgo,
      };
      whereConditions.cliente = filtroCliente;
    }

    if (filtros.rutaId) {
      const clientesRuta = await this.prisma.asignacionRuta.findMany({
        where: { rutaId: filtros.rutaId, activa: true },
        select: { clienteId: true },
      });
      whereConditions.clienteId = {
        in: clientesRuta.map((cr) => cr.clienteId),
      };
    }

    const total = await this.prisma.prestamo.count({ where: whereConditions });

    /*
     * Sin `skip`/`take`: la pagina se corta al final.
     *
     * `totalRegistros` ya miraba el conjunto completo —es el `count` de
     * arriba—, pero el DINERO (`totalVencido`, `totalInteresesMora`,
     * `totalMontoOriginal`) y el promedio de dias se sumaban sobre las filas de
     * la pagina. O sea que la pantalla decia «41 cuentas» y debajo una deuda
     * que solo cubria las primeras 50: el numero de cuentas y el dinero no
     * hablaban del mismo conjunto, y el dinero salia por debajo sin avisar.
     */
    const prestamos = await this.prisma.prestamo.findMany({
      where: whereConditions,
      include: {
        cliente: true,
        cuotas: { where: { estado: 'VENCIDA' } },
        /*
         * La ruta DEL CREDITO. Antes esto era un
         * `asignacionRuta.findFirst({ clienteId })` dentro del `map`, o sea una
         * consulta POR FILA, y encima leia la ruta del CLIENTE: un credito sin
         * ruta se mostraba en la ruta de su dueño, igual que pasaba en el
         * listado de creditos. Aqui importa el doble, porque esta es la
         * pantalla de perseguir lo vencido.
         *
         * El `include` traia tambien el cobrador de esa ruta y no lo leia
         * nadie.
         */
        ruta: { select: { nombre: true } },
      },
      orderBy: [{ fechaFin: 'asc' }, { saldoPendiente: 'desc' }],
    });

    const cuentasVencidas = await Promise.all(
      prestamos.map(async (prestamo) => {
        const diasVencidos = differenceInDays(hoy, prestamo.fechaFin);
        const interesesMora = prestamo.cuotas.reduce(
          (sum, cuota) => sum + cuota.montoInteresMora.toNumber(),
          0,
        );

        return {
          id: prestamo.id,
          numeroPrestamo: prestamo.numeroPrestamo,
          cliente: {
            nombre: `${prestamo.cliente.nombres} ${prestamo.cliente.apellidos}`,
            documento: prestamo.cliente.dni,
            telefono: prestamo.cliente.telefono,
            direccion: prestamo.cliente.direccion || '',
          },
          fechaVencimiento: format(prestamo.fechaFin, 'yyyy-MM-dd'),
          diasVencidos,
          saldoPendiente: prestamo.saldoPendiente.toNumber(),
          montoOriginal: prestamo.monto.toNumber(),
          ruta: prestamo.ruta?.nombre || 'Sin asignar',
          nivelRiesgo: prestamo.cliente.nivelRiesgo,
          estado: prestamo.estado,
          interesesMora,
        };
      }),
    );

    const totales: TotalesVencidasDto = {
      totalVencido: cuentasVencidas.reduce(
        (sum, c) => sum + c.saldoPendiente,
        0,
      ),
      totalRegistros: total,
      diasPromedioVencimiento:
        cuentasVencidas.length > 0
          ? Math.round(
              cuentasVencidas.reduce((sum, c) => sum + c.diasVencidos, 0) /
                cuentasVencidas.length,
            )
          : 0,
      totalInteresesMora: cuentasVencidas.reduce(
        (s, c) => s + (c.interesesMora || 0),
        0,
      ),
      totalMontoOriginal: cuentasVencidas.reduce(
        (s, c) => s + (c.montoOriginal || 0),
        0,
      ),
    };

    // La pagina se corta aqui, con los totales ya calculados sobre el conjunto
    // completo: asi el numero de cuentas y el dinero hablan de lo mismo.
    return {
      cuentas: cuentasVencidas.slice(skip, skip + limite),
      totales,
      total,
      pagina,
      limite,
    };
  }

  async procesarDecisionCastigo(
    decisionDto: DecisionCastigoDto,
    actor?: { id?: string; rol?: RolUsuario | string } | null,
  ) {
    const usuarioId = actor?.id || '';
    const prestamo = await this.prisma.prestamo.findUnique({
      where: { id: decisionDto.prestamoId },
      include: { cliente: true },
    });

    if (!prestamo) {
      throw new NotFoundException('Préstamo no encontrado');
    }

    // Crear la solicitud ya es tocar la cartera: el coordinador solo la abre
    // sobre créditos de rutas que coordina (la misma frontera que en loans).
    // Sin esta guarda podia pedir prórrogas o bajas de pérdida sobre los
    // créditos de otro coordinador y llenarle la cola de aprobaciones.
    if (String(actor?.rol || '').toUpperCase() === RolUsuario.COORDINADOR) {
      const ruta = prestamo.rutaId
        ? await this.prisma.ruta.findFirst({
            where: {
              id: prestamo.rutaId,
              coordinadorId: actor?.id || '__NO_ACTOR_ID__',
              eliminadoEn: null,
            },
            select: { id: true },
          })
        : null;
      if (!ruta?.id) {
        throw new ForbiddenException(
          'No tienes permiso para operar sobre este crédito: no pertenece a una ruta que coordinas.',
        );
      }
    }

    let cuotaId: string | null = null;
    if (decisionDto.decision === 'PRORROGAR') {
      const cuotaVencida = await this.prisma.cuota.findFirst({
        where: {
          prestamoId: decisionDto.prestamoId,
          estado: { in: ['VENCIDA', 'PENDIENTE'] },
        },
        orderBy: { numeroCuota: 'asc' },
      });
      cuotaId = cuotaVencida?.id || null;
    }

    let tipoAprobacion: TipoAprobacion;
    if (
      decisionDto.decision === 'PRORROGAR' ||
      decisionDto.decision === 'DEJAR_QUIETO'
    ) {
      tipoAprobacion = TipoAprobacion.PRORROGA_PAGO;
    } else {
      tipoAprobacion = TipoAprobacion.BAJA_POR_PERDIDA;
    }

    const aprobacion = await this.prisma.$transaction(async (tx) => {
      const creada = await tx.aprobacion.create({
        data: {
          tipoAprobacion,
          referenciaId: decisionDto.prestamoId,
          tablaReferencia: 'Prestamo',
          solicitadoPorId: usuarioId,
          datosSolicitud: {
            decision: decisionDto.decision,
            montoInteres: decisionDto.montoInteres || 0,
            comentarios: decisionDto.comentarios,
            nuevaFechaVencimiento: decisionDto.nuevaFechaVencimiento,
            prestamoId: decisionDto.prestamoId,
            cuotaId,
            fechaVencimientoOriginal: prestamo.fechaFin,
            clienteNombre: `${prestamo.cliente.nombres} ${prestamo.cliente.apellidos}`,
            saldoPendiente: prestamo.saldoPendiente.toNumber(),
            numeroPrestamo: prestamo.numeroPrestamo,
            diasGracia: decisionDto.diasGracia,
          },
          montoSolicitud: decisionDto.montoInteres || 0,
        },
      });
      await auditarSolicitudAprobacion(tx, creada);
      return creada;
    });

    let nombreUsuario = 'Usuario';
    try {
      const u = await this.prisma.usuario.findUnique({
        where: { id: usuarioId },
        select: { nombres: true, apellidos: true },
      });
      if (u)
        nombreUsuario = `${u.nombres} ${u.apellidos}`.trim() || nombreUsuario;
    } catch {
      // Es accesorio: si falla, la operacion principal ya quedo hecha
      // y se sigue con el valor por defecto.
    }

    if (decisionDto.decision !== 'PRORROGAR') {
      try {
        await this.notificacionesService.notifyApprovers({
          titulo: 'Solicitud requiere aprobacion',
          mensaje: `${nombreUsuario} solicito ${decisionDto.decision.toLowerCase()} para el prestamo ${prestamo.numeroPrestamo} (${prestamo.cliente.nombres} ${prestamo.cliente.apellidos}).`,
          tipo: 'WARNING',
          entidad: 'Aprobacion',
          entidadId: aprobacion.id,
          metadata: {
            tipoAprobacion: tipoAprobacion,
            prestamoId: decisionDto.prestamoId,
            decision: decisionDto.decision,
            montoInteres: decisionDto.montoInteres || 0,
          },
        });
      } catch {
        // Es accesorio: si falla, la operacion principal ya quedo hecha
        // y se sigue con el valor por defecto.
      }

      try {
        await this.notificacionesService.create({
          usuarioId,
          titulo: 'Solicitud enviada',
          mensaje: 'Tu solicitud fue enviada y quedo pendiente de aprobacion.',
          tipo: 'INFORMATIVO',
          entidad: 'Aprobacion',
          entidadId: aprobacion.id,
          metadata: {
            tipoAprobacion: tipoAprobacion,
            prestamoId: decisionDto.prestamoId,
            decision: decisionDto.decision,
          },
        });
      } catch {
        // Es accesorio: si falla, la operacion principal ya quedo hecha
        // y se sigue con el valor por defecto.
      }
    }

    return {
      mensaje: `Decisión de ${decisionDto.decision.toLowerCase()} procesada exitosamente`,
      aprobacionId: aprobacion.id,
      nuevoEstado: prestamo.estado,
    };
  }

  async exportarCuentasVencidas(
    formato: 'excel' | 'pdf',
    filtros: CuentasVencidasFiltrosDto,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Promise<{ data: Buffer; contentType: string; filename: string }> {
    const data = await this.obtenerCuentasVencidas(filtros, 1, 10000, actor);
    const cuentas = data.cuentas;
    const fecha = getBogotaDayKey(new Date());

    const filas: VencidasRow[] = cuentas.map((c) => ({
      numeroPrestamo: c.numeroPrestamo || '',
      cliente:
        typeof c.cliente === 'string' ? c.cliente : c.cliente?.nombre || '',
      documento:
        typeof c.cliente === 'object' ? c.cliente?.documento || '' : '',
      fechaVencimiento: c.fechaVencimiento || '',
      diasVencidos: Number(c.diasVencidos || 0),
      saldoPendiente: Number(c.saldoPendiente || 0),
      montoOriginal: Number(c.montoOriginal || 0),
      interesesMora: Number(c.interesesMora || 0),
      nivelRiesgo: c.nivelRiesgo || '',
      ruta: c.ruta || '',
      estado: c.estado || '',
    }));

    const totales: VencidasTotales = {
      totalVencido: Number(data.totales?.totalVencido || 0),
      diasPromedioVencimiento: Number(
        data.totales?.diasPromedioVencimiento || 0,
      ),
      totalRegistros: Number(data.totales?.totalRegistros || 0),
      totalInteresesMora: Number(data.totales?.totalInteresesMora || 0),
      totalMontoOriginal: Number(data.totales?.totalMontoOriginal || 0),
    };

    if (formato === 'excel') return generarExcelVencidas(filas, totales, fecha);
    if (formato === 'pdf') return generarPDFVencidas(filas, totales, fecha);

    throw new BadRequestException(
      `Formato de exportacion no valido: ${formato ?? 'ninguno'}. Use "excel" o "pdf".`,
    );
  }

  /**
   * Filtro directo sobre la tabla Ruta según el actor (para consultas
   * `ruta.findMany`). Mismo criterio que `filtroRutaScopePrestamo` pero al
   * nivel de la propia ruta.
   */
  private filtroRutaDirectoPorActor(
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Prisma.RutaWhereInput {
    const rol = String(actor?.rol || '').toUpperCase();
    if (!actor?.id) return {};
    if (rol === RolUsuario.SUPERVISOR) return { supervisorId: actor.id };
    if (rol === RolUsuario.COBRADOR) {
      return {
        OR: [
          { cobradorId: actor.id },
          { asignaciones: { some: { activa: true, cobradorId: actor.id } } },
        ],
      };
    }
    return {};
  }

  private async cargarNovedadesPorRuta(
    rutaIds: string[],
    startDate: Date,
    endDate: Date,
  ) {
    const prestamosPorRuta = new Map<
      string,
      { cantidad: number; monto: number }
    >();
    const clientesPorRuta = new Map<string, Set<string>>();

    if (rutaIds.length === 0) {
      return { prestamosPorRuta, clientesPorRuta, clientesUnicos: 0 };
    }

    const [prestamos, clientes] = await Promise.all([
      this.prisma.prestamo.findMany({
        where: {
          rutaId: { in: rutaIds },
          creadoEn: { gte: startDate, lte: endDate },
          eliminadoEn: null,
          estado: {
            in: [
              EstadoPrestamo.ACTIVO,
              EstadoPrestamo.EN_MORA,
              EstadoPrestamo.PAGADO,
            ],
          },
        },
        select: { id: true, rutaId: true, monto: true },
      }),
      this.prisma.cliente.findMany({
        where: {
          creadoEn: { gte: startDate, lte: endDate },
          asignacionesRuta: {
            some: { rutaId: { in: rutaIds }, activa: true },
          },
        },
        select: {
          id: true,
          asignacionesRuta: {
            where: { rutaId: { in: rutaIds }, activa: true },
            select: { rutaId: true },
          },
        },
      }),
    ]);

    for (const prestamo of prestamos) {
      if (!prestamo.rutaId) continue;
      const actual = prestamosPorRuta.get(prestamo.rutaId) || {
        cantidad: 0,
        monto: 0,
      };
      actual.cantidad += 1;
      actual.monto += Number(prestamo.monto || 0);
      prestamosPorRuta.set(prestamo.rutaId, actual);
    }

    for (const cliente of clientes) {
      for (const asignacion of cliente.asignacionesRuta) {
        const ids = clientesPorRuta.get(asignacion.rutaId) || new Set<string>();
        ids.add(cliente.id);
        clientesPorRuta.set(asignacion.rutaId, ids);
      }
    }

    return {
      prestamosPorRuta,
      clientesPorRuta,
      clientesUnicos: new Set(clientes.map((cliente) => cliente.id)).size,
    };
  }

  async getOperationalReport(
    filters: GetOperationalReportDto,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Promise<OperationalReportResponse> {
    const { period, routeId, startDate, endDate } = filters;

    // Para el reporte diario, el objetivo debe ser la meta REAL del día por ruta,
    // igual a la vista del listado de rutas (metaDelDia/cobranzaDelDia/avanceDiario).
    // Esto evita discrepancias y hace que el objetivo tenga sentido operativo.
    // Se compara contra el miembro del enum y no contra el literal: asi un valor
    // mal escrito lo atrapa el compilador.
    if (period === ReportPeriod.TODAY) {
      // El actor filtra las rutas: el supervisor/cobrador solo ve las suyas.
      const rutasListado = await this.routesService.findAll(
        { activa: true },
        actor,
      );
      const rutas = rutasListado?.data || [];

      const rutasFiltradas = routeId
        ? rutas.filter((r) => r.id === routeId)
        : rutas;
      const { startDate: hoyInicio, endDate: hoyFin } = getBogotaStartEndOfDay(
        new Date(),
      );

      const novedades = await this.cargarNovedadesPorRuta(
        rutasFiltradas.map((ruta) => ruta.id),
        hoyInicio,
        hoyFin,
      );

      const rendimientoRutas: RoutePerformanceDetail[] = rutasFiltradas.map(
        (r) => {
          const prestamosNuevos = novedades.prestamosPorRuta.get(r.id);
          return {
            id: r.id,
            ruta: r.nombre,
            cobrador: r.cobrador,
            cobradorId: r.cobradorId,
            meta: Number(r.metaDelDia || 0),
            recaudado: Number(r.cobranzaDelDia || 0),
            // `avanceDiario` llega como 0 cuando la meta es cero (la ruta no
            // tenia nada que cobrar), lo que no es un 0 % real sino «no
            // aplicable»: el contrato del DTO es `null`, igual que en la rama
            // de periodos. Un 0 aqui hundia el promedio del reporte.
            eficiencia:
              Number(r.metaDelDia || 0) > 0
                ? Number(r.avanceDiario || 0)
                : null,
            nuevosPrestamos: prestamosNuevos?.cantidad || 0,
            nuevosClientes: novedades.clientesPorRuta.get(r.id)?.size || 0,
            montoNuevosPrestamos: prestamosNuevos?.monto || 0,
          };
        },
      );

      const totalRecaudo = rendimientoRutas.reduce(
        (sum, rr) => sum + Number(rr.recaudado || 0),
        0,
      );
      const totalMeta = rendimientoRutas.reduce(
        (sum, rr) => sum + Number(rr.meta || 0),
        0,
      );
      // Misma regla que la rama de periodos: `null` cuando la meta total es
      // cero (no habia nada que cobrar), sin redondear ni recortar.
      const porcentajeGlobal = computeEficienciaRecaudo(
        totalRecaudo,
        totalMeta,
      );

      const totalPrestamosNuevos = rendimientoRutas.reduce(
        (sum, rr) => sum + Number(rr.nuevosPrestamos || 0),
        0,
      );
      const totalAfiliaciones = rendimientoRutas.reduce(
        (sum, rr) => sum + Number(rr.nuevosClientes || 0),
        0,
      );
      const totalMontoPrestamosNuevos = rendimientoRutas.reduce(
        (sum, rr) => sum + Number(rr.montoNuevosPrestamos || 0),
        0,
      );
      // El promedio solo entre las rutas donde la eficiencia es aplicable,
      // igual que en la rama de periodos: una ruta sin nada que cobrar hoy
      // no es un 0 %.
      const eficienciasAplicables = rendimientoRutas
        .map((rr) => rr.eficiencia)
        .filter((e): e is number => typeof e === 'number');
      const efectividadPromedio =
        eficienciasAplicables.length > 0
          ? eficienciasAplicables.reduce((suma, e) => suma + e, 0) /
            eficienciasAplicables.length
          : null;

      return {
        totalRecaudo,
        totalMeta,
        porcentajeGlobal,
        totalPrestamosNuevos,
        totalAfiliaciones,
        efectividadPromedio,
        totalMontoPrestamosNuevos,
        rendimientoRutas,
        periodo: period,
        fechaInicio: hoyInicio,
        fechaFin: hoyFin,
      };
    }

    const dateRange = calculateDateRange(period, startDate, endDate);

    const routes = await this.prisma.ruta.findMany({
      where: {
        ...(routeId && { id: routeId }),
        activa: true,
        // El supervisor/cobrador solo ve sus rutas en el reporte operativo.
        ...this.filtroRutaDirectoPorActor(actor),
      },
      include: {
        cobrador: {
          select: {
            id: true,
            nombres: true,
            apellidos: true,
          },
        },
      },
    });

    const routeIds = routes.map((route) => route.id);
    const [pagos, cuotas, novedades] = await Promise.all([
      this.prisma.pago.findMany({
        where: {
          reversion: null,
          prestamo: { rutaId: { in: routeIds } },
          fechaPago: {
            gte: dateRange.startDate,
            lte: dateRange.endDate,
          },
        },
        select: {
          montoTotal: true,
          prestamo: { select: { rutaId: true } },
        },
      }),
      // Las cuotas candidatas a la meta del periodo. El filtro es un
      // SUPERCONJUNTO de lo que la regla necesita: decide
      // `computeMetaRecaudoPeriodo`, no el SQL.
      //
      // Dos cosas cambian respecto del filtro anterior. `PRORROGADA` entra en
      // la lista de estados que siguen debiendo: antes no estaba, asi que una
      // cuota prorrogada que vencio antes del periodo desaparecia de la meta.
      // Y se mira tambien `fechaVencimientoProrroga`, porque la fecha que
      // decide el periodo es la EFECTIVA.
      //
      // Una cuota PAGADA cobrada ANTES del periodo no entra: aporta cero. Una
      // PAGADA sin `fechaPago` tampoco, y eso es una decision: no se sabe
      // cuando se cobro, y se trata como cobrada en el pasado, igual que antes.
      this.prisma.cuota.findMany({
        where: {
          prestamo: {
            rutaId: { in: routeIds },
            estado: { in: ['ACTIVO', 'EN_MORA'] },
          },
          AND: [
            {
              OR: [
                { fechaVencimiento: { lte: dateRange.endDate } },
                { fechaVencimientoProrroga: { lte: dateRange.endDate } },
              ],
            },
            {
              OR: [
                {
                  estado: {
                    in: ['PENDIENTE', 'PARCIAL', 'VENCIDA', 'PRORROGADA'],
                  },
                },
                {
                  estado: 'PAGADA',
                  fechaPago: {
                    gte: dateRange.startDate,
                    lte: dateRange.endDate,
                  },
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
          prestamo: { select: { rutaId: true, cargaHistoricaEn: true } },
        },
      }),
      this.cargarNovedadesPorRuta(
        routeIds,
        dateRange.startDate,
        dateRange.endDate,
      ),
    ]);

    const recaudoPorRuta = new Map<string, number>();
    for (const pago of pagos) {
      const rutaIdPago = pago.prestamo.rutaId;
      if (!rutaIdPago) continue;
      recaudoPorRuta.set(
        rutaIdPago,
        (recaudoPorRuta.get(rutaIdPago) || 0) + Number(pago.montoTotal || 0),
      );
    }

    // Lo ya aplicado a estas cuotas ANTES de que empezara el periodo, pago a
    // pago. Se piden solo los detalles anteriores al inicio, que es lo unico
    // que la regla usa, y solo de las cuotas que tienen algo cobrado: los
    // detalles posteriores aportarian cero y traerlos solo gasta memoria.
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
          pago: { fechaPago: { lt: dateRange.startDate }, reversion: null },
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

    // La meta de cada ruta, con la definicion canonica. El periodo va en claves
    // de dia de Bogota: comparar fechas en UTC corre el dia de noche.
    const periodo: PeriodoDeMeta = {
      inicio: getBogotaDayKey(dateRange.startDate),
      fin: getBogotaDayKey(dateRange.endDate),
    };
    const cuotasPorRuta = new Map<string, CuotaParaMetaRecaudo[]>();
    for (const cuota of cuotas) {
      const rutaIdCuota = cuota.prestamo.rutaId;
      if (!rutaIdCuota) continue;
      const lista = cuotasPorRuta.get(rutaIdCuota) || [];
      lista.push({
        estado: cuota.estado,
        monto: cuota.monto,
        montoPagado: cuota.montoPagado,
        fechaPago: cuota.fechaPago,
        fechaVencimiento: cuota.fechaVencimiento,
        fechaVencimientoProrroga: cuota.fechaVencimientoProrroga,
        cargaHistoricaEn: cuota.prestamo.cargaHistoricaEn,
        aplicaciones: aplicacionesPorCuota.get(cuota.id) || [],
      });
      cuotasPorRuta.set(rutaIdCuota, lista);
    }
    const metaPorRuta = new Map<string, number>();
    for (const [rutaIdCuota, lista] of cuotasPorRuta) {
      metaPorRuta.set(rutaIdCuota, computeMetaRecaudoPeriodo(lista, periodo));
    }

    const routePerformance: RoutePerformanceDetail[] = routes.map((route) => {
      const collected = recaudoPorRuta.get(route.id) || 0;
      const target = metaPorRuta.get(route.id) || 0;
      const prestamosNuevos = novedades.prestamosPorRuta.get(route.id);

      // `null` con meta cero, no 0 %: no habia nada que cobrar, que es lo
      // contrario de «no recaudo nada». Y sin recortar al 100 %.
      const efficiency = computeEficienciaRecaudo(collected, target);

      return {
        id: route.id,
        ruta: route.nombre,
        cobrador: `${route.cobrador.nombres} ${route.cobrador.apellidos}`,
        cobradorId: route.cobrador.id,
        meta: target,
        recaudado: collected,
        eficiencia: efficiency,
        nuevosPrestamos: prestamosNuevos?.cantidad || 0,
        nuevosClientes: novedades.clientesPorRuta.get(route.id)?.size || 0,
        montoNuevosPrestamos: prestamosNuevos?.monto || 0,
      };
    });

    const totalRecaudo = routePerformance.reduce(
      (sum, route) => sum + route.recaudado,
      0,
    );
    const totalMeta = routePerformance.reduce(
      (sum, route) => sum + route.meta,
      0,
    );
    const totalMontoPrestamosNuevos = routePerformance.reduce(
      (sum, route) => sum + route.montoNuevosPrestamos,
      0,
    );
    const totalPrestamosNuevos = routePerformance.reduce(
      (sum, route) => sum + route.nuevosPrestamos,
      0,
    );

    const porcentajeGlobal = computeEficienciaRecaudo(totalRecaudo, totalMeta);

    const totalAfiliaciones = novedades.clientesUnicos;

    // El promedio solo entre las rutas donde la eficiencia es aplicable. Antes
    // un `|| 0` metia un cero por cada ruta sin nada que cobrar y hundia el
    // promedio de las que si cobraron.
    const eficienciasAplicables = routePerformance
      .map((r) => r.eficiencia)
      .filter((e): e is number => typeof e === 'number');
    const efectividadPromedio =
      eficienciasAplicables.length > 0
        ? eficienciasAplicables.reduce((suma, e) => suma + e, 0) /
          eficienciasAplicables.length
        : null;

    return {
      totalRecaudo,
      totalMeta,
      porcentajeGlobal,
      totalPrestamosNuevos,
      totalAfiliaciones,
      efectividadPromedio,
      totalMontoPrestamosNuevos,
      rendimientoRutas: routePerformance,
      periodo: period,
      fechaInicio: dateRange.startDate,
      fechaFin: dateRange.endDate,
    };
  }

  async getRouteDetail(
    routeId: string,
    // Lo que manda el controlador desde el query string, ni mas ni menos
    // (reports.controller.ts:321). `period` se castea a `TimeFilterPeriod` mas abajo.
    filters: { period?: string; startDate?: string; endDate?: string },
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const route = await this.prisma.ruta.findUnique({
      where: { id: routeId },
      include: {
        cobrador: {
          select: {
            id: true,
            nombres: true,
            apellidos: true,
            telefono: true,
          },
        },
        supervisor: {
          select: {
            id: true,
            nombres: true,
            apellidos: true,
          },
        },
      },
    });

    if (!route) {
      throw new NotFoundException(`Ruta con ID ${routeId} no encontrada`);
    }

    // Un supervisor solo puede ver el detalle de las rutas que supervisa; de lo
    // contrario podria consultar el recaudo y los clientes de cualquier ruta.
    // Admin, coordinador y superadmin tienen vision total.
    const rolActor = String(actor?.rol || '').toUpperCase();
    if (
      rolActor === RolUsuario.SUPERVISOR &&
      actor?.id &&
      route.supervisorId !== actor.id
    ) {
      throw new ForbiddenException('No supervisa esta ruta');
    }

    const dateRange = calculateDateRange(
      filters.period as TimeFilterPeriod,
      filters.startDate,
      filters.endDate,
    );

    const assignments = await this.prisma.asignacionRuta.findMany({
      where: {
        rutaId: routeId,
        activa: true,
      },
      include: {
        cliente: {
          include: {
            prestamos: {
              where: {
                estado: 'ACTIVO',
              },
              include: {
                cuotas: {
                  where: {
                    fechaVencimiento: {
                      gte: dateRange.startDate,
                      lte: dateRange.endDate,
                    },
                  },
                  orderBy: {
                    fechaVencimiento: 'asc',
                  },
                },
              },
            },
          },
        },
      },
    });

    const clientIds = assignments.map((a) => a.cliente.id);
    const payments = await this.prisma.pago.findMany({
      where: {
        reversion: null,
        clienteId: { in: clientIds },
        fechaPago: {
          gte: dateRange.startDate,
          lte: dateRange.endDate,
        },
      },
      include: {
        cliente: {
          select: {
            nombres: true,
            apellidos: true,
          },
        },
      },
      orderBy: {
        fechaPago: 'desc',
      },
    });

    const porDia = new Map<
      string,
      { dia: string; cantidad: number; total: number }
    >();
    let totalCollected = 0;
    for (const pago of payments) {
      const importe = Number(pago.montoTotal);
      const dia = getBogotaDayKey(pago.fechaPago);
      const resumen = porDia.get(dia) ?? { dia, cantidad: 0, total: 0 };
      resumen.cantidad += 1;
      resumen.total += importe;
      porDia.set(dia, resumen);
      totalCollected += importe;
    }
    const paymentCount = payments.length;
    const paymentsByDay = [...porDia.values()].sort((a, b) =>
      a.dia.localeCompare(b.dia),
    );

    return {
      ruta: {
        id: route.id,
        nombre: route.nombre,
        codigo: route.codigo,
        zona: route.zona,
        cobrador: route.cobrador,
        supervisor: route.supervisor,
      },
      periodo: {
        tipo: filters.period,
        inicio: dateRange.startDate,
        fin: dateRange.endDate,
      },
      estadisticas: {
        totalClientes: assignments.length,
        totalRecaudado: totalCollected,
        totalPagos: paymentCount,
        promedioDiario: totalCollected / Math.max(1, dateRange.days),
        pagosPorDia: paymentsByDay,
      },
      pagosRecientes: payments.slice(0, 10).map((p) => ({
        id: p.id,
        numeroPago: p.numeroPago,
        cliente: `${p.cliente.nombres} ${p.cliente.apellidos}`,
        fecha: p.fechaPago,
        monto: p.montoTotal,
        metodo: p.metodoPago,
      })),
      clientesConPrestamos: assignments
        .filter((a) => a.cliente.prestamos.length > 0)
        .map((a) => ({
          id: a.cliente.id,
          nombre: `${a.cliente.nombres} ${a.cliente.apellidos}`,
          telefono: a.cliente.telefono,
          prestamosActivos: a.cliente.prestamos.length,
          proximaCuota: a.cliente.prestamos[0]?.cuotas[0] || null,
        })),
    };
  }

  /**
   * Exporta el reporte operativo.
   *
   * El `actor` no estaba y la llamada de abajo iba sin el, asi que el archivo
   * se armaba con TODAS las rutas, viera el que lo pide las que viera. Hasta
   * ahora no se notaba porque solo coordinador y admin podian exportar, y los
   * dos ven todo; en cuanto entra el supervisor —que solo ve las suyas— la
   * diferencia es que el Excel le daria las rutas de los demas.
   */
  async exportOperationalReport(
    filters: GetOperationalReportDto,
    format: 'excel' | 'pdf',
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Promise<{ data: Buffer; contentType: string; filename: string }> {
    const reportData = await this.getOperationalReport(filters, actor);
    const fecha = getBogotaDayKey(new Date());

    const filas: OperativoRow[] = (reportData.rendimientoRutas || []).map(
      (r) => ({
        ruta: r.ruta || '',
        cobrador: r.cobrador || '',
        meta: Number(r.meta || 0),
        recaudado: Number(r.recaudado || 0),
        // Sin `|| 0`: la exportacion escribe «Sin meta» donde la pantalla
        // dice «Sin meta», y no un 0 % que se lee como «no recaudo nada».
        eficiencia: r.eficiencia,
        nuevosPrestamos: Number(r.nuevosPrestamos || 0),
        nuevosClientes: Number(r.nuevosClientes || 0),
      }),
    );

    const resumen: OperativoResumen = {
      totalRecaudo: Number(reportData.totalRecaudo || 0),
      totalMeta: Number(reportData.totalMeta || 0),
      porcentajeGlobal: reportData.porcentajeGlobal,
      totalPrestamosNuevos: Number(reportData.totalPrestamosNuevos || 0),
      totalAfiliaciones: Number(reportData.totalAfiliaciones || 0),
      efectividadPromedio: reportData.efectividadPromedio,
      periodo: String(reportData.periodo || filters.period || ''),
      fechaInicio: String(reportData.fechaInicio || filters.startDate || ''),
      fechaFin: String(reportData.fechaFin || filters.endDate || ''),
    };

    if (format === 'excel') return generarExcelOperativo(filas, resumen, fecha);
    if (format === 'pdf') return generarPDFOperativo(filas, resumen, fecha);

    throw new BadRequestException(
      `Formato de exportacion no valido: ${format ?? 'ninguno'}. Use "excel" o "pdf".`,
    );
  }

  async exportFinancialReport(
    startDate: Date,
    endDate: Date,
    format: 'excel' | 'pdf',
  ): Promise<{ data: Buffer; contentType: string; filename: string }> {
    const [summary, monthly, expenses] = await Promise.all([
      this.getFinancialSummary(startDate, endDate),
      this.getMonthlyEvolution(Number(getBogotaDayKey(startDate).slice(0, 4))),
      this.getExpenseDistribution(startDate, endDate),
    ]);
    const fecha = getBogotaDayKey(new Date());

    if (format === 'excel')
      return generarExcelFinanciero(summary, monthly, expenses, fecha);
    if (format === 'pdf')
      return generarPDFFinanciero(summary, monthly, expenses, fecha);

    throw new BadRequestException(
      `Formato de exportacion no valido: ${format ?? 'ninguno'}. Use "excel" o "pdf".`,
    );
  }
}
