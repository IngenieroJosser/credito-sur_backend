import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  EstadoCuota,
  EstadoPrestamo,
  Prisma,
  RolUsuario,
  TipoTransaccion,
  type FrecuenciaPago,
  type Prestamo,
  type TipoAmortizacion,
} from '@prisma/client';
import { codigoDeError } from '../common/error.util';
import type { LedgerService } from '../accounting/ledger.service';
import type { UpdateLoanData, UsuarioAutenticado } from '../common/types';
import { huellaSnapshot } from '../importaciones/preparacion/calendario-historico';
import type {
  PrismaService,
  TransaccionPrisma,
} from '../prisma/prisma.service';
import { unidadesDeJson } from '../common/json.util';
import { getBogotaDayKey } from '../utils/date-utils';
import type {
  ConfirmarPlanAdministrativoDto,
  EditarPlanAdministrativoDto,
} from './dto/editar-plan-administrativo.dto';
import {
  estadoDePlanEditado,
  guardarCuotasFuturas,
  leerFechaDeEdicion,
  proyectarCuotasRestantes,
} from './edicion-plan-con-historial';
import { editarSoloCalendario } from './editar-solo-calendario';
import { reconstruirPlanHistorico } from './reconstruccion-plan-historico';
import { recalcularResumenMoraCliente } from './mora.service';
import { anexarSeguimientoPrestamo } from '../common/anexar-seguimiento';
import {
  aplicarCorreccionesCuotas,
  distribuirExcedente,
  type CuotaCorreccion,
  type CuotaCorregida,
  type ExcedenteOrigen,
  type ResultadoExcedente,
} from './correccion-cuota-obligacion';

export type Calculadora = (
  prestamo: Prestamo,
  propuesta: UpdateLoanData,
) => {
  monto: number;
  interesTotal: number;
  cantidad: number;
  plazoInteresMeses: number | null;
  // La edición normal solo necesita la fecha; la reconstrucción del plan
  // histórico requiere la fila completa y la valida en runtime.
  cuotas: {
    numeroCuota?: number;
    fechaVencimiento: Date;
    monto?: number;
    montoCapital?: number;
    montoInteres?: number;
    estado?: EstadoCuota;
    montoPagado?: number;
  }[];
};

export type CreditoEdicion = Prisma.PrestamoGetPayload<{
  include: {
    cuotas: {
      include: {
        _count: { select: { detallesPago: true } };
        ajustesDestino: {
          select: {
            monto: true;
            montoCapital: true;
            montoInteres: true;
            montoInteresMora: true;
          };
        };
        ajustesOrigen: {
          select: {
            monto: true;
          };
        };
        detallesPago: {
          select: {
            monto: true;
            montoCapital: true;
            montoInteres: true;
            montoInteresMora: true;
          };
        };
      };
    };
  };
}>;

type CorreccionesEdicion = NonNullable<
  EditarPlanAdministrativoDto['correccionesCuotas']
>;

export type EntradaEdicion = {
  credito: CreditoEdicion;
  correcciones: CorreccionesEdicion;
  corrigeLiquidado: boolean;
  articulo: boolean;
  frecuencia: FrecuenciaPago;
  inicial: number;
  editaPrecio: boolean;
  editaCapital: boolean;
  precioAnterior: number | null;
  precio: number | null;
  monto: number;
  inicio: Date;
  primeraFutura: Date | undefined;
  nuevaPrimera: Date | undefined;
  hoy: string;
};

interface AjusteCarteraEdicion {
  desembolsoId: string;
  diferenciaCapital: number;
}

export interface AjusteVentaEdicion {
  precioAnterior: number;
  precioNuevo: number;
  inicialAnterior: number;
  inicialNueva: number;
  cajaId: string | null;
  cuentaCaja: string | null;
}

interface CambioArticuloEdicion {
  productoAnteriorId: string | null;
  productoNuevoId: string;
  nombreAnterior: string | null;
  nombreNuevo: string;
  unidades: number;
  costoAnterior: number;
  costoNuevo: number;
}

interface AjusteCorreccionEdicion {
  tipo: 'EFECTIVO' | 'ARTICULO';
  diferenciaCapital: number;
  precioAnterior: number | null;
  precioNuevo: number | null;
}

type PlanCuotasRestantes = ReturnType<typeof proyectarCuotasRestantes>;

type CuotaFuturaPlan = {
  numeroCuota: number;
  fechaVencimiento: Date;
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoPagado: number;
  estado: EstadoCuota;
};

type FilaCuotaTabla = {
  numeroCuota: number;
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoPagado: number;
  fechaVencimiento: Date;
  fechaVencimientoProrroga?: Date | null;
};

export interface InstantaneaPlan {
  monto: number;
  inicial: number;
  precio: number | null;
  interes: number;
  saldo: number;
  notas: string | null;
  estado: EstadoPrestamo;
  plazo: number;
  frecuencia: FrecuenciaPago;
  tasa: number;
  tipo: TipoAmortizacion;
  fechaInicio: Date;
  fechaPrimerCobro: Date | null | undefined;
  productoId: string | null;
  costoArticulo: number | null;
  cuotas: {
    numeroCuota: number;
    monto: number;
    montoCapital: number;
    montoInteres: number;
    montoPagado: number;
    fechaVencimiento: Date;
    fechaVencimientoProrroga: Date | null;
  }[];
}

type CorreccionInfo = {
  cuotaId: string;
  numeroCuota: number;
  antes: {
    monto: number;
    montoCapital: number;
    montoInteres: number;
    montoInteresMora: number;
    montoPagado: number;
  };
  despues: {
    monto: number;
    montoCapital: number;
    montoInteres: number;
    montoInteresMora: number;
    montoPagado: number;
  };
};

interface ExcedenteInfo {
  total: number;
  tratamiento: EditarPlanAdministrativoDto['tratamientoExcedente'] | null;
  aplicaciones: ResultadoExcedente['aplicaciones'];
  remanentes: ResultadoExcedente['remanentes'];
  interesCondonadoAdicional: number;
  saldoAFavor: number;
}

export interface ResultadoEdicionPlan {
  huella: string;
  interesTotal: number;
  devolucion: { cajaId: string; nombre: string; cuentaCaja: string } | null;
  totalFinal: number;
  ajusteCartera: AjusteCarteraEdicion | null;
  ajusteVenta: AjusteVentaEdicion | null;
  cambioArticulo: CambioArticuloEdicion | null;
  ajusteCorreccion: AjusteCorreccionEdicion | null;
  estadoPropuesto: EstadoPrestamo;
  cuotaProyectada: number | null;
  plazoInteresMeses: number | null;
  cuotas: InstantaneaPlan['cuotas'];
  cuotasConservadas: number;
  saldoPendiente: number;
  correccionesCuotas: CorreccionInfo[];
  excedente: ExcedenteInfo;
}

interface PlanEditado {
  cuotasCorregidas: CuotaCorregida[];
  excedentes: ExcedenteOrigen[];
  deltaCapital: number;
  deltaInteres: number;
  deltaObligacion: number;
  /**
   * Movimiento de los acumulados del préstamo por corrección del abonado
   * (solo cuotas históricas sin DetallePago). `total` es el delta de
   * `montoPagado`; `capital`/`interes` reparten ese dinero con la misma
   * cascada de la importación (interés primero, capital después, mora
   * nunca). Null cuando ninguna cuota corregida es histórica.
   */
  ajustesPagado: { total: number; capital: number; interes: number } | null;
  montoEfectivo: number;
  interesTotalEfectivo: number;
  precioEfectivo: number | null;
  conservadas: PlanCuotasRestantes['conservadas'];
  futuras: CuotaFuturaPlan[];
  nuevas: CuotaCorregida[];
  excedenteResult: ResultadoExcedente;
  excedenteAplicado: number;
  remanenteTotal: number;
  saldoFinal: number;
  fechaPrimerCobro: Date | null | undefined;
  estado: EstadoPrestamo;
  correccionesInfo: CorreccionInfo[];
  excedenteInfo: ExcedenteInfo;
  antes: InstantaneaPlan;
  despues: InstantaneaPlan;
  soloProducto: boolean;
}

function cuotasConPagos(credito: CreditoEdicion) {
  return credito.cuotas.map((c) => ({
    ...c,
    monto: Number(c.monto),
    montoCapital: Number(c.montoCapital),
    montoInteres: Number(c.montoInteres),
    montoPagado: Number(c.montoPagado),
    montoInteresMora: Number(c.montoInteresMora),
    detalles: c._count.detallesPago,
    pagos: [...c.detallesPago, ...(c.ajustesDestino ?? [])].reduce(
      (s, d) => ({
        capital: s.capital + Number(d.montoCapital),
        interes: s.interes + Number(d.montoInteres),
        mora: s.mora + Number(d.montoInteresMora),
        monto: s.monto + Number(d.monto),
      }),
      { capital: 0, interes: 0, mora: 0, monto: 0 },
    ),
    excedentePrevio: (c.ajustesOrigen ?? []).reduce(
      (s, a) => s + Number(a.monto),
      0,
    ),
  }));
}

