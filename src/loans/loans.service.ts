import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  Logger,
  BadRequestException,
  ConflictException,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { codigoDeError } from '../common/error.util';
import { unoDeLosPermitidos } from '../common/texto.util';
import { tokensNormalizadosDeBusqueda } from '../common/busqueda-por-palabras';
import { auditarSolicitudAprobacion } from '../common/auditoria-solicitud';
import { cursorDeltaPrestamos } from './cursor-delta-prestamos';
import { idsParaRecuperacion } from '../common/cursor-delta';
import {
  EstadoPrestamo,
  EstadoCuota,
  NivelRiesgo,
  FrecuenciaPago,
  TipoAprobacion,
  EstadoAprobacion,
  RolUsuario,
  TipoTransaccion,
  TipoAmortizacion,
  Prisma,
  type Prestamo,
} from '@prisma/client';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { AuditService } from '../audit/audit.service';
import { PushService } from '../push/push.service';
import { CreateLoanDto, TipoPrestamoDto } from './dto/create-loan.dto';
import { ConfiguracionService } from '../configuracion/configuracion.service';
import { UpdateLoanData } from '../common/types';
import { calcularSituacionFinanciera } from '../clients/situacion-financiera-cliente';
import { JournalLineDto, LedgerService } from '../accounting/ledger.service';
import { objetoDeJson, unidadesDeJson } from '../common/json.util';
import { calcularPrecioDeArticulo } from './articulo-precio';
import {
  generarPDFCartera,
  CarteraRow,
  CarteraTotales,
} from '../templates/exports/cartera-creditos.template';
import {
  generarExcelClientesCreditosImportable,
  type ClienteImportableRow,
} from '../templates/exports/importables.template';
import { etiquetaTipoAmortizacion } from '../importaciones/interes-credito';
import { calcularFechaVencimiento } from './utils/amortizacion.utils';
import { editarPlanAdministrativo } from './editar-plan-administrativo';
import { corregirLoteCuotas } from './corregir-lote-cuotas';
import {
  desglosePagosPorCuota,
  enriquecerExcedentesPorCuota,
} from './desglose-pagos-cuota';
import { estadoDePlanEditado } from './edicion-plan-con-historial';
import { recalcularResumenMoraCliente } from './mora.service';
import {
  aplicarEfectosBajaPorPerdida,
  reversarImpactoContableArticuloArchivado,
} from './baja-por-perdida';
import { anexarSeguimientoPrestamo } from '../common/anexar-seguimiento';
import type {
  ConfirmarPlanAdministrativoDto,
  EditarPlanAdministrativoDto,
} from './dto/editar-plan-administrativo.dto';
import type { UsuarioAutenticado } from '../common/types';
import { createHash, randomUUID } from 'crypto';
import { ContratoData, generarContratoPDF } from '../templates/exports';
import {
  formatBogotaOffsetIso,
  getBogotaDayKey,
  getBogotaStartEndOfDay,
  getBogotaStartEndOfDayFromKey,
} from '../utils/date-utils';

function mesesDeInteresSimple(plazo: number): number {
  // Regla de la empresa: el interés simple se cobra por MESES COMPLETOS.
  // 5 cuotas quincenales = 2,5 meses → se cobran 2 meses de interés.
  // El piso nunca baja de 1 para que un plazo corto no anule el interés.
  return Math.max(1, Math.floor(plazo));
}

function interesSimpleEnPesos(
  monto: number,
  tasa: number,
  plazo: number,
): number {
  // La tasa se guarda con dos decimales. Multiplicar antes de dividir evita
  // perder un peso por redondeo binario (por ejemplo, con 29%).
  return Math.trunc(
    (monto * Math.round(tasa * 100) * mesesDeInteresSimple(plazo)) / 10000,
  );
}

const CAMPOS_HISTORIAL_CUOTA = {
  estado: true,
  montoPagado: true,
  montoInteresMora: true,
  extensionId: true,
  fechaVencimientoProrroga: true,
} satisfies Prisma.CuotaSelect;

const ESTADOS_CUOTA_POR_COBRAR: EstadoCuota[] = [
  EstadoCuota.PENDIENTE,
  EstadoCuota.PARCIAL,
  EstadoCuota.VENCIDA,
];

export function cuotaVencidaEn(
  cuota: {
    estado: EstadoCuota;
    fechaVencimiento: Date;
    fechaVencimientoProrroga: Date | null;
  },
  hoyBogota: string,
): boolean {
  if (!ESTADOS_CUOTA_POR_COBRAR.includes(cuota.estado)) return false;
  const vencimiento = new Date(
    cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento,
  );
  return (
    Number.isFinite(vencimiento.getTime()) &&
    vencimiento.toISOString().slice(0, 10) < hoyBogota
  );
}

export function estadoEfectivoCredito(
  estado: EstadoPrestamo,
  cuotasVencidas: number,
): EstadoPrestamo {
  if (estado !== EstadoPrestamo.ACTIVO && estado !== EstadoPrestamo.EN_MORA)
    return estado;
  return cuotasVencidas > 0 ? EstadoPrestamo.EN_MORA : EstadoPrestamo.ACTIVO;
}

function nombreProductoVisible(
  prestamo: {
    articuloHistorico?: {
      descripcion?: string | null;
      codigoOrigen?: string | null;
    } | null;
  },
  esArticulo: boolean,
) {
  if (!esArticulo) return 'Préstamo en efectivo';
  return (
    prestamo.articuloHistorico?.descripcion ||
    prestamo.articuloHistorico?.codigoOrigen ||
    (prestamo.articuloHistorico
      ? 'Artículo histórico sin catálogo'
      : 'Artículo sin identificar')
  );
}

function motivoBloqueoPlan(
  prestamo: Pick<Prestamo, 'estado' | 'totalPagado'>,
  cuotas: Prisma.CuotaGetPayload<{ select: typeof CAMPOS_HISTORIAL_CUOTA }>[],
): string | null {
  if (
    prestamo.estado === EstadoPrestamo.PAGADO ||
    prestamo.estado === EstadoPrestamo.PERDIDA
  ) {
    return 'El crédito está cerrado. Solo se pueden editar las observaciones.';
  }
  if (
    Number(prestamo.totalPagado) > 0 ||
    cuotas.some(
      (c) =>
        Number(c.montoPagado) > 0 ||
        Number(c.montoInteresMora) > 0 ||
        c.estado === EstadoCuota.PAGADA ||
        c.estado === EstadoCuota.PARCIAL ||
        c.extensionId ||
        c.fechaVencimientoProrroga,
    )
  ) {
    return 'El crédito ya tiene pagos, cargos de mora o prórrogas. Solo se pueden editar las observaciones.';
  }
  return null;
}

/** Cuotas por mes según la frecuencia; los mismos factores que usa createLoan. */
const CUOTAS_POR_MES_LOANS: Record<string, number> = {
  DIARIO: 30,
  SEMANAL: 4,
  QUINCENAL: 2,
  MENSUAL: 1,
};

/**
 * Lo que se guarda para poder DESHACER una reprogramación de cuota si la
 * solicitud se rechaza.
 *
 * `rollbackData` es una columna `Json` de Prisma, así que llega como `JsonValue`.
 * Leer `rollbackData.cuotaId` directamente compilaba solo porque el cliente de
 * Prisma estaba tipado como `any`. Y la MISMA columna guarda otra forma distinta
 * para deshacer la creación de un crédito, así que no se puede tipar la columna:
 * hay que tipar cada lectura.
 */
interface VisitaParaRestaurar {
  id: string;
  estadoVisita: string;
  notas: string | null;
  prestamoId: string | null;
  cobradorId: string;
}

interface RollbackReprogramacion {
  cuotaId: string;
  clienteId: string;
  prestamoId: string;
  rutaIdOriginal: string | null;
  fechaVencimientoOriginal: string;
  fechaVencimientoNueva: string;
  /** Estado de la cuota antes de reprogramar; ausente en solicitudes viejas. */
  estadoOriginal?: string | null;
  fechaOperativaOriginal: string | null;
  origenGestion: string | null;
  registroVisitaAnterior: VisitaParaRestaurar | null;
}

/**
 * Lee ese rollback exigiendo lo imprescindible.
 *
 * Si la columna llegara vacía, antes `rollbackData.fechaVencimientoOriginal`
 * lanzaba un TypeError dentro del método y el usuario veía "ocurrió un error
 * inesperado". Ahora dice qué falta, que es lo mismo que hacen las demás
 * validaciones de este método.
 */
/**
 * El préstamo al que se refiere una solicitud, leído de su columna `Json`.
 *
 * Devuelve `undefined` cuando no hay un id legible, que es lo que ya hacía el
 * `.filter()` de quien llama: una solicitud sin préstamo identificable no se
 * puede atribuir a ninguna ruta, así que no se muestra.
 */
function prestamoIdDeSolicitud(
  valor: Prisma.JsonValue | null,
): string | undefined {
  if (!valor || typeof valor !== 'object' || Array.isArray(valor))
    return undefined;
  const id = (valor as Record<string, unknown>).prestamoId;
  return typeof id === 'string' ? id : undefined;
}

function leerRollbackReprogramacion(
  valor: Prisma.JsonValue | null,
): RollbackReprogramacion {
  const datos =
    valor && typeof valor === 'object' && !Array.isArray(valor)
      ? (valor as Record<string, unknown>)
      : {};

  if (
    typeof datos.cuotaId !== 'string' ||
    typeof datos.clienteId !== 'string' ||
    typeof datos.fechaVencimientoOriginal !== 'string'
  ) {
    throw new BadRequestException(
      'El efecto provisional no guardó los datos necesarios para deshacer la reprogramación.',
    );
  }

  return datos as unknown as RollbackReprogramacion;
}

/**
 * El prestamo recien creado, con lo que el impacto contable provisional necesita.
 *
 * El tipo se DERIVA de la consulta y la consulta usa este mismo objeto, asi que no
 * pueden separarse: si manana se quita `producto` del `include`, el `prestamo.producto`
 * de `aplicarImpactoProvisionalPrestamo` deja de compilar. Antes el parametro era `any`,
 * y una sonda `never` mostro que de ahi se leen nueve propiedades sin comprobar ninguna.
 */
const INCLUDE_PRESTAMO_CON_IMPACTO =
  Prisma.validator<Prisma.PrestamoDefaultArgs>()({
    include: {
      cliente: true,
      producto: true,
      cuotas: true,
      creadoPor: {
        select: { id: true, nombres: true, apellidos: true, rol: true },
      },
    },
  });

type PrestamoConImpactoProvisional = Prisma.PrestamoGetPayload<
  typeof INCLUDE_PRESTAMO_CON_IMPACTO
>;

@Injectable()
export class LoansService implements OnModuleInit {
  private readonly logger = new Logger(LoansService.name);

  private isCollector(actor?: { rol?: RolUsuario } | null) {
    return String(actor?.rol || '').toUpperCase() === RolUsuario.COBRADOR;
  }

  private isOperatorWithBase(actor?: { rol?: RolUsuario } | null) {
    const rol = String(actor?.rol || '').toUpperCase();
    return rol === RolUsuario.COBRADOR || rol === RolUsuario.SUPERVISOR;
  }

  private puedeCrearCreditoConFechaAntigua(rol?: RolUsuario | null): boolean {
    const normalized = String(rol || '').toUpperCase();
    return (
      normalized === RolUsuario.ADMIN ||
      normalized === RolUsuario.SUPER_ADMINISTRADOR
    );
  }