async function cajaDeDevolucion(
  tx: TransaccionPrisma,
  prestamoId: string,
  remanentes: ResultadoExcedente['remanentes'],
) {
  const detalles = await tx.detallePago.findMany({
    where: {
      cuotaId: { in: remanentes.map((r) => r.origenCuotaId) },
      pago: { prestamoId, reversion: null },
    },
    select: {
      cuotaId: true,
      monto: true,
      pago: { select: { numeroPago: true, montoTotal: true } },
    },
  });
  const porCuota = new Map<string, number>();
  const pagos = new Map<string, Prisma.Decimal>();
  for (const d of detalles) {
    porCuota.set(d.cuotaId, (porCuota.get(d.cuotaId) ?? 0) + Number(d.monto));
    pagos.set(d.pago.numeroPago, d.pago.montoTotal);
  }
  if (remanentes.some((r) => (porCuota.get(r.origenCuotaId) ?? 0) < r.monto)) {
    throw new BadRequestException(
      'La devolución requiere pagos vigentes comprobables. Concilie el excedente antes de devolver dinero.',
    );
  }
  const ingresos = await tx.transaccion.findMany({
    where: {
      tipoReferencia: 'PAGO',
      referenciaId: { in: [...pagos.keys()] },
      tipo: 'INGRESO',
    },
    select: { cajaId: true, referenciaId: true, monto: true },
  });
  const cajas = new Set(ingresos.map((t) => t.cajaId));
  if (
    cajas.size !== 1 ||
    ingresos.length !== pagos.size ||
    new Set(ingresos.map((t) => t.referenciaId)).size !== pagos.size ||
    ingresos.some(
      (t) => !t.referenciaId || !pagos.get(t.referenciaId)?.eq(t.monto),
    )
  ) {
    throw new BadRequestException(
      'No se puede acreditar una única caja receptora. Concilie los ingresos antes de devolver el excedente.',
    );
  }
  const caja = await tx.caja.findFirst({
    where: { id: ingresos[0].cajaId, activa: true },
    select: { id: true, codigo: true, tipo: true, nombre: true },
  });
  if (!caja) throw new BadRequestException('La caja receptora no está activa.');
  return {
    cajaId: caja.id,
    nombre: caja.nombre,
    cuentaCaja: cuentaContableCaja(caja.codigo, caja.tipo),
  };
}

function cuentaContableCaja(codigo: string, tipo: string) {
  if (codigo === 'CAJA-BANCO') return '1.1.2';
  return tipo === 'RUTA' ? '1.2.1' : '1.1.1';
}

function costoArticuloEfectivo(
  cambioArticulo: CambioArticuloEdicion | null,
  costoArticulo: Prisma.Decimal | null,
) {
  if (cambioArticulo) return cambioArticulo.costoNuevo;
  return costoArticulo === null ? null : Number(costoArticulo);
}

export type LedgerEdicion = Pick<
  LedgerService,
  | 'registrarAjusteCartera'
  | 'registrarAjusteVentaArticulo'
  | 'registrarAjusteCostoArticulo'
  | 'registrarExcedenteCuota'
>;

function importesDeEdicion(
  credito: CreditoEdicion,
  cambios: EditarPlanAdministrativoDto,
  articulo: boolean,
) {
  const inicial = cambios.cuotaInicial ?? Number(credito.cuotaInicial);
  const editaPrecio =
    cambios.precioPactado !== undefined || cambios.cuotaInicial !== undefined;
  const editaCapital =
    editaPrecio ||
    (cambios.monto !== undefined && cambios.monto !== Number(credito.monto));
  const precioAnterior =
    credito.precioVentaArticulo === null
      ? null
      : Number(credito.precioVentaArticulo);
  const precio =
    cambios.precioPactado !== undefined
      ? Number(cambios.precioPactado)
      : precioAnterior;
  /*
   * Artículo con precio pactado: el capital se deriva (precio − inicial).
   * Sin precio registrado pero con cambio de inicial (p. ej. bajar a 0),
   * se traslada la diferencia al capital financiado.
   */
  const monto =
    articulo && editaCapital && precio !== null
      ? precio - inicial
      : articulo && cambios.cuotaInicial !== undefined
        ? Number(credito.monto) + Number(credito.cuotaInicial) - inicial
        : (cambios.monto ?? Number(credito.monto));
  if (
    ![monto, inicial].every(
      (n) => Number.isFinite(n) && n >= 0 && n < 10_000_000_000,
    ) ||
    (editaCapital && ![monto, inicial].every(Number.isSafeInteger))
  ) {
    throw new BadRequestException('Ingrese importes válidos en pesos enteros.');
  }
  return { inicial, editaPrecio, editaCapital, precioAnterior, precio, monto };
}

/** Carga el crédito con sus cuotas y valida las reglas básicas de la edición. */
async function cargarYValidarEdicion(
  tx: TransaccionPrisma,
  id: string,
  cambios: EditarPlanAdministrativoDto,
  confirmar?: ConfirmarPlanAdministrativoDto,
): Promise<EntradaEdicion> {
  if (confirmar)
    await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${id} FOR UPDATE`;
  const credito = await tx.prestamo.findFirst({
    where: { id, eliminadoEn: null },
    include: {
      cuotas: {
        orderBy: { numeroCuota: 'asc' },
        include: {
          _count: { select: { detallesPago: true } },
          ajustesDestino: {
            select: {
              monto: true,
              montoCapital: true,
              montoInteres: true,
              montoInteresMora: true,
            },
          },
          ajustesOrigen: {
            select: {
              monto: true,
            },
          },
          detallesPago: {
            where: { pago: { reversion: null } },
            select: {
              monto: true,
              montoCapital: true,
              montoInteres: true,
              montoInteresMora: true,
            },
          },
        },
      },
    },
  });
  if (!credito) throw new NotFoundException('Crédito no encontrado.');
  if (confirmar && cambios.version !== credito.version) {
    throw new ConflictException(
      'El crédito cambió. Vuelva a abrir el expediente para editarlo.',
    );
  }
  const hoy = getBogotaDayKey();
  const articulo = credito.tipoPrestamo === 'ARTICULO';
  const correcciones = cambios.correccionesCuotas ?? [];
  const corrigeLiquidado =
    credito.estado === EstadoPrestamo.PAGADO && correcciones.length > 0;
  const conPagoReal = new Set(
    credito.cuotas
      .filter((c) => (c._count?.detallesPago ?? 0) > 0)
      .map((c) => c.id),
  );
  if (
    !credito.cargaHistoricaEn &&
    correcciones.some(
      (c) => c.montoPagado !== undefined && conPagoReal.has(c.cuotaId),
    )
  ) {
    throw new BadRequestException(
      'El abonado de una cuota con pagos reales se corrige desde el historial de pagos.',
    );
  }
  validarReglasEstadoYArticulo(credito, cambios, articulo, corrigeLiquidado);
  validarCombinacionDeCambios(cambios, correcciones, corrigeLiquidado, !!credito.cargaHistoricaEn);
  const frecuencia = cambios.frecuenciaPago ?? credito.frecuenciaPago;
  const { inicial, editaPrecio, editaCapital, precioAnterior, precio, monto } =
    importesDeEdicion(credito, cambios, articulo);
  const inicio = leerFechaDeEdicion(cambios.fechaInicio) ?? credito.fechaInicio;
  const primerCobro = leerFechaDeEdicion(cambios.fechaPrimerCobro);
  const primeraFutura = leerFechaDeEdicion(cambios.fechaSiguienteCuota);
  const nuevaPrimera = primerCobro ?? primeraFutura;
  if (nuevaPrimera && getBogotaDayKey(nuevaPrimera) < getBogotaDayKey(inicio)) {
    throw new BadRequestException(
      'El primer vencimiento no puede ser anterior al inicio del crédito.',
    );
  }
  return {
    credito,
    correcciones,
    corrigeLiquidado,
    articulo,
    frecuencia,
    inicial,
    editaPrecio,
    editaCapital,
    precioAnterior,
    precio,
    monto,
    inicio,
    primeraFutura,
    nuevaPrimera,
    hoy,
  };
}

/** Reglas de estado y de naturaleza del crédito (artículo vs. efectivo). */
function validarReglasEstadoYArticulo(
  credito: CreditoEdicion,
  cambios: EditarPlanAdministrativoDto,
  articulo: boolean,
  corrigeLiquidado: boolean,
) {
  if (
    (!corrigeLiquidado && credito.estado === EstadoPrestamo.PAGADO) ||
    credito.estado === EstadoPrestamo.INCUMPLIDO ||
    credito.estado === EstadoPrestamo.PERDIDA
  ) {
    throw new BadRequestException(
      'Para cambiar el saldo de un crédito cerrado se requiere autorizar su reapertura y conciliar su cierre.',
    );
  }
  if (
    articulo &&
    (cambios.tasaInteres !== undefined ||
      cambios.tipoAmortizacion !== undefined)
  ) {
    throw new BadRequestException(
      'El crédito de artículo no admite tasa ni método de interés.',
    );
  }
  if (
    !articulo &&
    (cambios.precioPactado !== undefined || cambios.cuotaInicial !== undefined)
  ) {
    throw new BadRequestException(
      'El precio y la inicial solo corresponden a créditos de artículo.',
    );
  }
  if (cambios.productoId !== undefined && !articulo) {
    throw new BadRequestException(
      'El artículo asociado solo corresponde a créditos de artículo.',
    );
  }
}

/** Reglas sobre la combinación de campos enviados en la edición. */
function validarCombinacionDeCambios(
  cambios: EditarPlanAdministrativoDto,
  correcciones: CorreccionesEdicion,
  corrigeLiquidado: boolean,
  esHistorica: boolean,
) {
  if (cambios.fechaPrimerCobro && cambios.fechaSiguienteCuota) {
    throw new BadRequestException(
      'Indique el primer cobro o la primera cuota futura, no ambos.',
    );
  }
  if (
    corrigeLiquidado &&
    (cambios.frecuenciaPago !== undefined ||
      cambios.cantidadCuotas !== undefined ||
      cambios.fechaSiguienteCuota !== undefined ||
      cambios.productoId !== undefined)
  ) {
    throw new BadRequestException(
      'En un crédito liquidado corrija primero las cuotas afectadas.',
    );
  }
  /*
   * En créditos con carga histórica la corrección de cuotas es sobre un
   * calendario importado: se permite combinarla con cambios de
   * condiciones porque la proyección valida la conciliación del plan
   * resultante igual que en cualquier otra edición.
   */
  if (
    !esHistorica &&
    correcciones.length &&
    (cambios.monto !== undefined ||
      cambios.precioPactado !== undefined ||
      cambios.cuotaInicial !== undefined ||
      cambios.tasaInteres !== undefined ||
      cambios.tipoAmortizacion !== undefined ||
      cambios.plazoMeses !== undefined)
  ) {
    throw new BadRequestException(
      'La corrección de cuotas no se combina con cambios de capital, precio, inicial, tasa, método ni plazo. Corrija las cuotas o el plan, no ambos.',
    );
  }
}

const desembolsadoVivo = (credito: CreditoEdicion) =>
  !credito.cargaHistoricaEn &&
  (credito.estado === EstadoPrestamo.ACTIVO ||
    credito.estado === EstadoPrestamo.EN_MORA);

/**
 * Cuando cambian los importes (capital, precio pactado o inicial) y la
 * operación ya está contabilizada o desembolsada, resuelve el ajuste
 * contable exigido: venta de artículo o cartera EFECTIVO.
 * La fecha de origen solo re-ancla el calendario: el interés simple ya está
 * prefijado y las cuotas exigibles se conservan, así que corregirla no mueve
 * caja ni cartera. El ajuste contable se exige únicamente cuando cambian los
 * importes (capital, precio pactado o inicial).
 */
export async function resolverAjustesDeCapital(
  tx: TransaccionPrisma,
  e: EntradaEdicion,
  cambios: EditarPlanAdministrativoDto,
  ledger?: LedgerEdicion,
): Promise<{
  ajusteCartera: AjusteCarteraEdicion | null;
  ajusteVenta: AjusteVentaEdicion | null;
}> {
  const ajusteCartera: AjusteCarteraEdicion | null = null;
  let ajusteVenta: AjusteVentaEdicion | null = null;
  if (!e.editaCapital) return { ajusteCartera, ajusteVenta };
  const { credito } = e;
  const id = credito.id;
  const asiento = await tx.journalEntry.findFirst({
    where: { referenceId: id },
    select: { id: true },
  });
  const movimiento = await tx.transaccion.findFirst({
    where: { referenciaId: id },
    select: { id: true },
  });
  const desembolsado = desembolsadoVivo(credito);
  if (!(asiento || movimiento || desembolsado))
    return { ajusteCartera, ajusteVenta };
  if (e.articulo) {
    const venta = await tx.journalEntry.findFirst({
      where: { referenceType: 'VENTA_ARTICULO', referenceId: id },
      include: { lines: true },
    });
    if (!venta) {
      throw new BadRequestException(
        'El precio pactado o la inicial de una venta de artículo contabilizada requieren un ajuste contable autorizado.',
      );
    }
    const inicialAnterior = Number(credito.cuotaInicial);
    const dInicial = e.inicial - inicialAnterior;
    const lineasCaja = venta.lines.filter((l) => l.cajaId);
    const cajaLine = lineasCaja.length === 1 ? lineasCaja[0] : null;
    const cajaId = cajaLine?.cajaId ?? null;
    const cuentaCaja = cajaLine?.accountCode ?? null;
    if (dInicial !== 0 && (!cajaId || !cuentaCaja)) {
      throw new BadRequestException(
        'No hay una única caja receptora acreditada para ajustar la inicial. Concilie la venta antes de continuar.',
      );
    }
    ajusteVenta = {
      precioAnterior:
        e.precioAnterior ?? Number(credito.monto) + inicialAnterior,
      precioNuevo: e.precio ?? Number(credito.monto) + inicialAnterior,
      inicialAnterior,
      inicialNueva: e.inicial,
      cajaId,
      cuentaCaja,
    };
    return { ajusteCartera, ajusteVenta };
  }
  const desembolso =
    ledger &&
    desembolsado &&
    credito.tipoPrestamo === 'EFECTIVO' &&
    credito.estadoAprobacion === 'APROBADO' &&
    cambios.fechaInicio === undefined
      ? await tx.journalEntry.findFirst({
          where: {
            referenceId: id,
            referenceType: 'DESEMBOLSO',
            lines: { some: { accountCode: '1.3.1', debitAmount: { gt: 0 } } },
          },
          select: { id: true },
        })
      : null;
  if (!desembolso) {
    throw new BadRequestException(
      'El capital, el precio pactado o la inicial de una operación contabilizada requieren un ajuste contable autorizado.',
    );
  }
  return {
    ajusteCartera: {
      desembolsoId: desembolso.id,
      diferenciaCapital: e.monto - Number(credito.monto),
    },
    ajusteVenta,
  };
}

async function resolverCambioDeArticulo(
  tx: TransaccionPrisma,
  credito: CreditoEdicion,
  cambios: EditarPlanAdministrativoDto,
): Promise<CambioArticuloEdicion | null> {
  if (!(
    credito.tipoPrestamo === 'ARTICULO' &&
    cambios.productoId !== undefined &&
    cambios.productoId !== credito.productoId
  )) {
    return null;
  }
  const unidades = unidadesDeJson(credito.cantidadProducto);
  const nuevo = await tx.producto.findFirst({
    where: { id: cambios.productoId, activo: true, eliminadoEn: null },
    select: { id: true, nombre: true, costo: true, stock: true },
  });
  if (!nuevo) {
    throw new BadRequestException(
      'El artículo indicado no existe o no está disponible.',
    );
  }
  const anterior = credito.productoId
    ? await tx.producto.findUnique({
        where: { id: credito.productoId },
        select: { nombre: true },
      })
    : null;
  if (!credito.cargaHistoricaEn && Number(nuevo.stock) < unidades) {
    throw new BadRequestException(
      `Stock insuficiente: se necesitan ${unidades} unidades de este producto.`,
    );
  }
  return {
    productoAnteriorId: credito.productoId,
    productoNuevoId: nuevo.id,
    nombreAnterior: anterior?.nombre ?? null,
    nombreNuevo: nuevo.nombre,
    unidades,
    costoAnterior: Number(credito.costoArticulo ?? 0),
    costoNuevo: Number(nuevo.costo) * unidades,
  };
}

async function verificarSinAprobacionesPendientes(
  tx: TransaccionPrisma,
  id: string,
  credito: CreditoEdicion,
) {
  const revisionPendiente = await tx.aprobacion.findFirst({
    where: {
      estado: 'PENDIENTE',
      referenciaId: { in: [id, ...credito.cuotas.map((c) => c.id)] },
      tipoAprobacion: {
        in: [
          'PAGO_TRANSFERENCIA',
          'REPROGRAMACION_CUOTA',
          'PRORROGA_PAGO',
          'BAJA_POR_PERDIDA',
        ],
      },
    },
    select: { id: true },
  });
  if (revisionPendiente) {
    throw new BadRequestException(
      'Resuelva primero el pago por transferencia o la solicitud pendiente de revisión.',
    );
  }
}

/**
 * Reparto del abonado corregido entre capital e interés con la regla
 * histórica (la misma de `partesPendientes` y de la importación): el
 * dinero cubre primero el interés y luego el capital; la mora nunca.
 * Solo aplica a cuotas sin DetallePago: con pagos reales la cobertura
 * viene de los detalles y no se reescribe. Los totales del préstamo solo
 * se mueven cuando el abonado fue parte de la corrección.
 *
 * `deltaPagado` se mide con el valor BRUTO enviado (no el `montoPagado`
 * topado a la obligación): la parte que excede la cuota ya entra por
 * `excedentes` y distribuirla dos veces inflaría el saldo. Las
 * correcciones que solo tocan la obligación no mueven este delta: su
 * excedente ya se deriva del `montoPagado` resultante.
 *
 * Las cuotas con DetallePago también entran: el abonado corregido es la
 * cifra que la cuota reconoce y los totales del crédito deben moverse con
 * ella. El detalle del pago no se reescribe — es el rastro del dinero—;
 * el reparto capital/interés del ajuste usa la misma cobertura que el
 * resto de correcciones.
 */
function calcularAjustesPagado(
  cuotasCorregidas: readonly CuotaCorregida[],
  pagadoInput: ReadonlyMap<string, number>,
): { ajustesPagado: PlanEditado['ajustesPagado']; deltaPagado: number } {
  const antesPorCuota = new Map(cuotasCorregidas.map((c) => [c.id, c]));
  /*
   * El abonado que la cuota reconoce (`montoPagado`) va topado a la
   * obligación; el excedente ya reenviado vive en `excedentePrevio`
   * (ajustes_cuota). El bruto que la cuota recibió es la suma de ambos:
   * medir el delta contra solo el topado convertía cada re-corrección del
   * mismo abono en dinero nuevo (los 9.000 fantasma del caso reportado).
   */
  const recibidoAntes = (c: CuotaCorregida | undefined) =>
    (c?.antes.montoPagado ?? 0) + (c?.excedentePrevio ?? 0);
  const deltaPagado = [...pagadoInput].reduce(
    (s, [cuotaId, pagado]) =>
      s + pagado - recibidoAntes(antesPorCuota.get(cuotaId)),
    0,
  );
  const cubiertoHistorico = (
    pagado: number,
    capital: number,
    interes: number,
  ) => {
    const i = Math.min(pagado, interes);
    return {
      interes: i,
      capital: Math.min(Math.max(0, pagado - interes), capital),
    };
  };
  let dTotal = 0,
    dCapital = 0,
    dInteres = 0;
  for (const c of cuotasCorregidas) {
    const input = pagadoInput.get(c.id);
    if (input === undefined) continue;
    const antes = cubiertoHistorico(
      c.antes.montoPagado,
      c.antes.montoCapital,
      c.antes.montoInteres,
    );
    const despues = cubiertoHistorico(
      c.montoPagado,
      c.montoCapital,
      c.montoInteres,
    );
    dTotal += input - recibidoAntes(c);
    dCapital += despues.capital - antes.capital;
    dInteres += despues.interes - antes.interes;
  }
  const ajustesPagado =
    dTotal !== 0 || dCapital !== 0 || dInteres !== 0
      ? { total: dTotal, capital: dCapital, interes: dInteres }
      : null;
  return { ajustesPagado, deltaPagado };
}

/**
 * Cálculo puro del plan editado: corrección de obligaciones, proyección de
 * cuotas restantes, distribución del excedente, estado resultante e
 * instantáneas antes/después para la huella y la auditoría.
 */
function construirPlanEditado(
  e: EntradaEdicion,
  cambios: EditarPlanAdministrativoDto,
  calculado: ReturnType<Calculadora>,
  cambioArticulo: CambioArticuloEdicion | null,
  soloProducto: boolean,
): PlanEditado {
  const {
    credito,
    articulo,
    frecuencia,
    inicial,
    precio,
    precioAnterior,
    monto,
    nuevaPrimera,
    hoy,
  } = e;
  const correcciones = e.correcciones;
  const recalculaInteres =
    e.editaCapital ||
    cambios.tasaInteres !== undefined ||
    cambios.tipoAmortizacion !== undefined ||
    cambios.plazoMeses !== undefined;
  const interesTotal = recalculaInteres
    ? calculado.interesTotal
    : Number(credito.interesTotal);
  const cuotas = cuotasConPagos(credito) as unknown as CuotaCorreccion[];
  // Corrección directa de la obligación: las cuotas corregidas se
  // conservan íntegras (mismo id y relaciones) y los totales del crédito
  // se derivan de ellas. Los pagos recibidos no se tocan.
  const { cuotas: cuotasCorregidas, excedentes } = correcciones.length
    ? aplicarCorreccionesCuotas(cuotas, correcciones)
    : {
        cuotas: cuotas as unknown as CuotaCorregida[],
        excedentes: [] as ExcedenteOrigen[],
      };
  const idsProtegidos = new Set(correcciones.map((c) => c.cuotaId));
  /*
   * Edición exclusivamente de obligaciones: solo viajan correcciones de
   * cuota (y su tratamiento de excedente), sin tocar monto, plazo,
   * frecuencia, producto ni fechas del plan. En artículos la deuda la
   * mandan precio e inicial —el calendario es solo forma de cobro— así
   * que ninguna cuota se libera ni se regenera: cada corrección aplica en
   * el lugar y el resto del plan queda intacto.
   */
  const CAMPOS_QUE_REHACEN_PLAN = new Set([
    'monto', 'cuotaInicial', 'tasaInteres', 'plazoMeses', 'cantidadCuotas',
    'frecuenciaPago', 'tipoAmortizacion', 'fechaInicio', 'fechaPrimerCobro',
    'fechaSiguienteCuota', 'precioPactado', 'productoId', 'soloCalendario',
    'reconstruirPlan',
  ]);
  const edicionSoloObligaciones =
    correcciones.length > 0 &&
    !Object.entries(cambios).some(
      ([k, v]) => v !== undefined && CAMPOS_QUE_REHACEN_PLAN.has(k),
    );
  const deltaCapital = correcciones.length
    ? cuotasCorregidas.reduce(
        (s, c) => s + c.montoCapital - c.antes.montoCapital,
        0,
      )
    : 0;
  const deltaInteres = correcciones.length
    ? cuotasCorregidas.reduce(
        (s, c) => s + c.montoInteres - c.antes.montoInteres,
        0,
      )
    : 0;
  const deltaObligacion = correcciones.length
    ? cuotasCorregidas.reduce((s, c) => s + c.monto - c.antes.monto, 0)
    : 0;
  // El abonado corregido mueve el pendiente en sentido contrario: más dinero
  // registrado como pagado, menos saldo. Se mide con el valor BRUTO enviado
  // (no el `montoPagado` topado a la obligación): la parte que excede la
  // cuota ya entra por `excedentes` y distribuirla dos veces inflaría el saldo.
  // Las correcciones que solo tocan la obligación no mueven este delta: su
  // excedente ya se deriva del `montoPagado` resultante.
  const pagadoInput = new Map(
    correcciones
      .filter((c) => c.montoPagado !== undefined)
      .map((c) => [c.cuotaId, c.montoPagado as number]),
  );
  const { ajustesPagado, deltaPagado } = calcularAjustesPagado(
    cuotasCorregidas,
    pagadoInput,
  );
  const interesTotalEfectivo = correcciones.length
    ? Number(credito.interesTotal) + deltaInteres
    : interesTotal;
  /*
   * El precio del artículo es un dato fijo del bien: corregir el capital de
   * las cuotas mueve la deuda (`montoEfectivo`) pero NO el precio pactado.
   * Antes se le sumaba `deltaCapital` y cada corrección de cuota inflaba el
   * valor del artículo (caso real: cartera histórica donde la cuota pactada
   * se cargó entera en `montoCapital` y el precio se duplicó). El precio
   * solo cambia cuando se edita explícitamente (`precioPactado`/`cuotaInicial`).
   */
  const precioEfectivo =
    articulo && !e.editaPrecio && credito.precioVentaArticulo !== null
      ? Number(credito.precioVentaArticulo)
      : precio;
  /*
   * En artículos la deuda (`monto`) y el precio son datos del bien: las
   * correcciones de cuota son solo calendario de pago y no los mueven.
   * `monto` solo cambia cuando se editan explícitamente precio o inicial
   * (precio − inicial). En EFECTIVO el capital sí es la suma de las cuotas.
   */
  const montoEfectivo = articulo
    ? e.editaCapital && precioEfectivo !== null
      ? Math.max(0, precioEfectivo - inicial)
      : Number(credito.monto)
    : correcciones.length
      ? Number(credito.monto) + deltaCapital
      : monto;
  /*
   * Deuda restante del artículo para repartir entre las cuotas futuras:
   * obligación del crédito (precio − inicial + interés) menos lo abonado,
   * más la mora pendiente. Como el calendario puede divergir de la deuda,
   * las cuotas nuevas cobran esto y no el remanente de la tabla.
   */
  const articuloDeuda =
    articulo &&
    precioEfectivo !== null &&
    credito.capitalPagado !== null &&
    credito.interesPagado !== null
      ? (() => {
          const moraPendiente = cuotas.reduce(
            (s, c) =>
              s +
              Math.max(
                0,
                Number(c.montoInteresMora ?? 0) - Number(c.pagos?.mora ?? 0),
              ),
            0,
          );
          const capitalPagado =
            Number(credito.capitalPagado) + (ajustesPagado?.capital ?? 0);
          const interesPagado =
            Number(credito.interesPagado) + (ajustesPagado?.interes ?? 0);
          /*
           * En cartera histórica importada, `capitalPagado` puede superar
           * `montoEfectivo` porque los abonos se registraron contra el capital
           * original (que se está corrigiendo ahora). Topar al `montoEfectivo`
           * evita que `restante` resulte negativo y se fuerce a cero,
           * produciendo cuotas de $0 y el error «reduce el importe».
           * El interés pagado se recalcula proporcionalmente para no inflar
           * el `restante` artificialmente.
           */
          const capitalPagadoEfectivo = Math.min(capitalPagado, montoEfectivo);
          const interesPagadoEfectivo =
            capitalPagado > 0
              ? Math.round((interesPagado * capitalPagadoEfectivo) / capitalPagado)
              : interesPagado;
          const restante = Math.max(
            0,
            Math.round(
              (montoEfectivo +
                interesTotalEfectivo -
                Number(credito.interesCondonado ?? 0) -
                Number(credito.interesMoraPagado ?? 0) -
                capitalPagadoEfectivo -
                interesPagadoEfectivo +
                moraPendiente) *
                100,
            ) / 100,
          );
          return {
            restante,
            capital: Math.max(0, montoEfectivo - capitalPagadoEfectivo),
            interes: Math.max(
              0,
              interesTotalEfectivo -
                Number(credito.interesCondonado ?? 0) -
                interesPagadoEfectivo,
            ),
          };
        })()
      : undefined;
  let plan;
  if (soloProducto) {
    plan = {
      conservadas: cuotasCorregidas as PlanCuotasRestantes['conservadas'],
      futuras: [] as CuotaFuturaPlan[],
      saldo: Number(credito.saldoPendiente),
    };
  } else {
    plan = proyectarCuotasRestantes(
      cuotasCorregidas,
      {
        capital: Number(credito.monto) + deltaCapital,
        interes: Number(credito.interesTotal) + deltaInteres,
        // El saldo base son las obligaciones pendientes tras la corrección:
        // el cambio de importe más el excedente que quedó sin obligación.
        saldo:
          Number(credito.saldoPendiente) +
          deltaObligacion -
          deltaPagado +
          excedentes.reduce((s, exc) => s + exc.monto, 0),
        condonado: Number(credito.interesCondonado),
      },
      {
        capital: correcciones.length
          ? Number(credito.monto) + deltaCapital
          : montoEfectivo,
        interes: interesTotalEfectivo,
        frecuencia,
        cantidad: calculado.cantidad,
        cambiaFrecuencia: frecuencia !== credito.frecuenciaPago,
        primeraFutura:
          nuevaPrimera ??
          (cambios.fechaInicio
            ? calculado.cuotas[0]?.fechaVencimiento
            : undefined),
      },
      hoy,
      {
        idsProtegidos,
        permitirLiquidar: correcciones.length > 0,
        articuloCalendario: articulo,
        articuloDeuda,
        conservarPlanCompleto: edicionSoloObligaciones && !!articulo,
        historiaAsumida: !!credito.cargaHistoricaEn,
      },
    );
  }
  if (
    plan.conservadas.length &&
    !credito.cargaHistoricaEn &&
    (cambios.fechaInicio !== undefined || cambios.fechaPrimerCobro)
  ) {
    throw new BadRequestException(
      'El inicio y el primer cobro tienen historial. Puede programar la primera cuota futura sin cambiar esas fechas.',
    );
  }
  const { conservadas, futuras } = plan;
  const cierre = cerrarPlanConExcedente({
    credito,
    cambios,
    hoy,
    plan,
    excedentes,
    soloProducto,
    corrigeLiquidado: e.corrigeLiquidado,
  });
  const {
    nuevas,
    excedenteResult,
    excedenteAplicado,
    remanenteTotal,
    fechaPrimerCobro,
  } = cierre;
  let { saldoFinal, estado } = cierre;
  /*
   * En artículos el saldo que debe el cliente lo manda el crédito, no las
   * cuotas: obligación pactada (precio − inicial + interés − condonado −
   * mora pagada) menos lo abonado (capital/interés/mora), más la mora
   * pendiente. Las cuotas son el calendario de cobro; si su capital
   * corregido supera lo financiado, la diferencia no es deuda del cliente.
   * Aplica a toda edición del plan porque el calendario puede divergir de
   * la deuda en cualquier momento.
   */
  if (
    articulo &&
    precioEfectivo !== null &&
    credito.capitalPagado !== null &&
    credito.interesPagado !== null
  ) {
    const moraPendiente = nuevas.reduce(
      (s, c) =>
        s +
        Math.max(
          0,
          Number(c.montoInteresMora ?? 0) - Number(c.pagos?.mora ?? 0),
        ),
      0,
    );
    const capitalExcedente = excedenteResult.aplicaciones.reduce(
      (s, a) => s + a.montoCapital,
      0,
    );
    const interesExcedente = excedenteResult.aplicaciones.reduce(
      (s, a) => s + a.montoInteres,
      0,
    );
    const moraExcedente = excedenteResult.aplicaciones.reduce(
      (s, a) => s + a.montoInteresMora,
      0,
    );
    const capitalPagado =
      Number(credito.capitalPagado) +
      (ajustesPagado?.capital ?? 0) +
      capitalExcedente;
    const interesPagado =
      Number(credito.interesPagado) +
      (ajustesPagado?.interes ?? 0) +
      interesExcedente;
    const moraPagada = Number(credito.interesMoraPagado ?? 0) + moraExcedente;
    saldoFinal = Math.max(
      0,
      Math.round(
        (montoEfectivo +
          interesTotalEfectivo -
          Number(credito.interesCondonado ?? 0) -
          moraPagada -
          capitalPagado -
          interesPagado +
          moraPendiente -
          excedenteResult.interesCondonadoAdicional) *
          100,
      ) / 100,
    );
    if (saldoFinal <= 0) estado = EstadoPrestamo.PAGADO;
  }
  const { antes, despues, correccionesInfo, excedenteInfo } =
    construirInstantaneas({
      credito,
      cambios,
      entrada: e,
      frecuencia,
      inicial,
      precioAnterior,
      montoEfectivo,
      interesTotalEfectivo,
      precioEfectivo,
      saldoFinal,
      fechaPrimerCobro,
      estado,
      cuotas,
      nuevas,
      cuotasCorregidas,
      correcciones,
      cambioArticulo,
      excedentes,
      excedenteResult,
      remanenteTotal,
    });
  return {
    cuotasCorregidas,
    excedentes,
    deltaCapital,
    deltaInteres,
    deltaObligacion,
    ajustesPagado,
    montoEfectivo,
    interesTotalEfectivo,
    precioEfectivo,
    conservadas,
    futuras,
    nuevas,
    excedenteResult,
    excedenteAplicado,
    remanenteTotal,
    saldoFinal,
    fechaPrimerCobro,
    estado,
    correccionesInfo,
    excedenteInfo,
    antes,
    despues,
    soloProducto,
  };
}

/**
 * Cierre del plan: completa las cuotas futuras para el motor, distribuye el
 * excedente según el tratamiento indicado y deriva saldo y estado finales.
 */
function cerrarPlanConExcedente(args: {
  credito: CreditoEdicion;
  cambios: EditarPlanAdministrativoDto;
  hoy: string;
  plan: {
    conservadas: PlanCuotasRestantes['conservadas'];
    futuras: CuotaFuturaPlan[];
    saldo: number;
  };
  excedentes: ExcedenteOrigen[];
  soloProducto: boolean;
  corrigeLiquidado: boolean;
}) {
  const {
    credito,
    cambios,
    hoy,
    plan,
    excedentes,
    soloProducto,
    corrigeLiquidado,
  } = args;
  const { conservadas, futuras } = plan;
  const nuevas = [...conservadas, ...futuras] as unknown as CuotaCorregida[];
  // Las cuotas futuras aún no tienen fila: se les agregan los campos del
  // motor para que la distribución del excedente las pueda tocar; sus
  // ids reales se resuelven después de persistirlas.
  for (const c of nuevas) {
    if ((c as { pagos?: unknown }).pagos === undefined) {
      Object.assign(c, {
        id: `futura-${c.numeroCuota}`,
        fechaVencimientoProrroga: null,
        fechaPago: null,
        extensionId: null,
        detalles: 0,
        pagos: { capital: 0, interes: 0, mora: 0, monto: 0 },
      });
    }
  }
  if (excedentes.length && !cambios.tratamientoExcedente) {
    throw new BadRequestException(
      'La corrección genera un excedente a favor del cliente: indique su tratamiento.',
    );
  }
  const excedenteResult: ResultadoExcedente = excedentes.length
    ? distribuirExcedente(
        nuevas,
        excedentes,
        cambios.tratamientoExcedente!,
        hoy,
      )
    : {
        cuotasTocadas: new Set<number>(),
        aplicaciones: [],
        remanentes: [],
        interesCondonadoAdicional: 0,
      };
  // El dinero del excedente ya estaba recibido: aplicarlo a cuotas
  // reduce la obligación pendiente; lo que queda sin aplicar es saldo
  // a favor del cliente (pasivo propio), no deuda suya.
  const excedenteAplicado = excedenteResult.aplicaciones.reduce(
    (s, a) => s + a.monto,
    0,
  );
  const remanenteTotal = excedenteResult.remanentes.reduce(
    (s, r) => s + r.monto,
    0,
  );
  const saldoFinal = Math.max(
    0,
    plan.saldo - excedenteAplicado - excedenteResult.interesCondonadoAdicional,
  );
  const fechaPrimerCobro =
    conservadas.length > 0
      ? credito.fechaPrimerCobro
      : futuras[0]?.fechaVencimiento;
  let estado = estadoDePlanEditado(
    corrigeLiquidado ? EstadoPrestamo.ACTIVO : credito.estado,
    conservadas,
    hoy,
  );
  if (soloProducto) estado = credito.estado;
  else if (
    saldoFinal <= 0 &&
    nuevas.every((c) => c.estado === EstadoCuota.PAGADA)
  )
    estado = EstadoPrestamo.PAGADO;
  return {
    nuevas,
    excedenteResult,
    excedenteAplicado,
    remanenteTotal,
    saldoFinal,
    fechaPrimerCobro,
    estado,
  };
}

/** Instantáneas antes/después y resúmenes de corrección y excedente para huella y auditoría. */
function construirInstantaneas(args: {
  credito: CreditoEdicion;
  cambios: EditarPlanAdministrativoDto;
  entrada: EntradaEdicion;
  frecuencia: FrecuenciaPago;
  inicial: number;
  precioAnterior: number | null;
  montoEfectivo: number;
  interesTotalEfectivo: number;
  precioEfectivo: number | null;
  saldoFinal: number;
  fechaPrimerCobro: Date | null | undefined;
  estado: EstadoPrestamo;
  cuotas: readonly FilaCuotaTabla[];
  nuevas: readonly FilaCuotaTabla[];
  cuotasCorregidas: readonly CuotaCorregida[];
  correcciones: CorreccionesEdicion;
  cambioArticulo: CambioArticuloEdicion | null;
  excedentes: readonly ExcedenteOrigen[];
  excedenteResult: ResultadoExcedente;
  remanenteTotal: number;
}): {
  antes: InstantaneaPlan;
  despues: InstantaneaPlan;
  correccionesInfo: CorreccionInfo[];
  excedenteInfo: ExcedenteInfo;
} {
  const { credito, cambios, entrada, frecuencia, inicial, precioAnterior } =
    args;
  const tabla = (filas: readonly FilaCuotaTabla[]) =>
    filas.map((c) => ({
      numeroCuota: c.numeroCuota,
      monto: c.monto,
      montoCapital: c.montoCapital,
      montoInteres: c.montoInteres,
      montoPagado: c.montoPagado,
      fechaVencimiento: c.fechaVencimiento,
      fechaVencimientoProrroga: c.fechaVencimientoProrroga ?? null,
    }));
  const antes: InstantaneaPlan = {
    monto: Number(credito.monto),
    inicial: Number(credito.cuotaInicial),
    precio: precioAnterior,
    interes: Number(credito.interesTotal),
    saldo: Number(credito.saldoPendiente),
    notas: credito.notas,
    estado: credito.estado,
    plazo: credito.plazoMeses,
    frecuencia: credito.frecuenciaPago,
    tasa: Number(credito.tasaInteres),
    tipo: credito.tipoAmortizacion,
    fechaInicio: credito.fechaInicio,
    fechaPrimerCobro: credito.fechaPrimerCobro,
    productoId: credito.productoId,
    costoArticulo:
      credito.costoArticulo === null ? null : Number(credito.costoArticulo),
    cuotas: tabla(args.cuotas),
  };
  const despues: InstantaneaPlan = {
    monto: args.montoEfectivo,
    inicial,
    precio: args.precioEfectivo,
    interes: args.interesTotalEfectivo,
    saldo: args.saldoFinal,
    notas: cambios.notas ?? credito.notas,
    estado: args.estado,
    plazo: cambios.plazoMeses ?? credito.plazoMeses,
    frecuencia,
    tasa: cambios.tasaInteres ?? Number(credito.tasaInteres),
    tipo: cambios.tipoAmortizacion ?? credito.tipoAmortizacion,
    fechaInicio: entrada.inicio,
    fechaPrimerCobro: args.fechaPrimerCobro,
    productoId: args.cambioArticulo?.productoNuevoId ?? credito.productoId,
    costoArticulo: costoArticuloEfectivo(
      args.cambioArticulo,
      credito.costoArticulo,
    ),
    cuotas: tabla(args.nuevas),
  };
  const correccionesInfo: CorreccionInfo[] = args.correcciones.length
    ? args.cuotasCorregidas
        .filter(
          (c) =>
            c.monto !== c.antes.monto ||
            c.montoCapital !== c.antes.montoCapital ||
            c.montoInteres !== c.antes.montoInteres ||
            c.montoInteresMora !== c.antes.montoInteresMora ||
            c.montoPagado !== c.antes.montoPagado,
        )
        .map((c) => ({
          cuotaId: c.id,
          numeroCuota: c.numeroCuota,
          antes: c.antes,
          despues: {
            monto: c.monto,
            montoCapital: c.montoCapital,
            montoInteres: c.montoInteres,
            montoInteresMora: c.montoInteresMora,
            montoPagado: c.montoPagado,
          },
        }))
    : [];
  const excedenteInfo: ExcedenteInfo = {
    total: args.excedentes.reduce((s, exc) => s + exc.monto, 0),
    tratamiento: cambios.tratamientoExcedente ?? null,
    aplicaciones: args.excedenteResult.aplicaciones,
    remanentes: args.excedenteResult.remanentes,
    interesCondonadoAdicional: args.excedenteResult.interesCondonadoAdicional,
    saldoAFavor: args.remanenteTotal,
  };
  return { antes, despues, correccionesInfo, excedenteInfo };
}

/**
 * Ajuste contable de la corrección de obligación: capital por el mecanismo
 * de cartera (EFECTIVO) o de venta (ARTICULO), según la naturaleza del
 * crédito. El interés no se reconoce hasta cobrarse. Solo existe cuando el
 * crédito ya está contabilizado (asiento, movimiento o desembolsado).
 */
async function resolverAjusteCorreccionContable(
  tx: TransaccionPrisma,
  e: EntradaEdicion,
  plan: Pick<PlanEditado, 'deltaCapital' | 'precioEfectivo'>,
): Promise<{
  ajusteCorreccion: AjusteCorreccionEdicion | null;
  contabilizado: boolean;
}> {
  const { credito, correcciones } = e;
  if (!correcciones.length)
    return { ajusteCorreccion: null, contabilizado: false };
  const id = credito.id;
  const asientoPrevia = await tx.journalEntry.findFirst({
    where: { referenceId: id },
    select: { id: true },
  });
  const movimientoPrevio = await tx.transaccion.findFirst({
    where: { referenciaId: id },
    select: { id: true },
  });
  const contabilizado = Boolean(
    asientoPrevia || movimientoPrevio || desembolsadoVivo(credito),
  );
  if (
    !contabilizado ||
    (plan.deltaCapital === 0 &&
      !(e.articulo && plan.precioEfectivo !== e.precioAnterior))
  ) {
    return { ajusteCorreccion: null, contabilizado };
  }
  if (e.articulo) {
    /*
     * En artículos la obligación de cuota es calendario de pago: corregir
     * su capital no mueve la deuda del crédito (la manda el precio del
     * artículo), así que no genera ajuste de cartera ni de venta. El único
     * ajuste de artículo posible sería de precio, que no se combina con
     * correcciones de cuota.
     */
    return { ajusteCorreccion: null, contabilizado };
  }
  if (plan.deltaCapital === 0) return { ajusteCorreccion: null, contabilizado };
  const desembolso = await tx.journalEntry.findFirst({
    where: {
      referenceId: id,
      referenceType: 'DESEMBOLSO',
      lines: { some: { accountCode: '1.3.1', debitAmount: { gt: 0 } } },
    },
    select: { id: true },
  });
  if (!desembolso) {
    throw new BadRequestException(
      'La corrección del capital de una operación contabilizada requiere un ajuste contable autorizado.',
    );
  }
  return {
    ajusteCorreccion: {
      tipo: 'EFECTIVO',
      diferenciaCapital: plan.deltaCapital,
      precioAnterior: null,
      precioNuevo: null,
    },
    contabilizado,
  };
}

interface OpcionesEdicionPlan {
  confirmar?: ConfirmarPlanAdministrativoDto;
  ledger?: LedgerEdicion;
  generarNumero?: (prefijo: string) => string;
}

export async function editarPlanAdministrativo(
  prisma: PrismaService,
  id: string,
  cambios: EditarPlanAdministrativoDto,
  actor: UsuarioAutenticado,
  calcular: Calculadora,
  opciones: OpcionesEdicionPlan = {},
) {
  const { confirmar, ledger, generarNumero } = opciones;
  if (
    actor.rol !== RolUsuario.ADMIN &&
    actor.rol !== RolUsuario.SUPER_ADMINISTRADOR
  ) {
    throw new ForbiddenException(
      'Esta edición del plan solo está disponible para la administración.',
    );
  }
  // La corrección exclusivamente de calendario no reparte importes: tiene
  // su propio camino porque el plan protegido no admite redistribución.
  if (cambios.soloCalendario) {
    if (cambios.reconstruirPlan) {
      throw new BadRequestException(
        'Elija una sola corrección: calendario o reconstrucción del plan.',
      );
    }
    return editarSoloCalendario(prisma, id, cambios, actor, confirmar);
  }
  try {
    return await prisma.$transaction(
      async (tx) => {
        const entrada = await cargarYValidarEdicion(tx, id, cambios, confirmar);
        const { credito, corrigeLiquidado } = entrada;
        // La reconstrucción del plan histórico reemplaza todas las cuotas:
        // no convive con la conservación de cuotas protegidas ni con ajustes
        // de capital, así que tiene su propio camino dentro de la misma
        // transacción, huella y motivo.
        if (cambios.reconstruirPlan) {
          await verificarSinAprobacionesPendientes(tx, id, credito);
          const calculado = calcular(credito, {
            ...cambios,
            monto: entrada.monto,
          });
          return reconstruirPlanHistorico(tx, {
            id,
            credito,
            entrada,
            cambios,
            calculado,
            actor,
            confirmar,
            hoy: entrada.hoy,
            ledger,
            generarNumero,
          });
        }
        const { ajusteCartera, ajusteVenta } = await resolverAjustesDeCapital(
          tx,
          entrada,
          cambios,
          ledger,
        );
        const cambioArticulo = await resolverCambioDeArticulo(
          tx,
          credito,
          cambios,
        );
        await verificarSinAprobacionesPendientes(tx, id, credito);
        const calculado = calcular(credito, {
          ...cambios,
          monto: entrada.monto,
        });
        const soloProducto =
          cambioArticulo !== null &&
          Object.entries(cambios).every(
            ([k, valor]) =>
              valor === undefined ||
              [
                'version',
                'productoId',
                'notas',
                'motivo',
                'huella',
                'tipoCambio',
                'autorizaAjusteCartera',
              ].includes(k),
          );
        const plan = construirPlanEditado(
          entrada,
          cambios,
          calculado,
          cambioArticulo,
          soloProducto,
        );
        const { conservadas, futuras, excedenteResult, remanenteTotal } = plan;
        const { ajusteCorreccion, contabilizado } =
          await resolverAjusteCorreccionContable(tx, entrada, plan);
        const devolucion =
          remanenteTotal > 0 && cambios.tratamientoExcedente === 'DEVOLUCION'
            ? await cajaDeDevolucion(tx, id, excedenteResult.remanentes)
            : null;
        if (devolucion && !ledger?.registrarExcedenteCuota) {
          throw new BadRequestException(
            'La devolución requiere el registro contable de la salida.',
          );
        }
        const huella = huellaSnapshot({
          id,
          version: credito.version,
          antes: plan.antes,
          despues: plan.despues,
          ajusteCartera,
          ajusteVenta,
          cambioArticulo,
          ajusteCorreccion,
          devolucion,
          correccionesCuotas: plan.correccionesInfo,
          excedente: plan.excedenteInfo,
          totalesPagados: [
            credito.totalPagado,
            credito.capitalPagado,
            credito.interesPagado,
            credito.interesMoraPagado,
          ],
          cuotas: cuotasConPagos(credito).map((c) => [
            c.id,
            c.detalles,
            c.estado,
            c.fechaPago,
            c.extensionId,
            c.montoInteresMora,
          ]),
        });
        const resultado: ResultadoEdicionPlan = {
          huella,
          interesTotal: plan.interesTotalEfectivo,
          devolucion,
          totalFinal:
            plan.montoEfectivo +
            plan.interesTotalEfectivo -
            Number(credito.interesCondonado) -
            excedenteResult.interesCondonadoAdicional,
          ajusteCartera,
          ajusteVenta,
          cambioArticulo,
          ajusteCorreccion,
          estadoPropuesto: plan.estado,
          cuotaProyectada: futuras[0]?.monto ?? null,
          plazoInteresMeses: calculado.plazoInteresMeses,
          cuotas: plan.despues.cuotas,
          cuotasConservadas: conservadas.length,
          saldoPendiente: plan.saldoFinal,
          correccionesCuotas: plan.correccionesInfo,
          excedente: plan.excedenteInfo,
        };
        if (!confirmar) return resultado;
        if (confirmar.huella !== huella) {
          throw new ConflictException(
            'El crédito cambió después de la simulación. Revise el nuevo plan antes de guardar.',
          );
        }
        const requiereAutorizacion = Boolean(
          ajusteCartera ||
          ajusteVenta ||
          cambioArticulo ||
          ajusteCorreccion ||
          corrigeLiquidado ||
          plan.correccionesInfo.length > 0 ||
          plan.excedenteInfo.total > 0,
        );
        if (
          requiereAutorizacion &&
          (!confirmar.autorizaAjusteCartera ||
            confirmar.tipoCambio !== 'CORRECCION')
        ) {
          throw new BadRequestException(
            'Autorice el ajuste de cartera como corrección de datos antes de guardar.',
          );
        }
        return await confirmarEdicionPlan(tx, {
          id,
          credito,
          actor,
          ledger,
          generarNumero,
          confirmar,
          cambios,
          entrada,
          plan,
          calculado,
          ajusteCartera,
          ajusteVenta,
          cambioArticulo,
          ajusteCorreccion,
          devolucion,
          remanenteTotal,
          contabilizado,
          resultado,
        });
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: 30_000,
      },
    );
  } catch (error) {
    if (['P2025', 'P2034'].includes(codigoDeError(error) ?? '')) {
      throw new ConflictException(
        'El crédito cambió durante la edición. Vuelva a simular.',
      );
    }
    throw error;
  }
}

interface ConfirmacionEdicion {
  id: string;
  credito: CreditoEdicion;
  actor: UsuarioAutenticado;
  ledger?: LedgerEdicion;
  generarNumero?: (prefijo: string) => string;
  confirmar: ConfirmarPlanAdministrativoDto;
  cambios: EditarPlanAdministrativoDto;
  entrada: EntradaEdicion;
  plan: PlanEditado;
  calculado: ReturnType<Calculadora>;
  ajusteCartera: AjusteCarteraEdicion | null;
  ajusteVenta: AjusteVentaEdicion | null;
  cambioArticulo: CambioArticuloEdicion | null;
  ajusteCorreccion: AjusteCorreccionEdicion | null;
  devolucion: { cajaId: string; nombre: string; cuentaCaja: string } | null;
  remanenteTotal: number;
  contabilizado: boolean;
  resultado: ResultadoEdicionPlan;
}

/** Persistencia del plan: cuotas futuras, cuotas conservadas tocadas y préstamo. */
async function persistirCuotasYPrestamo(
  tx: TransaccionPrisma,
  c: ConfirmacionEdicion,
) {
  const { id, credito, plan } = c;
  const { conservadas, futuras, nuevas } = plan;
  const correcciones = c.entrada.correcciones;
  await guardarCuotasFuturas(
    tx,
    id,
    plan.cuotasCorregidas.slice(conservadas.length),
    futuras,
  );
  // Las cuotas conservadas corregidas o tocadas por el excedente se
  // actualizan aquí: `guardarCuotasFuturas` solo escribe la zona futura.
  const numerosTocados = plan.excedenteResult.cuotasTocadas;
  const idsCorregidas = new Set(correcciones.map((cor) => cor.cuotaId));
  const tocadas = conservadas.filter(
    (cuota) =>
      numerosTocados.has(cuota.numeroCuota) || idsCorregidas.has(cuota.id),
  );
  await Promise.all(
    tocadas.map((cuota) =>
      tx.cuota.update({
        where: { id: cuota.id, prestamoId: id },
        data: {
          monto: cuota.monto,
          montoCapital: cuota.montoCapital,
          montoInteres: cuota.montoInteres,
          montoInteresMora: cuota.montoInteresMora,
          montoPagado: cuota.montoPagado,
          estado: cuota.estado,
          fechaPago: cuota.fechaPago,
        },
      }),
    ),
  );
  await tx.prestamo.update({
    where: { id, version: credito.version, eliminadoEn: null },
    data: datosActualizacionPrestamo(c, nuevas),
  });
}

/** Campos que cambian en el préstamo tras una edición confirmada. */
function datosActualizacionPrestamo(
  c: ConfirmacionEdicion,
  nuevas: readonly CuotaCorregida[],
) {
  const { credito, cambios, plan, calculado } = c;
  const { frecuencia, inicial, editaPrecio } = c.entrada;
  const correcciones = c.entrada.correcciones;
  const { cambioArticulo } = c;
  const { precioVentaArticulo, margenArticulo } = camposPrecioYMargen(c);
  return {
    monto: plan.montoEfectivo,
    cuotaInicial: editaPrecio ? inicial : undefined,
    precioVentaArticulo,
    margenArticulo,
    saldoPendiente: plan.saldoFinal,
    interesTotal: plan.interesTotalEfectivo,
    // Abonado corregido y excedentes aplicados: los acumulados del préstamo
    // reflejan tanto lo cubierto en las cuotas corregidas como el capital/
    // interés/mora aplicado a otras cuotas mediante excedentes.
    totalPagado: plan.ajustesPagado?.total
      ? Number(credito.totalPagado) + plan.ajustesPagado.total
      : undefined,
    capitalPagado: (() => {
      const capitalExcedente = plan.excedenteResult.aplicaciones.reduce(
        (s, a) => s + a.montoCapital,
        0,
      );
      const delta = (plan.ajustesPagado?.capital ?? 0) + capitalExcedente;
      return delta ? Number(credito.capitalPagado) + delta : undefined;
    })(),
    interesPagado: (() => {
      const interesExcedente = plan.excedenteResult.aplicaciones.reduce(
        (s, a) => s + a.montoInteres,
        0,
      );
      const delta = (plan.ajustesPagado?.interes ?? 0) + interesExcedente;
      return delta ? Number(credito.interesPagado) + delta : undefined;
    })(),
    interesMoraPagado: (() => {
      const moraExcedente = plan.excedenteResult.aplicaciones.reduce(
        (s, a) => s + a.montoInteresMora,
        0,
      );
      return moraExcedente
        ? Number(credito.interesMoraPagado ?? 0) + moraExcedente
        : undefined;
    })(),
    interesCondonado:
      plan.excedenteResult.interesCondonadoAdicional > 0
        ? Number(credito.interesCondonado) +
          plan.excedenteResult.interesCondonadoAdicional
        : undefined,
    tasaInteres: cambios.tasaInteres,
    tipoAmortizacion: cambios.tipoAmortizacion,
    plazoMeses:
      cambios.plazoMeses !== undefined
        ? Math.max(1, Math.round(cambios.plazoMeses))
        : undefined,
    cantidadCuotas:
      correcciones.length || plan.soloProducto
        ? nuevas.length
        : calculado.cantidad,
    frecuenciaPago: frecuencia,
    fechaInicio: c.entrada.inicio,
    fechaPrimerCobro: plan.fechaPrimerCobro,
    fechaFin: plan.soloProducto
      ? credito.fechaFin
      : (nuevas.at(-1)?.fechaVencimiento ?? credito.fechaFin),
    estado: plan.estado,
    notas: cambios.notas,
    productoId: cambioArticulo?.productoNuevoId,
    precioProductoId: cambioArticulo ? null : undefined,
    costoArticulo: cambioArticulo ? cambioArticulo.costoNuevo : undefined,
    version: { increment: 1 },
    estadoSincronizacion: 'PENDIENTE' as const,
  };
}

/** Precio de venta y margen del artículo según la edición aplicada. */
function camposPrecioYMargen(c: ConfirmacionEdicion) {
  const { credito, plan } = c;
  const { articulo, editaPrecio, precio, precioAnterior } = c.entrada;
  const correcciones = c.entrada.correcciones;
  const precioEfectivo = plan.precioEfectivo;
  let precioVentaArticulo: number | null | undefined;
  if (editaPrecio) precioVentaArticulo = precio;
  else if (correcciones.length && articulo && precioEfectivo !== precioAnterior)
    precioVentaArticulo = precioEfectivo;
  let margenArticulo: number | undefined;
  if (c.cambioArticulo && precio !== null) {
    margenArticulo = precio - c.cambioArticulo.costoNuevo;
  } else if (editaPrecio && precio !== null && credito.costoArticulo !== null) {
    margenArticulo = precio - Number(credito.costoArticulo);
  } else if (
    correcciones.length &&
    articulo &&
    precioEfectivo !== null &&
    credito.costoArticulo !== null
  ) {
    margenArticulo = precioEfectivo - Number(credito.costoArticulo);
  }
  return { precioVentaArticulo, margenArticulo };
}

/** Registra el ajuste contable y movimiento de caja de una venta de artículo editada. */
export async function registrarAjusteVentaContable(
  tx: TransaccionPrisma,
  id: string,
  credito: Pick<CreditoEdicion, 'numeroPrestamo'>,
  actor: UsuarioAutenticado,
  ajusteVenta: AjusteVentaEdicion | null,
  ledger?: LedgerEdicion,
  generarNumero?: (prefijo: string) => string,
) {
  const dInicialVenta = ajusteVenta
    ? ajusteVenta.inicialNueva - ajusteVenta.inicialAnterior
    : 0;
  if (ajusteVenta && dInicialVenta !== 0) {
    if (!ajusteVenta.cajaId || !generarNumero) {
      throw new BadRequestException(
        'No se pudo resolver la caja del ajuste de la cuota inicial.',
      );
    }
    await tx.transaccion.create({
      data: {
        numeroTransaccion: generarNumero('AJS'),
        cajaId: ajusteVenta.cajaId,
        tipo:
          dInicialVenta > 0 ? TipoTransaccion.INGRESO : TipoTransaccion.EGRESO,
        monto: Math.abs(dInicialVenta),
        descripcion: `Ajuste de cuota inicial por corrección — crédito artículo #${credito.numeroPrestamo}`,
        creadoPorId: actor.id,
        tipoReferencia: 'AJUSTE_CUOTA_INICIAL',
        referenciaId: id,
      },
    });
  }
  const asientoVentaAjuste =
    ajusteVenta && ledger?.registrarAjusteVentaArticulo
      ? await ledger.registrarAjusteVentaArticulo(
          {
            prestamoId: id,
            precioAnterior: ajusteVenta.precioAnterior,
            precioNuevo: ajusteVenta.precioNuevo,
            inicialAnterior: ajusteVenta.inicialAnterior,
            inicialNueva: ajusteVenta.inicialNueva,
            cajaId: ajusteVenta.cajaId ?? undefined,
            cuentaCaja: ajusteVenta.cuentaCaja ?? undefined,
            createdBy: actor.id,
          },
          tx,
        )
      : null;
  if (dInicialVenta !== 0 && !asientoVentaAjuste?.id) {
    throw new ConflictException(
      'No se pudo contabilizar la corrección de la inicial.',
    );
  }
  return asientoVentaAjuste;
}