  private toBogotaDateKey(value: Date | string): string {
    if (value instanceof Date) return getBogotaDayKey(value);

    const raw = String(value || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;

    return getBogotaDayKey(this.parseBogotaDayKey(raw));
  }

  private hoyBogotaKey(): string {
    return getBogotaDayKey(new Date());
  }

  private alcanceLecturaCreditos(
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Prisma.PrestamoWhereInput {
    const rol = String(actor?.rol || '').toUpperCase();
    if (rol === RolUsuario.PUNTO_DE_VENTA) {
      return actor?.id
        ? { tipoPrestamo: 'ARTICULO', creadoPorId: actor.id }
        : { id: { in: [] } };
    }
    if (!actor?.id) return {};

    // La ruta la lleva el credito, no el cliente: un cliente puede tener
    // creditos en dos rutas y el cobrador solo debe ver los de la suya.
    if (this.isCollector(actor)) {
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

    // El supervisor solo ve los creditos de las rutas que supervisa.
    if (rol === RolUsuario.SUPERVISOR) {
      return { ruta: { is: { supervisorId: actor.id } } };
    }

    return {};
  }

  /**
   * Escritura: un COORDINADOR solo opera créditos de las rutas que coordina
   * (`ruta.coordinadorId`), la misma frontera que approvals y sync-conflicts.
   *
   * La lectura lo deja ver todo (`alcanceLecturaCreditos` devuelve `{}`), pero
   * editar el plan, dar de baja, aprobar o rechazar mueve plata: un
   * coordinador no puede hacerlo sobre rutas de otro coordinador ni sobre
   * créditos sin ruta — esos quedan para la oficina. Los endpoints admiten su
   * rol y sin esta guarda operaban sobre toda la cartera.
   */
  private async assertCoordinadorAlcanzaPrestamo(
    prestamo: { rutaId?: string | null },
    actorId: string | undefined,
    actorRol?: string | null,
  ) {
    if (String(actorRol || '').toUpperCase() !== RolUsuario.COORDINADOR)
      return;
    const ruta = prestamo.rutaId
      ? await this.prisma.ruta.findFirst({
          where: {
            id: prestamo.rutaId,
            coordinadorId: actorId || '__NO_ACTOR_ID__',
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

  private trunc2(n: number): number {
    if (!Number.isFinite(n)) return 0;
    return Math.trunc(n * 100) / 100;
  }

  async idsAutorizadosParaCopia(
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    if (!actor?.id || !actor.rol) throw new ForbiddenException();
    const filas = await this.prisma.prestamo.findMany({
      where: {
        ...this.alcanceLecturaCreditos(actor),
        eliminadoEn: null,
        cliente: { eliminadoEn: null },
        estado: { in: [EstadoPrestamo.ACTIVO, EstadoPrestamo.EN_MORA] },
      },
      select: { id: true },
    });
    const ids = filas.map(({ id }) => id);
    // El encabezado no cambia en todos los flujos que modifican cuotas.
    // Una huella incluye altas, bajas y cambios aun con la misma marca de tiempo.
    const revisiones = ids.length
      ? await this.prisma.$queryRaw<{ id: string; huella: string }[]>`
      SELECT q."prestamoId" AS id,
             md5(string_agg(md5(to_jsonb(q)::text), '' ORDER BY q.id)) AS huella
      FROM cuotas q
      WHERE q."prestamoId" = ANY(${ids}::text[])
      GROUP BY q."prestamoId"
    `
      : [];
    const huellas = new Map(revisiones.map(({ id, huella }) => [id, huella]));
    return {
      ids,
      total: ids.length,
      revisionesCuotas: Object.fromEntries(
        ids.map((id) => [id, huellas.get(id) ?? 'sin-cuotas']),
      ),
    };
  }

  /**
   * Saca del inventario las unidades que se financiaron.
   *
   * Antes descontaba UNA, fija, mientras el monto del prestamo se cobraba por
   * `precio x cantidad`. Una venta de tres telefonos cobraba tres y descontaba
   * uno; las otras dos solo quedaban escritas en el texto de las notas.
   *
   * La condicion `gte: cantidad` va dentro del `updateMany` a proposito: leer
   * el stock y despues restarlo deja una ventana en la que dos aprobaciones
   * simultaneas pasan las dos. Asi, o se descuenta entero o no se descuenta.
   */
  async descontarStockSiDisponible(
    productoId: string,
    tx?: TransaccionPrisma,
    cantidad = 1,
  ) {
    const prisma = tx || this.prisma;
    const unidades = unidadesDeJson(cantidad);

    const result = await prisma.producto.updateMany({
      where: {
        id: productoId,
        stock: { gte: unidades },
      },
      data: { stock: { decrement: unidades } },
    });

    if (result.count !== 1) {
      /*
       * El mensaje dice cuantas se pedian. Con «Producto sin stock
       * disponible» a secas, quien aprueba un credito de tres unidades con dos
       * en bodega leia que no hay nada y no sabia que faltaba una.
       */
      throw new BadRequestException(
        unidades === 1
          ? 'Producto sin stock disponible'
          : `Stock insuficiente: se necesitan ${unidades} unidades de este producto`,
      );
    }
  }

  async generarNumeroPrestamo(tipoPrestamo: string) {
    const prefix =
      String(tipoPrestamo || '').toUpperCase() === 'ARTICULO' ? 'ART' : 'PRES';
    const lastLoan = await this.prisma.prestamo.findFirst({
      where: { numeroPrestamo: { startsWith: `${prefix}-` } },
      orderBy: { numeroPrestamo: 'desc' },
    });

    let currentNumber = 1;
    if (lastLoan) {
      const parts = lastLoan.numeroPrestamo.split('-');
      if (parts.length === 2 && !isNaN(Number(parts[1]))) {
        currentNumber = parseInt(parts[1], 10) + 1;
      }
    }
    return `${prefix}-${String(currentNumber).padStart(6, '0')}`;
  }

  constructor(
    private prisma: PrismaService,
    private notificacionesService: NotificacionesService,
    private auditService: AuditService,
    private pushService: PushService,
    private notificacionesGateway: NotificacionesGateway,
    private configuracionService: ConfiguracionService,
    private ledgerService: LedgerService,
  ) {}

  private normalizeIdempotencyKey(value?: string | null) {
    const key = value?.toString().trim();
    if (!key) return undefined;
    if (key.length <= 100) return key;

    return `sha256:${createHash('sha256').update(key).digest('hex')}`;
  }

  // Los cuatro `protected` de esta clase lo son para las pruebas, que los ejercitan uno
  // por uno: con `private` habia que llamarlos por `(service as any).metodo(...)` y la
  // firma no se comprobaba en ningun sitio. `protected` no amplia la API publica.
  protected async runCreateLoanSideEffect(
    label: string,
    // `unknown` cubre tanto una funcion sincrona como una que devuelve promesa: el
    // `await action()` de abajo funciona con las dos. Antes era
    // `Promise<unknown> | unknown`, y en esa union el `unknown` se come al otro lado.
    action: () => unknown,
  ) {
    try {
      await action();
    } catch (error) {
      this.logger.error(
        `[CREATE LOAN] Falló efecto secundario: ${label}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private parseFechaOperativaReprogramacionKey(value?: string | null) {
    if (!value) return undefined;

    const raw = String(value).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      throw new BadRequestException(
        'fechaOperativaRuta inválida. Debe usar formato YYYY-MM-DD.',
      );
    }

    const date = new Date(`${raw}T12:00:00-05:00`);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException(
        'fechaOperativaRuta inválida. Debe usar formato YYYY-MM-DD.',
      );
    }

    return getBogotaDayKey(date);
  }

  private generarNumeroTransaccion(prefix = 'TRX') {
    return `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  }

  async onModuleInit() {
    // Corrección de cuotas administrativas duplicadas en créditos conocidos.
    // Se pide con AUTOFIX_CUOTAS_DUPLICADAS=1 (+ AUTOFIX_CUOTAS_IDS). Es
    // idempotente por estado: una vez corregido, el crédito tiene
    // cantidadCuotas cuotas y la revisión lo omite en cada arranque.
    if (process.env.AUTOFIX_CUOTAS_DUPLICADAS === '1') {
      this.logger.log('[AUTO-FIX] Verificando cuotas administrativas duplicadas...');
      try {
        await this.corregirCuotasDuplicadasAdministrativas();
      } catch (error) {
        this.logger.error(`[AUTO-FIX] Error en corrección de cuotas duplicadas: ${error}`);
      }
    }

    // Esta rutina reescribe el interés y el saldo de créditos vivos sin que
    // nadie la invoque. Es una reparación de datos viejos, no algo que deba
    // pasar en cada arranque, así que va apagada salvo que se pida.
    //
    // Para encenderla: AUTOFIX_INTERESES=1. Y queda el endpoint del
    // controlador para correrla a mano cuando se quiera, que además deja
    // rastro de quién la ejecutó.
    if (process.env.AUTOFIX_INTERESES !== '1') {
      this.logger.log(
        '[AUTO-FIX] Corrección de intereses desactivada. Para ejecutarla, use el endpoint o defina AUTOFIX_INTERESES=1.',
      );
      return;
    }

    this.logger.log(
      '🔄 [AUTO-FIX] Verificando e iniciando corrección de intereses al arranque...',
    );
    try {
      const result = await this.fixInterestCalculations();
      this.logger.log(
        `✅ [AUTO-FIX] Proceso completado. ${result.corrected} préstamos corregidos de ${result.processed} verificados.`,
      );
    } catch (error) {
      this.logger.error(
        `❌ [AUTO-FIX] Error durante la corrección automática: ${error}`,
      );
    }
  }

  /**
   * Corrige créditos donde se crearon cuotas extra con `cuotaAdicional`
   * en el mismo día que el crédito, generando un plan más largo del pactado.
   *
   * Patrón a corregir (caso Carmen Bejarano / BATERIA NIA 12 PZS):
   * - Crédito de 8 cuotas que tiene 8+ cuotas porque los pagos iniciales
   *   se aplicaron con `cuotaAdicional=true` creando cuotas extra.
   * - Las cuotas extra se crearon el mismo día del crédito con estado PAGADA.
   * - La solución: eliminar las cuotas extra y recalcular el saldo/estado.
   *
   * Se controla con la variable AUTOFIX_CUOTAS_IDS=numeroPrestamo1,numeroPrestamo2
   * para aplicar solo a créditos conocidos. Sin esa variable no hace nada.
   * Idempotente: un crédito ya corregido (cuotas = cantidadCuotas) se omite.
   */
  private async corregirCuotasDuplicadasAdministrativas() {
    const idsEnv = (process.env.AUTOFIX_CUOTAS_IDS || '').trim();
    if (!idsEnv) {
      this.logger.log('[AUTO-FIX] AUTOFIX_CUOTAS_IDS no definido: no hay créditos a corregir.');
      return;
    }
    const numerosPrestamo = idsEnv.split(',').map((s) => s.trim()).filter(Boolean);
    let corregidos = 0;

    for (const numeroPrestamo of numerosPrestamo) {
      try {
        const prestamo = await this.prisma.prestamo.findFirst({
          where: { numeroPrestamo, eliminadoEn: null },
          include: {
            cuotas: {
              orderBy: { numeroCuota: 'asc' },
              include: { _count: { select: { detallesPago: true } } },
            },
          },
        });
        if (!prestamo) {
          this.logger.warn(`[AUTO-FIX] Crédito ${numeroPrestamo} no encontrado.`);
          continue;
        }

        const totalEsperado = prestamo.cantidadCuotas;
        const totalActual = prestamo.cuotas.length;
        if (totalActual <= totalEsperado) {
          this.logger.log(`[AUTO-FIX] ${numeroPrestamo}: OK (${totalActual} cuotas, esperadas ${totalEsperado}).`);
          continue;
        }

        /*
         * Cuotas candidatas a eliminar: las que están por encima del número
         * esperado (numeroCuota > cantidadCuotas) Y no tienen pagos de caja real.
         * Se mantienen las que tengan DetallePago con Transaccion de caja.
         */
        const cuotasExtra = prestamo.cuotas.filter(
          (c) => c.numeroCuota > totalEsperado,
        );

        /*
         * Solo se borran cuotas extra completamente limpias: sin DetallePago
         * (el borrado chocaría con la FK y, peor, perdería el rastro del
         * dinero) y sin AjusteCuota que las mencione. Si tienen cualquier
         * registro de dinero habiendo entrado por "cuota adicional", el plan
         * se reconstruye desde la edición administrativa —ahí el abonado se
         * reparte en cascada— y esta rutina lo omite con aviso.
         */
        const idsExtra = cuotasExtra.map((c) => c.id);
        const extrasConDetalle = cuotasExtra.filter((c) => c._count.detallesPago > 0);
        const ajustesSobreExtras = idsExtra.length > 0
          ? await this.prisma.ajusteCuota.count({
              where: {
                OR: [
                  { cuotaOrigenId: { in: idsExtra } },
                  { cuotaDestinoId: { in: idsExtra } },
                ],
              },
            })
          : 0;

        if (extrasConDetalle.length > 0 || ajustesSobreExtras > 0) {
          this.logger.warn(
            `[AUTO-FIX] ${numeroPrestamo}: las cuotas extra tienen pagos o ajustes registrados. ` +
              `Se omite: reconstruya el plan desde la edición administrativa del crédito.`,
          );
          continue;
        }

        /*
         * Recalcular saldo: las cuotas extra pueden tener montoPagado registrado
         * (correcciones administrativas). Ese dinero se suma al saldo pendiente
         * del crédito SOLO si ya está reflejado en capitalPagado/totalPagado.
         * Como los ajustes administrativos actualizan esos campos, el saldo
         * actual ya es correcto y solo hay que borrar las cuotas extra.
         */
        await this.prisma.$transaction(async (tx) => {
          await tx.cuota.deleteMany({
            where: { id: { in: cuotasExtra.map((c) => c.id) } },
          });
          // Renumerar las cuotas si quedaron huecos (no aplica aquí, las extra
          // estaban al final).
          // Recalcular fechaFin y cantidadCuotas reales.
          const cuotasRestantes = prestamo.cuotas
            .filter((c) => c.numeroCuota <= totalEsperado)
            .sort((a, b) => a.numeroCuota - b.numeroCuota);
          const ultimaFecha = cuotasRestantes.at(-1)?.fechaVencimiento;
          await tx.prestamo.update({
            where: { id: prestamo.id },
            data: {
              cantidadCuotas: totalEsperado,
              ...(ultimaFecha ? { fechaFin: ultimaFecha } : {}),
              estadoSincronizacion: 'PENDIENTE',
            },
          });
          await tx.registroAuditoria.create({
            data: {
              accion: 'AJUSTE_SISTEMA',
              entidad: 'Prestamo',
              entidadId: prestamo.id,
              valoresAnteriores: { cantidadCuotas: totalActual, cuotasExtra: cuotasExtra.map((c) => c.id) } as any,
              valoresNuevos: { cantidadCuotas: totalEsperado } as any,
              cambios: { motivo: 'Cuotas extra creadas por pago administrativo eliminadas al arranque', numeroPrestamo } as any,
            },
          });
        });

        this.logger.log(
          `[AUTO-FIX] ${numeroPrestamo}: eliminadas ${cuotasExtra.length} cuotas extra (${totalActual} → ${totalEsperado}).`,
        );
        corregidos++;
      } catch (error) {
        this.logger.error(`[AUTO-FIX] Error corrigiendo ${numeroPrestamo}: ${error}`);
      }
    }
    this.logger.log(`[AUTO-FIX] Cuotas duplicadas: ${corregidos} crédito(s) corregido(s).`);
  }

  /**
   * Construye el objeto metadata estándar para notificaciones de préstamo.
   * Centraliza el bloque de campos repetido en notifyApprovers + notificacionesService.create
   * dentro de createLoan.
   */
  private buildPrestamoNotifMetadata(params: {
    prestamo: {
      id: string;
      numeroPrestamo: string;
      // `Prisma.Decimal | number` y no `any`: es la columna de dinero, que llega como
      // `Decimal` desde la base y como numero cuando la arma el propio servicio. Aqui
      // entra por `safeNumber(...)`, asi que las dos formas valen. Es el mismo tipo que
      // ya usan notificaciones.service.ts:28 y routes.service.ts:81.
      monto: Prisma.Decimal | number;
      fechaInicio?: Date | null;
    };
    data: {
      // Se lee con `String(data.frecuenciaPago)`, y lo que llega es el valor del enum.
      frecuenciaPago: FrecuenciaPago;
      cuotaInicial?: number;
      notas?: string;
      esContado?: boolean;
      tipoPrestamo: string;
    };
    cliente: {
      id: string;
      nombres?: string | null;
      apellidos?: string | null;
      dni?: string | null;
      telefono?: string | null;
    };
    cantidadCuotas: number;
    numPlazoMeses: number;
    articuloNombre: string;
    isFinanciamientoArticulo: boolean;
    precioArticuloTotal: number;
    safeNumber: (v: unknown) => number;
    interesTotal?: number;
    tasaInteres?: number;
  }) {
    const {
      prestamo,
      data,
      cliente,
      cantidadCuotas,
      numPlazoMeses,
      articuloNombre,
      isFinanciamientoArticulo,
      precioArticuloTotal,
      safeNumber,
      interesTotal,
      tasaInteres,
    } = params;
    return {
      tipoAprobacion: 'NUEVO_PRESTAMO',
      prestamoId: prestamo.id,
      clienteId: cliente.id,

      cliente: `${cliente.nombres || ''} ${cliente.apellidos || ''}`.trim(),
      cedula: String(cliente.dni || ''),
      telefono: String(cliente.telefono || ''),

      numeroPrestamo: prestamo.numeroPrestamo,
      monto: safeNumber(prestamo.monto),
      tipoPrestamo: data.tipoPrestamo,
      esContado: !!data.esContado,
      articulo: String(articuloNombre).replace(/&amp;/gi, '&'),
      valorArticulo: isFinanciamientoArticulo
        ? safeNumber(precioArticuloTotal)
        : safeNumber(prestamo.monto),
      cuotas: safeNumber(cantidadCuotas),
      cantidadCuotas: safeNumber(cantidadCuotas),
      plazoMeses: numPlazoMeses,
      frecuenciaPago: String(data.frecuenciaPago),
      cuotaInicial: safeNumber(data.cuotaInicial),
      notas: String(data.notas || ''),
      fechaInicio: prestamo.fechaInicio
        ? formatBogotaOffsetIso(prestamo.fechaInicio)
        : undefined,
      fecha: prestamo.fechaInicio
        ? formatBogotaOffsetIso(prestamo.fechaInicio)
        : undefined,
      // Agregar campos para cálculo de proyección de recaudo en frontend
      montoTotal: safeNumber(prestamo.monto) + safeNumber(interesTotal),
      interesTotal: safeNumber(interesTotal),
      tasaInteres: safeNumber(tasaInteres),
    };
  }

  /**
   * Fecha efectiva del desembolso y de la cuota inicial: la `fechaInicio`
   * del crédito (el día en que se entregó el dinero), no el instante en que
   * el sistema registró la aprobación. Si no hay fecha válida se omite el
   * campo y la transacción conserva su `now()` por defecto.
   */
  private fechaEfectivaDesembolso(fecha: Date | string | null | undefined) {
    if (!fecha) return undefined;
    const d = fecha instanceof Date ? fecha : new Date(fecha);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }

  async registrarImpactoContablePrestamoAprobado(prestamo: {
    id: string;
    numeroPrestamo: string;
    clienteId: string;
    tipoPrestamo: string;
    // Los cuatro son columnas de dinero: `Decimal` desde la base, numero cuando las arma
    // el servicio. Todas entran por `Number(...)` mas abajo.
    monto: Prisma.Decimal | number;
    cuotaInicial?: Prisma.Decimal | number | null;
    precioVentaArticulo?: Prisma.Decimal | number | null;
    costoArticulo?: Prisma.Decimal | number | null;
    creadoPorId: string;
    // Fecha efectiva del desembolso (fechaInicio del crédito). Si no viene,
    // el movimiento queda con la fecha de registro como antes.
    fechaInicio?: Date | string | null;
  }) {
    const tipoPrestamo = String(prestamo.tipoPrestamo || '').toUpperCase();
    const isArticulo = tipoPrestamo === 'ARTICULO';
    const referenceType = isArticulo ? 'VENTA_ARTICULO' : 'DESEMBOLSO';
    const existingEntry = await this.prisma.journalEntry?.findFirst?.({
      where: { referenceType, referenceId: prestamo.id },
      select: { id: true },
    });
    if (existingEntry?.id) return;

    if (isArticulo) {
      const cajaDestino = await this.prisma.caja.findFirst({
        where: {
          activa: true,
          OR: [
            { codigo: 'CAJA-OFICINA' },
            { codigo: 'CAJA-PRINCIPAL' },
            { tipo: 'PRINCIPAL' },
          ],
        },
        orderBy: [{ codigo: 'asc' }],
        select: { id: true, codigo: true, tipo: true },
      });

      const cuotaInicial = Number(prestamo.cuotaInicial || 0);
      if (cuotaInicial > 0 && cajaDestino?.id) {
        const yaExiste = await this.prisma.transaccion.findFirst({
          where: {
            cajaId: cajaDestino.id,
            tipo: TipoTransaccion.INGRESO,
            tipoReferencia: 'CUOTA_INICIAL',
            referenciaId: prestamo.id,
          },
          select: { id: true },
        });

        if (!yaExiste?.id) {
          await this.prisma.transaccion.create({
            data: {
              numeroTransaccion: this.generarNumeroTransaccion(),
              cajaId: cajaDestino.id,
              tipo: TipoTransaccion.INGRESO,
              monto: cuotaInicial,
              descripcion: `Cuota inicial crédito artículo #${prestamo.numeroPrestamo}`,
              creadoPorId: prestamo.creadoPorId,
              tipoReferencia: 'CUOTA_INICIAL',
              referenciaId: prestamo.id,
              fechaTransaccion: this.fechaEfectivaDesembolso(prestamo.fechaInicio),
            },
          });
        }
      }

      await this.ledgerService.registrarVentaArticulo({
        prestamoId: prestamo.id,
        precioVenta: Number(prestamo.precioVentaArticulo || 0),
        costoArticulo: Number(prestamo.costoArticulo || 0),
        montoFinanciado: Number(prestamo.monto || 0),
        cuotaInicial,
        cajaId: cajaDestino?.id,
        accountCodeCaja:
          cajaDestino?.codigo === 'CAJA-BANCO' ? '1.1.2' : '1.1.1',
        createdBy: prestamo.creadoPorId,
      });
      return;
    }

    const creador = await this.prisma.usuario.findUnique({
      where: { id: prestamo.creadoPorId },
      select: { rol: true },
    });
    const cajaOrigen = await this.resolveCajaOperacionPrestamo(this.prisma, {
      data: {},
      creador: { id: prestamo.creadoPorId, rol: creador?.rol },
      cliente: { asignacionesRuta: [] },
      requiereCajaRuta: this.isOperatorWithBase(creador),
    });

    if (!cajaOrigen?.id) {
      throw new BadRequestException(
        'No existe una caja activa para desembolsar el préstamo autoaprobado.',
      );
    }

    const monto = Number(prestamo.monto || 0);
    const yaExiste = await this.prisma.transaccion.findFirst({
      where: {
        cajaId: cajaOrigen.id,
        tipo: TipoTransaccion.EGRESO,
        tipoReferencia: 'PRESTAMO',
        referenciaId: prestamo.id,
      },
      select: { id: true },
    });

    if (!yaExiste?.id) {
      await this.prisma.transaccion.create({
        data: {
          numeroTransaccion: this.generarNumeroTransaccion(),
          cajaId: cajaOrigen.id,
          tipo: TipoTransaccion.EGRESO,
          monto,
          descripcion: `Desembolso de préstamo #${prestamo.numeroPrestamo}`,
          creadoPorId: prestamo.creadoPorId,
          tipoReferencia: 'PRESTAMO',
          referenciaId: prestamo.id,
          fechaTransaccion: this.fechaEfectivaDesembolso(prestamo.fechaInicio),
        },
      });
    }

    await this.ledgerService.registrarDesembolso({
      prestamoId: prestamo.id,
      monto,
      cajaOrigenId: cajaOrigen.id,
      accountCodeOrigen: this.getAccountCodeCaja(cajaOrigen),
      createdBy: prestamo.creadoPorId,
    });
  }

  protected async resolveCajaOperacionPrestamo(
    tx: TransaccionPrisma,
    params: {
      /**
       * Solo se usan tres campos, asi que se piden esos tres y no el DTO entero.
       *
       * Un llamador le pasa `{}` a proposito (el recalculo de caja de un prestamo que ya
       * existe, donde no hay DTO), y con `CreateLoanDto` eso obligaba a `{} as any`.
       */
      data: Pick<CreateLoanDto, 'cajaId' | 'cobradorId' | 'rutaId'>;
      // Mismo criterio que con `data`: se piden los campos que se leen, no la entidad
      // entera. De `creador` se lee el rol (para decidir si opera con base) y el id; de
      // `cliente`, el id y la ruta asignada.
      creador: { id?: string; rol?: RolUsuario } | null;
      cliente: {
        id?: string;
        // Las cuatro lecturas de la cascada: el id de la ruta y el del cobrador pueden
        // venir en la asignacion o dentro de la ruta anidada, segun el endpoint. Los
        // nombro el compilador al declarar esto; con `any` no se veia que fueran cuatro.
        asignacionesRuta?: Array<{
          rutaId?: string | null;
          cobradorId?: string | null;
          ruta?: { id?: string | null; cobradorId?: string | null } | null;
        }>;
      } | null;
      requiereCajaRuta?: boolean;
    },
  ) {
    const datosDeCaja = params.data;
    const rolCreador = String(params.creador?.rol || '').toUpperCase();
    const esCobrador = rolCreador === RolUsuario.COBRADOR;
    const esSupervisor = rolCreador === RolUsuario.SUPERVISOR;
    const esOperadorConBase = esCobrador || esSupervisor;
    const findCajaOficina = async () =>
      (await tx.caja.findFirst({
        where: { activa: true, codigo: 'CAJA-OFICINA' },
        select: {
          id: true,
          codigo: true,
          tipo: true,
          nombre: true,
          saldoActual: true,
          rutaId: true,
          responsableId: true,
        },
      })) ||
      (await tx.caja.findFirst({
        where: {
          activa: true,
          OR: [{ codigo: 'CAJA-PRINCIPAL' }, { tipo: 'PRINCIPAL' }],
        },
        orderBy: { creadoEn: 'asc' },
        select: {
          id: true,
          codigo: true,
          tipo: true,
          nombre: true,
          saldoActual: true,
          rutaId: true,
          responsableId: true,
        },
      }));

    const selectCajaOperacion = {
      id: true,
      codigo: true,
      tipo: true,
      nombre: true,
      saldoActual: true,
      rutaId: true,
      responsableId: true,
    };

    const findCajaBaseOperador = async () => {
      const operadorId = String(params.creador?.id || '').trim();
      if (!operadorId || !esOperadorConBase) return null;

      const cajaResponsable = await tx.caja.findFirst({
        where: {
          activa: true,
          responsableId: operadorId,
          tipo: 'RUTA',
        },
        select: selectCajaOperacion,
      });
      if (cajaResponsable?.id) return cajaResponsable;

      const ruta = await tx.ruta.findFirst({
        where: {
          eliminadoEn: null,
          activa: true,
          ...(esSupervisor
            ? { supervisorId: operadorId }
            : { cobradorId: operadorId }),
        },
        select: { id: true, cobradorId: true, supervisorId: true },
      });

      if (!ruta?.id) return null;

      const cajaRuta = await tx.caja.findFirst({
        where: {
          activa: true,
          tipo: 'RUTA',
          rutaId: ruta.id,
          ...(esSupervisor ? { responsableId: operadorId } : {}),
        },
        select: selectCajaOperacion,
      });

      return cajaRuta?.id ? cajaRuta : null;
    };

    const getMensajeCajaBaseNoExiste = () =>
      esSupervisor
        ? 'No existe una caja/base activa para el supervisor.'
        : 'No existe una caja de ruta activa para desembolsar este crédito.';

    // ADMIN/SUPER_ADMIN/COORDINADOR siempre usan Caja Oficina
    // Ignoran cualquier cajaId explícito del payload
    if (!esOperadorConBase) {
      return findCajaOficina();
    }

    const cajaId = String(datosDeCaja.cajaId || '').trim();
    if (cajaId) {
      const caja = await tx.caja.findFirst({
        where: { id: cajaId, activa: true },
        select: selectCajaOperacion,
      });
      if (caja?.id) {
        const esCajaRuta = String(caja.tipo || '').toUpperCase() === 'RUTA';

        if (!esCajaRuta) {
          throw new BadRequestException(
            'La caja indicada no es una caja/base de ruta válida para este operador.',
          );
        }

        // COBRADOR/SUPERVISOR solo pueden usar su caja/base asignada
        if (caja.responsableId !== params.creador?.id) {
          throw new BadRequestException(
            esSupervisor
              ? 'No puedes desembolsar desde una caja/base de supervisor que no tienes asignada.'
              : 'No puedes desembolsar desde una caja de ruta que no tienes asignada.',
          );
        }
        return caja;
      }
    }

    const cajaBaseOperador = await findCajaBaseOperador();
    if (cajaBaseOperador?.id) return cajaBaseOperador;

    const rutaIdPayload = String(datosDeCaja.rutaId || '').trim();
    const cobradorIdPayload = String(datosDeCaja.cobradorId || '').trim();
    const rutaPreferida =
      rutaIdPayload ||
      params.cliente?.asignacionesRuta?.[0]?.rutaId ||
      params.cliente?.asignacionesRuta?.[0]?.ruta?.id ||
      '';
    const cobradorPreferido =
      cobradorIdPayload ||
      params.cliente?.asignacionesRuta?.[0]?.cobradorId ||
      params.cliente?.asignacionesRuta?.[0]?.ruta?.cobradorId ||
      (params.creador?.rol === RolUsuario.COBRADOR ? params.creador.id : '');

    const ruta =
      rutaPreferida || cobradorPreferido
        ? await tx.ruta.findFirst({
            where: {
              eliminadoEn: null,
              activa: true,
              ...(rutaPreferida
                ? { id: rutaPreferida }
                : { cobradorId: cobradorPreferido }),
            },
            select: { id: true, cobradorId: true },
          })
        : null;

    if (ruta?.id) {
      const cajaRuta = await tx.caja.findFirst({
        where: { activa: true, tipo: 'RUTA', rutaId: ruta.id },
        select: selectCajaOperacion,
      });
      if (cajaRuta?.id && !esSupervisor) return cajaRuta;
    }

    if (params.requiereCajaRuta && esOperadorConBase) {
      throw new BadRequestException(getMensajeCajaBaseNoExiste());
    }

    return findCajaOficina();
  }

  private getAccountCodeCaja(
    caja: {
      codigo?: string | null;
      tipo?: string | null;
    } | null,
  ) {
    if (caja?.codigo === 'CAJA-BANCO') return '1.1.2';
    if (String(caja?.tipo || '').toUpperCase() === 'RUTA') return '1.2.1';
    return '1.1.1';
  }

  private async aplicarImpactoProvisionalPrestamo(
    tx: TransaccionPrisma,
    params: {
      prestamo: PrestamoConImpactoProvisional;
      // `creadoPorId` obligatorio por la misma razón que en `createLoan`, que
      // es quien llama aquí: por el cable es opcional porque el controlador lo
      // pone, y en este punto ya está. Abajo se escribe en tres transacciones
      // contra una columna que no admite nulos.
      data: CreateLoanDto & { creadoPorId: string };
      // `creador` y `cliente` no se LEEN aqui: solo se reenvian a
      // `resolveCajaOrigenPrestamo` y a `isOperatorWithBase`. Se declara lo que esos dos
      // piden y nada mas; lo comprobo la sonda `never`, que no saco ni una propiedad de
      // ellos y si las nueve de `prestamo`.
      creador: { id?: string; rol?: RolUsuario } | null;
      cliente: { id?: string } | null;
    },
  ) {
    const { prestamo, data, creador, cliente } = params;
    const transaccionIds: string[] = [];
    const journalEntryIds: string[] = [];
    let cajaOrigenId: string | null = null;
    let montoDesembolsado = 0;
    let stockDescontado = false;
    let referenciaDesembolso: string | null = null;
    let referenciaCuotaInicial: string | null = null;

    if (data.esCarteraPrevia) {
      return {
        transaccionIds,
        journalEntryIds,
        cajaOrigenId,
        montoDesembolsado,
        stockDescontado,
        referenciaDesembolso,
        referenciaCuotaInicial,
      };
    }

    const isArticulo =
      String(prestamo.tipoPrestamo || data.tipoPrestamo || '').toUpperCase() ===
      'ARTICULO';

    if (isArticulo) {
      if (
        prestamo.productoId &&
        prestamo.producto?.stock !== undefined &&
        prestamo.producto?.stock !== null
      ) {
        await this.descontarStockSiDisponible(
          prestamo.productoId,
          tx,
          unidadesDeJson(prestamo.cantidadProducto),
        );
        stockDescontado = true;
      }

      const cuotaInicial = Number(
        prestamo.cuotaInicial || data.cuotaInicial || 0,
      );
      const cajaDestino =
        cuotaInicial > 0
          ? await this.resolveCajaOperacionPrestamo(tx, {
              data,
              creador,
              cliente,
              requiereCajaRuta: false,
            })
          : null;

      if (cuotaInicial > 0 && !cajaDestino?.id) {
        throw new BadRequestException(
          'No se encontró una caja activa para registrar la cuota inicial del artículo.',
        );
      }

      if (cuotaInicial > 0 && cajaDestino?.id) {
        const transaccion = await tx.transaccion.create({
          data: {
            numeroTransaccion: this.generarNumeroTransaccion('CI'),
            cajaId: cajaDestino.id,
            tipo: TipoTransaccion.INGRESO,
            monto: cuotaInicial,
            descripcion: `Cuota inicial crédito artículo #${prestamo.numeroPrestamo}`,
            creadoPorId: data.creadoPorId,
            tipoReferencia: 'CUOTA_INICIAL',
            referenciaId: prestamo.id,
            fechaTransaccion: this.fechaEfectivaDesembolso(prestamo.fechaInicio),
          },
          select: { id: true, numeroTransaccion: true },
        });
        transaccionIds.push(transaccion.id);
        referenciaCuotaInicial = transaccion.numeroTransaccion;
      }

      const journalEntry = await this.ledgerService.registrarVentaArticulo(
        {
          prestamoId: prestamo.id,
          precioVenta: Number(
            prestamo.precioVentaArticulo ||
              Number(prestamo.monto || 0) + cuotaInicial,
          ),
          costoArticulo: Number(prestamo.costoArticulo || 0),
          montoFinanciado: Number(prestamo.monto || 0),
          cuotaInicial,
          cajaId: cajaDestino?.id,
          accountCodeCaja: cajaDestino?.id
            ? this.getAccountCodeCaja(cajaDestino)
            : undefined,
          createdBy: data.creadoPorId,
        },
        tx,
      );
      if (journalEntry?.id) journalEntryIds.push(journalEntry.id);
      cajaOrigenId = cajaDestino?.id || null;
    } else {
      const cajaOrigen = await this.resolveCajaOperacionPrestamo(tx, {
        data,
        creador,
        cliente,
        requiereCajaRuta: this.isOperatorWithBase(creador),
      });
      if (!cajaOrigen?.id) {
        throw new BadRequestException(
          'No existe una caja activa para desembolsar el préstamo.',
        );
      }

      montoDesembolsado = Number(prestamo.monto || 0);
      const saldoCaja = Number(cajaOrigen.saldoActual || 0);
      if (montoDesembolsado > 0 && saldoCaja < montoDesembolsado) {
        throw new BadRequestException(
          `Saldo insuficiente en la caja para desembolsar el préstamo. Caja: ${cajaOrigen.nombre}. Saldo: ${saldoCaja.toLocaleString('es-CO')}. Monto desembolso: ${montoDesembolsado.toLocaleString('es-CO')}`,
        );
      }

      const transaccion = await tx.transaccion.create({
        data: {
          numeroTransaccion: this.generarNumeroTransaccion('T'),
          cajaId: cajaOrigen.id,
          tipo: TipoTransaccion.EGRESO,
          monto: montoDesembolsado,
          descripcion: `Desembolso provisional de préstamo #${prestamo.numeroPrestamo}`,
          creadoPorId: data.creadoPorId,
          tipoReferencia: 'PRESTAMO',
          referenciaId: prestamo.id,
          fechaTransaccion: this.fechaEfectivaDesembolso(prestamo.fechaInicio),
        },
        select: { id: true, numeroTransaccion: true },
      });
      transaccionIds.push(transaccion.id);
      referenciaDesembolso = transaccion.numeroTransaccion;

      const journalEntry = await this.ledgerService.registrarDesembolso(
        {
          prestamoId: prestamo.id,
          monto: montoDesembolsado,
          cajaOrigenId: cajaOrigen.id,
          accountCodeOrigen: this.getAccountCodeCaja(cajaOrigen),
          createdBy: data.creadoPorId,
        },
        tx,
      );
      if (journalEntry?.id) journalEntryIds.push(journalEntry.id);
      cajaOrigenId = cajaOrigen.id;
    }

    return {
      transaccionIds,
      journalEntryIds,
      cajaOrigenId,
      montoDesembolsado,
      stockDescontado,
      referenciaDesembolso,
      referenciaCuotaInicial,
    };
  }

  async generarContrato(
    prestamoId: string,
    actor?: { id?: string; rol?: RolUsuario },
  ) {
    const prestamo = await this.prisma.prestamo.findUnique({
      where: {
        id: prestamoId,
        eliminadoEn: null,
        AND: [this.alcanceLecturaCreditos(actor)],
      },
      include: {
        cliente: true,
        producto: true,
        creadoPor: { select: { nombres: true, apellidos: true } },
        cuotas: { orderBy: { numeroCuota: 'asc' } },
      },
    });

    if (!prestamo) {
      throw new NotFoundException('Préstamo no encontrado');
    }

    if (prestamo.tipoPrestamo !== 'ARTICULO') {
      throw new BadRequestException(
        'Este préstamo no corresponde a un crédito de artículo',
      );
    }

    return this.construirContratoPdf(prestamo);
  }

  private async construirContratoPdf(
    prestamo: Prisma.PrestamoGetPayload<{
      include: {
        cliente: true;
        producto: true;
        creadoPor: { select: { nombres: true; apellidos: true } };
        cuotas: true;
      };
    }>,
  ) {
    const fechaParsed = prestamo.fechaInicio ?? prestamo.creadoEn;
    const fmtFechaFormatoLargo = (d: Date) => {
      const meses = [
        'enero',
        'febrero',
        'marzo',
        'abril',
        'mayo',
        'junio',
        'julio',
        'agosto',
        'septiembre',
        'octubre',
        'noviembre',
        'diciembre',
      ];
      return `${d.getDate()} de ${meses[d.getMonth()]} de ${d.getFullYear()}`;
    };

    const fmtFecha = (d?: Date | null) =>
      d ? new Date(d).toLocaleDateString('es-CO') : '';

    const clienteNombre =
      `${prestamo.cliente?.nombres || ''} ${prestamo.cliente?.apellidos || ''}`.trim();

    const ref1 = [
      prestamo.cliente?.referencia1Nombre,
      prestamo.cliente?.referencia1Telefono,
    ]
      .filter(Boolean)
      .join(' - ');
    const ref2 = [
      prestamo.cliente?.referencia2Nombre,
      prestamo.cliente?.referencia2Telefono,
    ]
      .filter(Boolean)
      .join(' - ');

    const abonoInicial = prestamo.cuotaInicial
      ? Number(prestamo.cuotaInicial)
      : 0;
    const montoFinanciado = prestamo.monto ? Number(prestamo.monto) : 0;
    const precioVentaPactado = Number(prestamo.precioVentaArticulo ?? 0);
    if (
      precioVentaPactado > 0 &&
      Math.round(precioVentaPactado * 100) - Math.round(abonoInicial * 100) !==
        Math.round(montoFinanciado * 100)
    ) {
      throw new BadRequestException(
        'El precio pactado y la cuota inicial no coinciden con el capital registrado. Verifique las condiciones antes de emitir el contrato.',
      );
    }
    const interesTotal = prestamo.interesTotal
      ? Number(prestamo.interesTotal)
      : 0;
    const totalAPagar = montoFinanciado + interesTotal;

    const cuotaPromedio = prestamo.cuotas?.length
      ? Number(prestamo.cuotas[0].monto)
      : 0;

    const frecuencia = (() => {
      switch (prestamo.frecuenciaPago) {
        case 'DIARIO':
          return 'DIARIO';
        case 'SEMANAL':
          return 'SEMANAL';
        case 'QUINCENAL':
          return 'QUINCENAL';
        case 'MENSUAL':
          return 'MENSUAL';
        default:
          return undefined;
      }
    })();

    let saldo = totalAPagar;
    const cuotas = (prestamo.cuotas || []).map((c) => {
      const valorCuota = Number(c.monto);
      saldo = Math.max(0, saldo - valorCuota);
      return {
        numero: Number(c.numeroCuota),
        fechaVenc: fmtFecha(c.fechaVencimiento),
        capital: Number(c.montoCapital ?? 0),
        interes: Number(c.montoInteres ?? 0),
        valorCuota,
        saldo,
      };
    });

    const data: ContratoData = {
      numeroPrestamo: prestamo.numeroPrestamo,
      tipo: 'CREDITO',
      fechaContrato: fmtFechaFormatoLargo(new Date(fechaParsed)),

      clienteNombre,
      clienteCedula: String(prestamo.cliente?.dni ?? ''),
      clienteTelefono: prestamo.cliente?.telefono
        ? String(prestamo.cliente?.telefono)
        : undefined,
      clienteDireccion: prestamo.cliente?.direccion
        ? String(prestamo.cliente?.direccion)
        : undefined,
      referencia1: ref1 || undefined,
      referencia2: ref2 || undefined,

      articulo: prestamo.producto?.nombre || 'Artículo',
      // La plantilla la imprime delante del nombre cuando es mas de una.
      cantidadArticulo: unidadesDeJson(prestamo.cantidadProducto),
      marca: prestamo.producto?.marca
        ? String(prestamo.producto?.marca)
        : undefined,
      modelo: prestamo.producto?.modelo
        ? String(prestamo.producto?.modelo)
        : undefined,

      precioVentaPactado,
      abonoInicial,
      montoFinanciado,
      tasaInteres: prestamo.tasaInteres ? Number(prestamo.tasaInteres) : 0,
      interesTotal,
      totalAPagar,

      numeroCuotas: prestamo.cantidadCuotas
        ? Number(prestamo.cantidadCuotas)
        : undefined,
      frecuencia,
      valorCuota: cuotaPromedio,
      fechaPrimerPago: prestamo.cuotas?.length
        ? fmtFecha(prestamo.cuotas[0].fechaVencimiento)
        : undefined,
      fechaUltimoPago: prestamo.cuotas?.length
        ? fmtFecha(prestamo.cuotas[prestamo.cuotas.length - 1].fechaVencimiento)
        : undefined,
      cuotas,
    };

    return generarContratoPDF(data);
  }

  /**
   * Genera tabla de amortización (cuota fija).
   * La tasa que recibe es la tasa MENSUAL del crédito (ej: 10 = 10% mensual).
   * La conversión a tasa por período se hace de forma compuesta:
   * i_periodo = (1 + i_mensual)^(fracción del mes) - 1
   *
   * @param capital      Monto a financiar
   * @param tasaTotal    Tasa de interés mensual del crédito (%)
   * @param numCuotas    Cantidad de cuotas
   * @param plazoMeses   Plazo en meses (no afecta el cálculo de i_periodo)
   * @param frecuencia   Frecuencia de pago
   * @returns { cuotaFija, interesTotal, tabla[] }
   */
  private calcularAmortizacionFrancesa(
    capital: number,
    tasaTotal: number,
    numCuotas: number,
    _plazoMeses: number,
    _frecuencia: FrecuenciaPago,
  ) {
    if (numCuotas <= 0 || capital <= 0) {
      return { cuotaFija: 0, interesTotal: 0, tabla: [] };
    }

    const tasaPeriodo = tasaTotal / 100;

    if (tasaPeriodo === 0) {
      const cuotaFija = Math.round(capital / numCuotas);
      let saldo = capital;
      const tabla = Array.from({ length: numCuotas }, (_, i) => {
        const esUltima = i === numCuotas - 1;
        const montoCapital = esUltima ? saldo : Math.floor(capital / numCuotas);
        saldo = Math.max(0, saldo - montoCapital);
        return {
          numeroCuota: i + 1,
          montoCapital,
          montoInteres: 0,
          monto: montoCapital,
          saldoRestante: saldo,
        };
      });

      return {
        cuotaFija,
        interesTotal: 0,
        tabla,
      };
    }

    const cuotaFijaDecimal =
      (capital * tasaPeriodo) / (1 - Math.pow(1 + tasaPeriodo, -numCuotas));
    const cuotaFija = Math.round(cuotaFijaDecimal);

    let saldo = capital;
    let interesTotalAcumulado = 0;
    const tabla: Array<{
      numeroCuota: number;
      montoCapital: number;
      montoInteres: number;
      monto: number;
      saldoRestante: number;
    }> = [];

    for (let i = 0; i < numCuotas; i++) {
      const esUltima = i === numCuotas - 1;
      const interesPeriodo = Math.round(saldo * tasaPeriodo);

      let capitalPeriodo = esUltima ? saldo : cuotaFija - interesPeriodo;
      capitalPeriodo = Math.min(saldo, Math.max(0, capitalPeriodo));

      saldo = Math.max(0, saldo - capitalPeriodo);
      interesTotalAcumulado += interesPeriodo;

      tabla.push({
        numeroCuota: i + 1,
        montoCapital: capitalPeriodo,
        montoInteres: interesPeriodo,
        monto: capitalPeriodo + interesPeriodo,
        saldoRestante: saldo,
      });
    }

    return {
      cuotaFija,
      interesTotal: interesTotalAcumulado,
      tabla,
    };
  }

  protected calcularInteresPlano(
    capital: number,
    tasaTotal: number,
    numCuotas: number,
  ) {
    if (numCuotas <= 0 || capital <= 0) {
      return { cuotaFija: 0, interesTotal: 0, tabla: [] };
    }

    // Interés truncado (no redondeado): nunca se cobra de más y queda coherente
    // con el reparto de cuotas, que ya trunca. La tasa se pasa a centésimas
    // (base entera) antes de truncar: dividir /100 primero deja un residuo
    // binario (capital*(29/100) = 28.999999996 -> truncaría a 28 en vez de 29).
    const tasaCent = Math.round(tasaTotal * 100);
    const interesTotal = Math.trunc((capital * tasaCent) / 10000);
    const totalFinanciado = capital + interesTotal;
    const cuotaBase = Math.floor(totalFinanciado / numCuotas);

    let capitalRestante = capital;
    let interesRestante = interesTotal;
    const interesBase = Math.floor(interesTotal / numCuotas);

    const tabla: Array<{
      numeroCuota: number;
      montoCapital: number;
      montoInteres: number;
      monto: number;
      saldoRestante: number;
    }> = [];

    for (let i = 0; i < numCuotas; i++) {
      const esUltima = i === numCuotas - 1;

      const monto = esUltima ? capitalRestante + interesRestante : cuotaBase;

      const montoInteres = esUltima
        ? interesRestante
        : Math.min(interesBase, interesRestante);

      const montoCapital = Math.max(0, monto - montoInteres);

      capitalRestante = Math.max(0, capitalRestante - montoCapital);
      interesRestante = Math.max(0, interesRestante - montoInteres);

      tabla.push({
        numeroCuota: i + 1,
        montoCapital,
        montoInteres,
        monto,
        saldoRestante: capitalRestante + interesRestante,
      });
    }

    return {
      cuotaFija: cuotaBase,
      interesTotal,
      tabla,
    };
  }

  private parseBogotaDayKey(dateStr: string): Date {
    const raw = String(dateStr || '').trim();
    if (raw.includes('T')) {
      const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
      const normalized = hasTimezone
        ? raw
        : `${raw.length === 16 ? `${raw}:00` : raw}-05:00`;
      const parsed = new Date(normalized);
      if (!isNaN(parsed.getTime())) return parsed;
    }

    const key = raw;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return new Date();
    return new Date(`${key}T00:00:00-05:00`);
  }

  /**
   * Devuelve el plazo con el que se calculó el interés del crédito.
   *
   * Si el entero guardado es exactamente el redondeo del plazo que sale de las
   * cuotas y la frecuencia, entonces vino de esa derivación y se recupera el
   * valor fraccionario. Si no coincide, el plazo se puso a mano y se respeta.
   */
  // `protected`: las pruebas lo ejercitan directo y con `private` iban por
  // `(service as any).metodo(...)`, donde la firma no se comprobaba.
  protected recuperarPlazoExacto(prestamo: {
    /**
     * Llega como Decimal de Prisma o como number segun de donde venga la fila, asi
     * que `unknown` es lo honesto: abajo pasa por `Number(...)`. Antes decia
     * `number | any`, y en esa union el `any` se come al otro lado: era `any`.
     */
    plazoMeses: unknown;
    cantidadCuotas?: number | null;
    /** Un valor de `FrecuenciaPago`, pero llega como texto de la base. */
    frecuenciaPago?: string | null;
  }): number {
    const guardado = Number(prestamo.plazoMeses);
    const cuotas = Number(prestamo.cantidadCuotas || 0);

    const factor =
      CUOTAS_POR_MES_LOANS[String(prestamo.frecuenciaPago || '').toUpperCase()];
    if (!factor || !(cuotas > 0)) return guardado;

    const exacto = cuotas / factor;
    return Math.max(1, Math.round(exacto)) === guardado ? exacto : guardado;
  }

  private plazoRegistradoParaEdicion(prestamo: Prestamo): number {
    const estimado = this.recuperarPlazoExacto(prestamo);
    if (prestamo.tipoAmortizacion !== TipoAmortizacion.INTERES_SIMPLE)
      return estimado;

    const guardado = Number(prestamo.plazoMeses);
    const monto = Number(prestamo.monto);
    const tasa = Number(prestamo.tasaInteres);
    const interes = Number(prestamo.interesTotal);
    if (!(monto > 0 && tasa > 0 && interes > 0)) return estimado;

    const coincide = (plazo: number) =>
      interesSimpleEnPesos(monto, tasa, plazo) === interes;
    // El entero puede ser el plazo elegido o un redondeo. El interés ya
    // pactado permite distinguirlos sin recalcular el contrato al abrirlo.
    if (coincide(guardado)) return guardado;
    if (coincide(estimado)) return estimado;

    // Si se cambiaron las cuotas, el plazo derivado puede no ser el que se
    // usó. Solo se recupera un decimal si reproduce el interés al peso.
    const interesPorMes = (monto * Math.round(tasa * 100)) / 10000;
    const deducido = Math.round((interes / interesPorMes) * 100) / 100;
    if (
      deducido >= 1 &&
      Math.round(deducido) === guardado &&
      coincide(deducido)
    )
      return deducido;
    return estimado;
  }

  private calculateLoanEndDate(fechaInicio: Date, plazoMeses: number): Date {
    const startKey = getBogotaDayKey(fechaInicio);
    if (!startKey) return fechaInicio;

    const mesesEfectivos = Math.max(1, plazoMeses);
    const wholeMonths = Math.floor(mesesEfectivos);
    const decimales = mesesEfectivos - wholeMonths;

    // Reusar lógica mensual por key para evitar UTC
    const addMonthsKey = (key: string, monthsToAdd: number): string => {
      const [yStr, mStr, dStr] = key.split('-');
      const y = Number(yStr);
      const m = Number(mStr);
      const d = Number(dStr);
      if (!y || !m || !d) return key;
      const totalMonths = m - 1 + monthsToAdd;
      const newY = y + Math.floor(totalMonths / 12);
      const newM0 = ((totalMonths % 12) + 12) % 12;
      const newM = newM0 + 1;
      const pad2 = (n: number) => String(n).padStart(2, '0');
      const firstNext =
        newM === 12
          ? new Date(`${newY + 1}-01-01T12:00:00-05:00`)
          : new Date(`${newY}-${pad2(newM + 1)}-01T12:00:00-05:00`);
      const lastDay = new Date(firstNext.getTime() - 86_400_000);
      const lastKey = getBogotaDayKey(lastDay);
      const lastDayNum = Number(lastKey.split('-')[2] || '0');
      const safeDay = Math.min(d, lastDayNum || d);
      return `${newY}-${pad2(newM)}-${pad2(safeDay)}`;
    };

    let endKey = addMonthsKey(startKey, wholeMonths);
    if (decimales > 0) {
      const base = new Date(`${endKey}T12:00:00-05:00`);
      const shifted = new Date(
        base.getTime() + Math.round(decimales * 30) * 86_400_000,
      );
      endKey = getBogotaDayKey(shifted) || endKey;
    }

    return new Date(`${endKey}T00:00:00-05:00`);
  }

  /**
   * Calcula el interes total y arma la tabla de cuotas de un credito.
   *
   * Es la fuente de verdad de la matematica de creditos: la usan la creacion, la
   * edicion, la simulacion (`simularCredito`) y la aprobacion. La importacion no
   * la llama, pero la replica campo por campo en
   * `importaciones/interes-credito.ts` para que un credito importado quede
   * identico a uno creado a mano. Cualquier cambio aqui hay que espejarlo alla o
   * las dos vias empiezan a diferir en pesos.
   *
   * ── La tasa es MENSUAL ──────────────────────────────────────────────────────
   * `tasaInteres` es la tasa por mes, no la del credito completo. De ahi que el
   * plazo importe:
   *  - INTERES_PLANO ("Amortizacion" para el negocio): la tasa se aplica UNA sola
   *    vez sobre el capital, sin importar el plazo.
   *  - INTERES_SIMPLE: la tasa se aplica por cada mes de plazo.
   *
   * El `plazoMeses` que entra puede ser fraccionario (5 cuotas quincenales =
   * 2,5 meses) aunque la columna de la base sea entera. El interés simple se
   * cobra por MESES COMPLETOS (piso): la fracción final no genera interés.
   *
   * ── FRANCESA ────────────────────────────────────────────────────────────────
   * Sigue soportada por creditos viejos, pero el sistema ya no la ofrece.
   *
   * ── Fecha base ──────────────────────────────────────────────────────────────
   * Las cuotas se fechan desde `fechaPrimerCobro` si viene, y si no desde
   * `fechaInicio`: un credito puede desembolsarse hoy y empezar a cobrarse
   * despues.
   */
  protected calculateInterestAndCuotas(
    tipoAmortizacion: TipoAmortizacion,
    monto: number,
    tasaInteres: number,
    cantidadCuotas: number,
    plazoMeses: number,
    frecuenciaPago: FrecuenciaPago,
    fechaInicio: Date,
    fechaPrimerCobro?: Date,
    esContado: boolean = false,
  ) {
    let interesTotal = 0;
    let cuotas: Array<{
      numeroCuota: number;
      fechaVencimiento: Date;
      monto: number;
      montoCapital: number;
      montoInteres: number;
      estado: EstadoCuota;
      montoPagado: number;
    }> = [];

    const fechaBase = fechaPrimerCobro || fechaInicio;

    switch (tipoAmortizacion) {
      case TipoAmortizacion.INTERES_PLANO: {
        const amortizacion = this.calcularInteresPlano(
          monto,
          tasaInteres,
          cantidadCuotas,
        );
        interesTotal = amortizacion.interesTotal;
        cuotas = amortizacion.tabla.map((cuota) => ({
          numeroCuota: cuota.numeroCuota,
          fechaVencimiento: calcularFechaVencimiento(
            fechaBase,
            fechaPrimerCobro ? cuota.numeroCuota : cuota.numeroCuota + 1,
            frecuenciaPago,
          ),
          monto: cuota.monto,
          montoCapital: cuota.montoCapital,
          montoInteres: cuota.montoInteres,
          estado: esContado ? EstadoCuota.PAGADA : EstadoCuota.PENDIENTE,
          montoPagado: esContado ? cuota.monto : 0,
        }));
        break;
      }
      case TipoAmortizacion.FRANCESA: {
        const amortizacion = this.calcularAmortizacionFrancesa(
          monto,
          tasaInteres,
          cantidadCuotas,
          plazoMeses,
          frecuenciaPago,
        );
        interesTotal = amortizacion.interesTotal;
        cuotas = amortizacion.tabla.map((cuota) => ({
          numeroCuota: cuota.numeroCuota,
          fechaVencimiento: calcularFechaVencimiento(
            fechaBase,
            fechaPrimerCobro ? cuota.numeroCuota : cuota.numeroCuota + 1,
            frecuenciaPago,
          ),
          monto: cuota.monto,
          montoCapital: cuota.montoCapital,
          montoInteres: cuota.montoInteres,
          estado: esContado ? EstadoCuota.PAGADA : EstadoCuota.PENDIENTE,
          montoPagado: esContado ? cuota.monto : 0,
        }));
        break;
      }
      case TipoAmortizacion.INTERES_SIMPLE:
      default: {
        interesTotal = interesSimpleEnPesos(monto, tasaInteres, plazoMeses);

        const baseCapital = Math.floor(monto / cantidadCuotas);
        const baseInteres = Math.floor(interesTotal / cantidadCuotas);

        let capitalRestante = monto;
        let interesRestante = interesTotal;

        cuotas = Array.from({ length: cantidadCuotas }, (_, i) => {
          const esUltima = i === cantidadCuotas - 1;

          const capitalCuota = esUltima ? capitalRestante : baseCapital;
          const interesCuota = esUltima ? interesRestante : baseInteres;

          capitalRestante = Math.max(0, capitalRestante - capitalCuota);
          interesRestante = Math.max(0, interesRestante - interesCuota);

          const montoCuota = capitalCuota + interesCuota;

          return {
            numeroCuota: i + 1,
            fechaVencimiento: calcularFechaVencimiento(
              fechaBase,
              fechaPrimerCobro ? i + 1 : i + 2,
              frecuenciaPago,
            ),
            monto: montoCuota,
            montoCapital: capitalCuota,
            montoInteres: interesCuota,
            estado: esContado ? EstadoCuota.PAGADA : EstadoCuota.PENDIENTE,
            montoPagado: esContado ? montoCuota : 0,
          };
        });
        break;
      }
    }

    return { interesTotal: Math.round(interesTotal), cuotas };
  }

  /**
   * Proyecta el plan de cuotas SIN guardar nada. Reutiliza exactamente el mismo
   * `calculateInterestAndCuotas` que usa la creación, así que la vista previa del
   * modal de edición muestra pesos idénticos a los que se persistirían al guardar
   * (interés, cuota y fechas). Cualquier cambio de fórmula queda en un solo sitio.
   */
  simularCredito(params: {
    /** Un valor de `TipoAmortizacion`; se normaliza desde texto mas abajo. */
    tipoAmortizacion?: string;
    monto: number;
    tasaInteres: number;
    cantidadCuotas: number;
    plazoMeses: number;
    /** Un valor de `FrecuenciaPago`; se normaliza desde texto mas abajo. */
    frecuenciaPago?: string;
    fechaInicio?: string;
    tipoPrestamo?: string;
    cuotaInicial?: number;
  }) {
    const monto = Number(params.monto) || 0;
    const cantidadCuotas = Number(params.cantidadCuotas) || 0;
    if (!(monto > 0) || !(cantidadCuotas > 0)) {
      return {
        interesTotal: 0,
        totalFinal: monto,
        cuotaProyectada: 0,
        cuotas: [],
      };
    }

    const esArticulo =
      String(params.tipoPrestamo || '').toUpperCase() === 'ARTICULO';
    const frecuencia = String(
      params.frecuenciaPago || 'MENSUAL',
    ).toUpperCase() as FrecuenciaPago;
    const tipo = esArticulo
      ? TipoAmortizacion.INTERES_SIMPLE
      : (String(
          params.tipoAmortizacion || TipoAmortizacion.INTERES_SIMPLE,
        ) as TipoAmortizacion);

    // La fecha base se ancla a la zona de Bogotá para que los vencimientos
    // coincidan con los que calcula la creación real.
    const base = params.fechaInicio
      ? new Date(`${params.fechaInicio}T00:00:00-05:00`)
      : new Date();

    // Un crédito de artículo no cobra interés: se reparte el monto financiado
    // (tasa 0, interés simple), igual que en la creación.
    const { interesTotal, cuotas } = this.calculateInterestAndCuotas(
      tipo,
      monto,
      esArticulo ? 0 : Number(params.tasaInteres) || 0,
      cantidadCuotas,
      Number(params.plazoMeses) || 0,
      frecuencia,
      base,
      undefined,
      false,
    );

    const interesFinal = esArticulo ? 0 : interesTotal;
    return {
      interesTotal: interesFinal,
      totalFinal: monto + interesFinal,
      cuotaProyectada: cuotas.length > 0 ? cuotas[0].monto : 0,
      cuotas: cuotas.map((c) => ({
        numeroCuota: c.numeroCuota,
        fechaVencimiento: c.fechaVencimiento,
        monto: c.monto,
        montoCapital: c.montoCapital,
        montoInteres: c.montoInteres,
      })),
    };
  }

  async getAllLoans(
    filters: {
      estado?: string;
      ruta?: string;
      search?: string;
      tipo?: string;
      page?: number;
      limit?: number;
      /** Solo los creditos de este cliente. Es un id, no texto a buscar. */
      clienteId?: string;
      /**
       * Solo lo que cambio DESPUES de esta fecha (ISO).
       *
       * Es la sincronizacion incremental: la copia sin conexion guarda la
       * hora de su ultima bajada y, en la siguiente, pide solo lo que se
       * movio. Con `desde` se incluyen ademas los BORRADOS -las filas con
       * `eliminadoEn`- porque si no, lo que se borro en el servidor se
       * quedaria vivo para siempre en el telefono.
       */
      desde?: string;
      cursorId?: string;
      hasta?: string;
      ids?: string;
      /**
       * Frecuencia de pago del crédito (`DIARIO`, `SEMANAL`, `QUINCENAL`,
       * `MENSUAL`). Filtra sobre el campo del propio préstamo, así que el
       * listado, la paginación y el total salen del mismo criterio.
       */
      frecuencia?: string;
      excluirEstado?: string | string[];
    },
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    try {
      this.logger.log(`Getting loans with filters: ${JSON.stringify(filters)}`);

      const {
        estado = 'todos',
        ruta = 'todas',
        search = '',
        tipo = 'todos',
        page = 1,
        limit: limitRaw = 8,
        clienteId,
        desde,
        frecuencia,
      } = filters;
      // Tope al tamaño de página: sin esto, ?limit=9999999 pedía millones de
      // filas (denegación de servicio y volcado masivo).
      const limit = Math.min(Math.max(1, Number(limitRaw) || 8), 200);

      const skip = (page - 1) * limit;

      // Construir filtros de forma segura
      const where: Prisma.PrestamoWhereInput = {
        eliminadoEn: null, // Solo préstamos no eliminados
        ...this.alcanceLecturaCreditos(actor),
      };

      /*
       * Sincronizacion incremental.
       *
       * Con `desde` se devuelve solo lo que cambio despues de esa hora, y se
       * LEVANTA el filtro de borrados: un credito que se elimino en el
       * servidor tiene que llegar al telefono para que lo quite de su copia.
       * Sin esto, la bajada sin conexion traia la cartera entera cada vez y
       * lo borrado seguia vivo en el aparato.
       */
      const desdeFecha = desde ? new Date(desde) : null;
      const delta = cursorDeltaPrestamos(
        desde,
        filters.cursorId,
        filters.hasta,
      );
      const ids = idsParaRecuperacion(filters.ids);
      if (ids && (!actor?.id || !actor.rol)) throw new ForbiddenException();
      if (ids && desde)
        throw new BadRequestException('Use IDs o cursor, no ambos.');
      if (ids)
        where.AND = [{ id: { in: ids }, cliente: { eliminadoEn: null } }];
      const esIncremental = Boolean(
        desdeFecha && !Number.isNaN(desdeFecha.getTime()),
      );
      if (esIncremental) {
        delete (where as Record<string, unknown>).eliminadoEn;
        if (delta) where.AND = [delta.filtro];
        else if (desdeFecha) where.actualizadoEn = { gt: desdeFecha };
      }

      if (
        actor?.rol !== RolUsuario.PUNTO_DE_VENTA &&
        tipo !== 'todos' &&
        tipo !== ''
      ) {
        where.tipoPrestamo = tipo;
      }

      // La fecha se compara con el mismo día de `cuotaVencidaEn` para que
      // los estados operativos se filtren antes de paginar.
      const hoyKeyBogota = getBogotaDayKey(new Date());
      const limiteVencimiento = new Date(`${hoyKeyBogota}T00:00:00.000Z`);
      const overdueCuotaScope: Prisma.PrestamoWhereInput = {
        cuotas: {
          some: {
            estado: { in: ESTADOS_CUOTA_POR_COBRAR },
            OR: [
              {
                fechaVencimientoProrroga: null,
                fechaVencimiento: { lt: limiteVencimiento },
              },
              { fechaVencimientoProrroga: { lt: limiteVencimiento } },
            ],
          },
        },
      };
      const filtrosEstado: Prisma.PrestamoWhereInput[] = [];
      if (estado !== 'todos') {
        const estadosValidos = Object.values(EstadoPrestamo);
        if (
          estado === EstadoPrestamo.ACTIVO ||
          estado === EstadoPrestamo.EN_MORA
        ) {
          where.estado = {
            in: [EstadoPrestamo.ACTIVO, EstadoPrestamo.EN_MORA],
          };
          filtrosEstado.push(
            estado === EstadoPrestamo.EN_MORA
              ? overdueCuotaScope
              : { NOT: overdueCuotaScope },
          );
        } else if (estadosValidos.includes(estado as EstadoPrestamo)) {
          where.estado = estado as EstadoPrestamo;
        } else {
          this.logger.warn(`Estado inválido recibido: ${estado}`);
        }
      }
      const excluir = [filters.excluirEstado ?? []]
        .flat()
        .map((e) => unoDeLosPermitidos(e, Object.values(EstadoPrestamo)))
        .filter((e) => e !== undefined);
      if (excluir.length) filtrosEstado.push({ estado: { notIn: excluir } });
      if (filtrosEstado.length)
        where.AND = [where.AND ?? [], filtrosEstado].flat();

      // Filtro por ruta: la ruta es del credito.
      if (ruta === 'sin-ruta') {
        /*
         * Los creditos huerfanos, que hasta ahora no se podian ni buscar.
         *
         * Un credito sin ruta no entra en la jornada de nadie: existe,
         * devenga mora y nadie va a cobrarlo. Ya no se pueden crear asi —ni
         * a mano ni importando—, pero los que quedaron de antes eran
         * invisibles: ninguna pantalla los listaba. Con esto se encuentran y
         * se les puede asignar ruta.
         *
         * Medido en la base de desarrollo cuando se añadio: 25 de 60 creditos
         * vivos, repartidos en cinco clientes sin una sola ruta.
         */
        (where as Record<string, unknown>).rutaId = null;
      } else if (ruta !== 'todas' && ruta !== '') {
        (where as Record<string, unknown>).rutaId = ruta;
      }

      /*
       * Filtro por frecuencia de pago.
       *
       * Es del propio crédito, no del cliente, así que cada tarjeta de la
       * cartera cae en un solo grupo y no hay riesgo de repetir registros. El
       * valor se valida contra el enum antes de entrar al `where`: un texto
       * suelto haría lanzar a Prisma y devolvería un 500 en vez de una lista.
       */
      if (frecuencia && frecuencia !== 'todos' && frecuencia !== '') {
        const frecuenciaValida = unoDeLosPermitidos(
          frecuencia,
          Object.values(FrecuenciaPago),
        );
        if (frecuenciaValida) {
          where.frecuenciaPago = frecuenciaValida;
        } else {
          this.logger.warn(
            `Frecuencia de pago inválida recibida: ${frecuencia}`,
          );
        }
      }

      /*
       * Filtro por cliente, por id.
       *
       * Antes no existia, y la pantalla de cobrar en la oficina intentaba
       * suplirlo mandando el UUID del cliente por `search`. `search` compara
       * contra el numero de prestamo, el nombre, el apellido, la cedula y el
       * nombre del producto; un UUID no coincide con ninguno, asi que la
       * respuesta venia vacia SIEMPRE y la oficina leia «No hay un credito al
       * que abonar» con el cliente delante.
       */
      if (clienteId && clienteId.trim() !== '') {
        where.clienteId = clienteId.trim();
      }

      // Filtro por búsqueda: cada palabra del texto debe aparecer en al
      // menos un campo. Antes se comparaba el texto entero, así que
      // "Yenifer Marin Cordoba" no encontraba a "Yenifer / Marin Cordoba".
      if (search && search.trim() !== '') {
        // Cada palabra contra `busquedaNorm` del crédito, del cliente, del
        // producto y del artículo histórico (los créditos cargados del
        // Excel no tienen Producto: su nombre vive en ArticuloHistorico).
        const busqueda = tokensNormalizadosDeBusqueda(search).map((token) => ({
          OR: [
            { busquedaNorm: { contains: token } },
            { cliente: { busquedaNorm: { contains: token } } },
            { producto: { busquedaNorm: { contains: token } } },
            { articuloHistorico: { busquedaNorm: { contains: token } } },
          ],
        }));
        let condicionesPrevias: Prisma.PrestamoWhereInput[] = [];
        if (Array.isArray(where.AND)) condicionesPrevias = where.AND;
        else if (where.AND) condicionesPrevias = [where.AND];
        where.AND = [...condicionesPrevias, ...busqueda];
      }

      this.logger.log(`Query where clause: ${JSON.stringify(where)}`);

      let orden: Prisma.PrestamoOrderByWithRelationInput | Prisma.PrestamoOrderByWithRelationInput[];
      if (delta) orden = [{ actualizadoEn: 'asc' }, { id: 'asc' }];
      else if (esIncremental) orden = { actualizadoEn: 'asc' };
      else orden = [{ creadoEn: 'desc' }, { id: 'asc' }];

      // Obtener préstamos con relaciones - CORREGIDO: cliente solo aparece una vez
      const [prestamos, total] = await Promise.all([
        this.prisma.prestamo.findMany({
          where,
          include: {
            /*
             * La ruta DEL CREDITO, que es la que manda.
             *
             * La columna «Ruta» de esta fila se armaba con la asignacion del
             * CLIENTE, y las dos cosas no son lo mismo: en este sistema la ruta
             * la lleva el credito (`Prestamo.rutaId`) y `AsignacionRuta` es el
             * orden de visita derivado de los creditos
             * (`sincronizar-asignaciones.ts`).
             *
             * Cuando no coinciden, la fila mentia justo en el caso que importa:
             * un credito SIN ruta cuyo cliente si esta en una. Medido contra la
             * base de desarrollo el 2026-11-18: el filtro «Sin ruta» devolvia
             * 26 creditos y la columna solo delataba 24; los otros dos —mas un
             * tercero— eran de un cliente asignado a «Ruta Centro - Norte», asi
             * que se mostraban dentro de esa ruta aunque ninguna jornada los
             * incluye. Y ese texto se pinta tambien en Cuentas en mora, donde
             * 24 de esos huerfanos estan EN_MORA: los que mas falta hace ver
             * eran los que quedaban tapados.
             */
            ruta: {
              select: { id: true, nombre: true, codigo: true },
            },
            cliente: {
              select: {
                id: true,
                nombres: true,
                apellidos: true,
                dni: true,
                telefono: true,
                // La direccion no se mandaba, y la fila ya manda el documento y el
                // telefono. El detalle de prestamo sin conexion la dejaba en blanco
                // porque la copia local no la tenia de donde sacar.
                direccion: true,
                nivelRiesgo: true,
                /*
                 * Aqui venian las `asignacionesRuta` del cliente, que eran lo
                 * que alimentaba la columna «Ruta». Ya no las lee nadie en este
                 * mapeo —la ruta sale del credito— y eran un join con `take: 1`
                 * por cada fila del listado, asi que se quitan en vez de
                 * quedarse como dato muerto en una consulta de lista.
                 */
              },
            },
            producto: {
              select: {
                id: true,
                nombre: true,
                categoria: true,
              },
            },
            articuloHistorico: {
              select: { descripcion: true, codigoOrigen: true },
            },
            precioProducto: {
              select: {
                id: true,
                meses: true,
                precio: true,
              },
            },
            cuotas: {
              select: {
                id: true,
                numeroCuota: true,
                estado: true,
                fechaVencimiento: true,
                fechaVencimientoProrroga: true,
                monto: true,
                montoPagado: true,
                montoInteresMora: true,
              },
            },
            creadoPor: {
              select: {
                id: true,
                nombres: true,
                apellidos: true,
                rol: true,
              },
            },
          },
          skip: delta ? 0 : skip,
          take: limit,
          /*
           * Con `desde`, ordenar por `actualizadoEn` ASCENDENTE.
           *
           * Es lo que convierte el delta en un PREFIJO y permite paginar por
           * cursor: la copia local pide `> ultima marca recibida` y avanza sin
           * `skip`. Con `creadoEn desc` —el orden del listado para la
           * pantalla— lo recibido no es un prefijo de nada, así que cualquier
           * cursor sacado de una página intermedia se salta filas, y paginar
           * con `skip` sobre un conjunto que cambia a mitad de la descarga se
           * las salta igual.
           *
           * El orden solo cambia cuando viene `desde`, que es el camino de la
           * sincronización offline; la pantalla sigue viendo lo más reciente
           * primero.
           */
          orderBy: orden,
        }),
        this.prisma.prestamo.count({ where }),
      ]);

      this.logger.log(`Found ${prestamos.length} loans, total: ${total}`);

      const whereStats: Prisma.PrestamoWhereInput = { AND: [where] };

      // ── Modo incremental: saltar las 8 estadísticas globales ─────────────
      // Con `desde`, el cliente solo quiere el delta. Las estadísticas cuestan
      // 8 queries extra contra Neon (~1-2s de latencia de red). Se marcan como
      // null y el frontend que llama con `desde` ya sabe que no son válidas.
      // `esIncremental` ya se calculo arriba, junto a `desdeFecha`: antes se
      // declaraba dos veces en el mismo ambito.
      if (esIncremental) {
        // Usar el findMany normal (ya ejecutado abajo) pero retornar antes de stats.
        // Reutilizamos el bloque principal; el if se evalúa tras el findMany.
      }
      /*
       * «Atrasados» cuenta por cuota vencida O por la columna, y «activos»
       * exige la columna en ACTIVO. Se probo cambiarlo para que las dos
       * miraran solo las cuotas, como hacen las filas de abajo, y la medicion
       * dijo que NO cambia ninguna cifra: en esta base no hay ningun credito
       * con la columna en EN_MORA y ninguna cuota vencida. Ademas
       * `loans.service.spec.ts` afirma a proposito que la columna tambien
       * cuenta. Se queda como esta.
       *
       * Lo que si estaba torcido eran las FILAS, y es lo que se arreglo: ver la
       * nota de `esCobrable` mas abajo.
       */
      const moraStatsWhere: Prisma.PrestamoWhereInput = {
        ...whereStats,
        saldoPendiente: { gt: 0 },
        OR: [{ estado: EstadoPrestamo.EN_MORA }, overdueCuotaScope],
      };
      const activosStatsWhere: Prisma.PrestamoWhereInput = {
        ...whereStats,
        estado: EstadoPrestamo.ACTIVO,
        saldoPendiente: { gt: 0 },
        NOT: overdueCuotaScope,
      };

      const [
        totalPrestamos,
        activos,
        enMora,
        incumplidos,
        perdida,
        pagados,
        totales,
        moraTotal,
      ] = esIncremental
        ? [
            0,
            0,
            0,
            0,
            0,
            0,
            { _sum: { monto: null, interesTotal: null, saldoPendiente: null } },
            { _sum: { saldoPendiente: null } },
          ]
        : await Promise.all([
            this.prisma.prestamo.count({ where: whereStats }),
            this.prisma.prestamo.count({ where: activosStatsWhere }),
            this.prisma.prestamo.count({ where: moraStatsWhere }),
            this.prisma.prestamo.count({
              where: { ...whereStats, estado: EstadoPrestamo.INCUMPLIDO },
            }),
            this.prisma.prestamo.count({
              where: { ...whereStats, estado: EstadoPrestamo.PERDIDA },
            }),
            this.prisma.prestamo.count({
              where: { ...whereStats, estado: EstadoPrestamo.PAGADO },
            }),
            this.prisma.prestamo.aggregate({
              where: whereStats,
              _sum: {
                monto: true,
                interesTotal: true,
                saldoPendiente: true,
              },
            }),
            this.prisma.prestamo.aggregate({
              where: moraStatsWhere,
              _sum: {
                saldoPendiente: true,
              },
            }),
          ]); // fin Promise.all estadísticas

      /*
       * La fecha del ultimo pago de cada credito de esta pagina.
       *
       * Una sola consulta agrupada sobre los ids que ya se trajeron, no una por
       * fila: es el mismo patron que usa `routes.service` para lo mismo, y el
       * indice por `prestamoId` esta.
       *
       * Existe porque el frontend lo estaba resolviendo de la peor forma
       * posible: `SeguimientoPuntoVenta` pedia `obtenerPagos({ limit: 5000 })`
       * sin filtro de fecha para quedarse con la fecha del ultimo pago y con lo
       * pagado hoy. El servicio del frontend pagina de 200 en 200, asi que ese
       * limite se traduce en tantas peticiones HTTP como haga falta: una con los
       * 85 pagos que hay hoy en la base de desarrollo, veinticinco cuando haya
       * 5.000. Y ahi cortaba.
       */
      const idsDeLaPagina = prestamos.map((p) => p.id);
      const ultimoPagoPorPrestamo = new Map<string, Date>();

      if (idsDeLaPagina.length > 0) {
        const ultimos = await this.prisma.pago.groupBy({
          by: ['prestamoId'],
          where: { prestamoId: { in: idsDeLaPagina }, reversion: null },
          _max: { fechaPago: true },
        });
        ultimos.forEach((u) => {
          if (u._max.fechaPago) {
            ultimoPagoPorPrestamo.set(u.prestamoId, u._max.fechaPago);
          }
        });
      }

      const prestamosTransformados = prestamos.map((prestamo) => {
        try {
          // Calcular campos adicionales
          const cuotas = prestamo.cuotas || [];
          const cuotasPagadas = cuotas.filter(
            (c) => c.estado === EstadoCuota.PAGADA,
          ).length;
          const cuotasTotales = cuotas.length;

          const cuotasVencidasReal = cuotas.filter((c) =>
            cuotaVencidaEn(c, hoyKeyBogota),
          );

          const cuotasVencidas = cuotasVencidasReal.length;

          // Manejar valores numéricos de forma segura
          const monto = Number(prestamo.monto) || 0;
          const interesTotal = Number(prestamo.interesTotal) || 0;
          const saldoPendiente = Number(prestamo.saldoPendiente) || 0;
          const totalPagado = Number(prestamo.totalPagado) || 0;

          const montoTotal = monto + interesTotal;
          // Si todas las cuotas están pagadas, el monto pendiente es 0 (fix bug redondeo)
          // Truncar a entero (0 decimales) para COP que no usa centavos
          const montoPendiente =
            cuotasPagadas === cuotasTotales ? 0 : Math.trunc(saldoPendiente);
          const montoPagado = totalPagado;

          // Calcular mora acumulada de forma segura
          const moraAcumulada = cuotasVencidasReal.reduce(
            (sum: number, cuota) => sum + (Number(cuota.montoInteresMora) || 0),
            0,
          );

          const estado = estadoEfectivoCredito(prestamo.estado, cuotasVencidas);

          // Determinar tipo de producto
          const esArticulo = prestamo.tipoPrestamo === 'ARTICULO';
          let tipoProducto = esArticulo ? 'articulo' : 'efectivo';
          if (prestamo.producto) {
            const categoria = (prestamo.producto.categoria || '').toLowerCase();
            if (
              categoria.includes('electrodoméstico') ||
              categoria.includes('electro')
            ) {
              tipoProducto = 'electrodomestico';
            } else if (categoria.includes('mueble')) {
              tipoProducto = 'mueble';
            } else {
              tipoProducto = categoria;
            }
          }

          /*
           * La ruta de ESTE credito, no la de su cliente. Ver la nota del
           * `include`: con la asignacion del cliente, un credito sin ruta
           * aparecia dentro de la ruta de su dueño y nadie lo echaba de menos.
           *
           * Sin ruta se dice «Sin asignar», que es verdad y ademas es lo que
           * busca quien va a arreglarlo.
           */
          let rutaAsignada = 'Sin asignar';
          let rutaNombre = 'Sin asignar';

          if (prestamo.ruta) {
            rutaAsignada = prestamo.ruta.codigo || prestamo.ruta.id;
            rutaNombre = prestamo.ruta.nombre || 'Ruta asignada';
          }

          return {
            id: prestamo.id || '',
            numeroPrestamo: prestamo.numeroPrestamo || 'N/A',
            clienteId: prestamo.clienteId || '',
            /*
             * Si esta borrado, y cuando se toco por ultima vez.
             *
             * Los necesita la copia sin conexion: con `desde` la respuesta
             * incluye los borrados, y el telefono tiene que poder
             * distinguirlos para quitarlos de su copia en vez de guardarlos
             * como si siguieran vivos. `actualizadoEn` es la marca con la que
             * pedira la proxima tanda.
             */
            eliminadoEn: prestamo.eliminadoEn
              ? prestamo.eliminadoEn.toISOString()
              : null,
            actualizadoEn: prestamo.actualizadoEn
              ? prestamo.actualizadoEn.toISOString()
              : null,
            cliente:
              `${prestamo.cliente?.nombres || ''} ${prestamo.cliente?.apellidos || ''}`.trim(),
            clienteDni: prestamo.cliente.dni || '',
            clienteTelefono: prestamo.cliente.telefono || '',
            clienteDireccion: prestamo.cliente.direccion || '',
            producto:
              prestamo.producto?.nombre ||
              nombreProductoVisible(prestamo, esArticulo),
            tipoProducto,
            tipoPrestamo: prestamo.tipoPrestamo,
            montoTotal,
            montoPrestado: monto,
            interesTotal,
            montoPendiente,
            montoPagado,
            cuotaInicial: Number(prestamo.cuotaInicial) || 0,
            precioVentaArticulo:
              prestamo.precioVentaArticulo == null
                ? null
                : Number(prestamo.precioVentaArticulo),
            valorCuota: cuotas.length > 0 ? Number(cuotas[0].monto) : 0,
            tasaInteres: Number(prestamo.tasaInteres) || 0,
            frecuenciaPago: prestamo.frecuenciaPago,
            moraAcumulada,
            cuotasPagadas,
            cuotasTotales,
            cuotasVencidas,
            estado,
            riesgo: prestamo.cliente.nivelRiesgo || NivelRiesgo.VERDE,
            ruta: rutaAsignada,
            rutaNombre,
            /**
             * Cuando se le pago por ultima vez, o `null` si nunca.
             *
             * `null` y no una fecha inventada ni una cadena vacia: «nunca ha
             * pagado» y «no se sabe» no son lo mismo, y la pantalla tiene que
             * poder distinguirlos.
             */
            ultimoPago: ultimoPagoPorPrestamo.get(prestamo.id) || null,
            vendedor: prestamo.creadoPor?.nombres || 'Sin asignar',
            vendedorRol: prestamo.creadoPor?.rol || '',
            creadoPorRol: prestamo.creadoPor?.rol || '',
            fechaInicio: prestamo.fechaInicio || new Date(),
            fechaFin: prestamo.fechaFin || new Date(),
            creadoEn: prestamo.creadoEn || new Date(),
            progreso:
              cuotasTotales > 0 ? (cuotasPagadas / cuotasTotales) * 100 : 0,
          };
        } catch (error) {
          this.logger.error(`Error transforming loan ${prestamo.id}:`, error);
          // Devolver un objeto seguro en caso de error
          return {
            id: prestamo.id || 'error',
            numeroPrestamo: prestamo.numeroPrestamo || 'ERROR',
            clienteId: '',
            cliente: 'Error al cargar',
            clienteDni: '',
            clienteTelefono: '',
            producto: 'Error',
            tipoProducto: 'efectivo',
            montoTotal: 0,
            montoPrestado: 0,
            interesTotal: 0,
            montoPendiente: 0,
            montoPagado: 0,
            moraAcumulada: 0,
            cuotasPagadas: 0,
            cuotasTotales: 0,
            cuotasVencidas: 0,
            estado: EstadoPrestamo.BORRADOR,
            riesgo: NivelRiesgo.VERDE,
            ruta: 'Error',
            rutaNombre: 'Error',
            fechaInicio: new Date(),
            fechaFin: new Date(),
            progreso: 0,
          };
        }
      });

      return {
        prestamos: prestamosTransformados,
        ...(delta && { deltaPrestamos: { hasta: delta.hasta } }),
        estadisticas: {
          total: totalPrestamos || 0,
          activos: activos || 0,
          atrasados: enMora || 0,
          morosos: (incumplidos || 0) + (perdida || 0),
          pagados: pagados || 0,
          cancelados: perdida || 0,
          montoTotal:
            Number(totales._sum?.monto || 0) +
            Number(totales._sum?.interesTotal || 0),
          montoPrestado: Number(totales._sum?.monto || 0),
          interesTotal: Number(totales._sum?.interesTotal || 0),
          montoPendiente: Math.trunc(Number(totales._sum?.saldoPendiente || 0)),
          moraTotal: Number(moraTotal._sum?.saldoPendiente || 0),
        },
        paginacion: {
          total: total || 0,
          pagina: page,
          limite: limit,
          totalPaginas: Math.ceil((total || 0) / limit),
        },
      };
    } catch (error) {
      /*
       * El listado de creditos FALLA si no puede leerse. No devuelve ceros.
       *
       * Antes: `prestamos: []` con `estadisticas` en cero -total, activos,
       * atrasados, morosos, montoPrestado, moraTotal, todo a 0-. Ante un fallo
       * de consulta la pantalla mostraba una cartera **vacia y sin mora**, que
       * es la peor cosa que puede decir de mentira un sistema de creditos.
       *
       * Es la regla del proyecto: «un cero en dinero no es un hueco». El error
       * sube al `ErroresClarosFilter` global, que lo traduce.
       */
      this.logger.error('Error in getAllLoans:', error);
      throw error;
    }
  }

  async getLoanById(
    id: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    try {
      const prestamo = await this.prisma.prestamo.findFirst({
        where: {
          id,
          eliminadoEn: null, // Solo si no está eliminado
          ...this.alcanceLecturaCreditos(actor),
        },
        include: {
          // Origen del registro: si vino de una carga masiva, la pantalla lo
          // dice de forma explicita en vez de presentarlo como un alta normal.
          loteImportacion: {
            select: {
              id: true,
              nombreArchivo: true,
              creadoEn: true,
              confirmadoEn: true,
            },
          },
          // Excedentes aplicados a cuotas: son dinero real con sus propios
          // componentes; sin ellos el desglose del abonado supuesto los
          // contaría dos veces, y las cuotas origen/destino necesitan
          // mostrar cuánto excedente dio el cliente y a dónde se aplicó.
          ajustesCuota: {
            select: {
              cuotaOrigenId: true,
              cuotaDestinoId: true,
              tratamiento: true,
              monto: true,
              montoCapital: true,
              montoInteres: true,
              montoInteresMora: true,
            },
          },
          archivos: {
            where: { estado: 'ACTIVO' },
          },
          cliente: {
            include: {
              archivos: true,
              asignacionesRuta: {
                where: { activa: true },
                include: {
                  ruta: true,
                },
              },
            },
          },
          producto: true,
          articuloHistorico: {
            select: { referencia: true, codigoOrigen: true, descripcion: true },
          },
          precioProducto: true,
          cuotas: {
            orderBy: { numeroCuota: 'asc' },
          },
          pagos: {
            where: { reversion: null },
            include: {
              detalles: true,
              archivos: {
                where: { estado: 'ACTIVO' },
              },
            },
            orderBy: { fechaPago: 'desc' },
          },
          extensiones: {
            orderBy: { creadoEn: 'desc' },
          },
          creadoPor: {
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

      if (!prestamo) {
        throw new NotFoundException('Préstamo no encontrado');
      }

      prestamo.cuotas = await this.agregarGestionRutaACuotas(
        prestamo.clienteId,
        prestamo.cuotas,
      );

      /*
       * Desglose de lo pagado por cuota para cartera histórica: los abonos
       * supuestos de la importación no tienen DetallePago, pero su reparto
       * interés → capital es derivable (misma regla de `avance-historico`).
       * Solo aplica a créditos cargados históricamente: en los demás toda
       * cuota pagada tiene su rastro real y el campo quedaría en cero.
       */
      const ajustesDestino = (prestamo.ajustesCuota || []).filter(
        (a) => a.cuotaDestinoId !== null,
      );
      if (prestamo.cargaHistoricaEn || ajustesDestino.length > 0) {
        const detalles = (prestamo.pagos || []).flatMap((p) =>
          (p.detalles || []).map((d) => ({
            cuotaId: d.cuotaId,
            monto: Number(d.monto),
            montoCapital: Number(d.montoCapital),
            montoInteres: Number(d.montoInteres),
            montoInteresMora: Number(d.montoInteresMora),
          })),
        );
        const desglose = desglosePagosPorCuota(
          prestamo.cuotas,
          detalles,
          ajustesDestino,
        );
        prestamo.cuotas = prestamo.cuotas.map((c) => ({
          ...c,
          ...(desglose.get(c.id) ?? {}),
        }));
      }
      const excedentesPorCuota = enriquecerExcedentesPorCuota(
        prestamo.cuotas,
        prestamo.ajustesCuota || [],
      );
      if (excedentesPorCuota.size > 0) {
        prestamo.cuotas = prestamo.cuotas.map((c) => ({
          ...c,
          ...(excedentesPorCuota.get(c.id) ?? {}),
        }));
      }

      /*
       * Excedente de pagos: el dinero que el cliente dio por encima de la
       * obligación queda anotado en la cuota donde se recibió (como en la
       * tarjeta física) y se reconoce como saldo a favor del cliente (2.4).
       * `excedentePago` es lo que cada cuota muestra de más; `saldoFavorCliente`
       * es lo que aún no se ha liquidado contra las cuotas del final.
       */
      const excedentePagoPorCuota = new Map<string, number>();
      let excedenteRecibidoVigente = 0;
      for (const p of prestamo.pagos || []) {
        for (const d of p.detalles || []) {
          const excedente = Number(d.montoExcedente || 0);
          if (excedente <= 0) continue;
          excedenteRecibidoVigente += excedente;
          excedentePagoPorCuota.set(
            d.cuotaId,
            (excedentePagoPorCuota.get(d.cuotaId) ?? 0) + excedente,
          );
        }
      }
      const excedenteYaLiquidado = Number(prestamo.excedenteLiquidado || 0);
      // El saldo a favor también nace de correcciones de cuota (ajustes
      // SALDO_FAVOR sobre la cuota origen): mismo pasivo 2.4, misma
      // liquidación contra las cuotas del final al cerrar el crédito.
      const favorPorCorreccion = (prestamo.ajustesCuota || [])
        .filter((a) => a.tratamiento === 'SALDO_FAVOR')
        .reduce((s, a) => s + Number(a.monto || 0), 0);
      const saldoFavorCliente = Math.max(
        0,
        excedenteRecibidoVigente + favorPorCorreccion - excedenteYaLiquidado,
      );
      if (excedentePagoPorCuota.size > 0) {
        prestamo.cuotas = prestamo.cuotas.map((c) => ({
          ...c,
          excedentePago: excedentePagoPorCuota.get(c.id) ?? 0,
        }));
      }

      /**
       * El detalle también responde con los nombres que usa el LISTADO.
       *
       * El mismo dinero se llamaba distinto según por dónde se pidiera, y eso
       * ya había obligado a las pantallas a escribir
       * `data.saldoPendiente || data.montoPendiente || 0`:
       *
       *     concepto           detalle          listado
       *     ──────────────────────────────────────────────────
       *     prestado           monto            montoPrestado
       *     total a pagar      (no venía)       montoTotal
       *     saldo pendiente    saldoPendiente   montoPendiente
       *     ya pagado          totalPagado      montoPagado
       *     cuotas             (la relación)    cuotasTotales / cuotasPagadas
       *
       * Leer el nombre del otro endpoint no da error: da `undefined`, y ese
       * `|| 0` final lo convierte en «$ 0», que se lee como «no debe nada».
       * Medido: de los dos nombres del saldo hay 106 y 32 usos en el frontend,
       * y ocho pantallas usan los dos a la vez para cubrirse.
       *
       * Se AÑADEN en vez de renombrar: agregar campos no rompe a ningún
       * consumidor, y renombrar `saldoPendiente` dejaría en blanco de golpe
       * cada sitio que hoy funciona, incluida la copia que se guarda para
       * trabajar sin conexión.
       *
       * Cada alias reproduce la cuenta del listado, no una parecida.
       * `montoPendiente` NO es `saldoPendiente` a secas: el listado lo trunca y
       * lo pone en cero cuando todas las cuotas están pagadas, para que un
       * residuo de redondeo no deje una deuda fantasma. Copiar el saldo crudo
       * habría creado dos cifras distintas con el mismo nombre, que es justo el
       * problema que esto viene a cerrar.
       */
      const cuotasDelPrestamo = Array.isArray(prestamo.cuotas)
        ? prestamo.cuotas
        : [];
      const cuotasTotales = cuotasDelPrestamo.length;
      const cuotasPagadas = cuotasDelPrestamo.filter(
        (c) => c.estado === EstadoCuota.PAGADA,
      ).length;

      const montoPrestado = Number(prestamo.monto) || 0;
      const interesTotalNum = Number(prestamo.interesTotal) || 0;
      const saldoPendienteNum = Number(prestamo.saldoPendiente) || 0;
      const totalPagadoNum = Number(prestamo.totalPagado) || 0;

      const situacion = calcularSituacionFinanciera([prestamo]);
      const cuotasVencidas = situacion.cuotasVencidasPendientes;

      return {
        ...prestamo,
        cuotasVencidas,
        saldoVencido: situacion.saldoVencido,
        estadoEfectivo: estadoEfectivoCredito(prestamo.estado, cuotasVencidas),
        plazoInteresMeses:
          prestamo.tipoAmortizacion === TipoAmortizacion.INTERES_SIMPLE
            ? mesesDeInteresSimple(this.plazoRegistradoParaEdicion(prestamo))
            : null,
        motivoBloqueoPlan: motivoBloqueoPlan(prestamo, cuotasDelPrestamo),
        montoPrestado,
        // Lo que el cliente acabara pagando, no lo que se pacto. Un abono
        // extraordinario prepaga capital de las cuotas futuras (empezando por
        // la siguiente) y condona el interes no corrido de esas cuotas, asi que
        // hay que restarlo o el expediente anuncia un total que ya nadie debe.
        // `interesTotal` se conserva intacto: son las condiciones originales, y
        // `interesCondonado` viaja en el `...prestamo` para quien las compare.
        // En un credito sin abonos la columna es 0 y la cifra no cambia.
        montoTotal:
          montoPrestado +
          interesTotalNum -
          Number(prestamo.interesCondonado || 0),
        montoPendiente:
          cuotasTotales > 0 && cuotasPagadas === cuotasTotales
            ? 0
            : Math.trunc(saldoPendienteNum),
        montoPagado: totalPagadoNum,
        cuotasTotales,
        cuotasPagadas,
        saldoFavorCliente,
      };
    } catch (error) {
      this.logger.error(`Error getting loan ${id}:`, error);
      throw error;
    }
  }

  async getLoanByIdIncludingArchived(id: string) {
    try {
      const prestamo = await this.prisma.prestamo.findUnique({
        where: {
          id,
        },
        include: {
          archivos: {
            where: { estado: 'ACTIVO' },
          },
          cliente: {
            include: {
              archivos: true,
              asignacionesRuta: {
                where: { activa: true },
                include: {
                  ruta: true,
                },
              },
            },
          },
          producto: true,
          articuloHistorico: {
            select: { referencia: true, codigoOrigen: true, descripcion: true },
          },
          precioProducto: true,
          cuotas: {
            orderBy: { numeroCuota: 'asc' },
          },
          pagos: {
            where: { reversion: null },
            include: {
              detalles: true,
              archivos: {
                where: { estado: 'ACTIVO' },
              },
            },
            orderBy: { fechaPago: 'desc' },
          },
          extensiones: {
            orderBy: { creadoEn: 'desc' },
          },
          creadoPor: {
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

      if (!prestamo) {
        throw new NotFoundException('Préstamo no encontrado');
      }

      return prestamo;
    } catch (error) {
      this.logger.error(`Error getting archived loan ${id}:`, error);
      throw error;
    }
  }

  async deleteLoan(id: string, userId: string, actorRol?: RolUsuario) {
    try {
      // Verificar si el préstamo existe
      const prestamo = await this.prisma.prestamo.findFirst({
        where: {
          id,
          eliminadoEn: null, // Solo si no está eliminado
        },
      });

      if (!prestamo) {
        throw new NotFoundException('Préstamo no encontrado');
      }

      await this.assertCoordinadorAlcanzaPrestamo(prestamo, userId, actorRol);

      // Las dos escrituras van juntas: archivar el credito y cerrar su
      // aprobacion pendiente son el mismo hecho. Si la segunda fallaba, el
      // credito quedaba archivado y su solicitud seguia PENDIENTE en
      // revisiones; `confirmarPrestamoProvisional` no comprueba `eliminadoEn`,
      // asi que aprobarla lo revivia como ACTIVO y desembolsaba. `archiveLoan`
      // —el otro camino de archivado— ya hace estas dos en transaccion.
      const prestamoEliminado = await this.prisma.$transaction(async (tx) => {
        // El préstamo se bloquea y se relee dentro de la transacción: un pago
        // o un archivado que confirmen en medio cambiarían el saldo y el
        // estado, y el castigo se haría dos veces o sobre plata ya cobrada.
        await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${id} FOR UPDATE`;
        const fresco = await tx.prestamo.findUniqueOrThrow({
          where: { id },
        });
        if (fresco.eliminadoEn || fresco.estado === EstadoPrestamo.PERDIDA) {
          throw new BadRequestException('El préstamo ya fue archivado');
        }

        const archivado = await tx.prestamo.update({
          where: { id },
          data: {
            estado: EstadoPrestamo.PERDIDA,
            eliminadoEn: new Date(),
            estadoSincronizacion: 'PENDIENTE',
          },
        });

        // Anular las aprobaciones pendientes de este préstamo, para que
        // desaparezca del módulo de revisiones.
        await tx.aprobacion.updateMany({
          where: {
            referenciaId: id,
            estado: EstadoAprobacion.PENDIENTE,
          },
          data: {
            estado: EstadoAprobacion.RECHAZADO,
            comentarios: 'Crédito archivado antes de aprobación',
            revisadoEn: new Date(),
          },
        });

        // PERDIDA es la misma baja que archiveLoan: reversa del artículo,
        // castigo de cartera y recálculo del riesgo, en la misma transacción.
        // Antes este camino solo cambiaba el estado y dejaba la contabilidad
        // y el riesgo del cliente como si el crédito siguiera vivo.
        await aplicarEfectosBajaPorPerdida(
          tx,
          fresco,
          userId,
          this.ledgerService,
        );

        return archivado;
      });

      // Auditoría
      await this.auditService.create({
        usuarioId: userId,
        accion: 'ELIMINAR_PRESTAMO',
        entidad: 'Prestamo',
        entidadId: prestamo.id,
        datosAnteriores: {
          eliminadoEn: null,
          estado: prestamo.estado,
          numeroPrestamo: prestamo.numeroPrestamo,
        },
        datosNuevos: {
          eliminadoEn: prestamoEliminado.eliminadoEn,
          estado: prestamoEliminado.estado,
        },
      });

      return prestamoEliminado;
    } catch (error) {
      this.logger.error(`Error deleting loan ${id}:`, error);
      throw error;
    }
  }

  private async restaurarImpactoContableArticuloArchivado(
    tx: TransaccionPrisma,
    // Tres campos, no la entidad: lo dijo una sonda `never`, que saco exactamente
    // `id`, `numeroPrestamo` y `tipoPrestamo` de este parametro.
    prestamo: { id: string; numeroPrestamo: string; tipoPrestamo: string },
    userId: string,
  ) {
    if (String(prestamo.tipoPrestamo || '').toUpperCase() !== 'ARTICULO')
      return;

    const asientoArchivo = await tx.journalEntry.findFirst({
      where: {
        referenceType: 'AJUSTE',
        referenceId: `ARCHIVO:${prestamo.id}`,
      },
      include: { lines: true },
    });

    if (!asientoArchivo?.id) return;

    const asientoRestauracion = await tx.journalEntry.findFirst({
      where: {
        referenceType: 'AJUSTE',
        referenceId: `RESTAURACION_ARCHIVO:${prestamo.id}`,
      },
      select: { id: true },
    });

    if (asientoRestauracion?.id) return;

    const cajaLine = (asientoArchivo.lines || []).find((line) => line.cajaId);
    const cuotaInicial = cajaLine
      ? Math.abs(
          Number(cajaLine.creditAmount || 0) -
            Number(cajaLine.debitAmount || 0),
        )
      : 0;

    if (cuotaInicial > 0 && cajaLine?.cajaId) {
      const yaExiste = await tx.transaccion.findFirst({
        where: {
          tipo: TipoTransaccion.INGRESO,
          tipoReferencia: 'RESTAURACION_CUOTA_INICIAL',
          referenciaId: prestamo.id,
        },
        select: { id: true },
      });

      if (!yaExiste?.id) {
        await tx.transaccion.create({
          data: {
            numeroTransaccion: this.generarNumeroTransaccion('RES'),
            cajaId: cajaLine.cajaId,
            tipo: TipoTransaccion.INGRESO,
            monto: cuotaInicial,
            descripcion: `Restauración cuota inicial crédito artículo #${prestamo.numeroPrestamo}`,
            creadoPorId: userId,
            tipoReferencia: 'RESTAURACION_CUOTA_INICIAL',
            referenciaId: prestamo.id,
          },
        });
      }
    }

    const lines = (asientoArchivo.lines || [])
      .map((line) => {
        const debitAmount = Number(line.debitAmount || 0);
        const creditAmount = Number(line.creditAmount || 0);
        const restoredLine: JournalLineDto = {
          accountCode: line.accountCode,
        };

        if (creditAmount > 0) restoredLine.debitAmount = creditAmount;
        if (debitAmount > 0) restoredLine.creditAmount = debitAmount;
        if (line.cajaId) {
          restoredLine.cajaId = line.cajaId;
          restoredLine.cajaDelta = -Number(line.cajaDelta || 0);
        }

        return restoredLine;
      })
      .filter(
        (line) =>
          Number(line.debitAmount || 0) > 0 ||
          Number(line.creditAmount || 0) > 0,
      );

    if (lines.length >= 2) {
      await this.ledgerService.registrarAsiento(
        {
          referenceType: 'AJUSTE',
          referenceId: `RESTAURACION_ARCHIVO:${prestamo.id}`,
          description: `Restauración venta de artículo por crédito #${prestamo.numeroPrestamo}`,
          createdBy: userId,
          lines,
        },
        tx,
      );
    }
  }

  private calcularPlanDeEdicion(prestamo: Prestamo, cambios: UpdateLoanData) {
    const monto = cambios.monto ?? Number(prestamo.monto);
    const esArticulo = prestamo.tipoPrestamo === 'ARTICULO';
    const tasa = esArticulo
      ? 0
      : (cambios.tasaInteres ?? Number(prestamo.tasaInteres));
    const cantidad = cambios.cantidadCuotas ?? prestamo.cantidadCuotas;
    const plazo =
      cambios.plazoMeses ?? this.plazoRegistradoParaEdicion(prestamo);
    if (
      monto <= 0 ||
      !Number.isInteger(cantidad) ||
      cantidad < 1 ||
      cantidad > 1000 ||
      plazo <= 0
    ) {
      throw new BadRequestException(
        'Ingresa un capital y un plazo positivos, con entre 1 y 1.000 cuotas.',
      );
    }

    const tipo = esArticulo
      ? TipoAmortizacion.INTERES_SIMPLE
      : ((cambios.tipoAmortizacion ??
          prestamo.tipoAmortizacion) as TipoAmortizacion);
    const plan = this.calculateInterestAndCuotas(
      tipo,
      monto,
      tasa,
      cantidad,
      plazo,
      (cambios.frecuenciaPago ?? prestamo.frecuenciaPago) as FrecuenciaPago,
      typeof cambios.fechaInicio === 'string'
        ? this.parseBogotaDayKey(cambios.fechaInicio)
        : (cambios.fechaInicio ?? prestamo.fechaInicio),
      typeof cambios.fechaPrimerCobro === 'string'
        ? this.parseBogotaDayKey(cambios.fechaPrimerCobro)
        : (cambios.fechaPrimerCobro ?? prestamo.fechaPrimerCobro ?? undefined),
      false,
    );
    return {
      monto,
      cantidad,
      plazoInteresMeses:
        tipo === TipoAmortizacion.INTERES_SIMPLE
          ? mesesDeInteresSimple(plazo)
          : null,
      interesTotal: plan.interesTotal,
      cuotas: plan.cuotas,
    };
  }

  async simularEdicion(id: string, cambios: UpdateLoanData) {
    const prestamo = await this.prisma.prestamo.findFirst({
      where: { id, eliminadoEn: null },
      include: { cuotas: { select: CAMPOS_HISTORIAL_CUOTA } },
    });
    if (!prestamo) throw new NotFoundException('Préstamo no encontrado');
    this.validarVersionEdicion(prestamo, cambios);
    const bloqueo = motivoBloqueoPlan(prestamo, prestamo.cuotas);
    if (bloqueo) throw new BadRequestException(bloqueo);

    const { monto, plazoInteresMeses, interesTotal, cuotas } =
      this.calcularPlanDeEdicion(prestamo, cambios);
    return {
      interesTotal,
      totalFinal: monto + interesTotal,
      cuotaProyectada: cuotas[0]?.monto ?? null,
      plazoInteresMeses,
      cuotas,
    };
  }

  editarPlanAdministrativo(
    id: string,
    cambios: EditarPlanAdministrativoDto,
    actor: UsuarioAutenticado,
    confirmacion?: ConfirmarPlanAdministrativoDto,
  ) {
    const editar = (
      propuesta: EditarPlanAdministrativoDto,
      confirmar?: ConfirmarPlanAdministrativoDto,
      tx?: TransaccionPrisma,
    ) => editarPlanAdministrativo(
      this.prisma,
      id,
      propuesta,
      actor,
      (prestamo, datos) => this.calcularPlanDeEdicion(prestamo, datos),
      { tx, confirmar, ledger: this.ledgerService, generarNumero: (prefijo) => this.generarNumeroTransaccion(prefijo) },
    );
    if (!cambios.fechasCuotas) return editar(cambios, confirmacion);
    return corregirLoteCuotas(this.prisma, id, cambios, actor, editar, confirmacion).then(resultado => {
      if (confirmacion) {
        this.notificacionesGateway.broadcastPrestamosActualizados({ accion: 'ACTUALIZAR', prestamoId: id });
        this.notificacionesGateway.broadcastDashboardsActualizados({});
      }
      return resultado;
    });
  }

  private validarVersionEdicion(
    prestamo: Pick<Prestamo, 'version'>,
    cambios: UpdateLoanData,
  ) {
    if (cambios.version != null && cambios.version !== prestamo.version) {
      throw new ConflictException(
        'El préstamo fue actualizado por otro usuario. Recarga la información antes de guardar.',
      );
    }
  }

  async updateLoan(
    id: string,
    updateData: UpdateLoanData,
    userId: string,
    rol?: RolUsuario,
  ) {
    try {
      const prestamo = await this.prisma.prestamo.findFirst({
        where: { id, eliminadoEn: null },
        include: { cuotas: { select: CAMPOS_HISTORIAL_CUOTA } },
      });

      if (!prestamo) {
        throw new NotFoundException('Préstamo no encontrado');
      }
      await this.assertCoordinadorAlcanzaPrestamo(
        prestamo,
        userId,
        rol,
      );
      if (prestamo.soloPruebaHistorica) {
        throw new BadRequestException(
          'Revise los créditos de prueba desde el expediente histórico.',
        );
      }
      this.validarVersionEdicion(prestamo, updateData);
      // La cuota inicial es dinero ya cobrado y asentado en la venta del
      // artículo: corregirla exige el flujo administrativo (simulación +
      // autorización + asiento de ajuste). Este endpoint la rechaza para
      // que ningún rol la cambie sin descuadrar el libro.
      if (
        updateData.cuotaInicial !== undefined &&
        Number(updateData.cuotaInicial) !== Number(prestamo.cuotaInicial ?? 0)
      ) {
        throw new BadRequestException(
          'La cuota inicial se corrige desde la edición administrativa del plan, que genera el ajuste contable correspondiente.',
        );
      }
      const bloqueoPlan = motivoBloqueoPlan(prestamo, prestamo.cuotas);
      if (
        bloqueoPlan &&
        rol !== RolUsuario.ADMIN &&
        rol !== RolUsuario.SUPER_ADMINISTRADOR
      ) {
        throw new ForbiddenException(
          'Solo Admin y Super Administrador pueden editar observaciones de un crédito con historial.',
        );
      }

      // El "antes" cubre todos los campos editables que vengan en la
      // petición (incluidos garantía, tasa de mora, inicial, tipo de
      // amortización, fechas y cantidad de cuotas), no solo el plan.
      const camposEditables = [
        'monto', 'tasaInteres', 'plazoMeses', 'frecuenciaPago',
        'cantidadCuotas', 'estado', 'notas', 'garantia', 'tasaInteresMora',
        'cuotaInicial', 'tipoAmortizacion', 'fechaInicio',
      ] as const;
      const peticionEdicion = updateData as Record<string, unknown>;
      const datosAnteriores = Object.fromEntries(
        camposEditables
          .filter((k) => peticionEdicion[k] !== undefined)
          .map((k) => [k, (prestamo as unknown as Record<string, unknown>)[k]]),
      );

      const archivos = updateData?.archivos;

      // Payload de actualización: solo se permiten los campos seguros del schema
      const { data, cambiaPlan } = this.construirDataEdicion(
        prestamo,
        updateData,
      );

      if (
        (cambiaPlan ||
          data.cuotaInicial !== undefined ||
          data.tasaInteresMora !== undefined ||
          data.garantia !== undefined ||
          archivos !== undefined) &&
        bloqueoPlan
      ) {
        throw new BadRequestException(bloqueoPlan);
      }

      let rehacerCalendario = false;
      let cuotasARehacer: Prisma.CuotaCreateManyInput[] = [];
      let montoPlanNuevo: number | null = null;

      if (cambiaPlan) {
        rehacerCalendario = true;
        const plan = this.calcularPlanDeEdicion(prestamo, updateData);
        cuotasARehacer = plan.cuotas.map((cuota) => ({
          ...cuota,
          prestamoId: id,
        }));
        montoPlanNuevo = plan.monto;
        data.fechaFin = plan.cuotas.at(-1)?.fechaVencimiento;
        data.cantidadCuotas = plan.cantidad;
        data.interesTotal = plan.interesTotal;
        data.saldoPendiente =
          plan.monto + plan.interesTotal - Number(prestamo.totalPagado || 0);
      }

      /*
       * Borrar el calendario viejo, escribir el nuevo y actualizar el prestamo
       * es UNA sola operacion: o pasan las tres o no pasa ninguna.
       */
      const prestamoActualizado = await this.prisma.$transaction(
        async (tx) => {
          if (rehacerCalendario) {
            const borradas = await tx.cuota.deleteMany({
              where: {
                prestamoId: id,
                estado: { notIn: [EstadoCuota.PAGADA, EstadoCuota.PARCIAL] },
                montoPagado: 0,
                montoInteresMora: 0,
                extensionId: null,
                fechaVencimientoProrroga: null,
              },
            });
            if (borradas.count !== prestamo.cuotas.length) {
              throw new ConflictException(
                'El plan cambió. Recarga el crédito antes de guardar.',
              );
            }
            if (cuotasARehacer.length > 0) {
              await tx.cuota.createMany({ data: cuotasARehacer });
            }

            // El calendario nuevo puede cambiar el estado del crédito
            // (p. ej. una cuota ya vencida en el plan viejo). Se recalcula
            // con la misma regla que la reapertura de créditos cerrados.
            const estadoPlan = estadoDePlanEditado(
              prestamo.estado,
              cuotasARehacer.map((c) => ({
                id: '',
                numeroCuota: Number(c.numeroCuota ?? 0),
                fechaVencimiento: c.fechaVencimiento as Date,
                fechaVencimientoProrroga: null,
                extensionId: null,
                monto: Number(c.monto ?? 0),
                montoCapital: Number(c.montoCapital ?? 0),
                montoInteres: Number(c.montoInteres ?? 0),
                montoPagado: Number(c.montoPagado ?? 0),
                montoInteresMora: 0,
                estado: (c.estado as EstadoCuota) ?? EstadoCuota.PENDIENTE,
                fechaPago: null,
                detalles: 0,
              })),
              getBogotaDayKey(),
            );
            if (estadoPlan !== prestamo.estado) data.estado = estadoPlan;
          }

          const prestamoActualizado = await tx.prestamo.update({
            where: { id, version: prestamo.version, eliminadoEn: null },
            data,
            include: {
              cliente: true,
              producto: true,
              cuotas: true,
            },
          });

          if (rehacerCalendario) {
            // La edición del plan cambia la obligación de capital: se
            // contabiliza como ajuste de cartera (1.3.1 contra 2.3) en un
            // crédito de dinero, o de venta de artículo en uno de artículo —
            // el mismo criterio que la edición administrativa. El interés no
            // se reconoce hasta cobrarse, así que solo entra el capital. Y
            // solo si la operación ya está contabilizada o desembolsada.
            const capitalNuevo = montoPlanNuevo ?? Number(prestamo.monto);
            const deltaCapital = capitalNuevo - Number(prestamo.monto);
            const inicialAnterior = Number(prestamo.cuotaInicial ?? 0);
            const inicialNueva = Number(
              data.cuotaInicial ?? prestamo.cuotaInicial ?? 0,
            );
            if (
              (deltaCapital !== 0 || inicialNueva !== inicialAnterior) &&
              (await this.creditoYaContabilizado(tx, prestamo))
            ) {
              if (prestamo.tipoPrestamo === 'ARTICULO') {
                await this.ledgerService.registrarAjusteVentaArticulo(
                  {
                    prestamoId: id,
                    precioAnterior:
                      Number(prestamo.monto) + inicialAnterior,
                    precioNuevo: capitalNuevo + inicialNueva,
                    inicialAnterior,
                    inicialNueva,
                    createdBy: userId,
                  },
                  tx,
                );
              } else if (deltaCapital !== 0) {
                await this.ledgerService.registrarAjusteCartera(
                  {
                    prestamoId: id,
                    montoDiferencia: deltaCapital,
                    createdBy: userId,
                  },
                  tx,
                );
              }
            }
            // El calendario nuevo cambia el conjunto de cuotas vencidas:
            // el riesgo del cliente se recalcula en la misma transacción.
            await recalcularResumenMoraCliente(tx, prestamo.clienteId);
          }

          return prestamoActualizado;
        },
        // Un credito de 45 cuotas no cabe en los 5 s que Prisma da por defecto
        // cuando la base esta cargada.
        { maxWait: 15_000, timeout: 60_000 },
      );

      // Actualizar archivos del préstamo si vienen en el payload
      if (archivos !== undefined) {
        await this.reemplazarArchivosPrestamo(
          id,
          archivos,
          userId,
          prestamoActualizado.creadoPorId,
        );
      }

      // Auditoría
      await this.auditService.create({
        usuarioId: userId,
        accion: 'ACTUALIZAR_PRESTAMO',
        entidad: 'Prestamo',
        entidadId: prestamo.id,
        datosAnteriores,
        datosNuevos: data,
      });

      this.logger.log(`Loan ${id} updated by user ${userId}`);
      return prestamoActualizado;
    } catch (error) {
      if (codigoDeError(error) === 'P2025') {
        throw new ConflictException(
          'El crédito cambió. Recarga la información antes de guardar.',
        );
      }
      this.logger.error(`Error updating loan ${id}:`, error);
      throw error;
    }
  }

  /**
   * ¿La operación ya movió dinero o quedó asentada? Misma regla que
   * `desembolsadoVivo` + asiento/movimiento de la edición administrativa:
   * un crédito en borrador o pendiente de aprobación todavía no tiene nada
   * que ajustar en el libro.
   */
  private async creditoYaContabilizado(
    tx: TransaccionPrisma,
    prestamo: Pick<
      Prestamo,
      'id' | 'estado' | 'cargaHistoricaEn'
    >,
  ): Promise<boolean> {
    const desembolsado =
      !prestamo.cargaHistoricaEn &&
      (prestamo.estado === EstadoPrestamo.ACTIVO ||
        prestamo.estado === EstadoPrestamo.EN_MORA);
    if (desembolsado) return true;
    const [asiento, movimiento] = await Promise.all([
      tx.journalEntry.findFirst({
        where: { referenceId: prestamo.id },
        select: { id: true },
      }),
      tx.transaccion.findFirst({
        where: { referenciaId: prestamo.id },
        select: { id: true },
      }),
    ]);
    return Boolean(asiento || movimiento);
  }

  /**
   * Payload de `prestamo.update` para la edición administrativa: solo los
   * campos seguros del schema, y `cambiaPlan` cuando la petición toca el
   * calendario (monto, tasa, plazo, frecuencia, amortización, cuotas o
   * fecha de inicio).
   */
  private construirDataEdicion(
    prestamo: Prestamo,
    updateData: UpdateLoanData,
  ): { data: Record<string, unknown>; cambiaPlan: boolean } {
    const data: Record<string, unknown> = {
      estadoSincronizacion: 'PENDIENTE',
      version: { increment: 1 },
    };

    if (updateData.monto !== undefined) data.monto = updateData.monto;
    if (updateData.tasaInteres !== undefined)
      data.tasaInteres = updateData.tasaInteres;
    if (updateData.plazoMeses !== undefined)
      data.plazoMeses = Math.max(1, Math.round(updateData.plazoMeses));
    if (updateData.cantidadCuotas !== undefined)
      data.cantidadCuotas = updateData.cantidadCuotas;
    if (updateData.frecuenciaPago !== undefined)
      data.frecuenciaPago = updateData.frecuenciaPago;
    if (
      updateData.estado !== undefined &&
      updateData.estado !== prestamo.estado
    ) {
      throw new BadRequestException(
        'El estado del crédito se actualiza desde Revisiones, los pagos y el vencimiento de las cuotas.',
      );
    }
    if (updateData.notas !== undefined) data.notas = updateData.notas;
    if (updateData.garantia !== undefined)
      data.garantia = updateData.garantia;
    if (updateData.tasaInteresMora !== undefined)
      data.tasaInteresMora = updateData.tasaInteresMora;
    if (updateData.cuotaInicial !== undefined) {
      data.cuotaInicial = updateData.cuotaInicial;
    }
    if (updateData.tipoAmortizacion !== undefined)
      data.tipoAmortizacion = updateData.tipoAmortizacion;
    if (updateData.fechaInicio !== undefined)
      data.fechaInicio =
        typeof updateData.fechaInicio === 'string'
          ? this.parseBogotaDayKey(updateData.fechaInicio)
          : updateData.fechaInicio;

    const cambiaPlan =
      data.cantidadCuotas !== undefined ||
      data.monto !== undefined ||
      data.tasaInteres !== undefined ||
      data.frecuenciaPago !== undefined ||
      data.tipoAmortizacion !== undefined ||
      data.plazoMeses !== undefined ||
      data.fechaInicio !== undefined;

    return { data, cambiaPlan };
  }

  /**
   * Reemplazo de los archivos del préstamo: los activos se marcan ELIMINADOS
   * y se crean los nuevos con la URL resuelta (directa o derivada del
   * Cloudinary heredado cuando solo viene la ruta de almacenamiento).
   */
  private async reemplazarArchivosPrestamo(
    prestamoId: string,
    archivos: unknown,
    userId: string,
    creadoPorIdFallback: string | null,
  ) {
    this.logger.log(
      `[DEBUG] Actualizando archivos para préstamo ${prestamoId}. Archivos recibidos: ${Array.isArray(archivos) ? archivos.length : 'N/A'}`,
    );

    const activos = await this.prisma.multimedia.findMany({
      where: {
        prestamoId,
        estado: 'ACTIVO',
      },
      select: { id: true },
    });

    if (activos.length > 0) {
      await this.prisma.multimedia.updateMany({
        where: { id: { in: activos.map((a) => a.id) } },
        data: {
          estado: 'ELIMINADO' as const,
          eliminadoEn: new Date(),
        },
      });
    }

    if (!Array.isArray(archivos) || archivos.length === 0) return;

    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;

    const nuevosArchivos = archivos.map((archivo) => {
      const url = archivo.url || archivo.path || archivo.ruta;
      const urlFinal =
        typeof url === 'string' && url.startsWith('http') ? url : undefined;

      const rutaValue = String(
        archivo.ruta || archivo.path || archivo.nombreAlmacenamiento || '',
      ).trim();
      const tipoArchivoValue = String(archivo.tipoArchivo || '').toLowerCase();
      const isVideo = tipoArchivoValue.startsWith('video/');

      const carpeta = isVideo ? 'video' : 'image';
      const urlDerivada =
        !urlFinal && cloudName && rutaValue
          ? `https://res.cloudinary.com/${cloudName}/${carpeta}/upload/${rutaValue}`
          : undefined;

      return {
        prestamoId,
        tipoContenido: archivo.tipoContenido,
        tipoArchivo: archivo.tipoArchivo,
        formato:
          archivo.formato || archivo.tipoArchivo?.split('/')[1] || 'jpg',
        nombreOriginal: archivo.nombreOriginal,
        nombreAlmacenamiento:
          archivo.nombreAlmacenamiento || archivo.nombreOriginal,
        ruta: archivo.ruta || archivo.path,
        url: urlFinal || urlDerivada,
        tamanoBytes: archivo.tamanoBytes || 0,
        subidoPorId: archivo.subidoPorId || userId || creadoPorIdFallback,
        estado: 'ACTIVO' as const,
      };
    });

    await this.prisma.multimedia.createMany({
      data: nuevosArchivos,
    });
  }

  async restoreLoan(
    id: string,
    actor?: { id?: string; rol?: RolUsuario | string } | null,
    motivo?: string,
  ) {
    const userId = actor?.id || '';
    try {
      const motivoLimpio = typeof motivo === 'string' ? motivo.trim() : '';
      if (motivoLimpio.length < 10) {
        throw new BadRequestException(
          'La reapertura de un crédito dado de baja requiere un motivo de al menos 10 caracteres.',
        );
      }

      const prestamo = await this.prisma.prestamo.findUnique({
        where: { id },
        include: {
          cuotas: {
            select: {
              id: true,
              numeroCuota: true,
              estado: true,
              monto: true,
              montoCapital: true,
              montoInteres: true,
              montoPagado: true,
              montoInteresMora: true,
              fechaVencimiento: true,
              fechaVencimientoProrroga: true,
              extensionId: true,
              fechaPago: true,
              _count: { select: { detallesPago: true } },
            },
          },
        },
      });

      if (!prestamo) {
        throw new NotFoundException('Préstamo no encontrado');
      }

      // Resucitar un crédito dado de baja devuelve la deuda a la cartera:
      // el coordinador solo lo hace sobre rutas que coordina, la misma
      // frontera que update/delete/approve/reject/archive.
      await this.assertCoordinadorAlcanzaPrestamo(
        prestamo,
        actor?.id,
        actor?.rol,
      );

      if (!prestamo.eliminadoEn) {
        // `Error` pelado, no: Nest no sabe qué código darle y lo sirve como 500
        // «Ocurrió un error inesperado», con el motivo correcto perdido en el
        // log. Al lado, dos líneas arriba, el préstamo que no existe ya usaba
        // `NotFoundException`; este se quedó sin convertir.
        throw new BadRequestException('El préstamo no está eliminado');
      }

      // La reapertura devuelve el crédito a la operación: si tiene cuotas
      // vencidas pendientes vuelve a EN_MORA, no siempre a ACTIVO.
      const estadoRestaurado = estadoDePlanEditado(
        EstadoPrestamo.ACTIVO,
        prestamo.cuotas.map((c) => ({
          ...c,
          monto: Number(c.monto),
          montoCapital: Number(c.montoCapital),
          montoInteres: Number(c.montoInteres),
          montoPagado: Number(c.montoPagado),
          montoInteresMora: Number(c.montoInteresMora),
          detalles: c._count.detallesPago,
        })),
        getBogotaDayKey(),
      );

      const prestamoRestaurado = await this.prisma.$transaction(async (tx) => {
        // El préstamo se bloquea y se relee dentro de la transacción: otro
        // archivado o una baja concurrente no pueden colarse en medio.
        await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${id} FOR UPDATE`;
        const fresco = await tx.prestamo.findUniqueOrThrow({
          where: { id },
        });
        if (!fresco.eliminadoEn) {
          throw new BadRequestException('El préstamo no está eliminado');
        }

        const restaurado = await tx.prestamo.update({
          where: { id },
          data: {
            estado: estadoRestaurado,
            eliminadoEn: null,
            estadoSincronizacion: 'PENDIENTE',
          },
        });

        await this.restaurarImpactoContableArticuloArchivado(
          tx,
          prestamo,
          userId,
        );

        // Si la baja se hizo por el flujo de aprobación, quedó un castigo de
        // cartera (Dr 4.3 / Cr 1.3.1). Al reabrir hay que revertirlo o la
        // cartera queda castigada con el crédito vivo otra vez.
        const castigo = await tx.journalEntry.findFirst({
          where: { referenceType: 'CASTIGO_CARTERA', referenceId: id },
          include: { lines: true },
        });
        if (castigo?.id) {
          const reversionPrev = await tx.journalEntry.findFirst({
            where: {
              referenceType: 'AJUSTE',
              referenceId: `REVERSION_CASTIGO:${id}`,
            },
            select: { id: true },
          });
          if (!reversionPrev?.id) {
            const montoCastigado = (castigo.lines || [])
              .filter((l) => String(l.accountCode) === '1.3.1')
              .reduce(
                (s, l) =>
                  s + Number(l.creditAmount || 0) - Number(l.debitAmount || 0),
                0,
              );
            if (montoCastigado > 0) {
              await this.ledgerService.registrarAsiento(
                {
                  referenceType: 'AJUSTE',
                  referenceId: `REVERSION_CASTIGO:${id}`,
                  description: `Reversión de castigo por reapertura — préstamo #${prestamo.numeroPrestamo}`,
                  createdBy: userId,
                  lines: [
                    { accountCode: '1.3.1', debitAmount: montoCastigado },
                    { accountCode: '4.3', creditAmount: montoCastigado },
                  ],
                },
                tx,
              );
            }
          }
        }

        // La reapertura devuelve el crédito al cálculo de mora: el resumen
        // del cliente se recalcula en la misma transacción.
        await recalcularResumenMoraCliente(tx, prestamo.clienteId);

        // El motivo de la reapertura queda en el seguimiento del cliente,
        // no solo en auditoría.
        await anexarSeguimientoPrestamo(tx, id, {
          autorId: userId,
          accion: 'Crédito reabierto tras baja por pérdida',
          detalle: motivoLimpio,
        });

        return restaurado;
      });

      // Auditoría
      await this.auditService.create({
        usuarioId: userId,
        accion: 'RESTAURAR_PRESTAMO',
        entidad: 'Prestamo',
        entidadId: prestamo.id,
        datosAnteriores: {
          eliminadoEn: prestamo.eliminadoEn,
          estado: prestamo.estado,
        },
        datosNuevos: {
          eliminadoEn: null,
          estado: estadoRestaurado,
          motivo: motivoLimpio,
        },
      });

      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'RESTAURAR',
        prestamoId: prestamo.id,
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({});

      return prestamoRestaurado;
    } catch (error) {
      this.logger.error(`Error restoring loan ${id}:`, error);
      throw error;
    }
  }

  /**
   * Reapertura autorizada de un crédito cerrado (PAGADO o INCUMPLIDO) para
   * poder corregirlo con la edición administrativa del plan.
   *
   * No mueve dinero ni recalcula cuotas: solo devuelve el crédito a la
   * operación (ACTIVO o EN_MORA según sus cuotas) conservando íntegro el
   * historial de pagos, prórrogas y asientos. La corrección financiera se
   * hace después con `editarPlanAdministrativo`, que sigue exigiendo
   * simulación, huella, motivo y autorización de ajustes. Los créditos
   * PERDIDA usan `restoreLoan`, que además revierte el castigo de cartera.
   */
  async reabrirCreditoCerrado(
    id: string,
    userId: string,
    motivo?: string,
    rol?: RolUsuario,
  ) {
    if (rol !== RolUsuario.ADMIN && rol !== RolUsuario.SUPER_ADMINISTRADOR) {
      throw new ForbiddenException(
        'Solo la administración puede reabrir un crédito cerrado.',
      );
    }
    try {
      const motivoLimpio = typeof motivo === 'string' ? motivo.trim() : '';
      if (motivoLimpio.length < 10) {
        throw new BadRequestException(
          'La reapertura de un crédito cerrado requiere un motivo de al menos 10 caracteres.',
        );
      }

      const resultado = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${id} FOR UPDATE`;
        const prestamo = await tx.prestamo.findFirst({
          where: { id, eliminadoEn: null },
          include: {
            cuotas: {
              select: {
                id: true,
                numeroCuota: true,
                estado: true,
                monto: true,
                montoCapital: true,
                montoInteres: true,
                montoPagado: true,
                montoInteresMora: true,
                fechaVencimiento: true,
                fechaVencimientoProrroga: true,
                extensionId: true,
                fechaPago: true,
                _count: { select: { detallesPago: true } },
              },
            },
          },
        });
        if (!prestamo) throw new NotFoundException('Préstamo no encontrado');
        if (
          prestamo.estado !== EstadoPrestamo.PAGADO &&
          prestamo.estado !== EstadoPrestamo.INCUMPLIDO
        ) {
          throw new BadRequestException(
            prestamo.estado === EstadoPrestamo.PERDIDA || prestamo.eliminadoEn
              ? 'Este crédito fue dado de baja por pérdida. Use la restauración de créditos archivados.'
              : 'Solo se pueden reabrir créditos cerrados (pagados o incumplidos).',
          );
        }

        if (Number(prestamo.saldoPendiente) <= 0 ||
            !prestamo.cuotas.some(c => Number(c.monto) > Number(c.montoPagado))) {
          throw new BadRequestException('El crédito no tiene deuda pendiente. Corrija la cuota desde el editor para reabrirlo solo si queda saldo.');
        }
        const estadoRestaurado = estadoDePlanEditado(
          EstadoPrestamo.ACTIVO,
          prestamo.cuotas.map((c) => ({
            ...c,
            monto: Number(c.monto),
            montoCapital: Number(c.montoCapital),
            montoInteres: Number(c.montoInteres),
            montoPagado: Number(c.montoPagado),
            montoInteresMora: Number(c.montoInteresMora),
            detalles: c._count.detallesPago,
          })),
          getBogotaDayKey(),
        );

        const actualizado = await tx.prestamo.update({
          where: { id, version: prestamo.version },
          data: {
            estado: estadoRestaurado,
            estadoSincronizacion: 'PENDIENTE',
            version: { increment: 1 },
          },
        });

        // El crédito reabierto vuelve a contar para el riesgo del cliente:
        // sin este recálculo el nivel quedaba viejo hasta la corrida de las
        // 6 a. m., igual que pasaba con archive/restore/corrección de cuota.
        await recalcularResumenMoraCliente(tx, prestamo.clienteId);

        await anexarSeguimientoPrestamo(tx, id, {
          autorId: userId,
          accion: 'Crédito cerrado reabierto para corrección',
          detalle: motivoLimpio,
        });

        await tx.registroAuditoria.create({
          data: {
            usuarioId: userId,
            rolUsuario: rol ?? null,
            accion: 'REABRIR_CREDITO_CERRADO',
            entidad: 'Prestamo',
            entidadId: id,
            valoresAnteriores: { estado: prestamo.estado },
            valoresNuevos: {
              estado: estadoRestaurado,
              motivo: motivoLimpio,
            },
          },
        });

        return { prestamo: actualizado, estadoAnterior: prestamo.estado, estadoRestaurado };
      });

      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'ACTUALIZAR',
        prestamoId: id,
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({});

      return resultado;
    } catch (error) {
      this.logger.error(`Error reopening closed loan ${id}:`, error);
      throw error;
    }
  }

  /**
   * Corrección administrativa de la fecha de vencimiento de una cuota.
   *
   * Aplica a cualquier cuota, con o sin historial: la corrección solo mueve
   * `fechaVencimiento` y conserva la identidad de la cuota y todas sus
   * relaciones (detalles de pago, prórroga, cargo de mora). Nunca borra
   * pagos ni reconstruye el calendario. Las cuotas pagadas, parciales o
   * prorrogadas conservan su estado; el vencimiento efectivo de una cuota
   * prorrogada sigue siendo el de su prórroga. Los créditos cerrados
   * (pagados o incumplidos) admiten la corrección como ajuste documental;
   * las pérdidas requieren primero su restauración.
   */
  async corregirFechaCuota(
    id: string,
    cuotaId: string,
    userId: string,
    datos: {
      nuevaFechaVencimiento?: string;
      nuevaFechaPago?: string;
      motivo: string;
    },
  ) {
    try {
      const motivoLimpio = typeof datos?.motivo === 'string' ? datos.motivo.trim() : '';
      if (motivoLimpio.length < 10) {
        throw new BadRequestException(
          'La corrección de una cuota requiere un motivo de al menos 10 caracteres.',
        );
      }
      const tieneVencimiento =
        datos.nuevaFechaVencimiento != null &&
        String(datos.nuevaFechaVencimiento).trim() !== '';
      const tieneFechaPago =
        datos.nuevaFechaPago != null &&
        String(datos.nuevaFechaPago).trim() !== '';
      if (!tieneVencimiento && !tieneFechaPago) {
        throw new BadRequestException(
          'Debe indicar al menos una fecha a corregir: vencimiento o fecha del abono.',
        );
      }
      // Una fecha "AAAA-MM-DD" es un día de Bogotá, no medianoche UTC: sin el
      // -05:00 el día se corre uno hacia atrás (mismo criterio que el resto
      // del módulo de fechas efectivas).
      const parsearFecha = (valor: string, etiqueta: string) => {
        const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(valor ?? '').trim())
          ? new Date(`${String(valor).trim()}T00:00:00-05:00`)
          : new Date(valor);
        if (Number.isNaN(fecha.getTime())) {
          throw new BadRequestException(`${etiqueta} no es válida.`);
        }
        return fecha;
      };
      const nuevaFecha = tieneVencimiento
        ? parsearFecha(datos.nuevaFechaVencimiento!, 'La nueva fecha de vencimiento')
        : null;
      const nuevaFechaAbono = tieneFechaPago
        ? parsearFecha(datos.nuevaFechaPago!, 'La nueva fecha del abono')
        : null;
      if (nuevaFechaAbono && getBogotaDayKey(nuevaFechaAbono) > getBogotaDayKey()) {
        throw new BadRequestException('La fecha del abono no puede ser futura.');
      }

      const resultado = await this.prisma.$transaction(async (tx) => {
        const r = await this.aplicarCorreccionFechaCuota(
          tx,
          id,
          cuotaId,
          nuevaFecha,
          nuevaFechaAbono,
        );
        await anexarSeguimientoPrestamo(tx, id, {
          autorId: userId,
          accion: 'Fecha de cuota corregida',
          detalle: motivoLimpio,
        });
        return r;
      });

      await this.auditService.create({
        usuarioId: userId,
        accion: 'CORREGIR_FECHA_CUOTA',
        entidad: 'Cuota',
        entidadId: cuotaId,
        datosAnteriores: {
          prestamoId: id,
          ...resultado.cuotaAnterior,
          estadoPrestamo: resultado.estadoAnterior,
          fechaFin: resultado.fechaFinAnterior,
        },
        datosNuevos: {
          prestamoId: id,
          ...(nuevaFecha
            ? {
                fechaVencimiento: resultado.cuota.fechaVencimiento,
                fechaVencimientoProrroga: resultado.cuota.fechaVencimientoProrroga,
                estadoCuota: resultado.cuota.estado,
                estadoPrestamo: resultado.estadoPrestamo,
                fechaFin: resultado.fechaFinNueva,
              }
            : {}),
          ...(nuevaFechaAbono
            ? { fechaPago: resultado.cuota.fechaPago }
            : {}),
          motivo: motivoLimpio,
        },
      });

      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'ACTUALIZAR',
        prestamoId: id,
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({});

      return resultado;
    } catch (error) {
      this.logger.error(`Error correcting cuota ${cuotaId} of loan ${id}:`, error);
      throw error;
    }
  }

  private async aplicarCorreccionFechaCuota(
    tx: TransaccionPrisma,
    prestamoId: string,
    cuotaId: string,
    nuevaFecha: Date | null,
    nuevaFechaAbono: Date | null,
  ) {
    await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${prestamoId} FOR UPDATE`;
    const prestamo = await tx.prestamo.findFirst({
      where: { id: prestamoId, eliminadoEn: null },
      include: {
        cuotas: {
          orderBy: { numeroCuota: 'asc' },
          include: {
            _count: { select: { detallesPago: true } },
            extension: { select: { id: true, nuevaFechaVencimiento: true } },
          },
        },
      },
    });
    if (!prestamo) throw new NotFoundException('Préstamo no encontrado');
    const cuota = prestamo.cuotas.find((c) => c.id === cuotaId);
    if (!cuota) throw new NotFoundException('Cuota no encontrada en este crédito');

    const estadoCuota = nuevaFecha
      ? this.estadoCuotaTrasCorreccionVencimiento(cuota, nuevaFecha)
      : cuota.estado;

    // La fecha del abono solo existe para cartera histórica importada:
    // una cuota con Pago real detrás se corrige en /payments/:id/fecha,
    // salvo en históricos donde el abono importado no tiene Pago.
    if (nuevaFechaAbono) {
      /*
       * `esHistorica` cubre el caso de cartera previa (cargaHistoricaEn).
       * El segundo caso: cuotas con DetallePago provenientes de correcciones
       * administrativas que no movieron caja (sin Transaccion de INGRESO/EGRESO
       * detrás). En esos casos el "pago" es una corrección contable, no un
       * cobro físico, y la fecha del abono se puede asignar aquí.
       */
      let esSoloAdministrativo = false;
      if (!Boolean(prestamo.cargaHistoricaEn) && cuota._count.detallesPago > 0) {
        /*
         * Buscar si algún pago que abonó esta cuota tiene una Transaccion de
         * caja detrás. La relación es inversa: Transaccion.referenciaId = Pago.id
         * con tipoReferencia = 'PAGO'. Si ningún pago tiene transaccion de caja
         * → son correcciones administrativas, no cobros físicos → la fecha se
         * puede asignar desde aquí.
         */
        const pagosDeEstaCuota = await tx.detallePago.findMany({
          where: { cuotaId },
          select: { pago: { select: { numeroPago: true } } },
        });
        const numeroPagos = pagosDeEstaCuota.map((d) => d.pago.numeroPago);
        const trxCount = numeroPagos.length > 0
          ? await tx.transaccion.count({
              where: {
                referenciaId: { in: numeroPagos },
                tipoReferencia: 'PAGO',
              },
            })
          : 0;
        esSoloAdministrativo = trxCount === 0;
      }
      this.validarCorreccionFechaAbono(
        cuota,
        nuevaFechaAbono,
        Boolean(prestamo.cargaHistoricaEn) || esSoloAdministrativo,
      );
    }

    /*
     * La fecha que se corrige es la EFECTIVA — la que ve el plan de pagos:
     * si la cuota tiene prórroga, el vencimiento visible es
     * `fechaVencimientoProrroga` y escribir `fechaVencimiento` no movería
     * nada en pantalla. Por eso la corrección cae sobre la prórroga (y su
     * ExtensionPago, que la respalda) cuando existe.
     */
    const corregirProrroga = Boolean(nuevaFecha && cuota.fechaVencimientoProrroga);
    const cuotaActualizada = await tx.cuota.update({
      where: { id: cuotaId },
      data: {
        ...(nuevaFecha
          ? corregirProrroga
            ? { fechaVencimientoProrroga: nuevaFecha, estado: estadoCuota }
            : { fechaVencimiento: nuevaFecha, estado: estadoCuota }
          : {}),
        ...(nuevaFechaAbono ? { fechaPago: nuevaFechaAbono } : {}),
      },
    });
    if (corregirProrroga && cuota.extension) {
      await tx.extensionPago.update({
        where: { id: cuota.extension.id },
        data: { nuevaFechaVencimiento: nuevaFecha! },
      });
    }

    const vencidas =
      prestamo.cuotas.filter(
        (c) => c.id !== cuotaId && c.estado === EstadoCuota.VENCIDA,
      ).length + (estadoCuota === EstadoCuota.VENCIDA ? 1 : 0);
    const estadoPrestamo = estadoEfectivoCredito(prestamo.estado, vencidas);

    /*
     * `fechaFin` es el vencimiento general del crédito y debe seguir a la
     * última cuota exigible. Una corrección individual puede mover esa
     * fecha (la captura del cierre mostraba fechaFin desactualizada tras
     * corregir la última cuota). Se recalcula como el máximo
     * `fechaVencimiento` de todas las cuotas — el número de cuota no
     * siempre coincide con el orden cronológico tras correcciones.
     */
    const vencimientoCorregido = nuevaFecha ?? (cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento);
    const fechaFinNueva = new Date(
      Math.max(
        vencimientoCorregido.getTime(),
        ...prestamo.cuotas.map((c) =>
          (c.id === cuotaId
            ? vencimientoCorregido
            : (c.fechaVencimientoProrroga ?? c.fechaVencimiento)
          ).getTime(),
        ),
      ),
    );

    if (estadoPrestamo !== prestamo.estado || fechaFinNueva.getTime() !== prestamo.fechaFin?.getTime()) {
      await tx.prestamo.update({
        where: { id: prestamoId },
        data: {
          estado: estadoPrestamo,
          fechaFin: fechaFinNueva,
          estadoSincronizacion: 'PENDIENTE',
        },
      });
    }

    // La corrección mueve el vencimiento: el resumen de mora del cliente
    // (nivelRiesgo/diasEnMora) se recalcula aquí mismo, dentro de la misma
    // transacción, en vez de esperar a la corrida diaria de las 6 a. m.
    await recalcularResumenMoraCliente(tx, prestamo.clienteId);

    return {
      cuota: cuotaActualizada,
      estadoPrestamo,
      fechaFinAnterior: prestamo.fechaFin,
      fechaFinNueva,
      cuotaAnterior: {
        numeroCuota: cuota.numeroCuota,
        fechaVencimiento: cuota.fechaVencimiento,
        fechaVencimientoProrroga: cuota.fechaVencimientoProrroga,
        fechaPago: cuota.fechaPago,
        estado: cuota.estado,
      },
      estadoAnterior: prestamo.estado,
    };
  }

  /*
   * Las cuotas con estado propio (pagada, parcial, prorrogada) lo conservan:
   * la corrección es del vencimiento pactado, no del estado del cobro. Para
   * las demás, el estado se recalcula con la fecha efectiva (la prórroga
   * manda sobre el vencimiento original).
   */
  private estadoCuotaTrasCorreccionVencimiento(
    cuota: {
      estado: EstadoCuota;
      fechaVencimiento: Date;
      fechaVencimientoProrroga: Date | null;
    },
    nuevaFecha: Date,
  ): EstadoCuota {
    /*
     * La fecha que ve el usuario es la efectiva (prórroga si la hay), así
     * que la comparación «igual a la actual» y el estado resultante se
     * calculan contra ella: tras la corrección la efectiva siempre queda
     * en `nuevaFecha`.
     */
    const efectivaActual = cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento;
    if (getBogotaDayKey(efectivaActual) === getBogotaDayKey(nuevaFecha)) {
      throw new BadRequestException('La fecha de vencimiento indicada es igual a la actual.');
    }
    if (
      cuota.estado === EstadoCuota.PAGADA ||
      cuota.estado === EstadoCuota.PARCIAL ||
      cuota.estado === EstadoCuota.PRORROGADA
    ) {
      return cuota.estado;
    }
    return getBogotaDayKey(nuevaFecha) < getBogotaDayKey()
      ? EstadoCuota.VENCIDA
      : EstadoCuota.PENDIENTE;
  }

  private validarCorreccionFechaAbono(
    cuota: {
      fechaPago: Date | null;
      montoPagado: unknown;
      _count: { detallesPago: number };
    },
    nuevaFechaAbono: Date,
    esHistorica: boolean,
  ) {
    // La fecha del abono solo existe para cartera histórica importada:
    // ahí `montoPagado` vive en la cuota sin DetallePago detrás, y la
    // mayoría no conserva cuándo se recibió — por eso `fechaPago` suele
    // venir null y la corrección también sirve para ASIGNARLA por primera
    // vez, no solo para moverla.
    //
    // Excepción histórica: la importación no crea Pago/DetallePago, así que
    // el abono importado NO aparece en el historial de pagos y esta fecha es
    // el único lugar donde corregirlo. Solo en créditos normales un
    // DetallePago detrás manda la corrección a /payments/:id/fecha.
    if (!esHistorica && cuota._count.detallesPago > 0) {
      throw new BadRequestException(
        'Esta cuota tiene un pago real registrado: su fecha se corrige desde el historial de pagos.',
      );
    }
    // En cartera histórica la fecha del abono se puede asignar aunque la
    // cuota no tenga monto abonado: el abono importado no aparece en el
    // historial de pagos y esta es la única pantalla donde corregirlo.
    if (!esHistorica && Number(cuota.montoPagado) <= 0) {
      throw new BadRequestException('La cuota no tiene un abono registrado que fechar o corregir.');
    }
    if (cuota.fechaPago && getBogotaDayKey(cuota.fechaPago) === getBogotaDayKey(nuevaFechaAbono)) {
      throw new BadRequestException('La fecha del abono indicada es igual a la actual.');
    }
  }

  async approveLoan(
    id: string,
    aprobadoPorId: string,
    actorRol?: RolUsuario,
  ) {
    try {
      const prestamo = await this.prisma.prestamo.findUnique({
        where: { id },
      });

      if (!prestamo) {
        throw new NotFoundException('Préstamo no encontrado');
      }

      await this.assertCoordinadorAlcanzaPrestamo(
        prestamo,
        aprobadoPorId,
        actorRol,
      );

      if (prestamo.estado !== EstadoPrestamo.PENDIENTE_APROBACION) {
        // Este es el caso de todos los días: dos personas aprueban el mismo
        // crédito a la vez, o alguien vuelve atrás y le da otra vez al botón.
        // Siendo un `Error` pelado salía como 500 «Ocurrió un error
        // inesperado», así que la segunda persona no sabía que ya estaba
        // aprobado y volvía a intentarlo. Medido en la matriz de rutas:
        // después de que el superadministrador aprobara, ADMIN y COORDINADOR
        // recibían 500 en esta misma ruta.
        throw new BadRequestException(
          `El préstamo no está pendiente de aprobación (está en ${prestamo.estado}).`,
        );
      }

      /*
       * Reclamo atomico por `version`: el chequeo de arriba es solo lectura y
       * dos aprobaciones simultaneas del mismo PENDIENTE_APROBACION pasaban
       * las dos, activando el credito y corriendo el reagendado dos veces.
       * El primer updateMany incrementa la version; el segundo ya no encuentra
       * la fila con la version leida y cae aqui.
       */
      const reclamo = await this.prisma.prestamo.updateMany({
        where: {
          id,
          estado: EstadoPrestamo.PENDIENTE_APROBACION,
          version: prestamo.version,
        },
        data: { version: { increment: 1 } },
      });
      if (reclamo.count !== 1) {
        throw new BadRequestException(
          'El préstamo ya fue procesado por otra solicitud.',
        );
      }

      const { startDate: aprobacionInicio } = getBogotaStartEndOfDay(
        new Date(),
      );

      const prestamoConCuotas = await this.prisma.prestamo.findUnique({
        where: { id },
        include: { cuotas: { orderBy: { numeroCuota: 'asc' } } },
      });

      // Si la fechaInicio del préstamo está en el pasado (fue creado ayer o antes),
      // reagendamos todas las cuotas PENDIENTES desde la fecha de aprobación (hoy).
      // Así el cliente no aparece en mora por el tiempo que pasó en aprobación.
      const fechaInicioOriginal = prestamoConCuotas?.fechaInicio
        ? new Date(prestamoConCuotas.fechaInicio)
        : null;
      const inicioOriginalKey = fechaInicioOriginal
        ? getBogotaDayKey(fechaInicioOriginal)
        : null;
      const aprobacionKey = getBogotaDayKey(aprobacionInicio);

      if (
        inicioOriginalKey &&
        inicioOriginalKey < aprobacionKey &&
        prestamoConCuotas?.cuotas?.length
      ) {
        // Reagendar: calcular nuevo cronograma desde hoy
        const cuotasPendientes = prestamoConCuotas.cuotas.filter(
          (c) =>
            c.estado === EstadoCuota.PENDIENTE ||
            c.estado === EstadoCuota.VENCIDA,
        );

        if (cuotasPendientes.length > 0) {
          const nuevaFechaBase = new Date(aprobacionInicio);

          const frecuencia = prestamoConCuotas.frecuenciaPago;

          /*
           * Reagendar el calendario es UNA operacion, no cuarenta y cinco.
           *
           * Esto era un bucle de `cuota.update` sueltos seguido del update del
           * prestamo: si fallaba en la cuota 15 de 30, el credito quedaba con
           * medio calendario en las fechas nuevas y medio en las viejas, y el
           * prestamo sin su `fechaInicio` movida. Y como el estado seguia en
           * PENDIENTE_APROBACION, el siguiente intento volvia a mover las que
           * ya se habian movido.
           *
           * El bucle se queda —cada cuota lleva su propia fecha, asi que no hay
           * un `updateMany` que valga— pero ahora dentro de la transaccion.
           */
          const nuevaFechaFin = calcularFechaVencimiento(
            nuevaFechaBase,
            cuotasPendientes.length,
            frecuencia,
          );

          await this.prisma.$transaction(
            async (tx) => {
              for (let i = 0; i < cuotasPendientes.length; i++) {
                await tx.cuota.update({
                  where: { id: cuotasPendientes[i].id },
                  data: {
                    fechaVencimiento: calcularFechaVencimiento(
                      nuevaFechaBase,
                      i + 1,
                      frecuencia,
                    ),
                    estado: EstadoCuota.PENDIENTE,
                  },
                });
              }

              await tx.prestamo.update({
                where: { id },
                data: {
                  fechaInicio: nuevaFechaBase,
                  fechaFin: nuevaFechaFin,
                },
              });
            },
            { maxWait: 15_000, timeout: 60_000 },
          );
        }
      }

      const prestamoActualizado = await this.prisma.prestamo.update({
        where: { id },
        data: {
          estado: EstadoPrestamo.ACTIVO,
          estadoAprobacion: EstadoAprobacion.APROBADO,
          aprobadoPorId,
          estadoSincronizacion: 'PENDIENTE',
        },
        include: {
          cliente: true,
          producto: true,
          cuotas: true,
        },
      });

      // Descontar stock si es un préstamo de artículo (y maneja stock)
      if (
        prestamoActualizado.tipoPrestamo === 'ARTICULO' &&
        prestamoActualizado.productoId
      ) {
        if (
          prestamoActualizado.producto?.stock !== undefined &&
          prestamoActualizado.producto?.stock !== null
        ) {
          await this.descontarStockSiDisponible(
            prestamoActualizado.productoId,
            undefined,
            unidadesDeJson(prestamoActualizado.cantidadProducto),
          );
        }
      }

      // Actualizar la aprobación
      await this.prisma.aprobacion.updateMany({
        where: {
          referenciaId: id,
          tipoAprobacion: TipoAprobacion.NUEVO_PRESTAMO,
          estado: EstadoAprobacion.PENDIENTE,
        },
        data: {
          estado: EstadoAprobacion.APROBADO,
          aprobadoPorId,
          revisadoEn: new Date(),
        },
      });

      const esArticuloAprobado =
        String(prestamo.tipoPrestamo || '').toUpperCase() === 'ARTICULO';
      const tituloAprobado = esArticuloAprobado
        ? 'Crédito de Artículo Aprobado'
        : 'Préstamo Aprobado';
      const descripcionAprobado = esArticuloAprobado
        ? `El crédito de artículo ${prestamo.numeroPrestamo}`
        : `El préstamo ${prestamo.numeroPrestamo}`;

      // Notificar al Coordinador (INFO)
      await this.notificacionesService.notifyCoordinator({
        titulo: tituloAprobado,
        mensaje: `${descripcionAprobado} ha sido aprobado y activado.`,
        tipo: 'EXITO',
        entidad: 'PRESTAMO',
        entidadId: prestamo.id,
        metadata: { aprobadoPor: aprobadoPorId },
      });

      // Notificar a ADMIN y SUPER_ADMINISTRADOR
      const admins = await this.prisma.usuario.findMany({
        where: {
          rol: { in: [RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR] },
          estado: 'ACTIVO',
        },
      });

      const cliente = await this.prisma.cliente.findUnique({
        where: { id: prestamo.clienteId },
      });

      for (const admin of admins) {
        await this.notificacionesService.create({
          usuarioId: admin.id,
          titulo: tituloAprobado,
          mensaje: `${descripcionAprobado} para el cliente ${cliente?.nombres || ''} ${cliente?.apellidos || ''} ha sido aprobado y activado.`,
          tipo: 'EXITO',
          entidad: 'PRESTAMO',
          entidadId: prestamo.id,
          metadata: {
            prestamoId: prestamo.id,
            clienteId: prestamo.clienteId,
            monto: prestamo.monto,
            aprobadoPor: aprobadoPorId,
          },
        });
      }

      // Auditoría
      await this.auditService.create({
        usuarioId: aprobadoPorId,
        accion: 'APROBAR_PRESTAMO',
        entidad: 'Prestamo',
        entidadId: prestamo.id,
        datosAnteriores: {
          estado: prestamo.estado,
          estadoAprobacion: prestamo.estadoAprobacion,
        },
        datosNuevos: { estado: 'ACTIVO', estadoAprobacion: 'APROBADO' },
      });

      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'APROBAR',
        prestamoId: prestamoActualizado.id,
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({});

      return prestamoActualizado;
    } catch (error) {
      this.logger.error(`Error approving loan ${id}:`, error);
      throw error;
    }
  }

  async rejectLoan(
    id: string,
    rechazadoPorId: string,
    motivo?: string,
    actorRol?: RolUsuario,
  ) {
    try {
      const prestamo = await this.prisma.prestamo.findUnique({
        where: { id },
      });

      if (!prestamo) {
        throw new NotFoundException('Préstamo no encontrado');
      }

      await this.assertCoordinadorAlcanzaPrestamo(
        prestamo,
        rechazadoPorId,
        actorRol,
      );

      /*
       * Solo se rechaza lo que está esperando aprobación. Sin este chequeo el
       * endpoint marcaba `estadoAprobacion = RECHAZADO` sobre un préstamo ya
       * ACTIVO —y el proceso de mora filtra por `estadoAprobacion: APROBADO`,
       * así que ese crédito salía del cálculo de vencidos en silencio.
       */
      if (prestamo.estado !== EstadoPrestamo.PENDIENTE_APROBACION) {
        throw new BadRequestException(
          `El préstamo no está pendiente de aprobación (está en ${prestamo.estado}).`,
        );
      }

      // Rechazar el credito y cerrar su solicitud son el mismo hecho: si la
      // segunda escritura fallaba, el credito quedaba RECHAZADO con su
      // aprobacion todavia PENDIENTE en revisiones, y aprobarla lo ponia ACTIVO
      // —`confirmarPrestamoProvisional` no mira el `estadoAprobacion`—.
      const prestamoRechazado = await this.prisma.$transaction(async (tx) => {
        const rechazado = await tx.prestamo.update({
          where: {
            id,
            // El estado va en el where: si una aprobacion o un archivado se
            // colo entre la lectura y esta transaccion, el update no encuentra
            // fila en vez de marcar RECHAZADO un prestamo que ya no es
            // PENDIENTE_APROBACION.
            estado: EstadoPrestamo.PENDIENTE_APROBACION,
          },
          data: {
            estadoAprobacion: EstadoAprobacion.RECHAZADO,
            aprobadoPorId: rechazadoPorId,
            estadoSincronizacion: 'PENDIENTE',
          },
          include: {
            cliente: true,
            producto: true,
          },
        });

        // Actualizar la aprobación
        await tx.aprobacion.updateMany({
          where: {
            referenciaId: id,
            tipoAprobacion: TipoAprobacion.NUEVO_PRESTAMO,
            estado: EstadoAprobacion.PENDIENTE,
          },
          data: {
            estado: EstadoAprobacion.RECHAZADO,
            aprobadoPorId: rechazadoPorId,
            revisadoEn: new Date(),
            comentarios: motivo,
          },
        });

        return rechazado;
      });

      // Notificar al Coordinador (ALERTA)
      await this.notificacionesService.notifyCoordinator({
        titulo: 'Préstamo Rechazado',
        mensaje: `El préstamo ${prestamo.numeroPrestamo} ha sido rechazado. Motivo: ${motivo || 'No especificado'}`,
        tipo: 'ALERTA',
        entidad: 'PRESTAMO',
        entidadId: prestamo.id,
        metadata: { rechazadoPor: rechazadoPorId, motivo },
      });

      // Auditoría
      await this.auditService.create({
        usuarioId: rechazadoPorId,
        accion: 'RECHAZAR_PRESTAMO',
        entidad: 'Prestamo',
        entidadId: prestamo.id,
        datosAnteriores: { estadoAprobacion: prestamo.estadoAprobacion },
        datosNuevos: { estadoAprobacion: 'RECHAZADO', motivo },
      });

      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'RECHAZAR',
        prestamoId: prestamoRechazado.id,
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({});

      return prestamoRechazado;
    } catch (error) {
      this.logger.error(`Error rejecting loan ${id}:`, error);
      throw error;
    }
  }

  /**
   * Las cuotas de VARIOS prestamos, en una sola consulta.
   *
   * Existe por una medicion: abrir un tablero disparaba 104 peticiones a
   * `GET /loans/:id/cuotas`, una por prestamo, porque la descarga offline las pide de a una
   * (`syncManager.ts`, `CUOTAS_POR_LOTE`). Eso es el 82% de las peticiones de la pantalla, y
   * con el limite de 300 por minuto POR IP bastaban dos tableros para agotarlo: con los
   * siete roles entrando a la vez aparecian 429 y 408, y entrar tardaba 21 segundos.
   *
   * El alcance por cobrador se aplica igual que en `getLoanCuotas`: se filtra la LISTA de
   * prestamos permitidos antes de leer las cuotas, asi un cobrador no puede pedir las de un
   * credito que no es de su ruta metiendo su id en la lista.
   *
   * Devuelve un objeto `{ [prestamoId]: Cuota[] }` y no un arreglo plano: quien llama las
   * reparte por prestamo, y hacerlo aqui evita que cada pantalla lo agrupe a su manera.
   */
  async getCuotasDeVariosPrestamos(
    prestamoIds: string[],
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const ids = [...new Set(prestamoIds.filter((id) => !!id))];
    if (ids.length === 0) return {};

    const permitidos = await this.prisma.prestamo.findMany({
      where: {
        id: { in: ids },
        eliminadoEn: null,
        ...this.alcanceLecturaCreditos(actor),
      },
      select: { id: true },
    });

    const idsPermitidos = permitidos.map((p) => p.id);
    if (idsPermitidos.length === 0) return {};

    const cuotas = await this.prisma.cuota.findMany({
      where: { prestamoId: { in: idsPermitidos } },
      orderBy: [{ prestamoId: 'asc' }, { numeroCuota: 'asc' }],
    });

    const porPrestamo: Record<string, typeof cuotas> = {};
    // Se crea la entrada aunque el prestamo no tenga cuotas: quien llama distingue asi
    // "no tiene cuotas" de "no te dejaron verlo", que son cosas distintas.
    for (const id of idsPermitidos) porPrestamo[id] = [];
    for (const cuota of cuotas) porPrestamo[cuota.prestamoId].push(cuota);

    return porPrestamo;
  }

  /**
   * Pinta en cada cuota la gestión de ruta de su fecha (visita registrada,
   * ausente, reprogramado, cobrada en ruta).
   *
   * La usan `getLoanById` —que devuelve las cuotas dentro del préstamo— y
   * `getLoanCuotas` —el endpoint dedicado del plan de pagos—. Antes solo la
   * primera lo hacía, así que la tabla de amortización del expediente veía
   * `estadoVisita` siempre vacío y la columna «Gestión ruta» quedaba en «—».
   */
  private async agregarGestionRutaACuotas<
    T extends {
      fechaVencimientoProrroga?: Date | null;
      fechaVencimiento?: Date | null;
      fecha?: Date | null;
    },
  >(clienteId: string, cuotas: T[]) {
    // Las tres fechas que la cuota puede traer, y en ese orden. No es la
    // `Cuota` de Prisma: `fecha` no es columna suya, la trae el historial de
    // visitas.
    const resolveFechaGestionCuota = (cuota: T) =>
      cuota.fechaVencimientoProrroga || cuota.fechaVencimiento || cuota.fecha || null;

    const fechasCuotas = Array.from(
      new Set(
        (cuotas || [])
          .map((cuota) => {
            const fechaGestion = resolveFechaGestionCuota(cuota);
            return fechaGestion ? getBogotaDayKey(fechaGestion) : null;
          })
          .filter((fecha): fecha is string => Boolean(fecha)),
      ),
    );

    const registrosVisitas =
      fechasCuotas.length > 0
        ? await this.prisma.registroVisita.findMany({
            where: {
              clienteId,
              fechaVisita: { in: fechasCuotas },
            },
            select: {
              fechaVisita: true,
              estadoVisita: true,
              notas: true,
              creadoEn: true,
              registradoPorId: true,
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
          })
        : [];

    const visitasMap = new Map(registrosVisitas.map((r) => [r.fechaVisita, r]));

    // Quien registro cada gestion: `cobradorId` es el de la ruta, el actor
    // real puede ser oficina o supervisor. Se resuelven los nombres una vez.
    const idsRegistrados = [
      ...new Set(
        registrosVisitas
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

    return (cuotas || []).map((cuota) => {
      const fechaGestion = resolveFechaGestionCuota(cuota);
      const fechaKey = fechaGestion ? getBogotaDayKey(fechaGestion) : null;
      const gestion = fechaKey ? visitasMap.get(fechaKey) : undefined;

      return {
        ...cuota,
        estadoVisita: gestion?.estadoVisita || null,
        notasVisita: gestion?.notas || null,
        fechaVisita: gestion?.fechaVisita || null,
        rutaVisita: gestion?.ruta
          ? {
              id: gestion.ruta.id,
              nombre: gestion.ruta.nombre,
              codigo: gestion.ruta.codigo,
            }
          : null,
        cobradorVisita: gestion?.cobrador
          ? `${gestion.cobrador.nombres || ''} ${gestion.cobrador.apellidos || ''}`.trim()
          : null,
        registradoPorVisita: gestion?.registradoPorId
          ? (nombrePorId.get(gestion.registradoPorId) ?? null)
          : null,
      };
    });
  }

  async getLoanCuotas(
    prestamoId: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    try {
      const alcance = this.alcanceLecturaCreditos(actor);
      const prestamo = await this.prisma.prestamo.findFirst({
        where: {
          id: prestamoId,
          eliminadoEn: null,
          ...alcance,
        },
        select: { id: true, clienteId: true, cargaHistoricaEn: true },
      });
      if (!prestamo?.id)
        throw new NotFoundException('Préstamo no encontrado');

      const cuotas = await this.prisma.cuota.findMany({
        where: { prestamoId },
        orderBy: { numeroCuota: 'asc' },
        // La pantalla lo usa para no ofrecer la fecha del abono en cuotas
        // con pago real detrás: esa fecha se corrige en /payments/:id/fecha
        // y el PATCH de cuota la rechaza.
        include: { _count: { select: { detallesPago: true } } },
      });

      const conGestion = await this.agregarGestionRutaACuotas(prestamo.clienteId, cuotas);

      /*
       * `tienePagoReal`: la cuota tiene DetallePago respaldado por una
       * Transaccion de caja (tipoReferencia 'PAGO', referenciaId = numeroPago).
       * Los detalles de correcciones administrativas no la tienen, y en ese
       * caso la fecha del abono sí se puede corregir desde el PATCH de cuota
       * (que verifica la misma regla). La pantalla usa este flag para no
       * ofrecer un campo que el servidor va a rechazar.
       */
      const cuotasConDetalle = conGestion.filter(
        (c) => (c._count?.detallesPago ?? 0) > 0,
      );
      let cuotasBase = conGestion;
      if (cuotasConDetalle.length > 0) {
        const detalles = await this.prisma.detallePago.findMany({
          where: { cuotaId: { in: cuotasConDetalle.map((c) => c.id) }, pago: { reversion: null } },
          select: { cuotaId: true, monto: true, pago: { select: { numeroPago: true } } },
        });
        const pagosPorCuota = new Map<string, string[]>();
        const cobrosPorCuota = new Map<string, number>();
        for (const d of detalles) {
          cobrosPorCuota.set(d.cuotaId, (cobrosPorCuota.get(d.cuotaId) ?? 0) + Number(d.monto));
          const lista = pagosPorCuota.get(d.cuotaId) ?? [];
          lista.push(d.pago.numeroPago);
          pagosPorCuota.set(d.cuotaId, lista);
        }
        const todosLosPagos = [...new Set([...pagosPorCuota.values()].flat())];
        const trxCaja = todosLosPagos.length
          ? await this.prisma.transaccion.findMany({
              where: {
                tipoReferencia: 'PAGO',
                referenciaId: { in: todosLosPagos },
              },
              select: { referenciaId: true },
            })
          : [];
        const conCaja = new Set(trxCaja.map((t) => t.referenciaId));
        cuotasBase = conGestion.map((c) => ({
          ...c,
          montoCobrosVigentes: cobrosPorCuota.get(c.id) ?? 0,
          tienePagoReal: (pagosPorCuota.get(c.id) ?? []).some((np) =>
            conCaja.has(np),
          ),
        }));
      }

      /*
       * El mismo desglose de `getLoanById`: sin él el expediente abierto
       * desde el modal (`GET /loans/:id/cuotas`) mostraba el abonado
       * supuesto de la importación histórica sin repartir en capital e
       * interés, distinto de la ficha completa del crédito.
       */
      let cuotasConDesglose = cuotasBase;
      const ajustesCuota = await this.prisma.ajusteCuota.findMany({
        where: { prestamoId },
        select: {
          cuotaOrigenId: true,
          cuotaDestinoId: true,
          tratamiento: true,
          monto: true,
          montoCapital: true,
          montoInteres: true,
          montoInteresMora: true,
        },
      });
      const ajustesDestino = ajustesCuota.filter((a) => a.cuotaDestinoId !== null);
      if (prestamo.cargaHistoricaEn || ajustesDestino.length > 0) {
        const pagos = await this.prisma.pago.findMany({
          where: { prestamoId, reversion: null },
          include: { detalles: true },
        });
        const detalles = pagos.flatMap((p) =>
          (p.detalles || []).map((d) => ({
            cuotaId: d.cuotaId,
            monto: Number(d.monto),
            montoCapital: Number(d.montoCapital),
            montoInteres: Number(d.montoInteres),
            montoInteresMora: Number(d.montoInteresMora),
          })),
        );
        const desglose = desglosePagosPorCuota(
          cuotasConDesglose,
          detalles,
          ajustesDestino,
        );
        cuotasConDesglose = cuotasConDesglose.map((c) => ({
          ...c,
          ...(desglose.get(c.id) ?? {}),
        }));
      }
      const excedentesPorCuota = enriquecerExcedentesPorCuota(
        cuotasConDesglose,
        ajustesCuota,
      );
      if (excedentesPorCuota.size > 0) {
        cuotasConDesglose = cuotasConDesglose.map((c) => ({
          ...c,
          ...(excedentesPorCuota.get(c.id) ?? {}),
        }));
      }

      // Excedente de pagos vigente por cuota (misma regla que getLoanById).
      const detallesExcedente = await this.prisma.detallePago.findMany({
        where: {
          montoExcedente: { gt: 0 },
          cuota: { prestamoId },
          pago: { reversion: null },
        },
        select: { cuotaId: true, montoExcedente: true },
      });
      if (detallesExcedente.length > 0) {
        const excedentePagoPorCuota = new Map<string, number>();
        for (const d of detallesExcedente) {
          const monto = Number(d.montoExcedente);
          excedentePagoPorCuota.set(
            d.cuotaId,
            (excedentePagoPorCuota.get(d.cuotaId) ?? 0) + monto,
          );
        }
        cuotasConDesglose = cuotasConDesglose.map((c) => ({
          ...c,
          excedentePago: excedentePagoPorCuota.get(c.id) ?? 0,
        }));
      }

      if ((actor?.rol !== RolUsuario.ADMIN && actor?.rol !== RolUsuario.SUPER_ADMINISTRADOR) ||
          !cuotas.some(c => c.extensionId && Number(c.montoInteresMora) > 0)) return cuotasConDesglose;

      // Una prórroga puede abarcar varias cuotas, pero el cargo pertenece a una sola.
      const eventos = await this.prisma.registroAuditoria.findMany({
        where: { entidad: 'Prestamo', entidadId: prestamoId,
          accion: { in: ['APROBAR_PRORROGA', 'REVERSAR_CARGO_PRORROGA'] } },
        select: { accion: true, cambios: true },
      });
      const cargos = new Map<string, { cuotaId: string; monto: number }>();
      const excluidas = new Set<string>();
      for (const evento of eventos) {
        const datos = evento.cambios;
        if (!datos || typeof datos !== 'object' || Array.isArray(datos)) continue;
        const { extensionId, cuotaDelCargoId, montoInteres, concepto } = datos;
        if (typeof extensionId !== 'string') continue;
        if (evento.accion === 'REVERSAR_CARGO_PRORROGA' || cargos.has(extensionId)) excluidas.add(extensionId);
        if (concepto !== 'MORA_MANUAL' && typeof cuotaDelCargoId === 'string' &&
            typeof montoInteres === 'number' && montoInteres > 0) {
          cargos.set(extensionId, { cuotaId: cuotaDelCargoId, monto: montoInteres });
        }
      }
      return cuotasConDesglose.map(c => {
        const cargo = c.extensionId && !excluidas.has(c.extensionId) ? cargos.get(c.extensionId) : null;
        return cargo?.cuotaId === c.id ? { ...c, cargoProrroga: cargo.monto } : c;
      });
    } catch (error) {
      this.logger.error(`Error getting cuotas for loan ${prestamoId}:`, error);
      throw error;
    }
  }

  /**
   * `creadoPorId` llega obligatorio aquí, aunque en el DTO sea opcional.
   *
   * No es una contradicción, son dos contratos distintos: por el cable NO se
   * pide —lo manda quien llame o no, da igual, porque el controlador lo
   * sobrescribe con el id del JWT— y al entrar a este servicio ya está puesto.
   * Escribirlo en el tipo es lo que mantiene honestas las tres escrituras de
   * `data.creadoPorId` que hay más abajo contra una columna que no admite
   * nulos: el compilador las señaló al relajar el DTO, y taparlo con un
   * `?? ''` habría guardado un creador vacío.
   */
  async createLoan(data: CreateLoanDto & { creadoPorId: string }) {
    let prestamoCreado = null;
    let aprobacionCreada = null;
    let efectoProvisionalCreado = null;
    let asignacionRutaCreadaId: string | null = null;
    let esAutoAprobadoFinal = false;
    try {
      this.logger.log(
        `Creating loan for client ${data.clienteId}, type: ${data.tipoPrestamo}`,
      );
      const idempotencyKey =
        data.idempotencyKey?.toString().trim() || undefined;

      if (idempotencyKey) {
        const prestamoExistente = await this.prisma.prestamo.findFirst({
          where: {
            idempotencyKey,
            creadoPorId: data.creadoPorId,
            tipoPrestamo: data.tipoPrestamo,
          },
          select: { id: true, numeroPrestamo: true },
        });

        if (prestamoExistente) {
          const aprobacionExistente = await this.prisma.aprobacion.findFirst({
            where: { idempotencyKey },
            select: { id: true, referenciaId: true },
          });

          return {
            mensaje: 'Préstamo ya registrado previamente.',
            prestamoId: prestamoExistente.id,
            numeroPrestamo: prestamoExistente.numeroPrestamo,
            aprobacionId: aprobacionExistente?.id || null,
            idempotentReplay: true,
          };
        }
      }

      // Verificar que el cliente existe
      const cliente = await this.prisma.cliente.findUnique({
        where: { id: data.clienteId },
        include: {
          asignacionesRuta: {
            where: { activa: true },
            include: { ruta: true },
          },
        },
      });

      if (!cliente) {
        throw new NotFoundException('Cliente no encontrado');
      }

      // Verificar que el cliente no esté en lista negra
      if (cliente.enListaNegra) {
        throw new BadRequestException(
          'El cliente está en lista negra y no puede recibir créditos',
        );
      }

      // Verificar que el creador existe
      const creador = await this.prisma.usuario.findUnique({
        where: { id: data.creadoPorId },
      });

      if (!creador) {
        throw new NotFoundException('Usuario creador no encontrado');
      }
      if (
        creador.rol === RolUsuario.PUNTO_DE_VENTA &&
        data.tipoPrestamo !== TipoPrestamoDto.ARTICULO
      ) {
        throw new ForbiddenException(
          'Punto de Venta solo puede crear créditos de artículo.',
        );
      }

      // Un credito se cobra en una ruta: sin ruta no entra a ninguna jornada,
      // no sale en el listado del cobrador y nadie va a cobrarlo. Antes se
      // creaba igual, con rutaId en null.
      //
      // Vale cualquiera de las tres fuentes que usa la asignacion automatica
      // mas abajo: la ruta indicada en la peticion, la asignacion activa del
      // cliente, o que lo cree un cobrador (se asigna a la suya).
      //
      // Las ventas de contado quedan fuera a proposito: se pagan en el momento
      // y no se cobran en ruta.
      if (!data.esContado) {
        const rutaIndicada = String(data?.rutaId || '').trim();
        const clienteTieneRuta = (cliente.asignacionesRuta ?? []).some(
          (a) => a?.activa && a?.ruta?.activa && !a?.ruta?.eliminadoEn,
        );
        const loCreaUnCobrador = creador.rol === RolUsuario.COBRADOR;

        if (!rutaIndicada && !clienteTieneRuta && !loCreaUnCobrador) {
          throw new BadRequestException(
            'El credito debe quedar asignado a una ruta. Asigne el cliente a una ruta (o indique la ruta) antes de crear el credito.',
          );
        }
      }

      const isArticulo =
        String(data.tipoPrestamo || '').toUpperCase() === 'ARTICULO';

      // Validar capital en la caja que realmente responderá por el desembolso
      // (salvo si es cartera previa anterior al sistema).
      if (!isArticulo && !data.esCarteraPrevia) {
        const montoDesembolso = Number(data.monto || 0);
        const cajaOperacion = this.isOperatorWithBase(creador)
          ? await this.resolveCajaOperacionPrestamo(this.prisma, {
              data,
              creador,
              cliente,
              requiereCajaRuta: true,
            })
          : await this.prisma.caja.findFirst({
              where: { codigo: 'CAJA-OFICINA', activa: true },
              select: {
                id: true,
                codigo: true,
                tipo: true,
                nombre: true,
                saldoActual: true,
                rutaId: true,
                responsableId: true,
              },
            });

        if (!cajaOperacion?.id) {
          throw new BadRequestException(
            this.isOperatorWithBase(creador)
              ? 'No existe una caja/base activa para el operador.'
              : 'No hay capital en la caja de oficina. No se puede realizar ningún crédito.',
          );
        }

        const saldoCaja = Number(cajaOperacion.saldoActual || 0);
        if (montoDesembolso > 0) {
          if (saldoCaja < montoDesembolso) {
            throw new BadRequestException(
              `Saldo insuficiente en la caja para solicitar este crédito. Caja: ${cajaOperacion.nombre}. Saldo: ${saldoCaja.toLocaleString('es-CO')}. Monto solicitado: ${montoDesembolso.toLocaleString('es-CO')}.`,
            );
          }
        } else if (saldoCaja <= 0 && !this.isOperatorWithBase(creador)) {
          throw new BadRequestException(
            'No hay capital en la caja de oficina. No se puede realizar ningún crédito.',
          );
        }
      }

      // Verificación de idempotencia / prevención de duplicados
      // Buscar si existe un préstamo idéntico creado en los últimos 2 minutos
      const dosMinutosAtras = new Date(Date.now() - 2 * 60 * 1000);
      const prestamoDuplicado = await this.prisma.prestamo.findFirst({
        where: {
          clienteId: data.clienteId,
          monto: data.monto,
          tipoPrestamo: data.tipoPrestamo,
          frecuenciaPago: data.frecuenciaPago,
          creadoEn: { gte: dosMinutosAtras },
        },
      });

      if (prestamoDuplicado) {
        throw new BadRequestException(
          'Se ha detectado un crédito idéntico creado hace menos de 2 minutos. Para evitar registros duplicados por problemas de conexión, la solicitud fue bloqueada.',
        );
      }

      let producto = null;
      let precioProducto = null;
      let montoFinanciar = data.monto;
      let precioArticuloTotal = data.monto; // Precio total del artículo (sin descontar cuota inicial)

      let unidadesArticulo = 1;
      let precioVentaArticulo: number | null = null;
      let costoArticulo: number | null = null;
      let margenArticulo: number | null = null;

      // Para crédito por artículo
      if (data.tipoPrestamo === TipoPrestamoDto.ARTICULO) {
        /*
         * Cuantas unidades se venden.
         *
         * Hasta ahora no llegaba, y de ahi salia el fallo de dinero: el
         * formulario sumaba `precio x cantidad` y lo ensenaba, pero aqui el
         * monto se RECALCULA con `precioProducto.precio` —el precio de UNA
         * unidad— y eso es lo que se guarda y lo que reparte las cuotas. Una
         * venta de tres telefonos quedaba cobrada como una, y del inventario
         * salia tambien una.
         */
        unidadesArticulo = unidadesDeJson(data.cantidadProducto);

        if (!data.productoId) {
          throw new BadRequestException(
            'Para crédito por artículo se requiere productoId',
          );
        }

        // Obtener el producto y precio del producto
        producto = await this.prisma.producto.findUnique({
          where: { id: data.productoId },
        });

        if (!producto) {
          throw new NotFoundException('Producto no encontrado');
        }

        // Verificar stock - CORREGIDO: acceso seguro a la propiedad stock
        if (producto.stock !== undefined && producto.stock < unidadesArticulo) {
          throw new BadRequestException(
            unidadesArticulo === 1
              ? 'Producto sin stock disponible'
              : `Stock insuficiente: hay ${producto.stock} y se necesitan ${unidadesArticulo}`,
          );
        }

        if (!data.esContado && data.precioProductoId) {
          precioProducto = await this.prisma.precioProducto.findUnique({
            where: { id: data.precioProductoId },
          });

          if (!precioProducto) {
            throw new NotFoundException('Plan de precio no encontrado');
          }

          // Verificar que el precioProducto corresponda al producto - CORREGIDO: acceso seguro
          if (
            precioProducto.productoId &&
            precioProducto.productoId !== data.productoId
          ) {
            throw new BadRequestException(
              'El plan de precio no corresponde al producto seleccionado',
            );
          }
        }

        // Calcular monto a financiar (precio total - cuota inicial)
        const cuotaInicial = data.cuotaInicial || 0;

        /*
         * El dinero de la venta sale de `calcularPrecioDeArticulo`, que vive
         * aparte y tiene sus propias pruebas.
         *
         * Estaban aqui cinco lineas que decidian lo que se cobra, y traian el
         * fallo de las unidades: el precio del plan es POR UNIDAD y se usaba
         * tal cual, asi que una venta de tres telefonos se cobraba como una.
         */
        const precio = calcularPrecioDeArticulo({
          unidades: unidadesArticulo,
          precioPlan: precioProducto?.precio,
          costoUnitario: producto?.costo,
          monto: data.monto,
          cuotaInicial,
          esContado: data.esContado,
          tienePlan: Boolean(precioProducto),
        });

        const precioTotal = precio.precioArticuloTotal;
        precioArticuloTotal = precioTotal; // Guardar precio total para datosSolicitud
        montoFinanciar = precio.montoFinanciar;
        precioVentaArticulo = precio.precioVentaArticulo;
        costoArticulo = precio.costoArticulo;
        margenArticulo = precio.margenArticulo;

        if (Number(margenArticulo) < 0) {
          this.logger.warn(
            `[MARGEN NEGATIVO] Crédito ARTICULO: productoId=${producto?.id}, precioVenta=${precioVentaArticulo}, costo=${costoArticulo}, margen=${margenArticulo}`,
          );
        }

        if (cuotaInicial > precioTotal) {
          throw new BadRequestException(
            'La cuota inicial no puede ser mayor al precio total del artículo.',
          );
        }
      }

      // Generar número de préstamo/crédito
      const numeroPrestamo = await this.generarNumeroPrestamo(
        data.tipoPrestamo,
      );

      // Para el cálculo de cuotas y fechas, usamos el plazo real
      // EXTRAER DE FORMA INFALIBLE: recorremos todos los campos posibles en orden
      // `unknown` y no `any`: lo unico que se hace con el valor es pasarlo por
      // `Number(...)`, y asi el compilador impide que alguien le haga otra cosa sin
      // comprobarlo primero.
      const getVal = (v: unknown) => {
        const n = Number(v);
        return isNaN(n) || n <= 0 ? null : n;
      };

      // Los campos que se leian aqui con `as any` NO pueden llegar: el pipe global usa
      // `whitelist: true`, el cuerpo de crear credito se valida contra `CreateLoanDto`
      // (`loans.controller.ts:469`) y ese DTO no los declara, asi que se descartan antes
      // de que este metodo los vea. Eran respaldos de nombres alternativos
      // (`numCuotas`, `totalCuotas`, `plazo`, `numPlazo`) y el campo bueno va primero.
      const numCantidadCuotas =
        getVal(data.cantidadCuotas) ||
        getVal(data.cuotas) ||
        getVal(data.cuotasTotales) ||
        0;

      let numPlazoMeses = Number(data.plazoMeses || 0);

      // Si no hay plazo pero hay cuotas, derivamos el plazo (0.4 para 12 días, etc.)
      if (numPlazoMeses === 0 && numCantidadCuotas > 0) {
        if (data.frecuenciaPago === FrecuenciaPago.DIARIO) {
          numPlazoMeses = numCantidadCuotas / 30;
        } else if (data.frecuenciaPago === FrecuenciaPago.SEMANAL) {
          numPlazoMeses = numCantidadCuotas / 4;
        } else if (data.frecuenciaPago === FrecuenciaPago.QUINCENAL) {
          numPlazoMeses = numCantidadCuotas / 2;
        }
      }

      // Para el cálculo de interés simple, usamos el numPlazoMeses (float)
      // Si el usuario quiere 1 mes de interés pero en 12 cuotas, numPlazoMeses será 1.

      // Para Prisma (el registro en la tabla), plazoMeses es Int.
      const plazoMesesPrisma = Math.max(1, Math.round(numPlazoMeses));

      // Calcular fechas
      const { startDate: fechaActual } = getBogotaStartEndOfDay(new Date());

      const fechaInicio = data.fechaInicio
        ? this.parseBogotaDayKey(data.fechaInicio)
        : fechaActual;

      const puedeUsarFechaAntigua = this.puedeCrearCreditoConFechaAntigua(
        creador.rol,
      );
      const hoyCreacionKey = this.hoyBogotaKey();
      const fechaInicioKey = this.toBogotaDateKey(fechaInicio);

      if (!puedeUsarFechaAntigua && fechaInicioKey < hoyCreacionKey) {
        throw new BadRequestException(
          'No tienes permiso para crear créditos con fecha antigua.',
        );
      }

      // Registro retroactivo (crédito real de una fecha pasada que se está
      // digitando ahora porque el sistema no estaba listo): se trata como
      // cartera previa para NO mover caja ni descontar stock ni afectar
      // saldos. El dinero ya se movió en su momento.
      // Registro retroactivo (crédito real de una fecha pasada que se está
      // digitando ahora porque el sistema no estaba listo): se trata como
      // cartera previa para NO mover caja ni descontar stock. El dinero ya se
      // movió en su momento; registrar hoy con fecha pasada no debe afectar
      // saldos ni métricas actuales.
      const esRegistroRetroactivo = fechaInicioKey < hoyCreacionKey;
      if (esRegistroRetroactivo) {
        data.esCarteraPrevia = true;
      }

      if (data.esCarteraPrevia) {
        if (!this.puedeCrearCreditoConFechaAntigua(creador.rol)) {
          throw new BadRequestException(
            'Solo administradores pueden registrar créditos de cartera previa sin movimiento de caja.',
          );
        }
        if (fechaInicioKey >= hoyCreacionKey) {
          throw new BadRequestException(
            'Un crédito de cartera previa debe tener una fecha anterior a hoy.',
          );
        }
      }

      // La fecha de vencimiento del préstamo (fechaFin) se basa estrictamente en el plazoMeses usando helper
      let fechaFin = this.calculateLoanEndDate(fechaInicio, numPlazoMeses);

      const fechaPrimerCobroParsed = data.fechaPrimerCobro
        ? this.parseBogotaDayKey(data.fechaPrimerCobro)
        : undefined;
      if (fechaPrimerCobroParsed) {
        const fechaPrimerCobroKey = this.toBogotaDateKey(
          fechaPrimerCobroParsed,
        );

        if (fechaPrimerCobroKey < fechaInicioKey) {
          throw new BadRequestException(
            'La fecha del primer cobro no puede ser anterior a la fecha del crédito.',
          );
        }

        if (!puedeUsarFechaAntigua && fechaPrimerCobroKey < hoyCreacionKey) {
          throw new BadRequestException(
            'No tienes permiso para crear créditos con fecha de primer cobro antigua.',
          );
        }

        const { startDate } =
          getBogotaStartEndOfDayFromKey(fechaPrimerCobroKey);
        fechaPrimerCobroParsed.setTime(startDate.getTime());
      }

      // Calcular cantidad de cuotas: Prioridad TOTAL al valor enviado por el usuario
      let cantidadCuotas = numCantidadCuotas;

      if (cantidadCuotas > 0) {
        this.logger.log(
          `[CUOTAS CALCULATION] Priorizando cuotas del usuario: ${cantidadCuotas}`,
        );
      } else {
        this.logger.log(
          `[CUOTAS CALCULATION] Calculando cuotas desde plazoMeses=${numPlazoMeses} y frecu=${data.frecuenciaPago}`,
        );
        switch (data.frecuenciaPago) {
          case FrecuenciaPago.DIARIO:
            cantidadCuotas = Math.ceil(numPlazoMeses * 30);
            break;
          case FrecuenciaPago.SEMANAL:
            cantidadCuotas = Math.ceil(numPlazoMeses * 4);
            break;
          case FrecuenciaPago.QUINCENAL:
            cantidadCuotas = Math.ceil(numPlazoMeses * 2);
            break;
          case FrecuenciaPago.MENSUAL:
            cantidadCuotas = Math.ceil(numPlazoMeses);
            break;
          default:
            cantidadCuotas = Math.ceil(numPlazoMeses * 4);
        }
      }

      // Aseguramos un mínimo de 1
      if (cantidadCuotas <= 0 && numPlazoMeses > 0) {
        cantidadCuotas = 1;
      }

      this.logger.log(
        `[CUOTAS CALCULATION] Cantidad final de cuotas a crear: ${cantidadCuotas}`,
      );

      /*
       * Un credito a financiar de CERO no es un credito.
       *
       * Sin monto no hay cuotas, y sin cuotas no hay nada que cobrar: el
       * credito queda ACTIVO para el sistema —suma a la cartera viva— y no
       * existe para el cobrador, porque la visita se arma desde la cuota.
       *
       * Medido en la base de desarrollo: CUATRO creditos de articulo por
       * $0,00, ACTIVOS, sin una sola cuota. Se llega aqui por dos caminos que
       * hoy nadie frena: una cuota inicial igual al precio total (la
       * validacion solo rechaza que sea MAYOR) y un plan de precio en cero.
       *
       * El contado queda fuera a proposito: ahi no se financia nada y el
       * monto es el de la venta.
       */
      if (!data.esContado && !(montoFinanciar > 0)) {
        throw new BadRequestException(
          'El credito quedaria en cero y no habria nada que cobrar. Si el ' +
            'cliente paga todo de entrada, registrelo como venta de contado; ' +
            'si no, revise el precio del plan y la cuota inicial.',
        );
      }

      const tipoAmort = data.tipoAmortizacion || TipoAmortizacion.INTERES_PLANO;
      const tasaInteres = data.tasaInteres || 0;

      const { interesTotal, cuotas: cuotasData } =
        this.calculateInterestAndCuotas(
          tipoAmort,
          montoFinanciar,
          tasaInteres,
          cantidadCuotas,
          numPlazoMeses,
          data.frecuenciaPago,
          fechaInicio,
          fechaPrimerCobroParsed,
          data.esContado,
        );

      const cuotasDataFinal = data.esContado
        ? cuotasData.map((c) => ({
            ...c,
            fechaPago: fechaInicio,
          }))
        : cuotasData;

      // Homogeneizar vencimiento del préstamo con el cronograma real
      if (cuotasData.length > 0) {
        fechaFin = new Date(cuotasData[cuotasData.length - 1].fechaVencimiento);
      }

      const montoTotal = montoFinanciar + interesTotal;

      const autoAprobarCreditos =
        await this.configuracionService.shouldAutoApproveCredits();
      const esAutoAprobado = autoAprobarCreditos;
      esAutoAprobadoFinal = esAutoAprobado;
      this.logger.log(
        `[CREATE LOAN] Usuario: ${creador.nombres}, Rol: ${creador.rol}, Auto-aprobado por configuración global: ${esAutoAprobado}`,
      );

      // `productoNombre` tampoco lo declara el DTO: se descarta. El nombre sale del
      // producto que se cargo por `productoId`.
      const articuloNombre = producto?.nombre || 'Artículo';
      const totalCuotasPrometidas = cantidadCuotas;
      const isFinanciamientoArticulo =
        data.tipoPrestamo === TipoPrestamoDto.ARTICULO;
      const safeNumber = (val: unknown) => {
        const n = Number(val);
        return isNaN(n) ? 0 : n;
      };
      const hoyKey = getBogotaDayKey(new Date());
      const { startDate: today } = getBogotaStartEndOfDayFromKey(hoyKey);
      /*
       * `startDate` se calculaba aqui para una sola cosa: comparar si el
       * credito empezaba hoy y, solo en ese caso, asignarlo a la ruta. Esa
       * condicion era el fallo —ver la explicacion de mas abajo— y con ella se
       * va su unico uso.
       */
      let rutaIdAsignadaBroadcast: string | null = null;

      const { prestamo, aprobacion, efectoProvisional } =
        await this.prisma.$transaction(async (tx) => {
          const prestamoTx = await tx.prestamo.create({
            data: {
              numeroPrestamo,
              idempotencyKey,
              clienteId: data.clienteId,
              productoId: data.productoId,
              cantidadProducto: unidadesArticulo,
              precioProductoId: data.precioProductoId,
              tipoPrestamo: data.tipoPrestamo,
              tipoAmortizacion: tipoAmort,
              monto: montoFinanciar,
              precioVentaArticulo,
              costoArticulo,
              margenArticulo,
              tasaInteres: tasaInteres,
              tasaInteresMora: data.tasaInteresMora || 2,
              plazoMeses: plazoMesesPrisma,
              frecuenciaPago: data.frecuenciaPago,
              cantidadCuotas,
              cuotaInicial: data.cuotaInicial || 0,
              ...(data.esCarteraPrevia
                ? { cargaHistoricaEn: new Date() }
                : {}),
              fechaInicio,
              fechaPrimerCobro: fechaPrimerCobroParsed,
              fechaFin,
              estado: data.esContado
                ? EstadoPrestamo.PAGADO
                : esAutoAprobado
                  ? EstadoPrestamo.ACTIVO
                  : EstadoPrestamo.PENDIENTE_APROBACION,
              estadoAprobacion: data.esContado
                ? EstadoAprobacion.APROBADO
                : esAutoAprobado
                  ? EstadoAprobacion.APROBADO
                  : EstadoAprobacion.PENDIENTE,
              aprobadoPorId:
                data.esContado || esAutoAprobado ? data.creadoPorId : undefined,
              creadoPorId: data.creadoPorId,
              interesTotal,
              saldoPendiente: data.esContado ? 0 : montoTotal,
              totalPagado: data.esContado ? montoTotal : 0,
              // `observaciones`, `comentarios` y `detalle` no los declara el DTO: se
              // descartan antes de llegar aqui. Sin ellos la cadena es solo `data.notas`.
              notas: data.notas ? String(data.notas) : undefined,
              garantia: data.garantia ? String(data.garantia) : undefined,
              cuotas: {
                create: cuotasDataFinal,
              },
            },
            ...INCLUDE_PRESTAMO_CON_IMPACTO,
          });

          const impactoTx = await this.aplicarImpactoProvisionalPrestamo(tx, {
            prestamo: prestamoTx,
            data,
            creador,
            cliente,
          });

          let asignacionRutaTxId: string | null = null;
          let rutaIdDelCredito: string | null = null;
          // La ruta del payload ya validada (existe, activa y del actor).
          // `data.rutaId` crudo no sirve: puede ser un id que no existe.
          let rutaPedidaValida: string | null = null;
          /*
           * El credito entra a la ruta aunque NO empiece hoy.
           *
           * ── El fallo que tenia esta linea ───────────────────────────────
           *
           * Decia `startDate.getTime() === today.getTime()`: la asignacion de
           * ruta solo se creaba si el credito empezaba EXACTAMENTE hoy. Con
           * cualquier otra fecha de inicio el cliente se quedaba sin
           * asignacion, y `getDailyVisits` arma la jornada a partir de las
           * asignaciones: el cobrador NO lo veia nunca, ni el dia que vencia
           * su primera cuota.
           *
           * Comprobado contra el servidor: un credito diario creado con
           * `fechaInicio` de ayer —primera cuota HOY, PENDIENTE, con su
           * `rutaId` puesto— no salia en la jornada de su ruta, y en la base
           * no tenia ninguna fila en `asignaciones_rutas`. El mismo credito
           * creado con fecha de hoy si la tenia.
           *
           * Cuando pasa de verdad: el credito que se registra al dia
           * siguiente porque en la calle no habia señal, y el que se deja
           * fechado para el lunes. En los dos casos el cliente desaparece de
           * la ruta sin que nadie lo decida.
           *
           * Quitar la condicion no adelanta ninguna visita: la asignacion solo
           * dice «este cliente es de esta ruta». Que toque hoy o no lo decide
           * la cuota, y eso se comprobo: un credito que empieza hoy tiene su
           * primera cuota mañana y sigue sin salir en la jornada de hoy.
           */
          if (!data.esContado) {
            const rutaPreferida = cliente.asignacionesRuta?.find(
              (a) => a?.activa && a?.ruta?.activa && !a?.ruta?.eliminadoEn,
            );

            const rutaCobrador =
              !rutaPreferida && creador.rol === RolUsuario.COBRADOR
                ? await tx.ruta.findFirst({
                    where: {
                      eliminadoEn: null,
                      activa: true,
                      cobradorId: creador.id,
                    },
                    select: { id: true, cobradorId: true },
                  })
                : null;

            // La ruta que venga en la peticion manda: se ignoraba, y el
            // credito acababa sin ruta aunque quien lo creo dijera cual.
            const rutaDelPayload = String(data?.rutaId || '').trim();
            const rutaPedida = rutaDelPayload
              ? await tx.ruta.findFirst({
                  where: {
                    id: rutaDelPayload,
                    eliminadoEn: null,
                    activa: true,
                  },
                  select: {
                    id: true,
                    cobradorId: true,
                    supervisorId: true,
                    coordinadorId: true,
                  },
                })
              : null;
            rutaPedidaValida = rutaPedida?.id || null;

            /*
             * La ruta del payload no puede ser ajena. Sin esta guarda un
             * cobrador, supervisor o coordinador creaba el credito en la ruta
             * de otro Y le movia el cliente en la visita (la asignacion se
             * crea sola mas abajo), saltandose el ambito que si exigen
             * assignClient/moveClient. Mismo criterio que la lectura:
             * cobrador = su ruta o una donde tenga asignacion activa,
             * supervisor = las que supervisa, coordinador = las que coordina.
             */
            if (rutaPedida) {
              const rolCreador = String(creador.rol || '').toUpperCase();
              let alcanzaRuta = true;
              if (rolCreador === RolUsuario.COORDINADOR) {
                alcanzaRuta = rutaPedida.coordinadorId === creador.id;
              } else if (rolCreador === RolUsuario.SUPERVISOR) {
                alcanzaRuta = rutaPedida.supervisorId === creador.id;
              } else if (rolCreador === RolUsuario.COBRADOR) {
                alcanzaRuta =
                  rutaPedida.cobradorId === creador.id ||
                  !!(await tx.asignacionRuta.findFirst({
                    where: {
                      rutaId: rutaPedida.id,
                      cobradorId: creador.id,
                      activa: true,
                    },
                    select: { id: true },
                  }));
              }
              if (!alcanzaRuta) {
                throw new ForbiddenException(
                  'No tienes permiso para asignar créditos a una ruta que no te pertenece.',
                );
              }
            }

            const rutaIdAsignar =
              rutaPedida?.id ||
              rutaPreferida?.rutaId ||
              rutaPreferida?.ruta?.id ||
              rutaCobrador?.id;
            const cobradorIdAsignar =
              rutaPedida?.cobradorId ||
              rutaPreferida?.cobradorId ||
              rutaPreferida?.ruta?.cobradorId ||
              rutaCobrador?.cobradorId;

            if (rutaIdAsignar && cobradorIdAsignar) {
              rutaIdDelCredito = rutaIdAsignar;

              const asignacionExistente = await tx.asignacionRuta.findFirst({
                where: {
                  rutaId: rutaIdAsignar,
                  clienteId: cliente.id,
                  activa: true,
                },
                select: { id: true },
              });

              if (asignacionExistente?.id) {
                this.logger.log(
                  `[CREATE LOAN] Cliente ${cliente.id} ya tiene asignación activa en ruta ${rutaIdAsignar}. Se omite creación automática.`,
                );
              } else {
                const maxOrden = await tx.asignacionRuta.aggregate({
                  where: { rutaId: rutaIdAsignar, activa: true },
                  _max: { ordenVisita: true },
                });

                try {
                  const asignacionCreada = await tx.asignacionRuta.create({
                    data: {
                      rutaId: rutaIdAsignar,
                      clienteId: cliente.id,
                      cobradorId: cobradorIdAsignar,
                      fechaEspecifica: today,
                      ordenVisita: (maxOrden._max.ordenVisita || 0) + 1,
                      activa: true,
                    },
                  });
                  asignacionRutaTxId = asignacionCreada?.id || null;
                  asignacionRutaCreadaId = asignacionRutaTxId;
                  rutaIdAsignadaBroadcast = rutaIdAsignar;
                } catch (error) {
                  if (codigoDeError(error) === 'P2002') {
                    this.logger.warn(
                      `[CREATE LOAN] Asignación de ruta omitida por duplicado rutaId=${rutaIdAsignar}, clienteId=${cliente.id}`,
                    );
                  } else {
                    throw error;
                  }
                }
              }
            }
          }

          // La ruta la lleva el credito. Si arriba no se resolvio (por
          // ejemplo un credito que empieza en otra fecha), hereda la del
          // cliente, que es lo que antes se deducia solo.
          if (!data.esContado) {
            const rutaFinal =
              rutaIdDelCredito ||
              rutaPedidaValida ||
              cliente.asignacionesRuta?.find(
                (a) => a?.activa && a?.ruta?.activa && !a?.ruta?.eliminadoEn,
              )?.rutaId ||
              null;

            /*
             * NINGUN credito se guarda sin ruta. Es una regla del negocio.
             *
             * Aqui simplemente no se ponia: si no habia ruta que heredar, el
             * `if` no entraba y el credito quedaba con `rutaId` en NULL, sin
             * que nada lo dijera. Y un credito sin ruta no entra en la jornada
             * de nadie: no se cobra.
             *
             * Medido en la base de desarrollo antes de poner esto: 25 de 60
             * creditos vivos sin ruta, casi todos de articulo, y CINCO
             * clientes con 8, 4, 4, 3 y 3 creditos cada uno sin una sola ruta
             * —la mayoria ya EN_MORA—.
             *
             * La validacion de mas arriba («El credito debe quedar asignado a
             * una ruta») no alcanzaba: deja pasar al cobrador, y si su ruta
             * tampoco se resolvia, el credito nacia huerfano igual. Esta es la
             * ultima puerta, la que mira el resultado y no la intencion.
             */
            if (!rutaFinal) {
              throw new BadRequestException(
                'El credito no puede quedar sin ruta. Asigne el cliente a una ' +
                  'ruta activa, o indique la ruta al crear el credito.',
              );
            }

            await tx.prestamo.update({
              where: { id: prestamoTx.id },
              data: { rutaId: rutaFinal },
            });
          }

          const aprobacionTx = await tx.aprobacion.create({
            data: {
              tipoAprobacion: TipoAprobacion.NUEVO_PRESTAMO,
              idempotencyKey,
              referenciaId: prestamoTx.id,
              tablaReferencia: 'Prestamo',
              solicitadoPorId: data.creadoPorId,
              datosSolicitud: {
                numeroPrestamo: prestamoTx.numeroPrestamo,
                cliente: `${cliente.nombres} ${cliente.apellidos}`,
                cedula: String(cliente.dni),
                telefono: String(cliente.telefono),
                monto: safeNumber(prestamoTx.monto),
                montoTotal:
                  safeNumber(prestamoTx.monto) +
                  safeNumber(prestamoTx.interesTotal),
                interesTotal: safeNumber(prestamoTx.interesTotal),
                tipoAmortizacion: prestamoTx.tipoAmortizacion,
                cantidadCuotas: safeNumber(prestamoTx.cantidadCuotas),
                tasaInteres: safeNumber(prestamoTx.tasaInteres),
                tipo: String(data.tipoPrestamo),
                articulo: String(articuloNombre)
                  .replace(/&amp;/gi, '&')
                  .replace(/&lt;/gi, '<')
                  .replace(/&gt;/gi, '>'),
                valorArticulo: isFinanciamientoArticulo
                  ? safeNumber(precioArticuloTotal)
                  : safeNumber(prestamoTx.monto),
                cuotas: safeNumber(totalCuotasPrometidas),
                plazoMeses: numPlazoMeses,
                porcentaje: safeNumber(
                  isFinanciamientoArticulo ? 0 : tasaInteres,
                ),
                frecuenciaPago: String(data.frecuenciaPago),
                cuotaInicial: safeNumber(data.cuotaInicial),
                // Ver la nota de arriba: los tres alias se descartan por whitelist.
                notas: data.notas ? String(data.notas) : undefined,
                garantia: data.garantia ? String(data.garantia) : undefined,
                fechaInicio: prestamoTx.fechaInicio
                  ? formatBogotaOffsetIso(prestamoTx.fechaInicio)
                  : undefined,
                fechaPrimerCobro: data.fechaPrimerCobro
                  ? String(data.fechaPrimerCobro)
                  : undefined,
                esContado: !!data.esContado,
                esCarteraPrevia: !!data.esCarteraPrevia,
                idempotencyKey: idempotencyKey || null,
              },
              montoSolicitud: isFinanciamientoArticulo
                ? precioArticuloTotal
                : safeNumber(prestamoTx.monto),
              estado:
                data.esContado || esAutoAprobado
                  ? EstadoAprobacion.APROBADO
                  : EstadoAprobacion.PENDIENTE,
              aprobadoPorId:
                data.esContado || esAutoAprobado ? data.creadoPorId : undefined,
            },
          });
          await auditarSolicitudAprobacion(tx, aprobacionTx);

          const efectoTx =
            !esAutoAprobado && !data.esContado
              ? await tx.efectoProvisional.create({
                  data: {
                    aprobacionId: aprobacionTx.id,
                    tipoAccion: 'NUEVO_PRESTAMO',
                    tipoEntidad: 'Prestamo',
                    entidadId: prestamoTx.id,
                    estado: 'PENDIENTE_REVISION',
                    // Columna `Json?`: para dejarla en NULL Prisma pide DbNull.
                    // `null` compilaba solo porque el cliente era `any`.
                    snapshotAntes: Prisma.DbNull,
                    snapshotDespues: {
                      prestamo: {
                        id: prestamoTx.id,
                        estado: prestamoTx.estado,
                        estadoAprobacion: prestamoTx.estadoAprobacion,
                        saldoPendiente: prestamoTx.saldoPendiente,
                      },
                      cuotas: (prestamoTx.cuotas || []).map((cuota) => ({
                        id: cuota.id,
                        estado: cuota.estado,
                        monto: cuota.monto,
                        fechaVencimiento: cuota.fechaVencimiento,
                      })),
                    },
                    rollbackData: {
                      prestamoId: prestamoTx.id,
                      cuotaIds: (prestamoTx.cuotas || []).map(
                        (cuota) => cuota.id,
                      ),
                      productoId: prestamoTx.productoId || null,
                      // Cuantas unidades salieron, para que la reversion
                      // devuelva eso y no una.
                      cantidadProducto: unidadesDeJson(
                        prestamoTx.cantidadProducto,
                      ),
                      stockDescontado: !!impactoTx?.stockDescontado,
                      journalReferenceIds: impactoTx?.journalEntryIds || [],
                      journalEntryIds: impactoTx?.journalEntryIds || [],
                      transaccionIds: impactoTx?.transaccionIds || [],
                      cajaOrigenId: impactoTx?.cajaOrigenId || null,
                      montoDesembolsado: impactoTx?.montoDesembolsado || 0,
                      tipoPrestamo: prestamoTx.tipoPrestamo,
                      asignacionRutaId: asignacionRutaTxId,
                      estadoPrestamoInicial: prestamoTx.estado,
                      estadoAprobacionInicial: prestamoTx.estadoAprobacion,
                      estadoInicialPrestamo: prestamoTx.estado,
                      estadoInicialCuotas: (prestamoTx.cuotas || []).map(
                        (cuota) => ({
                          id: cuota.id,
                          estado: cuota.estado,
                          montoPagado: cuota.montoPagado || 0,
                          fechaPago: cuota.fechaPago || null,
                        }),
                      ),
                      usuarioSolicitanteId: data.creadoPorId,
                      rutaId:
                        data.rutaId ||
                        cliente.asignacionesRuta?.[0]?.rutaId ||
                        cliente.asignacionesRuta?.[0]?.ruta?.id ||
                        null,
                      cobradorId:
                        data.cobradorId ||
                        cliente.asignacionesRuta?.[0]?.cobradorId ||
                        cliente.asignacionesRuta?.[0]?.ruta?.cobradorId ||
                        null,
                      referenciaDesembolso:
                        impactoTx?.referenciaDesembolso || null,
                      referenciaCuotaInicial:
                        impactoTx?.referenciaCuotaInicial || null,
                    },
                    entidadesAfectadas: {
                      prestamoId: prestamoTx.id,
                      cuotaIds: (prestamoTx.cuotas || []).map(
                        (cuota) => cuota.id,
                      ),
                      aprobacionId: aprobacionTx.id,
                      asignacionRutaId: asignacionRutaTxId,
                    },
                    aplicadoPorId: data.creadoPorId,
                  },
                })
              : null;

          return {
            prestamo: prestamoTx,
            aprobacion: aprobacionTx,
            efectoProvisional: efectoTx,
          };
        });

      prestamoCreado = prestamo;
      aprobacionCreada = aprobacion;
      efectoProvisionalCreado = efectoProvisional;
      if (asignacionRutaCreadaId && rutaIdAsignadaBroadcast) {
        await this.runCreateLoanSideEffect(
          'broadcast asignación de ruta',
          () => {
            this.notificacionesGateway.broadcastRutasActualizadas({
              accion: 'ACTUALIZAR',
              rutaId: rutaIdAsignadaBroadcast,
              clienteId: cliente.id,
            });
          },
        );
      }

      this.logger.log(
        `Loan created successfully: ${prestamo.id}, requiereAprobacion: ${esAutoAprobado}`,
      );

      if (data.esContado && prestamo.cuotas && prestamo.cuotas.length > 0) {
        await this.prisma.pago.create({
          data: {
            // Este bloque estaba escrito contra columnas que `Pago` no tiene:
            // `registradoPorId` (es `cobradorId`), `montoPagado` (es `montoTotal`)
            // y `referenciaTx` (es `numeroReferencia`), y encima le faltaban dos
            // obligatorias, `numeroPago` y `clienteId`. Prisma lo rechazaba, asi
            // que el pago automatico de una venta de contado NUNCA se creo.
            // Compilaba porque el cliente de Prisma estaba tipado como `any`.
            numeroPago: this.generarNumeroTransaccion('PAG'),
            clienteId: prestamo.clienteId,
            prestamoId: prestamo.id,
            cobradorId: data.creadoPorId,
            montoTotal: montoTotal,
            fechaPago: new Date(),
            metodoPago: 'EFECTIVO',
            numeroReferencia: 'VENTA_CONTADO',
            notas: 'Pago íntegro automático por venta de contado',
            estadoSincronizacion: 'PENDIENTE',
            detalles: {
              // Los nombres de estas cuatro columnas estaban inventados:
              // `montoAsignado`, `montoCapitalAsignado`, `montoInteresAsignado` y
              // `moraAsignada` no existen en `DetallePago`, que tiene `monto`,
              // `montoCapital`, `montoInteres` y `montoInteresMora`. Prisma
              // rechazaba los argumentos, asi que el pago automatico de una venta
              // de contado no podia crearse. Compilaba porque el cliente de
              // Prisma estaba tipado como `any`, y `montoAsignado` no aparecia en
              // ningun otro sitio del proyecto.
              create: prestamo.cuotas.map((c) => ({
                cuotaId: c.id,
                monto: Number(c.monto),
                montoCapital: Number(c.montoCapital),
                montoInteres: Number(c.montoInteres),
                montoInteresMora: 0,
              })),
            },
          },
        });
      }

      if (!esAutoAprobado && !data.esContado) {
        try {
          await this.notificacionesService.notifyApprovers({
            titulo: isFinanciamientoArticulo
              ? 'Nuevo crédito de artículo requiere aprobación'
              : 'Nuevo préstamo requiere aprobación',
            mensaje: `${creador.nombres} ${creador.apellidos} solicitó un ${data.tipoPrestamo === TipoPrestamoDto.EFECTIVO ? 'préstamo' : 'crédito por un artículo'} para ${cliente.nombres} ${cliente.apellidos} por ${montoFinanciar.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}.`,
            tipo: 'PRESTAMO',
            entidad: 'Aprobacion',
            entidadId: aprobacion.id,
            metadata: this.buildPrestamoNotifMetadata({
              prestamo,
              data,
              cliente,
              cantidadCuotas,
              numPlazoMeses,
              articuloNombre,
              isFinanciamientoArticulo,
              precioArticuloTotal,
              safeNumber,
              interesTotal,
              tasaInteres,
            }),
          });
        } catch (error) {
          // No se corta la operacion principal por esto, pero se deja
          // registrado: en silencio nadie se entera de que fallo.
          this.logger.warn('No se pudo notificar el credito', error);
        }

        try {
          await this.notificacionesService.create({
            usuarioId: data.creadoPorId,
            titulo: 'Solicitud enviada',
            mensaje: isFinanciamientoArticulo
              ? 'Tu solicitud de crédito de artículo fue enviada con éxito y quedó pendiente de aprobación.'
              : 'Tu solicitud de préstamo fue enviada con éxito y quedó pendiente de aprobación.',
            tipo: 'INFORMATIVO',
            entidad: 'Aprobacion',
            entidadId: aprobacion.id,
            metadata: this.buildPrestamoNotifMetadata({
              prestamo,
              data,
              cliente,
              cantidadCuotas,
              numPlazoMeses,
              articuloNombre,
              isFinanciamientoArticulo,
              precioArticuloTotal,
              safeNumber,
              interesTotal,
              tasaInteres,
            }),
          });
        } catch (error) {
          // No se corta la operacion principal por esto, pero se deja
          // registrado: en silencio nadie se entera de que fallo.
          this.logger.warn('No se pudo notificar el credito', error);
        }
      }

      if (esAutoAprobado || data.esContado) {
        // Notificar a administradores sobre préstamo aprobado automáticamente o venta de contado
        const admins = await this.prisma.usuario.findMany({
          where: {
            rol: { in: [RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR] },
            estado: 'ACTIVO',
            id: { not: data.creadoPorId },
          },
        });

        for (const admin of admins) {
          await this.runCreateLoanSideEffect(
            `notificar administrador ${admin.id}`,
            () =>
              this.notificacionesService.create({
                usuarioId: admin.id,
                titulo: data.esContado
                  ? 'Nueva Venta de Contado'
                  : isFinanciamientoArticulo
                    ? 'Crédito de Artículo Aprobado Automáticamente'
                    : 'Préstamo Aprobado Automáticamente',
                mensaje: data.esContado
                  ? `${creador.nombres} realizó una venta de contado para ${cliente.nombres} ${cliente.apellidos} por ${montoFinanciar.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}`
                  : isFinanciamientoArticulo
                    ? `${creador.nombres} ${creador.apellidos} creó y aprobó automáticamente un crédito de artículo (${articuloNombre}) para ${cliente.nombres} ${cliente.apellidos} por ${montoFinanciar.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}`
                    : `${creador.nombres} ${creador.apellidos} creó y aprobó automáticamente un préstamo para ${cliente.nombres} ${cliente.apellidos} por ${montoFinanciar.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}`,
                tipo: 'SISTEMA',
                entidad: 'PRESTAMO',
                entidadId: prestamo.id,
                metadata: {
                  esContado: !!data.esContado,
                  articulo: String(articuloNombre).replace(/&amp;/gi, '&'),
                  valorArticulo: isFinanciamientoArticulo
                    ? safeNumber(precioArticuloTotal)
                    : safeNumber(prestamo.monto),
                  monto: safeNumber(prestamo.monto),
                  clienteId: cliente.id,
                  cliente:
                    `${cliente.nombres || ''} ${cliente.apellidos || ''}`.trim(),
                  nombreCliente:
                    `${cliente.nombres || ''} ${cliente.apellidos || ''}`.trim(),
                  clienteNombre:
                    `${cliente.nombres || ''} ${cliente.apellidos || ''}`.trim(),
                  cedula: String(cliente.dni || ''),
                  dni: String(cliente.dni || ''),
                  telefono: String(cliente.telefono || ''),
                  numeroPrestamo: prestamo.numeroPrestamo,
                  cuotas: safeNumber(totalCuotasPrometidas),
                  plazoMeses: numPlazoMeses,
                  frecuenciaPago: String(data.frecuenciaPago),
                  cuotaInicial: safeNumber(data.cuotaInicial),
                  notas: String(data.notas || ''),
                  fechaInicio: prestamo.fechaInicio
                    ? formatBogotaOffsetIso(prestamo.fechaInicio)
                    : undefined,
                  fecha: prestamo.fechaInicio
                    ? formatBogotaOffsetIso(prestamo.fechaInicio)
                    : undefined, // Duplicado para compatibilidad
                  montoTotal: montoFinanciar + interesTotal,
                  interesTotal: safeNumber(interesTotal),
                  tasaInteres: safeNumber(tasaInteres),
                  totalAPagar: montoFinanciar + interesTotal,
                  totalPagar: montoFinanciar + interesTotal,
                },
              }),
          );
        }

        // Enviar notificaciones push a administradores
        await this.runCreateLoanSideEffect('push administradores', () =>
          this.pushService.sendPushNotification({
            title: data.esContado
              ? 'Nueva Venta de Contado'
              : isFinanciamientoArticulo
                ? 'Crédito de Artículo Aprobado Automáticamente'
                : 'Préstamo Aprobado Automáticamente',
            body: data.esContado
              ? `${creador.nombres} ${creador.apellidos} realizó una venta de contado (${articuloNombre}) por ${montoFinanciar.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}`
              : `${creador.nombres} ${creador.apellidos} creó y aprobó un ${isFinanciamientoArticulo ? `crédito de artículo (${articuloNombre})` : 'préstamo'} por ${montoFinanciar.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}`,
            roleFilter: ['ADMIN', 'SUPER_ADMINISTRADOR'],
            data: {
              type: 'PRESTAMO_APROBADO',
              prestamoId: prestamo.id,
              numeroPrestamo: prestamo.numeroPrestamo,
            },
          }),
        );

        // Notificar al creador
        await this.runCreateLoanSideEffect('notificar creador aprobado', () =>
          this.notificacionesService.create({
            usuarioId: data.creadoPorId,
            titulo: data.esContado
              ? 'Venta de Contado Registrada'
              : isFinanciamientoArticulo
                ? 'Crédito Creado y Aprobado'
                : 'Préstamo Creado y Aprobado',
            mensaje: data.esContado
              ? `La venta de contado ${prestamo.numeroPrestamo} ha sido registrada exitosamente.`
              : isFinanciamientoArticulo
                ? `El crédito de artículo ${prestamo.numeroPrestamo} ha sido creado y aprobado automáticamente.`
                : `El préstamo ${prestamo.numeroPrestamo} ha sido creado y aprobado automáticamente.`,
            tipo: 'EXITO',
            entidad: 'PRESTAMO',
            entidadId: prestamo.id,
          }),
        );

        // Enviar notificación push al creador
        await this.runCreateLoanSideEffect('push creador aprobado', () =>
          this.pushService.sendPushNotification({
            title: data.esContado
              ? 'Venta de Contado Registrada'
              : isFinanciamientoArticulo
                ? 'Crédito Creado y Aprobado'
                : 'Préstamo Creado y Aprobado',
            body: data.esContado
              ? `Tu venta de contado ${prestamo.numeroPrestamo} ha sido registrada exitosamente.`
              : isFinanciamientoArticulo
                ? `Tu crédito de artículo ${prestamo.numeroPrestamo} ha sido creado y aprobado automáticamente.`
                : `Tu préstamo ${prestamo.numeroPrestamo} ha sido creado y aprobado automáticamente.`,
            userId: data.creadoPorId,
            data: {
              type: 'PRESTAMO_CREADO',
              prestamoId: prestamo.id,
              numeroPrestamo: prestamo.numeroPrestamo,
            },
          }),
        );
      } else {
        /* 
        // Notificar a coordinadores, admins y superadmins para aprobación
        await this.notificacionesService.notifyApprovers({
          titulo: 'Nuevo Préstamo Requiere Aprobación',
          mensaje: `El usuario ${creador.nombres} ${creador.apellidos} ha solicitado un ${data.tipoPrestamo === TipoPrestamoDto.EFECTIVO ? 'préstamo en efectivo' : 'crédito por un artículo'} para ${cliente.nombres} ${cliente.apellidos} por valor de ${montoFinanciar.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}`,
          tipo: 'APROBACION',
          entidad: 'Aprobacion',
          entidadId: aprobacion.id,
          metadata: {
             // ... [Omitido para no generar ruido de notificaciones de aprobación]
          },
        });
        */

        // Enviar notificaciones push a aprobadores principales.
        await this.runCreateLoanSideEffect('push aprobadores aprobación', () =>
          this.pushService.sendPushNotification({
            title: isFinanciamientoArticulo
              ? 'Nuevo Crédito de Artículo Requiere Aprobación'
              : 'Nuevo Préstamo Requiere Aprobación',
            body: `${creador.nombres} ${creador.apellidos} ha solicitado un ${data.tipoPrestamo === TipoPrestamoDto.EFECTIVO ? 'préstamo' : 'crédito de artículo'} por ${montoFinanciar.toLocaleString('es-CO', { style: 'currency', currency: 'COP' })}`,
            roleFilter: ['COORDINADOR', 'ADMIN', 'SUPER_ADMINISTRADOR'],
            data: {
              type: 'PRESTAMO_PENDIENTE',
              prestamoId: prestamo.id,
              numeroPrestamo: prestamo.numeroPrestamo,
            },
          }),
        );

        // Notificar al creador
        await this.runCreateLoanSideEffect('notificar creador pendiente', () =>
          this.notificacionesService.create({
            usuarioId: data.creadoPorId,
            titulo: 'Préstamo Solicitado Exitosamente',
            mensaje: `Tu solicitud de préstamo ${prestamo.numeroPrestamo} ha sido creada exitosamente y está pendiente de aprobación.`,
            tipo: 'EXITO',
            entidad: 'PRESTAMO',
            entidadId: prestamo.id,
          }),
        );
      }

      // Auditoría
      await this.runCreateLoanSideEffect('auditoría creación préstamo', () =>
        this.auditService.create({
          usuarioId: data.creadoPorId,
          accion: 'CREAR_PRESTAMO',
          entidad: 'Prestamo',
          entidadId: prestamo.id,
          datosNuevos: {
            numeroPrestamo: prestamo.numeroPrestamo,
            clienteId: prestamo.clienteId,
            tipoPrestamo: prestamo.tipoPrestamo,
            monto: prestamo.monto,
            plazoMeses: prestamo.plazoMeses,
            frecuenciaPago: prestamo.frecuenciaPago,
            rutaId: prestamo.rutaId || null,
            autoAprobado: esAutoAprobado,
          },
          metadata: { notas: data.notas || null },
        }),
      );

      await this.runCreateLoanSideEffect('broadcast préstamos', () => {
        this.notificacionesGateway.broadcastPrestamosActualizados({
          accion: 'CREAR',
          prestamoId: prestamo.id,
        });
        this.notificacionesGateway.broadcastDashboardsActualizados({});
      });

      return {
        ...prestamo,
        mensaje: esAutoAprobado
          ? 'Préstamo creado y aprobado automáticamente.'
          : 'Préstamo creado exitosamente. Pendiente de aprobación.',
        requiereAprobacion: !esAutoAprobado,
      };
    } catch (error) {
      this.logger.error('Error creating loan:', error);
      if (prestamoCreado?.id && aprobacionCreada?.id) {
        this.logger.error(
          `[CREATE LOAN] Recuperando respuesta exitosa: préstamo ${prestamoCreado.id} y aprobación ${aprobacionCreada.id} ya fueron creados antes del error.`,
          error instanceof Error ? error.stack : String(error),
        );

        return {
          ...prestamoCreado,
          mensaje: esAutoAprobadoFinal
            ? 'Préstamo creado y aprobado automáticamente.'
            : 'Préstamo creado exitosamente. Pendiente de aprobación.',
          requiereAprobacion: !esAutoAprobadoFinal,
          aprobacionId: aprobacionCreada.id,
          efectoProvisionalId: efectoProvisionalCreado?.id || null,
          warning:
            'La operación principal fue creada, pero falló una tarea secundaria posterior.',
        };
      }
      throw error;
    }
  }

  /**
   * Archivar préstamo como pérdida y agregar cliente a blacklist
   */
  async archiveLoan(
    prestamoId: string,
    data: {
      motivo: string;
      notas?: string;
      archivarPorId: string;
      actorRol?: string;
    },
  ) {
    const prestamo = await this.prisma.prestamo.findUnique({
      where: { id: prestamoId },
      include: {
        cliente: true,
        ruta: {
          select: { supervisorId: true, cobradorId: true, coordinadorId: true },
        },
      },
    });

    if (!prestamo) {
      throw new NotFoundException('Préstamo no encontrado');
    }

    /*
     * El endpoint admite SUPERVISOR y hasta aqui no se comprobaba de quien
     * era la ruta: cambiando el id en la URL podia dar de baja como PERDIDA
     * —castigo de cartera y cliente a lista negra— un credito de una ruta
     * que no supervisa. La lectura ya esta acotada por
     * `alcanceLecturaCreditos`; la escritura necesita la misma frontera.
     * El COORDINADOR tampoco estaba acotado: la misma baja sobre rutas de
     * otro coordinador.
     */
    const rolActor = String(data.actorRol || '').toUpperCase();
    if (
      rolActor === RolUsuario.SUPERVISOR &&
      prestamo.ruta?.supervisorId !== data.archivarPorId
    ) {
      throw new ForbiddenException(
        'No tienes permiso para archivar créditos de esta ruta.',
      );
    }
    if (
      rolActor === RolUsuario.COORDINADOR &&
      prestamo.ruta?.coordinadorId !== data.archivarPorId
    ) {
      throw new ForbiddenException(
        'No tienes permiso para archivar créditos de esta ruta.',
      );
    }

    if (prestamo.estado === 'PERDIDA') {
      if (String(prestamo.tipoPrestamo || '').toUpperCase() !== 'ARTICULO') {
        throw new BadRequestException(
          'Este préstamo ya está archivado como pérdida',
        );
      }

      await this.prisma.$transaction(async (tx) => {
        await reversarImpactoContableArticuloArchivado(
          tx,
          prestamo,
          data.archivarPorId,
          this.ledgerService,
        );
      });

      return {
        message: 'Préstamo ya archivado; reversa contable verificada',
        prestamoId,
        clienteId: prestamo.clienteId,
        montoPerdida: Number(prestamo.saldoPendiente),
      };
    }

    // Realizar operaciones en transacción
    await this.prisma.$transaction(async (tx) => {
      // El préstamo se bloquea y se relee dentro de la transacción: un pago
      // que confirme en medio cambia saldoPendiente/estado, y el castigo se
      // haría sobre cifras viejas (dinero ya cobrado dado por perdido).
      await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${prestamoId} FOR UPDATE`;
      const fresco = await tx.prestamo.findUniqueOrThrow({
        where: { id: prestamoId },
        include: { cliente: true },
      });
      if (fresco.estado === 'PERDIDA') {
        throw new BadRequestException(
          'Este préstamo ya está archivado como pérdida',
        );
      }

      // 1. Marcar préstamo como PERDIDA
      await tx.prestamo.update({
        where: { id: prestamoId },
        data: {
          estado: 'PERDIDA',
          eliminadoEn: new Date(),
        },
      });

      // El motivo de la baja queda en el seguimiento del cliente.
      await anexarSeguimientoPrestamo(tx, prestamoId, {
        autorId: data.archivarPorId,
        accion: 'Crédito archivado como pérdida',
        detalle: data.motivo,
      });

      // La baja por pérdida tiene un solo conjunto de efectos, compartido
      // con deleteLoan y la aprobación BAJA_POR_PERDIDA: reversa del artículo
      // (si aplica), castigo de cartera y recálculo del riesgo del cliente.
      await aplicarEfectosBajaPorPerdida(
        tx,
        fresco,
        data.archivarPorId,
        this.ledgerService,
      );

      // 2. Marcar aprobaciones pendientes como RECHAZADAS (específicamente las de este préstamo)
      await tx.aprobacion.updateMany({
        where: {
          referenciaId: prestamoId,
          estado: 'PENDIENTE',
        },
        data: {
          estado: 'RECHAZADO',
          comentarios: `Archivado automáticamente: ${data.motivo}`,
          revisadoEn: new Date(),
        },
      });

      // 3. Registrar en auditoría
      await this.auditService.create({
        usuarioId: data.archivarPorId,
        accion: 'ARCHIVAR_PRESTAMO',
        entidad: 'Prestamo',
        entidadId: prestamoId,
        datosAnteriores: {
          estado: fresco.estado,
          numeroPrestamo: fresco.numeroPrestamo,
          nombres: fresco.cliente.nombres,
          apellidos: fresco.cliente.apellidos,
        },
        datosNuevos: { estado: 'PERDIDA', motivo: data.motivo },
      });

      // 4. Notificar (opcional - puede fallar si el servicio no tiene el método)
      try {
        await tx.notificacion.create({
          data: {
            usuarioId: data.archivarPorId,
            titulo: 'Cuenta Archivada',
            mensaje: `Préstamo ${prestamo.numeroPrestamo} archivado como pérdida.`,
            tipo: 'ALERTA',
            entidad: 'Prestamo',
            entidadId: prestamoId,
          },
        });
      } catch (err) {
        // Ignorar error de notificación
      }
    });

    try {
      const asignacion = await this.prisma.asignacionRuta.findFirst({
        where: { clienteId: prestamo.clienteId, activa: true },
        select: { ruta: { select: { cobradorId: true } } },
      });

      const cobradorId = asignacion?.ruta?.cobradorId;
      if (cobradorId) {
        await this.notificacionesService.create({
          usuarioId: cobradorId,
          titulo: `Cuenta gestionada — Reportada como pérdida (${prestamo.numeroPrestamo})`,
          mensaje: `El cliente ${prestamo.cliente.nombres} ${prestamo.cliente.apellidos} fue gestionado en Cuentas Vencidas y se reportó como pérdida.${data.motivo ? ` Motivo: ${data.motivo}` : ''}`,
          tipo: 'ADVERTENCIA',
          entidad: 'Prestamo',
          entidadId: prestamoId,
          metadata: {
            tipo: 'GESTION_VENCIDA',
            decision: 'CASTIGAR',
            prestamoId,
            clienteId: prestamo.clienteId,
            numeroPrestamo: prestamo.numeroPrestamo,
            motivo: data.motivo,
            archivarPorId: data.archivarPorId,
          },
        });
      }
    } catch {
      // no interrumpir
    }

    return {
      message: 'Préstamo archivado exitosamente',
      prestamoId,
      clienteId: prestamo.clienteId,
      montoPerdida: Number(prestamo.saldoPendiente),
    };
  }

  /**
   * ADMIN: Corrige cálculos de intereses en préstamos existentes.
   * Recalcula el interés total basándose en Interés Simple Correcto (Capital * Tasa * PlazoMeses / 100).
   * Ajusta el saldo pendiente y distribuye la diferencia en las cuotas pendientes.
   */
  async fixInterestCalculations() {
    this.logger.log('Iniciando corrección masiva de intereses...');
    const results = {
      processed: 0,
      corrected: 0,
      details: [] as string[],
    };

    // 1. Obtener préstamos activos con interés SIMPLE
    const loans = await this.prisma.prestamo.findMany({
      where: {
        tipoAmortizacion: TipoAmortizacion.INTERES_SIMPLE,
        estado: { in: [EstadoPrestamo.ACTIVO, EstadoPrestamo.EN_MORA] },
      },
      include: {
        cuotas: true,
      },
    });

    results.processed = loans.length;

    for (const loan of loans) {
      // Ordenar cuotas en memoria para evitar fallos de driver con orderBy en include
      loan.cuotas.sort((a, b) => a.numeroCuota - b.numeroCuota);

      try {
        const capital = Number(loan.monto);
        const tasaMensual = Number(loan.tasaInteres);

        // El plazo guardado es entero porque la columna es Int, pero el
        // interés se calcula con el plazo exacto, que puede ser fraccionario:
        // 45 cuotas diarias son 1,5 meses, no 2.
        //
        // Tomar el guardado hacía que esta rutina "corrigiera" hacia arriba
        // créditos que estaban bien. Un crédito de 1.200.000 al 20% a 45 días
        // pasaba de 360.000 de interés a 480.000, y esos 120.000 se repartían
        // entre las cuotas sin pagar. En cada arranque del backend.
        let plazoMeses = this.recuperarPlazoExacto(loan);
        if (!plazoMeses || plazoMeses === 0) {
          const factor =
            CUOTAS_POR_MES_LOANS[
              String(loan.frecuenciaPago || '').toUpperCase()
            ] ?? 30;
          plazoMeses = loan.cantidadCuotas / factor;
        }

        // La misma fórmula que usa la creación del crédito: se multiplica todo
        // y se divide al final, en pesos enteros. Dividir la tasa primero deja
        // un residuo de coma flotante que cae para el otro lado al redondear.
        const interesCorrecto = Math.round(
          (capital * tasaMensual * Math.max(1, plazoMeses)) / 100,
        );
        const interesActual = Number(loan.interesTotal);

        // Verificar discrepancia significativa (> $100 pesos)
        if (
          interesCorrecto > interesActual &&
          interesCorrecto - interesActual > 100
        ) {
          const diferenciaInteres = interesCorrecto - interesActual;

          this.logger.log(
            `Corrigiendo Préstamo ${loan.numeroPrestamo}: Interés Actual ${interesActual} -> Nuevo ${interesCorrecto} (Dif: ${diferenciaInteres})`,
          );

          // Calcular deuda total previa y pagado
          const deudaTotalVieja =
            Number(loan.monto) + Number(loan.interesTotal);
          const pagado = deudaTotalVieja - Number(loan.saldoPendiente);

          // Nuevo saldo pendiente (Capital + NuevoInteres - Pagado)
          const nuevoMontoTotal = Number(loan.monto) + interesCorrecto;
          const nuevoSaldoPendiente = nuevoMontoTotal - pagado;

          // Ajustar cuotas NO pagadas totalmente (PENDIENTE, PARCIAL, VENCIDA)
          const cuotasAjustables = loan.cuotas.filter(
            (c) =>
              c.estado === 'PENDIENTE' ||
              c.estado === 'PARCIAL' ||
              c.estado === 'VENCIDA',
          );

          // El crédito y sus cuotas se ajustan juntos, o no se ajusta nada.
          //
          // Eran escrituras sueltas: el préstamo primero y luego una cuota por
          // iteración. Si fallaba a mitad del reparto, el crédito se quedaba con
          // el interés nuevo y solo algunas cuotas con su parte, así que la suma
          // de las cuotas dejaba de ser la deuda. Y no se arreglaba en la
          // siguiente corrida: la condición de entrada compara `interesCorrecto`
          // con `interesTotal`, que ya estaría corregido, de modo que el crédito
          // no vuelve a entrar nunca y la diferencia queda para siempre.
          //
          // El `catch` de fuera sigue valiendo para que un crédito malo no pare
          // la tanda; ahora ese crédito queda intacto en vez de a medias.
          await this.prisma.$transaction(
            async (tx) => {
              // Actualizar préstamo
              await tx.prestamo.update({
                where: { id: loan.id },
                data: {
                  interesTotal: interesCorrecto,
                  saldoPendiente: nuevoSaldoPendiente,
                },
              });

              if (cuotasAjustables.length > 0) {
                // En pesos enteros, y el residuo a la última cuota: repartir con
                // decimales dejaba centavos que no existen, y truncar cada parte
                // por separado perdía pesos del ajuste.
                const ajustePorCuota = Math.floor(
                  diferenciaInteres / cuotasAjustables.length,
                );
                const residuo =
                  diferenciaInteres - ajustePorCuota * cuotasAjustables.length;

                for (let i = 0; i < cuotasAjustables.length; i++) {
                  const esUltima = i === cuotasAjustables.length - 1;
                  const ajuste = esUltima
                    ? ajustePorCuota + residuo
                    : ajustePorCuota;
                  if (ajuste === 0) continue;
                  await tx.cuota.update({
                    where: { id: cuotasAjustables[i].id },
                    data: {
                      montoInteres: { increment: ajuste },
                      monto: { increment: ajuste },
                    },
                  });
                }
              }
            },
            { maxWait: 15_000, timeout: 60_000 },
          );

          results.corrected++;
          results.details.push(
            `Préstamo ${loan.numeroPrestamo}: Ajuste de +${diferenciaInteres}`,
          );
        }
      } catch (error) {
        this.logger.error(
          `Error corrigiendo préstamo ${loan.numeroPrestamo}: ${error}`,
        );
      }
    }

    return results;
  }

  // ── FLUJO DE APROBACIÓN DE REPROGRAMACIONES ─────────────────────────────────

  /**
   * El COBRADOR solicita reprogramar una cuota. Se aplica inmediatamente,
   * se registra como Aprobacion en estado PENDIENTE y se notifica a los aprobadores.
   * Valida los límites de días: semanal ≤6 días, quincenal ≤14 días.
   */
  async solicitarReprogramacion(data: {
    prestamoId: string;
    cuotaId?: string;
    nuevaFecha: string;
    motivo: string;
    fechaOperativaRuta?: string;
    origenGestion?: 'CIERRE_PENDIENTE';
    idempotencyKey?: string;
    solicitadoPorId: string;
    actorRol?: string;
  }) {
    const idempotencyKey = this.normalizeIdempotencyKey(data.idempotencyKey);
    if (idempotencyKey) {
      const aprobacionExistente = await this.prisma.aprobacion.findUnique({
        where: { idempotencyKey },
      });

      if (aprobacionExistente) {
        return {
          ...aprobacionExistente,
          idempotentReplay: true,
        };
      }
    }

    const prestamo = await this.prisma.prestamo.findUnique({
      where: { id: data.prestamoId },
      include: {
        cliente: true,
        cuotas: {
          where: data.cuotaId
            ? { id: data.cuotaId }
            : { estado: { not: 'PAGADA' } },
          orderBy: { numeroCuota: 'asc' },
          include: {
            extension: { select: { id: true, nuevaFechaVencimiento: true } },
          },
        },
      },
    });
    if (!prestamo) throw new NotFoundException('Préstamo no encontrado');

    /*
     * La reprogramación se aplica en el acto (la aprobación es para poder
     * revertirla), así que el perímetro tiene que ser el mismo que el de la
     * lectura: un cobrador o supervisor solo toca créditos de SUS rutas.
     * Antes el endpoint recibía solo `solicitadoPorId` y cualquier cobrador
     * movía cuotas de la ruta de otro.
     */
    const permitidos = await this.prestamosBajoJurisdiccion(
      [prestamo.id],
      { id: data.solicitadoPorId, rol: data.actorRol as RolUsuario },
    );
    if (permitidos !== null && !permitidos.has(prestamo.id)) {
      throw new ForbiddenException(
        'No tienes permiso para reprogramar cuotas de este crédito.',
      );
    }

    /*
     * La vigente es donde el cliente está pagando: la última cuota no
     * pagada que ya tiene abonos; si ninguna tiene, la primera por
     * vencimiento efectivo —la regla de «cuota actual» del expediente—.
     * Reprogramar una cuota lejana no le sirve al que ya va en la 19.
     */
    const conAbonos = prestamo.cuotas.filter(
      (c) => Number(c.montoPagado ?? 0) > 0 || c.fechaPago != null,
    );
    const cuota = data.cuotaId
      ? prestamo.cuotas[0]
      : (conAbonos.at(-1) ??
        [...prestamo.cuotas].sort(
          (a, b) =>
            (a.fechaVencimientoProrroga ?? a.fechaVencimiento).getTime() -
            (b.fechaVencimientoProrroga ?? b.fechaVencimiento).getTime(),
        )[0]);
    if (!cuota) throw new NotFoundException('Cuota no encontrada');
    if (cuota.estado === 'PAGADA') {
      throw new BadRequestException('La cuota ya fue pagada');
    }

    const { startDate: hoyLocal } = getBogotaStartEndOfDay(new Date());

    // Normalizar y validar la nuevaFecha enviada por el frontend
    let nuevaFechaStr = data.nuevaFecha.includes('T')
      ? data.nuevaFecha.split('T')[0]
      : data.nuevaFecha;

    // Si la fecha viene en formato DD/MM/YYYY, convertirla a YYYY-MM-DD
    const ddmmyyyy = nuevaFechaStr.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (ddmmyyyy) {
      const [, dd, mm, yyyy] = ddmmyyyy;
      nuevaFechaStr = `${yyyy}-${mm}-${dd}`;
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(nuevaFechaStr)) {
      throw new BadRequestException(
        'nuevaFecha inválida. Debe usar formato YYYY-MM-DD o DD/MM/YYYY.',
      );
    }

    const nuevaFechaObj = new Date(`${nuevaFechaStr}T12:00:00-05:00`);
    if (Number.isNaN(nuevaFechaObj.getTime())) {
      throw new BadRequestException(
        'nuevaFecha inválida. Debe usar formato YYYY-MM-DD o DD/MM/YYYY.',
      );
    }

    // Los días se cuentan entre INICIOS de día, no entre la fecha nueva al
    // mediodía y el inicio de hoy.
    //
    // `nuevaFechaObj` se construye a las 12:00 porque es la hora que se guarda en
    // la cuota, y restarle el inicio de hoy daba N + 0,5 días para una fecha N
    // días adelante. `Math.round` lo subía a N + 1, así que TODOS los límites de
    // abajo quedaban un día más estrictos de lo escrito: con SEMANAL en 6 se
    // permitían 5 días, y la regla del contrato dice «un día antes de la semana»,
    // o sea 6. Medido: pedir +6 días daba `diasDesdeHoy = 7`.
    const { startDate: inicioNuevaFecha } =
      getBogotaStartEndOfDayFromKey(nuevaFechaStr);
    const diasDesdeHoy = Math.round(
      (inicioNuevaFecha.getTime() - hoyLocal.getTime()) / 86_400_000,
    );

    // Cuántos días adelante se puede mover una cuota, por frecuencia. La regla es
    // que la cuota reprogramada NO pase del período en curso: un día antes de que
    // toque la siguiente. De ahí 6 para semanal y 14 para quincenal.
    const limiteDias: Record<string, number> = {
      SEMANAL: 6,
      QUINCENAL: 14,
      MENSUAL: 30,
      DIARIO: 8,
    };
    const limite = limiteDias[prestamo.frecuenciaPago] ?? 30;
    if (diasDesdeHoy > limite) {
      throw new BadRequestException(
        `La reprogramación para créditos ${prestamo.frecuenciaPago.toLowerCase()} no puede exceder ${limite} días desde hoy`,
      );
    }
    if (diasDesdeHoy < 0) {
      throw new BadRequestException(
        'La nueva fecha no puede ser anterior a la fecha actual',
      );
    }

    /*
     * Reprogramar es mover la cuota vigente a otra fecha dentro del tope
     * de la frecuencia —incluida una vigente de vencimiento futuro, que es
     * justo el caso de cartera histórica—. Para corregir el calendario al
     * pasado está la corrección administrativa de fecha.
     */

    const fechaOperativaRuta = this.parseFechaOperativaReprogramacionKey(
      data.fechaOperativaRuta,
    );
    if (data.origenGestion === 'CIERRE_PENDIENTE' && !fechaOperativaRuta) {
      throw new BadRequestException(
        'fechaOperativaRuta es requerida para reprogramaciones desde cierre pendiente',
      );
    }
    const fechaGestionOriginal =
      fechaOperativaRuta || getBogotaDayKey(new Date());

    const contextoRegularizacion =
      data.origenGestion === 'CIERRE_PENDIENTE'
        ? {
            fechaOperativaRuta,
            origenGestion: data.origenGestion,
            contexto: 'REPROGRAMACION_DESDE_CIERRE_PENDIENTE',
          }
        : {};

    // Aplicar reprogramación inmediatamente y crear registros
    const resultado = await this.prisma.$transaction(async (tx) => {
      // 1. Obtener información inicial para rollback
      const asignacionActiva = await tx.asignacionRuta.findFirst({
        where: { clienteId: prestamo.clienteId, activa: true },
        select: { rutaId: true },
      });
      const rutaIdOriginal = asignacionActiva?.rutaId;

      // 2. Obtener estado anterior de RegistroVisita si existe
      let registroVisitaAnterior = null;
      if (
        fechaOperativaRuta &&
        rutaIdOriginal &&
        tx.registroVisita?.findUnique
      ) {
        registroVisitaAnterior = await tx.registroVisita.findUnique({
          where: {
            rutaId_clienteId_fechaVisita: {
              rutaId: rutaIdOriginal,
              clienteId: prestamo.clienteId,
              fechaVisita: fechaOperativaRuta,
            },
          },
        });
      }

      // 2. Actualizar cuota inmediatamente. Si estaba VENCIDA y la nueva fecha
      // no ha pasado, deja de estar vencida: sin el cambio de estado quedaba
      // 'VENCIDA' para siempre y los listados que filtran por estado (cuentas
      // vencidas, intereses de mora, alertas) la seguían contando como mora
      // aunque la mora y el riesgo —que son por fecha— ya no la vieran.
      //
      // La lectura de `cuota` es previa a la transacción: un pago que confirme
      // en medio dejaría la cuota cobrada resucitada como PENDIENTE (lost
      // update). Se bloquea primero el préstamo —mismo orden que el pago, que
      // lo bloquea FOR UPDATE— y luego la cuota, y se relee el estado real.
      await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${prestamo.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "cuotas" WHERE id = ${cuota.id} FOR UPDATE`;
      const cuotaBloqueada = await tx.cuota.findUniqueOrThrow({
        where: { id: cuota.id },
        select: { estado: true },
      });
      if (cuotaBloqueada.estado === 'PAGADA') {
        throw new BadRequestException(
          'La cuota ya fue pagada; no se puede reprogramar.',
        );
      }
      /*
       * La fecha que manda es la EFECTIVA: si la cuota tiene prórroga, el
       * vencimiento visible es `fechaVencimientoProrroga` y escribir
       * `fechaVencimiento` no movería nada en pantalla — la misma regla que
       * `corregirFechaCuota`. La ExtensionPago que respalda la prórroga se
       * actualiza con ella.
       */
      const mueveProrroga = Boolean(cuota.fechaVencimientoProrroga);
      const cuotaActualizada = await tx.cuota.update({
        where: { id: cuota.id },
        data: {
          ...(mueveProrroga
            ? { fechaVencimientoProrroga: nuevaFechaObj }
            : { fechaVencimiento: nuevaFechaObj }),
          ...(cuotaBloqueada.estado === 'VENCIDA'
            ? { estado: 'PENDIENTE' }
            : {}),
        },
      });
      if (mueveProrroga && cuota.extension) {
        await tx.extensionPago.update({
          where: { id: cuota.extension.id },
          data: { nuevaFechaVencimiento: nuevaFechaObj },
        });
      }

      /*
       * `fechaFin` es el vencimiento general del crédito y sigue al máximo
       * vencimiento efectivo de las cuotas (misma regla que
       * `corregirFechaCuota`): mover la última cuota lo cambia y dejarlo
       * viejo desalineaba el expediente.
       */
      const cuotasVencimientos = await tx.cuota.findMany({
        where: { prestamoId: prestamo.id },
        select: { fechaVencimiento: true, fechaVencimientoProrroga: true },
      });
      const fechaFinReprogramada = cuotasVencimientos.length
        ? new Date(
            Math.max(
              ...cuotasVencimientos.map((c) =>
                (c.fechaVencimientoProrroga ?? c.fechaVencimiento).getTime(),
              ),
            ),
          )
        : null;
      if (
        fechaFinReprogramada &&
        fechaFinReprogramada.getTime() !== prestamo.fechaFin?.getTime()
      ) {
        await tx.prestamo.update({
          where: { id: prestamo.id },
          data: {
            fechaFin: fechaFinReprogramada,
            estadoSincronizacion: 'PENDIENTE',
          },
        });
      }

      // La cuota pudo ser la única vencida del crédito: el estado del préstamo
      // y el riesgo del cliente se resincronizan aquí, no en la corrida de
      // las 6 a. m.
      await this.resincronizarEstadoTrasReprogramacion(
        tx,
        prestamo.id,
        prestamo.clienteId,
        prestamo.estado,
      );

      // 2. Manejar registro de visita si es cierre pendiente
      if (data.origenGestion === 'CIERRE_PENDIENTE') {
        if (!fechaOperativaRuta) {
          throw new BadRequestException(
            'fechaOperativaRuta es requerida para reprogramaciones desde cierre pendiente',
          );
        }

        const asignacionActiva = await tx.asignacionRuta.findFirst({
          where: { clienteId: prestamo.clienteId, activa: true },
          select: {
            rutaId: true,
            cobradorId: true,
            ruta: { select: { cobradorId: true } },
          },
        });

        if (!asignacionActiva?.rutaId) {
          throw new BadRequestException(
            'No existe una ruta activa válida para esta regularización',
          );
        }

        const jornadaPendiente = await tx.rutaJornada.findFirst({
          where: {
            rutaId: asignacionActiva.rutaId,
            fechaOperativa: fechaOperativaRuta,
            estado: 'PENDIENTE_CIERRE',
          },
          select: { id: true, rutaId: true, fechaOperativa: true },
        });

        if (!jornadaPendiente) {
          throw new BadRequestException(
            'No existe una jornada pendiente válida para esta regularización',
          );
        }

        const cobradorGestionId =
          asignacionActiva.cobradorId ||
          asignacionActiva.ruta?.cobradorId ||
          data.solicitadoPorId;

        await tx.registroVisita.upsert({
          where: {
            rutaId_clienteId_fechaVisita: {
              rutaId: asignacionActiva.rutaId,
              clienteId: prestamo.clienteId,
              fechaVisita: fechaOperativaRuta,
            },
          },
          create: {
            rutaId: asignacionActiva.rutaId,
            clienteId: prestamo.clienteId,
            prestamoId: prestamo.id,
            cobradorId: cobradorGestionId,
            registradoPorId: data.solicitadoPorId || null,
            fechaVisita: fechaOperativaRuta,
            estadoVisita: 'reprogramado',
            notas: `Reprogramación solicitada desde cierre pendiente: ${data.motivo || 'Sin motivo'}`,
          },
          update: {
            prestamoId: prestamo.id,
            cobradorId: cobradorGestionId,
            registradoPorId: data.solicitadoPorId || null,
            estadoVisita: 'reprogramado',
            notas: `Reprogramación solicitada desde cierre pendiente: ${data.motivo || 'Sin motivo'}`,
          },
        });
      }

      // 3. Crear solicitud de aprobación
      const aprobacion = await tx.aprobacion.create({
        data: {
          tipoAprobacion: TipoAprobacion.REPROGRAMACION_CUOTA,
          idempotencyKey,
          referenciaId: cuota.id,
          tablaReferencia: 'cuotas',
          solicitadoPorId: data.solicitadoPorId,
          estado: EstadoAprobacion.PENDIENTE,
          datosSolicitud: {
            prestamoId: data.prestamoId,
            cuotaId: data.cuotaId || cuota.id,
            clienteNombre: `${prestamo.cliente.nombres} ${prestamo.cliente.apellidos}`,
            clienteId: prestamo.clienteId,
            numeroPrestamo: prestamo.numeroPrestamo,
            numeroCuota: cuota.numeroCuota,
            frecuenciaPago: prestamo.frecuenciaPago,
            fechaGestionOriginal,
            fechaVencimientoOriginal: formatBogotaOffsetIso(
              cuota.fechaVencimientoProrroga ?? cuota.fechaVencimiento,
            ),
            nuevaFecha: data.nuevaFecha,
            motivo: data.motivo,
            montoCuota: Number(cuota.monto),
            ...contextoRegularizacion,
          },
        },
      });
      await auditarSolicitudAprobacion(tx, aprobacion);

      // 4. Crear EfectoProvisional con datos para reversión
      const efectoProvisional = await tx.efectoProvisional?.create?.({
        data: {
          aprobacionId: aprobacion.id,
          tipoAccion: 'REPROGRAMACION_CUOTA',
          tipoEntidad: 'Cuota',
          entidadId: cuota.id,
          estado: 'PENDIENTE_REVISION',
          snapshotAntes: {
            cuota: {
              id: cuota.id,
              fechaVencimiento: cuota.fechaVencimiento.toISOString(),
              fechaVencimientoProrroga:
                cuota.fechaVencimientoProrroga?.toISOString() ?? null,
              estado: cuotaBloqueada.estado,
            },
            registroVisita: registroVisitaAnterior,
          },
          snapshotDespues: {
            cuota: {
              id: cuotaActualizada.id,
              fechaVencimiento: cuotaActualizada.fechaVencimiento.toISOString(),
              fechaVencimientoProrroga:
                cuotaActualizada.fechaVencimientoProrroga?.toISOString() ?? null,
              estado: cuotaActualizada.estado,
            },
          },
          rollbackData: {
            cuotaId: cuota.id,
            clienteId: prestamo.clienteId,
            prestamoId: prestamo.id,
            rutaIdOriginal,
            fechaVencimientoOriginal: cuota.fechaVencimiento.toISOString(),
            fechaVencimientoProrrogaOriginal:
              cuota.fechaVencimientoProrroga?.toISOString() ?? null,
            movioProrroga: mueveProrroga,
            fechaVencimientoNueva: nuevaFechaObj.toISOString(),
            estadoOriginal: cuotaBloqueada.estado,
            fechaOperativaOriginal: fechaGestionOriginal,
            origenGestion: data.origenGestion,
            registroVisitaAnterior,
          },
          aplicadoPorId: data.solicitadoPorId,
        },
      });

      return { aprobacion, efectoProvisional };
    });

    // Validar Auto-Aprobación
    const usuarioSolicitante = await this.prisma.usuario.findUnique({
      where: { id: data.solicitadoPorId },
      select: { rol: true },
    });

    const rolNameText =
      usuarioSolicitante?.rol === 'SUPERVISOR'
        ? 'Supervisor'
        : usuarioSolicitante?.rol === 'COBRADOR'
          ? 'Cobrador Principal'
          : usuarioSolicitante?.rol === 'COORDINADOR'
            ? 'Coordinador'
            : 'Administración';

    // Notificar a aprobadores (ADMIN / COORDINADOR / SUPERVISOR).
    try {
      await this.notificacionesService.notifyApprovers({
        titulo: 'Reprogramaciones',
        mensaje: `Solicitud de reprogramaciones por ${rolNameText}`,
        tipo: 'REPROGRAMACION',
        entidad: 'Aprobacion',
        entidadId: resultado.aprobacion.id,
        metadata: {
          aprobacionId: resultado.aprobacion.id,
          prestamoId: data.prestamoId,
          ...contextoRegularizacion,
        },
      });
    } catch (error) {
      this.logger.warn(
        `Reprogramacion ${resultado.aprobacion.id} creada, pero falló notificación a aprobadores: ${(error as Error)?.message || error}`,
      );
    }

    // Avisar al cobrador de la ruta cuando la reprogramación no la pidió él:
    // la cuota cambia de fecha en el acto y él debe enterarse para su próxima
    // visita, aunque la solicitud la haya hecho oficina o supervisión.
    try {
      const asignacionRuta = await this.prisma.asignacionRuta.findFirst({
        where: { clienteId: prestamo.clienteId, activa: true },
        select: {
          cobradorId: true,
          ruta: { select: { cobradorId: true } },
        },
      });
      const cobradorId =
        asignacionRuta?.cobradorId || asignacionRuta?.ruta?.cobradorId || null;
      if (cobradorId && cobradorId !== data.solicitadoPorId) {
        await this.notificacionesService.create({
          usuarioId: cobradorId,
          titulo: 'Cuota reprogramada',
          mensaje: `La cuota ${cuota.numeroCuota} del cliente ${prestamo.cliente.nombres} ${prestamo.cliente.apellidos} fue movida al ${data.nuevaFecha}${data.motivo ? ` — Motivo: ${data.motivo}` : ''}. Pendiente de revisión.`,
          tipo: 'REPROGRAMACION',
          entidad: 'Prestamo',
          entidadId: data.prestamoId,
          metadata: {
            tipoAprobacion: 'REPROGRAMACION_CUOTA',
            prestamoId: data.prestamoId,
            cuotaId: data.cuotaId || cuota.id,
            aprobacionId: resultado.aprobacion.id,
          },
        });
      }
    } catch (error) {
      this.logger.warn(
        `Reprogramacion ${resultado.aprobacion.id} creada, pero falló la notificación al cobrador: ${(error as Error)?.message || error}`,
      );
    }

    this.logger.log(
      `Reprogramacion solicitada y aplicada: cuota ${cuota.id} del prestamo ${data.prestamoId} -> ${data.nuevaFecha}`,
    );

    try {
      await this.notificacionesService.create({
        usuarioId: data.solicitadoPorId,
        titulo: 'Solicitud de reprogramación enviada',
        mensaje:
          'Tu solicitud fue enviada con éxito y la reprogramación fue aplicada provisionalmente.',
        tipo: 'INFORMATIVO',
        entidad: 'Aprobacion',
        entidadId: resultado.aprobacion.id,
        metadata: {
          tipoAprobacion: 'REPROGRAMACION_CUOTA',
          tipo: 'REPROGRAMACION_CUOTA',
          prestamoId: data.prestamoId,
          ...contextoRegularizacion,
        },
      });
    } catch (error) {
      // No se corta la operacion principal por esto, pero se deja
      // registrado: en silencio nadie se entera de que fallo.
      this.logger.warn('No se pudo notificar la regularizacion', error);
    }

    // ⚡ Tiempo real: notificar a todos los clientes conectados.
    try {
      this.notificacionesGateway.broadcastAprobacionesActualizadas({
        tipo: 'REPROGRAMACION_CUOTA',
        prestamoId: data.prestamoId,
        aprobacionId: resultado.aprobacion.id,
        ...contextoRegularizacion,
      });
      this.notificacionesGateway.broadcastJornadasActualizadas({
        accion: 'REPROGRAMACION_SOLICITADA',
        prestamoId: data.prestamoId,
        cuotaId: data.cuotaId || cuota.id,
        fechaOperativaRuta,
        origenGestion: data.origenGestion,
        aprobacionId: resultado.aprobacion.id,
      });
      this.notificacionesGateway.broadcastRutasActualizadas({
        accion: 'REPROGRAMACION_SOLICITADA',
        prestamoId: data.prestamoId,
        cuotaId: data.cuotaId || cuota.id,
        aprobacionId: resultado.aprobacion.id,
      });
      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'REPROGRAMACION_SOLICITADA',
        prestamoId: data.prestamoId,
        cuotaId: data.cuotaId || cuota.id,
        aprobacionId: resultado.aprobacion.id,
      });
    } catch (error) {
      this.logger.warn(
        `Reprogramacion ${resultado.aprobacion.id} creada, pero falló broadcast realtime: ${(error as Error)?.message || error}`,
      );
    }

    return {
      mensaje:
        'Solicitud de reprogramacion enviada y aplicada provisionalmente',
      aprobacion: resultado.aprobacion,
      efectoProvisional: resultado.efectoProvisional,
    };
  }

  /**
   * Lista todas las reprogramaciones PENDIENTES para el módulo de revisiones.
   */
  /**
   * Préstamos (de una lista de ids) sobre los que el actor tiene jurisdicción.
   *
   * El supervisor solo manda en las rutas que supervisa y el cobrador en las
   * suyas; admin, coordinador y superadmin ven todo. Se reutiliza el mismo
   * criterio de `alcanceLecturaCreditos` para no tener dos definiciones de "mi
   * ruta" que se puedan desincronizar.
   */
  private async prestamosBajoJurisdiccion(
    prestamoIds: string[],
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Promise<Set<string> | null> {
    // La lectura del coordinador es global, pero intervenir una
    // reprogramación mueve la fecha de la cuota (y con ella la mora):
    // para eso manda la misma frontera que en update/approve/delete —
    // solo créditos de rutas con `coordinadorId` suyo. Sin ruta quedan
    // para la oficina.
    if (String(actor?.rol || '').toUpperCase() === RolUsuario.COORDINADOR) {
      if (prestamoIds.length === 0) return new Set();
      const propios = await this.prisma.prestamo.findMany({
        where: {
          id: { in: prestamoIds },
          ruta: { coordinadorId: actor?.id || '__NO_ACTOR_ID__', eliminadoEn: null },
        },
        select: { id: true },
      });
      return new Set(propios.map((p) => p.id));
    }
    const scope = this.alcanceLecturaCreditos(actor);
    // Sin restricción (admin/super): jurisdicción total.
    if (!scope || Object.keys(scope).length === 0) return null;
    if (prestamoIds.length === 0) return new Set();

    const permitidos = await this.prisma.prestamo.findMany({
      where: { id: { in: prestamoIds }, ...scope },
      select: { id: true },
    });
    return new Set(permitidos.map((p) => p.id));
  }

  async listarReprogramacionesPendientes(
    estado?: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const where: Prisma.AprobacionWhereInput = {
      tipoAprobacion: TipoAprobacion.REPROGRAMACION_CUOTA,
    };
    if (estado && estado !== 'TODOS') {
      where.estado = estado as EstadoAprobacion;
    } else {
      where.estado = EstadoAprobacion.PENDIENTE;
    }

    const solicitudes = await this.prisma.aprobacion.findMany({
      where,
      orderBy: { creadoEn: 'desc' },
      include: {
        solicitadoPor: {
          select: { id: true, nombres: true, apellidos: true, rol: true },
        },
        aprobadoPor: { select: { id: true, nombres: true, apellidos: true } },
      },
    });

    // El supervisor/cobrador solo debe ver las reprogramaciones de sus rutas.
    const idsPrestamo = solicitudes
      .map((s) => prestamoIdDeSolicitud(s.datosSolicitud))
      .filter((id): id is string => typeof id === 'string');
    const permitidos = await this.prestamosBajoJurisdiccion(idsPrestamo, actor);

    const visibles =
      permitidos === null
        ? solicitudes
        : solicitudes.filter((s) => {
            const prestamoId = prestamoIdDeSolicitud(s.datosSolicitud);
            return prestamoId !== undefined && permitidos.has(prestamoId);
          });

    return visibles.map((s) => ({
      ...s,
      datosSolicitud: objetoDeJson(s.datosSolicitud),
    }));
  }

  /**
   * Tras mover la fecha de una cuota (reprogramación aplicada o revertida),
   * el estado del crédito y el riesgo del cliente se recalculan con las
   * cuotas reales — no se espera a la corrida de las 6 a. m.
   */
  private async resincronizarEstadoTrasReprogramacion(
    tx: TransaccionPrisma,
    prestamoId: string,
    clienteId: string,
    estadoActual: EstadoPrestamo,
  ) {
    const cuotas = await tx.cuota.findMany({
      where: { prestamoId },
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
    const estadoEfectivo = estadoEfectivoCredito(estadoActual, cuotasVencidas);
    if (estadoEfectivo !== estadoActual) {
      await tx.prestamo.update({
        where: { id: prestamoId },
        data: { estado: estadoEfectivo },
      });
    }
    await recalcularResumenMoraCliente(tx, clienteId);
  }

  /**
   * SUPERVISOR/ADMIN aprueba una reprogramación: confirma el efecto provisional.
   */
  /**
   * Verifica que el actor pueda intervenir en la reprogramación de este
   * préstamo. Un supervisor/cobrador solo manda en sus rutas; si intenta
   * aprobar o rechazar una de otra ruta, se rechaza con 403.
   */
  private async exigirJurisdiccionReprogramacion(
    // `Prisma.JsonValue`, que es lo que devuelve la columna, y la lectura pasa por
    // `objetoDeJson` (common/json.util.ts). El helper ya existia: se reutiliza en vez de
    // declarar otro.
    aprobacion: { datosSolicitud: Prisma.JsonValue },
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Promise<void> {
    const prestamoId = objetoDeJson(aprobacion.datosSolicitud).prestamoId;
    if (typeof prestamoId !== 'string') return;
    const permitidos = await this.prestamosBajoJurisdiccion(
      [prestamoId],
      actor,
    );
    // null = jurisdicción total (admin/coordinador/super).
    if (permitidos === null) return;
    if (!permitidos.has(prestamoId)) {
      throw new ForbiddenException(
        'No puede intervenir en reprogramaciones de rutas que no supervisa',
      );
    }
  }

  async aprobarReprogramacion(
    aprobacionId: string,
    aprobadoPorId: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const aprobacion = await this.prisma.aprobacion.findUnique({
      where: { id: aprobacionId },
      include: { efectosProvisionales: true },
    });
    if (!aprobacion) throw new NotFoundException('Solicitud no encontrada');
    await this.exigirJurisdiccionReprogramacion(aprobacion, actor);
    if (aprobacion.estado !== EstadoAprobacion.PENDIENTE) {
      throw new BadRequestException(
        'Solo se pueden aprobar solicitudes pendientes',
      );
    }

    const efectoProvisional = aprobacion.efectosProvisionales?.[0];
    if (!efectoProvisional) {
      throw new BadRequestException('No se encontró efecto provisional');
    }
    if (efectoProvisional.estado !== 'PENDIENTE_REVISION') {
      throw new BadRequestException('El efecto provisional ya fue procesado');
    }

    await this.prisma.$transaction(async (tx) => {
      // 1. Actualizar aprobación a APROBADO
      const claimed = await tx.aprobacion.updateMany({
        where: {
          id: aprobacionId,
          estado: EstadoAprobacion.PENDIENTE,
        },
        data: {
          estado: EstadoAprobacion.APROBADO,
          aprobadoPorId,
          revisadoEn: new Date(),
        },
      });

      if (claimed.count !== 1) {
        throw new BadRequestException(
          'Esta solicitud ya fue tomada por otro usuario',
        );
      }

      // 2. Actualizar EfectoProvisional a CONFIRMADO
      await tx.efectoProvisional.update({
        where: { id: efectoProvisional.id },
        data: {
          estado: 'CONFIRMADO',
          confirmadoEn: new Date(),
        },
      });
    });

    const datos = objetoDeJson(aprobacion.datosSolicitud);
    // Notificar al cobrador que solicitó
    await this.notificacionesService.create({
      usuarioId: aprobacion.solicitadoPorId,
      titulo: 'Reprogramacion aprobada',
      mensaje: `La reprogramacion de la cuota del cliente ${datos.clienteNombre} al ${datos.nuevaFecha} fue APROBADA.`,
      tipo: 'REPROGRAMACION_APROBADA',
      entidad: 'Aprobacion',
      entidadId: aprobacionId,
    });

    // Avisar a todos los componentes que recarguen datos
    this.notificacionesGateway.broadcastRutasActualizadas();
    this.notificacionesGateway.broadcastDashboardsActualizados();
    this.notificacionesGateway.broadcastPrestamosActualizados();
    this.notificacionesGateway.broadcastAprobacionesActualizadas();

    return { mensaje: 'Reprogramación aprobada exitosamente' };
  }

  /**
   * SUPERVISOR/ADMIN rechaza una reprogramación: revierte el efecto provisional.
   */
  async rechazarReprogramacion(
    aprobacionId: string,
    rechazadoPorId: string,
    comentarios?: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const aprobacion = await this.prisma.aprobacion.findUnique({
      where: { id: aprobacionId },
      include: { efectosProvisionales: true },
    });
    if (!aprobacion) throw new NotFoundException('Solicitud no encontrada');
    await this.exigirJurisdiccionReprogramacion(aprobacion, actor);
    if (aprobacion.estado !== EstadoAprobacion.PENDIENTE) {
      throw new BadRequestException(
        'Solo se pueden rechazar solicitudes pendientes',
      );
    }

    const efectoProvisional = aprobacion.efectosProvisionales?.[0];
    if (!efectoProvisional) {
      throw new BadRequestException('No se encontró efecto provisional');
    }
    if (efectoProvisional.estado !== 'PENDIENTE_REVISION') {
      throw new BadRequestException('El efecto provisional ya fue procesado');
    }

    const rollbackData = leerRollbackReprogramacion(
      efectoProvisional.rollbackData,
    );
    const fechaVencimientoOriginal = new Date(
      rollbackData.fechaVencimientoOriginal,
    );
    const fechaOperativaOriginal =
      typeof rollbackData.fechaOperativaOriginal === 'string'
        ? rollbackData.fechaOperativaOriginal
        : null;
    const registroVisitaAnterior = rollbackData.registroVisitaAnterior;
    const debeRevertirRegistroVisita =
      rollbackData.origenGestion === 'CIERRE_PENDIENTE' &&
      fechaOperativaOriginal;

    await this.prisma.$transaction(async (tx) => {
      // La cuota se bloquea y se relee dentro de la transacción: un pago que
      // confirme en medio quedaría cobrada y esta reversión le restauraría la
      // fecha y el estado de vencida encima (lost update).
      await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${rollbackData.prestamoId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "cuotas" WHERE id = ${rollbackData.cuotaId} FOR UPDATE`;

      // 1. Validar que la cuota no haya sido modificada
      const cuotaActual = await tx.cuota.findUnique({
        where: { id: rollbackData.cuotaId },
        select: {
          id: true,
          fechaVencimiento: true,
          estado: true,
        },
      });

      if (!cuotaActual) {
        throw new BadRequestException('La cuota ya no existe');
      }

      if (cuotaActual.estado === 'PAGADA') {
        throw new BadRequestException(
          'No se puede revertir una reprogramación de una cuota ya pagada',
        );
      }

      const fechaActualIso = cuotaActual.fechaVencimiento.toISOString();
      if (fechaActualIso !== rollbackData.fechaVencimientoNueva) {
        throw new BadRequestException(
          'La cuota fue modificada después de la solicitud. Requiere revisión manual.',
        );
      }

      // 2. Actualizar aprobación a RECHAZADO
      const claimed = await tx.aprobacion.updateMany({
        where: {
          id: aprobacionId,
          estado: EstadoAprobacion.PENDIENTE,
        },
        data: {
          estado: EstadoAprobacion.RECHAZADO,
          aprobadoPorId: rechazadoPorId,
          revisadoEn: new Date(),
          comentarios: comentarios || null,
        },
      });

      if (claimed.count !== 1) {
        throw new BadRequestException(
          'Esta solicitud ya fue tomada por otro usuario',
        );
      }

      // 3. Revertir la cuota a su fecha y estado originales. El estado solo se
      // restaura si la cuota sigue en el estado que dejó la reprogramación:
      // si alguien la movió después (pago parcial, por ejemplo), no se pisa.
      const estadoQueDejoLaReprogramacion =
        rollbackData.estadoOriginal === 'VENCIDA'
          ? 'PENDIENTE'
          : rollbackData.estadoOriginal;
      const restaurarEstado =
        rollbackData.estadoOriginal &&
        cuotaActual.estado === estadoQueDejoLaReprogramacion
          ? { estado: rollbackData.estadoOriginal as EstadoCuota }
          : {};
      await tx.cuota.update({
        where: { id: rollbackData.cuotaId },
        data: {
          fechaVencimiento: fechaVencimientoOriginal,
          ...restaurarEstado,
        },
      });

      // La cuota vuelve a estar vencida (o no) según su fecha original: el
      // estado del crédito y el riesgo del cliente se recalculan aquí.
      const prestamoActual = await tx.prestamo.findUnique({
        where: { id: rollbackData.prestamoId },
        select: { estado: true },
      });
      if (prestamoActual) {
        await this.resincronizarEstadoTrasReprogramacion(
          tx,
          rollbackData.prestamoId,
          rollbackData.clienteId,
          prestamoActual.estado,
        );
      }

      // 4. Revertir RegistroVisita si aplica
      if (debeRevertirRegistroVisita && rollbackData.rutaIdOriginal) {
        const rutaIdOriginal = rollbackData.rutaIdOriginal;
        if (registroVisitaAnterior) {
          // Restaurar el registro anterior
          await tx.registroVisita.update({
            where: { id: registroVisitaAnterior.id },
            data: {
              estadoVisita: registroVisitaAnterior.estadoVisita,
              notas: registroVisitaAnterior.notas,
              prestamoId: registroVisitaAnterior.prestamoId,
              cobradorId: registroVisitaAnterior.cobradorId,
            },
          });
        } else {
          // Eliminar el registro que creamos
          await tx.registroVisita.deleteMany({
            where: {
              rutaId: rutaIdOriginal,
              clienteId: rollbackData.clienteId,
              fechaVisita: fechaOperativaOriginal,
            },
          });
        }
      }

      // 5. Actualizar EfectoProvisional a REVERTIDO
      await tx.efectoProvisional.update({
        where: { id: efectoProvisional.id },
        data: {
          estado: 'REVERTIDO',
          revertidoEn: new Date(),
          motivoReversion: comentarios,
        },
      });
    });

    const datos = objetoDeJson(aprobacion.datosSolicitud);
    // Notificar al cobrador
    await this.notificacionesService.create({
      usuarioId: aprobacion.solicitadoPorId,
      titulo: 'Reprogramacion rechazada',
      mensaje: `La reprogramacion de la cuota del cliente ${datos.clienteNombre} fue RECHAZADA y revertida.${comentarios ? ` Motivo: ${comentarios}` : ''}`,
      tipo: 'REPROGRAMACION_RECHAZADA',
      entidad: 'Aprobacion',
      entidadId: aprobacionId,
    });

    // Actualizar vistas
    this.notificacionesGateway.broadcastRutasActualizadas();
    this.notificacionesGateway.broadcastDashboardsActualizados();
    this.notificacionesGateway.broadcastPrestamosActualizados();
    this.notificacionesGateway.broadcastAprobacionesActualizadas();

    return { mensaje: 'Reprogramación rechazada y revertida' };
  }

  /**
   * Exportar cartera de préstamos en Excel o PDF.
   * Utiliza la plantilla completa cartera-creditos.template.ts
   */
  async exportLoans(
    format: 'excel' | 'pdf',
    filters: {
      estado?: string;
      ruta?: string;
      search?: string;
      frecuencia?: string;
    },
  ) {
    const fechaStr = getBogotaDayKey(new Date());
    const frecuencia =
      filters.frecuencia && filters.frecuencia !== 'todos'
        ? unoDeLosPermitidos(filters.frecuencia, Object.values(FrecuenciaPago))
        : undefined;

    if (format === 'excel') {
      const and = this.whereDeExportacionExcelPrestamos(filters, frecuencia);

      const prestamos = await this.prisma.prestamo.findMany({
        where: { AND: and },
        include: {
          cliente: {
            include: {
              asignacionesRuta: {
                where: { activa: true },
                include: {
                  ruta: { select: { codigo: true, nombre: true } },
                },
                take: 1,
              },
            },
          },
          producto: { select: { codigo: true, nombre: true } },
          cuotas: {
            select: {
              numeroCuota: true,
              estado: true,
              montoPagado: true,
              fechaPago: true,
            },
            orderBy: { numeroCuota: 'asc' },
          },
        },
        orderBy: { creadoEn: 'desc' },
      });

      const { clientes, creditos } =
        this.filasImportablesDePrestamos(prestamos);

      return generarExcelClientesCreditosImportable(
        clientes,
        creditos,
        fechaStr,
      );
    }

    const filtroPdf = {
      estado: filters.estado || 'todos',
      ruta: filters.ruta || 'todas',
      search: filters.search || '',
      frecuencia,
      limit: 200,
    };
    const primeraPagina = await this.getAllLoans({ ...filtroPdf, page: 1 });
    // Las páginas restantes son lecturas independientes: se piden en
    // paralelo en vez de una por una.
    const paginasRestantes = await Promise.all(
      Array.from(
        { length: Math.max(0, primeraPagina.paginacion.totalPaginas - 1) },
        (_, i) => this.getAllLoans({ ...filtroPdf, page: i + 2 }),
      ),
    );
    const prestamos = [
      ...primeraPagina.prestamos,
      ...paginasRestantes.flatMap((p) => p.prestamos),
    ];

    // Calcular totales para la plantilla basados exactamente en lo que se va a mostrar
    const totales: CarteraTotales = {
      montoTotal: prestamos.reduce((sum, p) => sum + (p.montoTotal || 0), 0),
      montoPendiente: prestamos.reduce(
        (sum, p) => sum + (p.montoPendiente || 0),
        0,
      ),
      montoPagado: prestamos.reduce((sum, p) => sum + (p.montoPagado || 0), 0),
      totalAdeudado: prestamos.reduce(
        (sum, p) => sum + ((p.montoPendiente || 0) + (p.moraAcumulada || 0)),
        0,
      ),
      interesRecogido: 0, // Se mantiene 0 por ahora según lógica actual
      mora: prestamos.reduce((sum, p) => sum + (p.moraAcumulada || 0), 0),
      recaudo: prestamos.reduce(
        (sum, p) => sum + (p.montoPagado || 0) + (p.moraAcumulada || 0),
        0,
      ),
      totalRegistros: prestamos.length,
    };

    const filas: CarteraRow[] = prestamos.map((p) => ({
      numeroPrestamo: p.numeroPrestamo,
      cliente: p.cliente,
      dni: p.clienteDni,
      producto: p.producto,
      estado: p.estado,
      montoTotal: p.montoTotal,
      montoPendiente: p.montoPendiente,
      montoPagado: p.montoPagado,
      interesRecogido: 0,
      totalAdeudado: p.montoPendiente + p.moraAcumulada,
      mora: p.moraAcumulada,
      recaudo: p.montoPagado + p.moraAcumulada, // Consistente con el recaudo total
      cuotasPagadas: p.cuotasPagadas,
      cuotasTotales: p.cuotasTotales,
      progreso: p.progreso,
      riesgo: p.riesgo,
      ruta: p.rutaNombre,
      cobrador: p.vendedor,
      fechaInicio: p.fechaInicio,
      fechaFin: p.fechaFin,
    }));

    return generarPDFCartera(filas, totales, fechaStr);
  }

  private whereDeExportacionExcelPrestamos(
    filters: {
      estado?: string;
      ruta?: string;
      search?: string;
    },
    frecuencia: FrecuenciaPago | undefined,
  ): Prisma.PrestamoWhereInput[] {
    const and: Prisma.PrestamoWhereInput[] = [{ eliminadoEn: null }];
    if (frecuencia) and.push({ frecuenciaPago: frecuencia });

    if (filters.estado && filters.estado !== 'todos') {
      and.push({ estado: filters.estado as EstadoPrestamo });
    }

    if (filters.ruta && filters.ruta !== 'todas') {
      and.push({
        rutaId: filters.ruta === 'sin-ruta' ? null : filters.ruta,
      });
    }

    const search = String(filters.search || '').trim();
    if (search) {
      // Mismo criterio que el listado y que el PDF: cada palabra en el
      // número de crédito, el cliente o el artículo. Antes el Excel no
      // buscaba por producto y "Televisor" no traía nada.
      for (const token of tokensNormalizadosDeBusqueda(search)) {
        and.push({
          OR: [
            { busquedaNorm: { contains: token } },
            { cliente: { busquedaNorm: { contains: token } } },
            { producto: { busquedaNorm: { contains: token } } },
            { articuloHistorico: { busquedaNorm: { contains: token } } },
          ],
        });
      }
    }
    return and;
  }

  /*
   * `ClienteImportableRow` ya existe y es justo lo que el consumidor de este mapa
   * recibe: se reutiliza en vez de escribir un tipo nuevo. Lo dijo el compilador al
   * quitar el `any`, que de paso mostro que faltaba `codigo` en mi primer intento.
   */
  private filasImportablesDePrestamos(
    prestamos: Prisma.PrestamoGetPayload<{
      include: {
        cliente: {
          include: {
            asignacionesRuta: {
              include: { ruta: { select: { codigo: true; nombre: true } } };
            };
          };
        };
        producto: { select: { codigo: true; nombre: true } };
        cuotas: {
          select: {
            numeroCuota: true;
            estado: true;
            montoPagado: true;
            fechaPago: true;
          };
        };
      };
    }>[],
  ) {
    const clientesMap = new Map<string, ClienteImportableRow>();

    for (const prestamo of prestamos) {
      const cliente = prestamo.cliente;
      if (!cliente?.id || clientesMap.has(cliente.id)) continue;

      const asignacion = cliente.asignacionesRuta?.[0];
      clientesMap.set(cliente.id, {
        codigo: cliente.codigo,
        dni: cliente.dni,
        nombres: cliente.nombres,
        apellidos: cliente.apellidos,
        telefono: cliente.telefono,
        correo: cliente.correo,
        direccion: cliente.direccion,
        referencia: cliente.referencia,
        referencia1Nombre: cliente.referencia1Nombre,
        referencia1Telefono: cliente.referencia1Telefono,
        referencia2Nombre: cliente.referencia2Nombre,
        referencia2Telefono: cliente.referencia2Telefono,
        nivelRiesgo: cliente.nivelRiesgo,
        rutaCodigo: asignacion?.ruta?.codigo || '',
      });
    }

    const creditos = prestamos.map((prestamo) => ({
      // `normalizeIdempotencyKey` puede devolver undefined y la fila de la
      // exportacion exige texto; el numero de prestamo es el respaldo natural.
      codigo:
        this.normalizeIdempotencyKey(
          prestamo.idempotencyKey || prestamo.numeroPrestamo || prestamo.id,
        ) || prestamo.numeroPrestamo,
      numeroPrestamo: prestamo.numeroPrestamo,
      ccCliente: prestamo.cliente?.dni || '',
      tipoPrestamo: prestamo.tipoPrestamo,
      productoCodigo: prestamo.producto?.codigo || '',
      monto: Number(prestamo.monto || 0),
      cuotaInicial: Number(prestamo.cuotaInicial || 0),
      tasaInteres: Number(prestamo.tasaInteres || 0),
      tasaInteresMora: Number(prestamo.tasaInteresMora || 0),
      frecuenciaPago: prestamo.frecuenciaPago,
      cantidadCuotas: Number(prestamo.cantidadCuotas || 0),
      plazoMeses: Number(prestamo.plazoMeses || 0),
      tipoAmortizacion: etiquetaTipoAmortizacion(prestamo.tipoAmortizacion),
      fechaCredito: prestamo.fechaInicio,
      fechaPrimerCobro: prestamo.fechaPrimerCobro || prestamo.fechaInicio,
      tipoCarga: 'HISTORICA',
      descontarCaja: 'NO',
      garantia: prestamo.garantia,
      notas: prestamo.notas,
      // Avance de cobro: permite reimportar el crédito tal como está hoy.
      // Es todo lo que el cliente ha entregado, sin separar cuotas completas
      // de abonos sueltos: la importación lo reparte igual que aquí.
      totalAbonado: (prestamo.cuotas || []).reduce(
        (suma, cuota) => suma + Number(cuota.montoPagado || 0),
        0,
      ),
      fechaUltimoPago:
        (prestamo.cuotas || [])
          .filter((cuota) => cuota.fechaPago)
          .map((cuota) => cuota.fechaPago as Date)
          .sort((a, b) => b.getTime() - a.getTime())[0] || null,
    }));

    return { clientes: Array.from(clientesMap.values()), creditos };
  }
}