/** Asientos y movimientos derivados de la edición: cartera, venta, costo, corrección y excedente. */
async function registrarAjustesContables(
  tx: TransaccionPrisma,
  c: ConfirmacionEdicion,
) {
  const { id, credito, actor, ledger, generarNumero } = c;
  const { ajusteCartera, ajusteVenta } = c;
  const asientoAjuste =
    ajusteCartera && ledger
      ? await ledger.registrarAjusteCartera(
          {
            prestamoId: id,
            montoDiferencia: ajusteCartera.diferenciaCapital,
            createdBy: actor.id,
          },
          tx,
        )
      : null;
  const asientoVentaAjuste = await registrarAjusteVentaContable(
    tx,
    id,
    credito,
    actor,
    ajusteVenta,
    ledger,
    generarNumero,
  );
  return {
    asientoAjuste,
    asientoVentaAjuste,
    asientoCostoAjuste: await registrarAjusteCostoCambioArticulo(tx, c),
    asientoCorreccion: await registrarAsientoCorreccionObligacion(tx, c),
    ...(await registrarExcedenteContable(tx, c)),
  };
}

/** Ajuste de costo de inventario cuando se reemplaza el artículo del crédito. */
async function registrarAjusteCostoCambioArticulo(
  tx: TransaccionPrisma,
  c: ConfirmacionEdicion,
) {
  const { id, credito, actor, ledger } = c;
  const { cambioArticulo } = c;
  if (!cambioArticulo) return null;
  if (!credito.cargaHistoricaEn) {
    const movido = await tx.producto.updateMany({
      where: {
        id: cambioArticulo.productoNuevoId,
        stock: { gte: cambioArticulo.unidades },
      },
      data: { stock: { decrement: cambioArticulo.unidades } },
    });
    if (movido.count !== 1) {
      throw new BadRequestException(
        'Stock insuficiente: el artículo de reemplazo no tiene unidades disponibles.',
      );
    }
    if (
      cambioArticulo.productoAnteriorId &&
      cambioArticulo.productoAnteriorId !== cambioArticulo.productoNuevoId
    ) {
      await tx.producto.update({
        where: { id: cambioArticulo.productoAnteriorId },
        data: { stock: { increment: cambioArticulo.unidades } },
      });
    }
  }
  const ventaContabilizada = await tx.journalEntry.findFirst({
    where: { referenceType: 'VENTA_ARTICULO', referenceId: id },
    select: { id: true },
  });
  return ventaContabilizada && ledger?.registrarAjusteCostoArticulo
    ? await ledger.registrarAjusteCostoArticulo(
        {
          prestamoId: id,
          costoAnterior: cambioArticulo.costoAnterior,
          costoNuevo: cambioArticulo.costoNuevo,
          createdBy: actor.id,
        },
        tx,
      )
    : null;
}

/**
 * Ajuste contable de la corrección de obligación: capital por el mecanismo
 * de cartera (EFECTIVO) o de venta (ARTICULO), según la naturaleza del
 * crédito. El interés no se reconoce hasta cobrarse.
 */
async function registrarAsientoCorreccionObligacion(
  tx: TransaccionPrisma,
  c: ConfirmacionEdicion,
) {
  const { id, credito, actor, ledger } = c;
  const { ajusteCorreccion } = c;
  if (!ajusteCorreccion || !ledger) return null;
  if (
    ajusteCorreccion.tipo === 'EFECTIVO' &&
    ajusteCorreccion.diferenciaCapital !== 0
  ) {
    return ledger.registrarAjusteCartera(
      {
        prestamoId: id,
        montoDiferencia: ajusteCorreccion.diferenciaCapital,
        createdBy: actor.id,
      },
      tx,
    );
  }
  if (
    ajusteCorreccion.tipo === 'ARTICULO' &&
    ajusteCorreccion.precioNuevo !== null &&
    ajusteCorreccion.precioAnterior !== null
  ) {
    return ledger.registrarAjusteVentaArticulo(
      {
        prestamoId: id,
        precioAnterior: ajusteCorreccion.precioAnterior,
        precioNuevo: ajusteCorreccion.precioNuevo,
        inicialAnterior: Number(credito.cuotaInicial),
        inicialNueva: Number(credito.cuotaInicial),
        createdBy: actor.id,
      },
      tx,
    );
  }
  return null;
}

/**
 * Excedente: redistribución sin asiento (mismo dinero re-designado),
 * saldo a favor como pasivo 2.4, devolución como salida de caja.
 */
async function registrarExcedenteContable(
  tx: TransaccionPrisma,
  c: ConfirmacionEdicion,
) {
  const { id, credito, actor, ledger, generarNumero, confirmar, plan } = c;
  const { devolucion } = c;
  const { excedenteResult, remanenteTotal } = plan;
  let transaccionDevolucion = null;
  let asientoExcedente = null;
  const esDevolucion = confirmar.tratamientoExcedente === 'DEVOLUCION';
  if (remanenteTotal <= 0) {
    return { transaccionDevolucion, asientoExcedente, esDevolucion };
  }
  const capEx = excedenteResult.remanentes.reduce(
    (s, r) => s + r.montoCapital,
    0,
  );
  const intEx = excedenteResult.remanentes.reduce(
    (s, r) => s + r.montoInteres,
    0,
  );
  const morEx = excedenteResult.remanentes.reduce(
    (s, r) => s + r.montoInteresMora,
    0,
  );
  if (devolucion) {
    const { cajaId, cuentaCaja } = devolucion;
    if (!generarNumero) {
      throw new BadRequestException(
        'No se pudo numerar la devolución del excedente.',
      );
    }
    transaccionDevolucion = await tx.transaccion.create({
      data: {
        numeroTransaccion: generarNumero('DEV'),
        cajaId,
        tipo: TipoTransaccion.EGRESO,
        monto: remanenteTotal,
        descripcion: `Devolución de excedente por corrección de obligación — crédito #${credito.numeroPrestamo}`,
        creadoPorId: actor.id,
        tipoReferencia: 'DEVOLUCION_EXCEDENTE',
        referenciaId: id,
      },
    });
    asientoExcedente = await ledger?.registrarExcedenteCuota(
      {
        prestamoId: id,
        capital: capEx,
        interes: intEx,
        mora: morEx,
        contrapartida: { cuentaCaja, cajaId },
        createdBy: actor.id,
      },
      tx,
    );
    if (!asientoExcedente?.id) {
      throw new ConflictException(
        'No se pudo contabilizar la devolución. No se registró la salida.',
      );
    }
    return { transaccionDevolucion, asientoExcedente, esDevolucion };
  }
  if (c.contabilizado && ledger?.registrarExcedenteCuota) {
    asientoExcedente = await ledger.registrarExcedenteCuota(
      {
        prestamoId: id,
        capital: capEx,
        interes: intEx,
        mora: morEx,
        contrapartida: 'SALDO_FAVOR',
        createdBy: actor.id,
      },
      tx,
    );
  }
  return { transaccionDevolucion, asientoExcedente, esDevolucion };
}

/** Trazabilidad de cada aplicación y de cada remanente del excedente en ajustes_cuota. */
async function registrarAjustesCuota(
  tx: TransaccionPrisma,
  c: ConfirmacionEdicion,
  asientos: {
    asientoExcedente: { id: string } | null | undefined;
    transaccionDevolucion: { id: string } | null | undefined;
  },
  esDevolucion: boolean,
): Promise<string[]> {
  const { id, actor, plan } = c;
  const { excedenteResult } = plan;
  const ajustesCuotaIds: string[] = [];
  if (!(
    excedenteResult.aplicaciones.length || excedenteResult.remanentes.length
  )) {
    return ajustesCuotaIds;
  }
  const cuotasPorNumero = new Map(
    (
      await tx.cuota.findMany({
        where: { prestamoId: id },
        select: { id: true, numeroCuota: true },
      })
    ).map((cuota) => [cuota.numeroCuota, cuota.id]),
  );
  const filas = await Promise.all([
    ...excedenteResult.aplicaciones.map((app) => {
      const destinoId = cuotasPorNumero.get(app.numeroCuota);
      if (!destinoId)
        throw new ConflictException(
          'La cuota destino del excedente no existe.',
        );
      return tx.ajusteCuota.create({
        data: {
          prestamoId: id,
          cuotaOrigenId: app.origenCuotaId,
          cuotaDestinoId: destinoId,
          monto: app.monto,
          montoCapital: app.montoCapital,
          montoInteres: app.montoInteres,
          montoInteresMora: app.montoInteresMora,
          tratamiento: app.tratamiento,
          creadoPorId: actor.id,
        },
      });
    }),
    ...excedenteResult.remanentes.map((rem) =>
      tx.ajusteCuota.create({
        data: {
          prestamoId: id,
          cuotaOrigenId: rem.origenCuotaId,
          monto: rem.monto,
          montoCapital: rem.montoCapital,
          montoInteres: rem.montoInteres,
          montoInteresMora: rem.montoInteresMora,
          tratamiento: esDevolucion ? 'DEVOLUCION' : 'SALDO_FAVOR',
          journalEntryId: asientos.asientoExcedente?.id ?? null,
          transaccionId: asientos.transaccionDevolucion?.id ?? null,
          creadoPorId: actor.id,
        },
      }),
    ),
  ]);
  ajustesCuotaIds.push(...filas.map((f) => f.id));
  return ajustesCuotaIds;
}

/** Persistencia de la edición confirmada: cuotas, préstamo, asientos, ajustes y auditoría. */
async function confirmarEdicionPlan(
  tx: TransaccionPrisma,
  c: ConfirmacionEdicion,
): Promise<ResultadoEdicionPlan> {
  const { id, actor, confirmar, plan } = c;
  await persistirCuotasYPrestamo(tx, c);
  // El plan nuevo puede mover vencimientos a uno y otro lado de hoy: el
  // resumen de mora del cliente se recalcula en la misma transacción.
  await recalcularResumenMoraCliente(tx, c.credito.clienteId);
  // El motivo de la edición administrativa queda en el seguimiento del
  // cliente, no solo en auditoría.
  await anexarSeguimientoPrestamo(tx, id, {
    autorId: actor.id,
    accion: 'Plan del crédito editado (administrativo)',
    detalle: confirmar.motivo,
  });
  const asientos = await registrarAjustesContables(tx, c);
  const ajustesCuotaIds = await registrarAjustesCuota(
    tx,
    c,
    asientos,
    asientos.esDevolucion,
  );
  const json = (data: unknown) =>
    structuredClone(data) as Prisma.InputJsonValue;
  await tx.registroAuditoria.create({
    data: {
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      accion: 'EDITAR_PLAN_ADMINISTRATIVO',
      entidad: 'Prestamo',
      entidadId: id,
      valoresAnteriores: json(plan.antes),
      valoresNuevos: json(plan.despues),
      cambios: {
        motivo: confirmar.motivo,
        tipoCambio: confirmar.tipoCambio,
        cuotasConservadas: plan.conservadas.length,
        ajusteCartera: c.ajusteCartera,
        ajusteVenta: c.ajusteVenta,
        cambioArticulo: c.cambioArticulo,
        ajusteCorreccion: c.ajusteCorreccion,
        correccionesCuotas: plan.correccionesInfo,
        excedente: plan.excedenteInfo,
        ajustesCuotaIds,
        devolucion: c.devolucion,
        transaccionDevolucionId: asientos.transaccionDevolucion?.id ?? null,
        asientoAjusteId: asientos.asientoAjuste?.id ?? null,
        asientoVentaAjusteId: asientos.asientoVentaAjuste?.id ?? null,
        asientoCostoAjusteId: asientos.asientoCostoAjuste?.id ?? null,
        asientoCorreccionId: asientos.asientoCorreccion?.id ?? null,
        asientoExcedenteId: asientos.asientoExcedente?.id ?? null,
      },
    },
  });
  return c.resultado;
}
