import { createHash } from 'node:crypto';
import { formatCurrency } from '../utils/date-utils';
import { Injectable, BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { objetoDeJson } from '../common/json.util';
import { repararNombreArchivo } from '../common/texto.util';
import { sincronizarAsignacionesCliente } from '../routes/sincronizar-asignaciones';

import { avisoDeClientesSinRuta } from './aviso-clientes-sin-ruta';
import { ClientesCreditosParser } from './parsers/clientes-creditos.parser';
import { InventarioParser } from './parsers/inventario.parser';
import {
  leerModoHistorico,
  esCodigoArticuloHistorico,
} from './parsers/control-historico-xlsx';
import { loadWorkbookFromBuffer } from './parsers/xlsx-workbook.loader';
import type { Workbook } from 'exceljs';
import { ResultadoValidacion } from './dto/validacion-resultado.dto';
import { LedgerService } from '../accounting/ledger.service';
import { recalcularResumenMoraCliente } from '../loans/mora.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { generarPlantillaInventario } from './plantillas/plantilla-inventario';
import {
  generarPlantillaClientesCreditos,
  DatosReferenciaPlantilla,
  MAX_FILAS_REFERENCIA,
} from './plantillas/plantilla-clientes-creditos';
import {
  aplicarAvanceHistorico,
  construirPlanCuotas,
  PlanCuota,
  resolverEstadoPrestamoImportado,
} from './avance-historico';
import {
  calcularInteresTotal,
  plazoMesesPersistido,
  TIPO_AMORTIZACION_POR_DEFECTO,
} from './interes-credito';
import { calcularFechaVencimiento } from '../loans/utils/amortizacion.utils';
import { pesos } from '../common/dinero.util';
import { randomUUID } from 'crypto';
import {
  claveClienteParaImportar,
  esMarcadorDeCedula,
  esReferenciaClienteRegistrado,
  esReferenciaHistoricaCliente,
} from './cedula-provisional';

/**
 * El producto que las dos funciones de snapshot leen.
 *
 * Los doce campos los nombro una sonda `never` puesta en los dos parametros, que eran
 * `any`. Son las mismas doce columnas que describe `ProductoImportadoSnapshot`, y es
 * logico: una toma la foto y la otra la compara.
 */
type ProductoParaSnapshot = {
  nombre?: string | null;
  descripcion?: string | null;
  categoria?: string | null;
  categoriaId?: string | null;
  marca?: string | null;
  modelo?: string | null;
  costo?: Prisma.Decimal | number | null;
  stock?: number | null;
  stockMinimo?: number | null;
  activo?: boolean | null;
  eliminadoEn?: Date | null;
  ocultoArchivadosEn?: Date | null;
};

/**
 * El lote de importacion, con lo que el detalle lee de el.
 *
 * Siete propiedades, nombradas por la misma sonda. `creadoPor` llega anidado porque la
 * consulta lo incluye.
 */
type LoteParaDetalle = {
  id: string;
  // `tipo` y `estado` van obligatorios porque `evaluarSiSePuedeDeshacer` los exige asi,
  // y son columnas no nulables del lote.
  tipo: string;
  estado: string;
  nombreArchivo?: string | null;
  creadoEn?: Date | null;
  confirmadoEn?: Date | null;
  creadoPor?: { nombres?: string | null; apellidos?: string | null } | null;
};

type ProductoImportadoSnapshot = {
  nombre: string;
  descripcion: string | null;
  categoria: string;
  categoriaId: string | null;
  marca: string | null;
  modelo: string | null;
  costo: number;
  stock: number;
  stockMinimo: number;
  activo: boolean;
  eliminadoEn: string | null;
  ocultoArchivadosEn: string | null;
};

type PrecioImportadoSnapshot = {
  precio: number;
  activo: boolean;
};

type RegistroInventarioImportado = {
  productoId: string;
  codigo: string;
  nombre: string;
  accion: 'CREADO' | 'ACTUALIZADO' | 'EXISTENTE';
  antes?: ProductoImportadoSnapshot;
  despues: ProductoImportadoSnapshot;
  preciosCreados: Array<{
    id: string;
    meses: number;
    despues: PrecioImportadoSnapshot;
  }>;
  preciosActualizados: Array<{
    id: string;
    meses: number;
    antes: PrecioImportadoSnapshot;
    despues: PrecioImportadoSnapshot;
  }>;
  asientoReferenceIds: string[];
};

type CreadoPorImportacion = {
  clientes?: string[];
  prestamos?: string[];
  conMovimientosContables?: boolean;
  articulos?: number;
  precios?: number;
  inventario?: RegistroInventarioImportado[];
};

/**
 * Clave de comparacion de categorias: sin mayusculas, sin acentos y sin
 * espacios sobrantes, para no duplicar la misma categoria escrita distinto.
 */
export function normalizarNombreCategoria(valor: unknown): string {
  if (typeof valor !== 'string') return '';
  return valor
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // marcas de acento
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

import { FrecuenciaPago } from '@prisma/client';
/** Narrowing de la frecuencia que viene del Excel. El parser ya la valida contra este
 * mismo enum (`clientes-creditos.parser.ts:1080`); esto solo se lo dice a TypeScript. */
function esFrecuenciaPago(valor: string): valor is FrecuenciaPago {
  return (Object.values(FrecuenciaPago) as string[]).includes(valor);
}

function origenDeImportacion(integral: unknown, historico: unknown) {
  if (integral) return 'IMPORTACION_INTEGRAL';
  return historico ? 'EXPEDIENTE_HISTORICO' : 'CONFIRMACION';
}

export interface ContextoPersistenciaHistorica {
  tx: TransaccionPrisma;
  expedienteId: string;
  documentos: ReadonlyMap<string, string | null>;
  articulos: ReadonlyMap<
    string,
    { productoId?: string; articuloHistoricoId?: string }
  >;
}

/**
 * Artículos históricos resueltos para el flujo de importación integral
 * (sin expediente completo). Se crean dentro de la misma transacción
 * del lote antes de llamar a persistirCarteraValidada.
 */
export type ArticulosIntegralHistorica = ReadonlyMap<
  string,
  { articuloHistoricoId: string }
>;

@Injectable()
export class ImportacionesService {
  private clientesCreditosParser: ClientesCreditosParser;
  private inventarioParser: InventarioParser;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledgerService: LedgerService,
    private readonly notificacionesGateway: NotificacionesGateway,
  ) {
    this.clientesCreditosParser = new ClientesCreditosParser(this.prisma);
    this.inventarioParser = new InventarioParser(this.prisma);
  }

  /**
   * Avisa a las pantallas abiertas de que la importacion cambio los datos.
   *
   * El resto del sistema ya emitia estos eventos al crear o editar, pero la
   * importacion no emitia ninguno: quien tuviera abierto el listado de
   * clientes o de creditos no veia lo importado hasta recargar a mano.
   *
   * Va en try/catch porque avisar es accesorio: si el websocket falla, la
   * importacion ya quedo hecha y no se puede deshacer por esto.
   */
  private avisarCambioPorImportacion(tipo: 'CLIENTES_CREDITOS' | 'INVENTARIO') {
    try {
      if (tipo === 'CLIENTES_CREDITOS') {
        this.notificacionesGateway.broadcastClientesActualizados({
          origen: 'importacion',
        });
        this.notificacionesGateway.broadcastPrestamosActualizados({
          origen: 'importacion',
        });
        this.notificacionesGateway.broadcastRutasActualizadas({
          origen: 'importacion',
        });
      } else {
        this.notificacionesGateway.broadcastInventarioActualizado({
          origen: 'importacion',
        });
      }
    } catch {
      // Si no se pudo avisar, la pantalla se actualiza al recargar.
    }
  }

  /**
   * Deja constancia en Auditorías de una importación rechazada por
   * validación. El lote FALLIDO ya existe; esto añade el evento con actor,
   * separando el rechazo de las confirmaciones exitosas.
   */
  private async auditarImportacionFallida(
    lote: {
      id: string;
      tipo: string;
      nombreArchivo: string | null;
      totalFilas: number;
      filasConError: number;
    },
    creadoPorId: string,
    totalErrores: number,
  ) {
    await this.prisma.registroAuditoria.create({
      data: {
        usuarioId: creadoPorId,
        accion: 'IMPORTACION_RECHAZADA',
        entidad: 'ImportacionLote',
        entidadId: lote.id,
        valoresNuevos: {
          nombreArchivo: lote.nombreArchivo,
          totalFilas: lote.totalFilas,
          filasConError: lote.filasConError,
          totalErrores,
        },
        cambios: { tipo: lote.tipo, motivo: 'VALIDACION_FALLIDA' },
      },
    });
  }

  /**
   * Asiento por la mercancía que entra o sale con una importación de
   * inventario.
   *
   * Importar artículos llenaba la bodega sin tocar el libro: la cuenta 1.5 solo
   * se acreditaba al vender, así que bajaba con cada venta y no subía nunca,
   * hasta quedar en negativo. Es el mismo asiento que hace el inventario
   * cuando se crea un artículo desde la pantalla, con el capital del
   * propietario como contrapartida.
   */
  private async asentarInventario(
    tx: TransaccionPrisma,
    params: {
      codigo: string;
      unidades: number;
      costoUnitario: number;
      usuarioId: string;
      referenceId: string;
      apertura?: boolean;
    },
  ) {
    const {
      codigo,
      unidades,
      costoUnitario,
      usuarioId,
      referenceId,
      apertura = false,
    } = params;
    // El libro solo admite pesos enteros: se redondea aquí, no allá.
    const valor = Math.round(Math.abs(unidades) * Number(costoUnitario || 0));
    if (valor <= 0 || !usuarioId) return;

    const entra = unidades > 0;

    await this.ledgerService.registrarAsiento(
      {
        referenceType: apertura ? 'APERTURA' : 'AJUSTE',
        isOpening: apertura,
        // Una referencia por movimiento permite revertir solo este lote. Usar
        // productoId mezclaría todos los ajustes históricos del artículo.
        referenceId,
        description:
          `${apertura ? 'Existencias de apertura' : entra ? 'Entrada de inventario por importación' : 'Salida de inventario por importación'} — ` +
          `${codigo}: ${Math.abs(unidades)} und a ${formatCurrency(costoUnitario)}`,
        createdBy: usuarioId,
        lines: [
          {
            accountCode: '1.5',
            ...(entra ? { debitAmount: valor } : { creditAmount: valor }),
          },
          {
            accountCode: '2.1',
            ...(entra ? { creditAmount: valor } : { debitAmount: valor }),
          },
        ],
      },
      tx,
    );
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

  // --- Plantillas ---

  async generarPlantillaInventario() {
    return generarPlantillaInventario();
  }

  private plantillaCache = new Map<
    string,
    {
      huella: string;
      resultado: { data: Buffer; contentType: string; filename: string };
    }
  >();
  private plantillaEnVuelo = new Map<
    string,
    Promise<{ data: Buffer; contentType: string; filename: string }>
  >();

  private async obtenerHuellaReferenciaPlantilla(): Promise<string | null> {
    if (
      typeof this.prisma.cliente?.aggregate !== 'function' ||
      typeof this.prisma.producto?.aggregate !== 'function' ||
      typeof this.prisma.precioProducto?.aggregate !== 'function' ||
      typeof this.prisma.prestamo?.aggregate !== 'function' ||
      typeof this.prisma.ruta?.aggregate !== 'function'
    ) {
      return null;
    }

    const [clientes, productos, precios, prestamos, rutas] = await Promise.all([
      this.prisma.cliente.aggregate({
        where: { eliminadoEn: null },
        _count: { _all: true },
        _max: { actualizadoEn: true },
      }),
      this.prisma.producto.aggregate({
        where: { eliminadoEn: null, activo: true },
        _count: { _all: true },
        _max: { actualizadoEn: true },
      }),
      this.prisma.precioProducto.aggregate({
        where: { activo: true },
        _count: { _all: true },
        _max: { actualizadoEn: true },
      }),
      this.prisma.prestamo.aggregate({
        where: { eliminadoEn: null },
        _count: { _all: true },
        _max: { actualizadoEn: true },
      }),
      this.prisma.ruta.aggregate({
        where: { activa: true, eliminadoEn: null },
        _count: { _all: true },
        _max: { actualizadoEn: true },
      }),
    ]);

    return [
      `${clientes._count._all}:${clientes._max.actualizadoEn?.getTime() ?? 0}`,
      `${productos._count._all}:${productos._max.actualizadoEn?.getTime() ?? 0}`,
      `${precios._count._all}:${precios._max.actualizadoEn?.getTime() ?? 0}`,
      `${prestamos._count._all}:${prestamos._max.actualizadoEn?.getTime() ?? 0}`,
      `${rutas._count._all}:${rutas._max.actualizadoEn?.getTime() ?? 0}`,
    ].join('|');
  }

  /**
   * La plantilla de clientes y créditos se genera con datos vivos del sistema
   * (clientes, artículos, préstamos y rutas). Eso permite que el Excel avise de
   * cédulas repetidas y autocomplete nombres y precios mientras se diligencia,
   * sin tener que subir el archivo para enterarse.
   */
  async generarPlantillaClientesCreditos(integral = false) {
    const claveCache = integral ? 'integral' : 'clientes-creditos';
    const huella = await this.obtenerHuellaReferenciaPlantilla();
    if (huella) {
      const enCache = this.plantillaCache.get(claveCache);
      if (enCache && enCache.huella === huella) {
        return enCache.resultado;
      }
    }

    const enVuelo = this.plantillaEnVuelo.get(claveCache);
    if (enVuelo) {
      return enVuelo;
    }

    const promesa = this.construirPlantillaClientesCreditos(integral)
      .then((resultado) => {
        if (huella) {
          this.plantillaCache.set(claveCache, { huella, resultado });
        }
        return resultado;
      })
      .finally(() => {
        this.plantillaEnVuelo.delete(claveCache);
      });

    this.plantillaEnVuelo.set(claveCache, promesa);
    return promesa;
  }

  private async construirPlantillaClientesCreditos(integral: boolean) {
    const [clientes, productos, prestamos, rutas] = await Promise.all([
      this.prisma.cliente.findMany({
        where: { eliminadoEn: null },
        select: { codigo: true, dni: true, nombres: true, apellidos: true },
        orderBy: { creadoEn: 'desc' },
        take: MAX_FILAS_REFERENCIA,
      }),
      this.prisma.producto.findMany({
        where: { eliminadoEn: null, activo: true },
        select: {
          codigo: true,
          nombre: true,
          costo: true,
          stock: true,
          precios: {
            where: { activo: true },
            select: { meses: true, precio: true },
            orderBy: { meses: 'asc' },
          },
        },
        orderBy: { nombre: 'asc' },
      }),
      this.prisma.prestamo.findMany({
        where: { eliminadoEn: null },
        select: { numeroPrestamo: true },
        orderBy: { creadoEn: 'desc' },
        take: MAX_FILAS_REFERENCIA,
      }),
      this.prisma.ruta.findMany({
        where: { activa: true, eliminadoEn: null },
        select: { codigo: true },
        orderBy: { codigo: 'asc' },
      }),
    ]);

    const datos: DatosReferenciaPlantilla = {
      clientes: clientes.map((c) => ({
        dni: claveClienteParaImportar(c),
        nombre: `${c.nombres} ${c.apellidos}`.trim(),
      })),
      articulos: productos.flatMap((p) =>
        p.precios.map((precio) => ({
          codigo: String(p.codigo).toUpperCase(),
          nombre: p.nombre,
          meses: Number(precio.meses),
          precio: Number(precio.precio) || 0,
          costo: Number(p.costo) || 0,
          stock: Number(p.stock) || 0,
        })),
      ),
      codigosArticulo: productos.map((p) => String(p.codigo).toUpperCase()),
      numerosPrestamo: prestamos.map((p) => String(p.numeroPrestamo)),
      rutas: rutas.map((r) => r.codigo),
    };

    return generarPlantillaClientesCreditos(datos, { integral });
  }

  // --- Lotes e historial ---

  /** Últimas importaciones, para poder consultarlas y deshacerlas. */
  async listarLotes(limite = 20) {
    const lotes = await this.prisma.importacionLote.findMany({
      orderBy: { creadoEn: 'desc' },
      take: limite,
      include: {
        creadoPor: { select: { nombres: true, apellidos: true } },
      },
    });

    return lotes.map((lote) => {
      const creado = (objetoDeJson(lote.resumen).creado ??
        {}) as CreadoPorImportacion;

      // Si el lote nunca guardó "creado" (lotes de antes de que existiera este
      // registro), no se sabe cuántos clientes/créditos hizo: null, no 0, para
      // no mostrar "0 cliente(s) · 0 crédito(s)" en un CONFIRMADO que sí creó.
      const tieneRegistroDeCreacion = Boolean(
        objetoDeJson(lote.resumen).creado,
      );
      const clientes = tieneRegistroDeCreacion
        ? (creado.clientes?.length ?? 0)
        : null;
      const prestamos = tieneRegistroDeCreacion
        ? (creado.prestamos?.length ?? 0)
        : null;

      return {
        id: lote.id,
        tipo: lote.tipo,
        estado: lote.estado,
        nombreArchivo: repararNombreArchivo(lote.nombreArchivo) || null,
        totalFilas: lote.totalFilas,
        filasConError: lote.filasConError,
        advertencias: lote.advertencias,
        creadoEn: lote.creadoEn,
        confirmadoEn: lote.confirmadoEn,
        creadoPor: lote.creadoPor
          ? `${lote.creadoPor.nombres} ${lote.creadoPor.apellidos}`.trim()
          : null,
        clientesCreados: clientes,
        prestamosCreados: prestamos,
        // null (no 0) cuando el lote es anterior a que se empezara a guardar
        // este conteo: "0" insinuaría que no se creó nada, y sí se creó.
        articulosCreados: creado.articulos ?? null,
        preciosCreados: creado.precios ?? null,
        sePuedeDeshacer: this.evaluarSiSePuedeDeshacer(lote, creado).sePuede,
        razonNoSePuedeDeshacer: this.evaluarSiSePuedeDeshacer(lote, creado)
          .razon,
      };
    });
  }

  /**
   * Todo lo que creó una importación, crédito por crédito.
   *
   * El listado solo dice "12 créditos", y con eso nadie puede decidir cuál
   * deshacer. Aquí va cada uno con su cliente, su monto, si movió caja y
   * cuánto, para poder mirarlo antes de tocar nada. Se marca también el que
   * ya no se puede deshacer —los que recibieron pagos— con su razón, para que
   * la pantalla lo muestre bloqueado y no se descubra al intentarlo.
   */
  async detalleLote(loteId: string) {
    const lote = await this.prisma.importacionLote.findUnique({
      where: { id: loteId },
      include: { creadoPor: { select: { nombres: true, apellidos: true } } },
    });

    if (!lote) {
      throw new BadRequestException('La importación indicada no existe.');
    }

    const creado = (objetoDeJson(lote.resumen).creado ??
      {}) as CreadoPorImportacion;

    if (lote.tipo === 'INVENTARIO') {
      return this.detalleLoteInventario(lote, creado);
    }
    const ids = creado.prestamos ?? [];

    const [prestamos, pagos, transacciones] = await Promise.all([
      this.prisma.prestamo.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          numeroPrestamo: true,
          tipoPrestamo: true,
          monto: true,
          cuotaInicial: true,
          totalPagado: true,
          saldoPendiente: true,
          estado: true,
          eliminadoEn: true,
          fechaInicio: true,
          articuloHistoricoId: true,
          cliente: { select: { dni: true, nombres: true, apellidos: true } },
          producto: { select: { codigo: true, nombre: true } },
        },
      }),
      this.prisma.pago.findMany({
        where: { prestamoId: { in: ids } },
        select: { prestamoId: true },
        distinct: ['prestamoId'],
      }),
      this.prisma.transaccion.findMany({
        where: { tipoReferencia: 'PRESTAMO', referenciaId: { in: ids } },
        select: { referenciaId: true, tipo: true, monto: true },
      }),
    ]);

    const conPagos = new Set(pagos.map((p) => p.prestamoId));

    // Lo que volvería a la caja por cada crédito: lo que salió menos lo que
    // entró. Un desembolso devuelve plata; una cuota inicial la saca.
    const impactoPorPrestamo = new Map<string, number>();
    for (const t of transacciones) {
      const id = String(t.referenciaId);
      const signo = t.tipo === 'EGRESO' ? 1 : -1;
      impactoPorPrestamo.set(
        id,
        (impactoPorPrestamo.get(id) ?? 0) + signo * Number(t.monto || 0),
      );
    }

    const creditos = prestamos.map((p) => {
      const yaBorrado = Boolean(p.eliminadoEn);
      const tienePagos = conPagos.has(p.id);
      const esArticulo = p.tipoPrestamo === 'ARTICULO';

      // El nombre del artículo. Un crédito de artículo puede no tener producto
      // comercial: en la carga histórica se vincula por `articuloHistoricoId`
      // a un artículo sin catálogo. Antes esto quedaba en null y la pantalla lo
      // pintaba como «Préstamo en efectivo», que es justo lo que no es.
      const articulo = p.producto
        ? `${p.producto.codigo} — ${p.producto.nombre}`
        : p.articuloHistoricoId
          ? 'Crédito de artículo histórico — producto sin identificar'
          : esArticulo
            ? 'Artículo sin identificar'
            : null;

      return {
        id: p.id,
        numeroPrestamo: p.numeroPrestamo,
        tipo: p.tipoPrestamo,
        cliente:
          `${p.cliente?.nombres ?? ''} ${p.cliente?.apellidos ?? ''}`.trim(),
        cedula: p.cliente?.dni ?? '',
        articulo,
        articuloCodigo: p.producto?.codigo ?? null,
        monto: Number(p.monto || 0),
        cuotaInicial: Number(p.cuotaInicial || 0),
        totalPagado: Number(p.totalPagado || 0),
        saldoPendiente: Number(p.saldoPendiente || 0),
        estado: p.estado,
        fechaCredito: p.fechaInicio,
        // Lo que la caja recuperaría si se deshace este crédito.
        devolucionACaja: impactoPorPrestamo.get(p.id) ?? 0,
        movioCaja: impactoPorPrestamo.has(p.id),
        sePuedeDeshacer: !yaBorrado && !tienePagos,
        razonNoSePuedeDeshacer: yaBorrado
          ? 'Ya se deshizo antes.'
          : tienePagos
            ? 'Ya recibió pagos. Corríjalo desde la ficha del crédito.'
            : null,
      };
    });

    const deshacibles = creditos.filter((c) => c.sePuedeDeshacer);

    // El estado de hoy de lo que se va a tocar.
    //
    // Decir "vuelven $800.000 a la caja" no le dice a nadie en cuánto va a
    // quedar la caja. Con el saldo de ahora, la pantalla puede mostrar el
    // antes y el después, que es lo que uno mira para saber si el resultado
    // tiene sentido.
    const [cajaOficina, productos] = await Promise.all([
      this.prisma.caja.findFirst({
        where: { codigo: 'CAJA-OFICINA' },
        select: { nombre: true, saldoActual: true },
      }),
      this.prisma.producto.findMany({
        where: {
          codigo: {
            in: [
              ...new Set(
                creditos
                  .map((c) => c.articuloCodigo)
                  .filter((c): c is string => Boolean(c)),
              ),
            ],
          },
        },
        select: { codigo: true, nombre: true, stock: true },
      }),
    ]);

    return {
      estadoActual: {
        caja: {
          nombre: cajaOficina?.nombre ?? 'Caja de Oficina',
          saldo: Number(cajaOficina?.saldoActual ?? 0),
        },
        articulos: productos.map((p) => ({
          codigo: p.codigo,
          nombre: p.nombre,
          stock: p.stock,
        })),
        creditosVivos: creditos.filter((c) => !c.razonNoSePuedeDeshacer).length,
      },
      id: lote.id,
      tipo: lote.tipo,
      estado: lote.estado,
      nombreArchivo: repararNombreArchivo(lote.nombreArchivo) || null,
      creadoEn: lote.creadoEn,
      confirmadoEn: lote.confirmadoEn,
      creadoPor: lote.creadoPor
        ? `${lote.creadoPor.nombres} ${lote.creadoPor.apellidos}`.trim()
        : null,
      creditos,
      totales: {
        creditos: creditos.length,
        deshacibles: deshacibles.length,
        bloqueados: creditos.length - deshacibles.length,
        // El total que volvería a la caja si se deshace todo lo deshacible.
        devolucionACaja: deshacibles.reduce(
          (suma, c) => suma + c.devolucionACaja,
          0,
        ),
        // Solo cuentan los que devuelven stock de verdad: un crédito de
        // artículo histórico no tiene producto en catálogo, así que su
        // `articulo` es un texto, pero no hay unidades que reponer.
        articulosADevolver: deshacibles.filter((c) => c.articuloCodigo).length,
      },
      ...this.evaluarSiSePuedeDeshacer(lote, creado),
    };
  }

  private snapshotCoincide(
    producto: ProductoParaSnapshot,
    esperado: ProductoImportadoSnapshot,
  ): boolean {
    const actual: ProductoImportadoSnapshot = {
      nombre: String(producto.nombre ?? ''),
      descripcion: producto.descripcion ?? null,
      categoria: String(producto.categoria ?? ''),
      categoriaId: producto.categoriaId ?? null,
      marca: producto.marca ?? null,
      modelo: producto.modelo ?? null,
      costo: Number(producto.costo ?? 0),
      stock: Number(producto.stock ?? 0),
      stockMinimo: Number(producto.stockMinimo ?? 0),
      activo: Boolean(producto.activo),
      eliminadoEn: producto.eliminadoEn
        ? new Date(producto.eliminadoEn).toISOString()
        : null,
      ocultoArchivadosEn: producto.ocultoArchivadosEn
        ? new Date(producto.ocultoArchivadosEn).toISOString()
        : null,
    };
    // PostgreSQL jsonb no conserva el orden de las claves.
    return (Object.keys(actual) as (keyof ProductoImportadoSnapshot)[]).every(
      (campo) => actual[campo] === esperado[campo],
    );
  }

  /**
   * Comprueba que nadie haya usado o editado lo importado después.
   *
   * Revertir un artículo vendido, una opción de precio usada por un crédito o
   * un stock que ya cambió borraría operación real. En esos casos se bloquea
   * el lote completo y se explica exactamente cuál artículo lo impide.
   */
  private async revisarReversionInventario(
    cliente: PrismaService | TransaccionPrisma,
    registros: RegistroInventarioImportado[],
  ) {
    const productos = await cliente.producto.findMany({
      where: { id: { in: registros.map((r) => r.productoId) } },
      include: {
        precios: {
          include: { _count: { select: { prestamos: true } } },
        },
        _count: { select: { prestamos: true, archivos: true } },
      },
    });
    const porId = new Map(productos.map((p) => [p.id, p]));

    return registros.map((registro) => {
      const producto = porId.get(registro.productoId);
      const razones: string[] = [];

      if (!producto) {
        razones.push('El artículo ya no existe.');
      } else {
        if (
          registro.accion !== 'EXISTENTE' &&
          !this.snapshotCoincide(producto, registro.despues)
        ) {
          razones.push(
            'Sus datos o existencias cambiaron después de la importación.',
          );
        }

        if (registro.accion === 'CREADO') {
          if (producto._count.prestamos > 0) {
            razones.push('Ya fue usado en uno o más créditos.');
          }
          if (producto._count.archivos > 0) {
            razones.push('Tiene archivos asociados.');
          }
          const preciosDelLote = new Set(
            registro.preciosCreados.map((precio) => precio.id),
          );
          if (
            producto.precios.some((precio) => !preciosDelLote.has(precio.id))
          ) {
            razones.push('Tiene precios agregados después de la importación.');
          }
        }

        // Sin anotacion: el tipo del valor sale de `producto.precios`, que Prisma ya tipa.
        const preciosPorId = new Map(producto.precios.map((p) => [p.id, p]));
        for (const precio of registro.preciosCreados) {
          const actual = preciosPorId.get(precio.id);
          if (!actual) {
            razones.push(`La opción de ${precio.meses} mes(es) ya no existe.`);
          } else {
            if (
              Number(actual.precio) !== precio.despues.precio ||
              actual.activo !== precio.despues.activo
            ) {
              razones.push(
                `La opción de ${precio.meses} mes(es) fue modificada después.`,
              );
            }
            if (actual._count.prestamos > 0) {
              razones.push(
                `La opción de ${precio.meses} mes(es) ya fue usada en un crédito.`,
              );
            }
          }
        }

        for (const precio of registro.preciosActualizados) {
          const actual = preciosPorId.get(precio.id);
          if (!actual) {
            razones.push(`La opción de ${precio.meses} mes(es) ya no existe.`);
          } else {
            if (
              Number(actual.precio) !== precio.despues.precio ||
              actual.activo !== precio.despues.activo
            ) {
              razones.push(
                `La opción de ${precio.meses} mes(es) fue modificada después.`,
              );
            }
            if (actual._count.prestamos > 0) {
              razones.push(
                `La opción de ${precio.meses} mes(es) ya fue usada en un crédito.`,
              );
            }
          }
        }
      }

      return {
        ...registro,
        sePuedeDeshacer: razones.length === 0,
        razonNoSePuedeDeshacer: razones.join(' ') || null,
        stockActual: producto ? Number(producto.stock) : null,
      };
    });
  }

  private async detalleLoteInventario(
    lote: LoteParaDetalle,
    creado: CreadoPorImportacion,
  ) {
    const registros = creado.inventario ?? [];
    const articulos = await this.revisarReversionInventario(
      this.prisma,
      registros,
    );
    const bloqueados = articulos.filter((a) => !a.sePuedeDeshacer);

    return {
      id: lote.id,
      tipo: lote.tipo,
      estado: lote.estado,
      nombreArchivo: repararNombreArchivo(lote.nombreArchivo) || null,
      creadoEn: lote.creadoEn,
      confirmadoEn: lote.confirmadoEn,
      creadoPor: lote.creadoPor
        ? `${lote.creadoPor.nombres} ${lote.creadoPor.apellidos}`.trim()
        : null,
      creditos: [],
      articulosImportados: articulos.map((articulo) => ({
        id: articulo.productoId,
        codigo: articulo.codigo,
        nombre: articulo.nombre,
        accion: articulo.accion,
        stockAntes: articulo.antes?.stock ?? null,
        stockImportado: articulo.despues.stock,
        stockActual: articulo.stockActual,
        preciosCreados: articulo.preciosCreados.length,
        preciosActualizados: articulo.preciosActualizados.length,
        sePuedeDeshacer: articulo.sePuedeDeshacer,
        razonNoSePuedeDeshacer: articulo.razonNoSePuedeDeshacer,
      })),
      totales: {
        creditos: 0,
        deshacibles: articulos.length - bloqueados.length,
        bloqueados: bloqueados.length,
        devolucionACaja: 0,
        articulosADevolver: 0,
      },
      sePuede:
        lote.estado === 'CONFIRMADO' &&
        registros.length > 0 &&
        bloqueados.length === 0,
      razon:
        bloqueados.length > 0
          ? 'Hay artículos usados o modificados después de la importación. Revise los motivos antes de continuar.'
          : this.evaluarSiSePuedeDeshacer(lote, creado).razon,
    };
  }

  private evaluarSiSePuedeDeshacer(
    lote: { estado: string; tipo: string },
    creado: {
      clientes?: string[];
      prestamos?: string[];
      conMovimientosContables?: boolean;
      inventario?: RegistroInventarioImportado[];
    },
  ): { sePuede: boolean; razon: string | null } {
    if (lote.estado !== 'CONFIRMADO') {
      return { sePuede: false, razon: 'El lote no llegó a confirmarse.' };
    }

    if (lote.tipo === 'INVENTARIO') {
      if (!creado.inventario?.length) {
        return {
          sePuede: false,
          razon:
            'Este lote de inventario es anterior al registro detallado necesario para deshacerlo con seguridad.',
        };
      }
      return { sePuede: true, razon: null };
    }

    if (lote.tipo !== 'CLIENTES_CREDITOS') {
      return {
        sePuede: false,
        razon: 'Este tipo de importación no se puede deshacer automáticamente.',
      };
    }

    if (!creado.clientes && !creado.prestamos) {
      return {
        sePuede: false,
        razon:
          'Este lote es anterior al registro de lo que se creó, así que no se puede deshacer automáticamente.',
      };
    }

    return { sePuede: true, razon: null };
  }

  /**
   * Deshace una importación, entera o solo algunos de sus créditos.
   *
   * Un lote que desembolsó dinero también se deshace. Antes se rechazaba, con
   * el argumento de que reversar caja no era trabajo de una importación; el
   * resultado práctico era que un error en una carga operativa no tenía vuelta
   * atrás y había que arreglarlo a mano, asiento por asiento.
   *
   * La plata se devuelve escribiendo la reversa de cada asiento —el original
   * queda, la reversa también— y la contraria de cada transacción de caja. El
   * inventario que salió con un crédito de artículo vuelve a la bodega.
   *
   * Con `prestamoIds` se deshacen solo esos créditos y el resto del lote queda
   * como estaba: un archivo de doscientas filas con tres malas no debería
   * obligar a rehacer las doscientas.
   *
   * Lo que no se deshace nunca: un crédito que ya recibió pagos. Ahí hay
   * dinero de un cliente de por medio y eso se corrige desde su ficha.
   */
  async revertirLote(
    loteId: string,
    opciones: { prestamoIds?: string[]; usuarioId: string },
    txHistorico?: TransaccionPrisma,
  ): Promise<{
    loteId: string;
    parcial: boolean;
    clientesEliminados: number;
    prestamosEliminados: number;
    cuotasEliminadas: number;
    asientosReversados: number;
    transaccionesReversadas: number;
    stockDevuelto: number;
    articulosEliminados?: number;
    articulosRestaurados?: number;
    preciosEliminados?: number;
    preciosRestaurados?: number;
    mensajes: string[];
  }> {
    const db = txHistorico ?? this.prisma;
    const lote = await db.importacionLote.findUnique({
      where: { id: loteId },
    });

    if (!lote) {
      throw new BadRequestException('La importación indicada no existe.');
    }

    const creado = (objetoDeJson(lote.resumen).creado ??
      {}) as CreadoPorImportacion;

    if (objetoDeJson(lote.resumen).expedienteHistoricoId && !txHistorico) {
      throw new BadRequestException(
        'La carga histórica se revierte desde su expediente.',
      );
    }
    const evaluacion = this.evaluarSiSePuedeDeshacer(lote, creado);
    if (!evaluacion.sePuede) {
      throw new BadRequestException(
        evaluacion.razon || 'Esta importación no se puede deshacer.',
      );
    }

    if (lote.tipo === 'INVENTARIO') {
      if (opciones.prestamoIds?.length) {
        throw new BadRequestException(
          'Una importación de inventario se deshace completa; no recibe créditos seleccionados.',
        );
      }
      return this.revertirLoteInventario(
        lote,
        creado,
        opciones.usuarioId,
        txHistorico,
      );
    }

    const prestamosDelLote = creado.prestamos ?? [];
    const idsClientes = creado.clientes ?? [];
    const mensajes: string[] = [];

    // Selección: todo el lote, o solo los créditos que se pidan.
    const pedidos = (opciones.prestamoIds ?? []).filter(Boolean);
    const ajenos = pedidos.filter((id) => !prestamosDelLote.includes(id));

    if (ajenos.length > 0) {
      throw new BadRequestException(
        `${ajenos.length} de los créditos indicados no pertenecen a esta importación. ` +
          'Solo se puede deshacer lo que este archivo creó.',
      );
    }

    const idsPrestamos = pedidos.length > 0 ? pedidos : prestamosDelLote;
    const parcial =
      pedidos.length > 0 && pedidos.length < prestamosDelLote.length;

    if (idsPrestamos.length === 0) {
      throw new BadRequestException(
        'Esta importación no registró créditos que se puedan deshacer.',
      );
    }

    // Un crédito que ya recibió pagos deja de ser "lo que importamos".
    const prestamosConPagos = await db.pago.findMany({
      where: { prestamoId: { in: idsPrestamos } },
      select: { prestamoId: true },
      distinct: ['prestamoId'],
    });

    if (prestamosConPagos.length > 0) {
      throw new BadRequestException(
        `No se puede deshacer: ${prestamosConPagos.length} crédito(s) de esta importación ya tienen pagos registrados.`,
      );
    }

    let clientesEliminados = 0;
    let prestamosEliminados = 0;
    let cuotasEliminadas = 0;
    let asientosReversados = 0;
    let transaccionesReversadas = 0;
    let stockDevuelto = 0;

    const ejecutarReversion = async (tx: TransaccionPrisma) => {
      // 1. La plata vuelve antes de borrar nada.
      //
      // Se escribe la reversa de cada asiento de desembolso o de venta de
      // artículo: el original queda y la reversa también, que es como se
      // deshace en contabilidad. La caja se recompone sola, porque cada línea
      // de la reversa lleva el `cajaDelta` con el signo contrario.
      const reversas = await this.ledgerService.reversarAsientos(tx, {
        referenceIds: idsPrestamos,
        referenceTypes: ['DESEMBOLSO', 'VENTA_ARTICULO'],
        createdBy: opciones.usuarioId,
        motivo: `Importación deshecha (lote ${loteId})`,
      });
      asientosReversados = reversas.length;

      // 2. Las transacciones de caja llevan su contraria, para que el
      //    movimiento se vea en el detalle de la caja y no solo en el libro.
      const transaccionesOriginales = await tx.transaccion.findMany({
        where: {
          tipoReferencia: 'PRESTAMO',
          referenciaId: { in: idsPrestamos },
        },
      });

      for (const original of transaccionesOriginales) {
        const idempotencyKey = `IMP-REVERSA-${original.id}`;
        const yaRevertida = await tx.transaccion.findFirst({
          where: { idempotencyKey },
          select: { id: true },
        });
        if (yaRevertida?.id) continue;

        await tx.transaccion.create({
          data: {
            numeroTransaccion: `IMP-REV-${original.id.slice(0, 24)}`,
            idempotencyKey,
            cajaId: original.cajaId,
            clienteId: original.clienteId,
            tipo: original.tipo === 'EGRESO' ? 'INGRESO' : 'EGRESO',
            monto: original.monto,
            descripcion: `Reversa de: ${original.descripcion}`,
            creadoPorId: opciones.usuarioId,
            tipoReferencia: 'PRESTAMO',
            referenciaId: original.referenciaId,
          },
        });
        transaccionesReversadas++;
      }

      // Tener producto no demuestra que el lote descontó existencias.
      // La venta registrada también cubre lotes anteriores a cargaHistoricaEn.
      const ventas = await tx.journalEntry.findMany({
        where: {
          referenceType: 'VENTA_ARTICULO',
          referenceId: { in: idsPrestamos },
        },
        select: { referenceId: true },
        distinct: ['referenceId'],
      });
      const creditosDeArticulo =
        ventas.length > 0
          ? await tx.prestamo.findMany({
              where: {
                id: { in: ventas.map((venta) => venta.referenceId) },
                productoId: { not: null },
                cargaHistoricaEn: null,
              },
              select: { productoId: true },
            })
          : [];

      for (const credito of creditosDeArticulo) {
        if (!credito.productoId) continue;
        await tx.producto.update({
          where: { id: credito.productoId },
          data: { stock: { increment: 1 } },
        });
        stockDevuelto++;
      }

      // Los clientes dueños de los créditos que se borran: su conjunto de
      // cuotas vencidas cambia aunque el cliente sobreviva (reversión
      // parcial u otros créditos de otras importaciones), así que su riesgo
      // se recalcula aquí y no en la corrida de las 6 a. m.
      const clientesDePrestamosBorrados = new Set(
        (
          await tx.prestamo.findMany({
            where: { id: { in: idsPrestamos } },
            select: { clienteId: true },
            distinct: ['clienteId'],
          })
        ).map((p) => p.clienteId),
      );

      const cuotas = await tx.cuota.deleteMany({
        where: { prestamoId: { in: idsPrestamos } },
      });
      cuotasEliminadas = cuotas.count;

      const prestamos = await tx.prestamo.deleteMany({
        where: { id: { in: idsPrestamos } },
      });
      prestamosEliminados = prestamos.count;

      // Los clientes que quedaron con créditos de otras importaciones se conservan.
      // En una reversión parcial no se borra ninguno: el cliente sigue
      // teniendo los créditos del lote que no se deshicieron.
      const clientesConOtrosCreditos = await tx.prestamo.findMany({
        where: { clienteId: { in: parcial ? [] : idsClientes } },
        select: { clienteId: true },
        distinct: ['clienteId'],
      });
      const conservar = new Set(
        clientesConOtrosCreditos.map((p) => p.clienteId),
      );
      const eliminables = parcial
        ? []
        : idsClientes.filter((id) => !conservar.has(id));

      if (conservar.size > 0) {
        mensajes.push(
          `${conservar.size} cliente(s) se conservaron porque tienen créditos de otras importaciones.`,
        );
      }

      await tx.asignacionRuta.deleteMany({
        where: { clienteId: { in: eliminables } },
      });

      const clientes = await tx.cliente.deleteMany({
        where: { id: { in: eliminables } },
      });
      clientesEliminados = clientes.count;

      // Riesgo al día para quien quedó en el sistema: el cliente borrado no
      // tiene fila que recalcular (la función lo tolera y sale en null).
      for (const clienteId of clientesDePrestamosBorrados) {
        await recalcularResumenMoraCliente(tx, clienteId);
      }

      // Un lote deshecho a medias sigue confirmado: lo que no se revirtió
      // sigue vivo. Se anota qué créditos quedaron fuera para que un segundo
      // intento no vuelva a tocarlos.
      const quedanVivos = prestamosDelLote.filter(
        (id) => !idsPrestamos.includes(id),
      );

      await tx.importacionLote.update({
        where: { id: loteId },
        data: {
          estado: parcial ? 'CONFIRMADO' : 'CANCELADO',
          resumen: {
            ...objetoDeJson(lote.resumen),
            creado: {
              ...creado,
              prestamos: quedanVivos,
              clientes: parcial ? idsClientes : [],
            },
          },
        },
      });

      await tx.registroAuditoria.create({
        data: {
          usuarioId: opciones.usuarioId,
          accion: 'IMPORTACION_REVERTIDA',
          entidad: 'ImportacionLote',
          entidadId: loteId,
          valoresAnteriores: { estado: lote.estado },
          valoresNuevos: {
            estado: parcial ? 'CONFIRMADO' : 'CANCELADO',
            clientesEliminados,
            prestamosEliminados,
            cuotasEliminadas,
            asientosReversados,
            transaccionesReversadas,
            stockDevuelto,
          },
          cambios: { tipo: lote.tipo, parcial },
        },
      });
    };
    if (txHistorico) await ejecutarReversion(txHistorico);
    else
      await this.prisma.$transaction(ejecutarReversion, {
        maxWait: 60_000,
        timeout: 600_000,
      });

    mensajes.unshift(
      parcial
        ? `Se deshicieron ${prestamosEliminados} crédito(s) de la importación. El resto sigue vigente.`
        : 'Importación deshecha correctamente.',
    );

    if (asientosReversados > 0 || transaccionesReversadas > 0) {
      mensajes.push(
        `Se devolvió el dinero a caja: ${asientosReversados} asiento(s) y ` +
          `${transaccionesReversadas} movimiento(s) reversados.`,
      );
    }
    if (stockDevuelto > 0) {
      mensajes.push(`${stockDevuelto} artículo(s) volvieron al inventario.`);
    }

    return {
      loteId,
      parcial,
      clientesEliminados,
      prestamosEliminados,
      cuotasEliminadas,
      asientosReversados,
      transaccionesReversadas,
      stockDevuelto,
      mensajes,
    };
  }

  /** Deshace un lote de inventario solo si todo sigue como lo dejó el archivo. */
  private async revertirLoteInventario(
    // Solo se le lee el id: lo dijo la sonda.
    lote: { id: string },
    creado: CreadoPorImportacion,
    usuarioId: string,
    txExterior?: TransaccionPrisma,
  ) {
    const registros = creado.inventario ?? [];
    let articulosEliminados = 0;
    let articulosRestaurados = 0;
    let preciosEliminados = 0;
    let preciosRestaurados = 0;
    let asientosReversados = 0;

    const ejecutar = async (tx: TransaccionPrisma) => {
      // Se vuelve a comprobar dentro de la misma transacción: la vista previa
      // puede llevar abierta varios minutos y el inventario pudo cambiar.
      const revision = await this.revisarReversionInventario(tx, registros);
      const bloqueados = revision.filter((r) => !r.sePuedeDeshacer);
      if (bloqueados.length > 0) {
        const detalle = bloqueados
          .slice(0, 3)
          .map((r) => `${r.codigo}: ${r.razonNoSePuedeDeshacer}`)
          .join(' ');
        throw new BadRequestException(
          `No se puede deshacer esta importación porque el inventario cambió después. ${detalle}`,
        );
      }

      const referencias = registros.flatMap((r) => r.asientoReferenceIds);
      const reversas = await this.ledgerService.reversarAsientos(tx, {
        referenceIds: referencias,
        referenceTypes: txExterior ? ['APERTURA'] : ['AJUSTE'],
        createdBy: usuarioId,
        motivo: `Importación de inventario deshecha (lote ${lote.id})`,
      });
      asientosReversados = reversas.length;

      for (const registro of registros) {
        const idsPreciosCreados = registro.preciosCreados.map((p) => p.id);
        if (idsPreciosCreados.length > 0) {
          const eliminados = await tx.precioProducto.deleteMany({
            where: { id: { in: idsPreciosCreados } },
          });
          preciosEliminados += eliminados.count;
        }

        for (const precio of registro.preciosActualizados) {
          await tx.precioProducto.update({
            where: { id: precio.id },
            data: precio.antes,
          });
          preciosRestaurados++;
        }

        if (registro.accion === 'CREADO') {
          await tx.producto.delete({ where: { id: registro.productoId } });
          articulosEliminados++;
        } else if (registro.accion === 'ACTUALIZADO' && registro.antes) {
          await tx.producto.update({
            where: { id: registro.productoId },
            data: registro.antes,
          });
          articulosRestaurados++;
        }
      }

      await tx.importacionLote.update({
        where: { id: lote.id },
        data: { estado: 'CANCELADO' },
      });

      await tx.registroAuditoria.create({
        data: {
          usuarioId,
          accion: 'IMPORTACION_REVERTIDA',
          entidad: 'ImportacionLote',
          entidadId: lote.id,
          valoresAnteriores: { estado: 'CONFIRMADO' },
          valoresNuevos: {
            estado: 'CANCELADO',
            articulosEliminados,
            articulosRestaurados,
            preciosEliminados,
            preciosRestaurados,
            asientosReversados,
          },
          cambios: { tipo: 'INVENTARIO', parcial: false },
        },
      });
    };
    if (txExterior) await ejecutar(txExterior);
    else {
      await this.prisma.$transaction(ejecutar, {
        maxWait: 60_000,
        timeout: 600_000,
      });
      this.avisarCambioPorImportacion('INVENTARIO');
    }

    return {
      loteId: lote.id,
      parcial: false,
      clientesEliminados: 0,
      prestamosEliminados: 0,
      cuotasEliminadas: 0,
      asientosReversados,
      transaccionesReversadas: 0,
      stockDevuelto: 0,
      articulosEliminados,
      articulosRestaurados,
      preciosEliminados,
      preciosRestaurados,
      mensajes: [
        'Importación de inventario deshecha correctamente.',
        `${articulosEliminados} artículo(s) eliminados, ${articulosRestaurados} restaurados, ` +
          `${preciosEliminados} precio(s) eliminados y ${preciosRestaurados} restaurados.`,
      ],
    };
  }

  // --- Validación ---

  async validarClientesCreditos(
    file: Express.Multer.File,
  ): Promise<ResultadoValidacion> {
    if (!file || !file.buffer) {
      throw new BadRequestException('Archivo no proporcionado');
    }
    try {
      return await this.clientesCreditosParser.parseAndValidate(
        file.buffer,
        file.originalname,
      );
    } catch (error) {
      throw new BadRequestException(
        'El archivo no es un Excel válido o está dañado.',
      );
    }
  }

  async validarInventario(
    file: Express.Multer.File,
  ): Promise<ResultadoValidacion> {
    if (!file || !file.buffer) {
      throw new BadRequestException('Archivo no proporcionado');
    }
    try {
      return await this.inventarioParser.parseAndValidate(
        file.buffer,
        file.originalname,
      );
    } catch (error) {
      throw new BadRequestException(
        'El archivo no es un Excel válido o está dañado.',
      );
    }
  }

  async leerLibroIntegral(file: Express.Multer.File) {
    try {
      return await loadWorkbookFromBuffer(file.buffer);
    } catch {
      throw new BadRequestException(
        'El archivo no es un Excel válido o está dañado.',
      );
    }
  }

  /**
   * Valida inventario y cartera sobre un Workbook ya cargado en memoria,
   * evitando volver a descomprimir y parsear el mismo .xlsx dos veces.
   */
  async validarHojasDesdeWorkbook(
    workbook: Workbook,
    file: Express.Multer.File,
  ) {
    const [stock, creditos] = await Promise.all([
      this.inventarioParser.validarLibro(workbook, file.originalname),
      this.clientesCreditosParser.validarLibro(
        workbook,
        file.buffer,
        file.originalname,
      ),
    ]);
    return { stock, creditos };
  }

  async validarIntegralOperativa(
    workbook: Workbook,
    file: Express.Multer.File,
    tx?: TransaccionPrisma,
  ) {
    if (leerModoHistorico(workbook)) {
      throw new BadRequestException(
        'El libro histórico solo puede confirmarse en su expediente de prueba.',
      );
    }
    const inventarioParser = tx
      ? new InventarioParser(tx)
      : this.inventarioParser;
    const carteraParser = tx
      ? new ClientesCreditosParser(tx)
      : this.clientesCreditosParser;
    const stock = await inventarioParser.validarLibro(
      workbook,
      file.originalname,
    );
    const cartera = await carteraParser.validarLibro(
      workbook,
      file.buffer,
      file.originalname,
      stock,
    );
    const errores = [...stock.errores, ...cartera.errores];
    const advertencias = [...stock.advertencias, ...cartera.advertencias];
    const totalFilas = stock.resumen.totalFilas + cartera.resumen.totalFilas;
    if (totalFilas === 0 && errores.length === 0) {
      errores.push({
        hoja: 'Archivo',
        fila: 0,
        campo: 'archivo',
        mensaje: 'El archivo no tiene filas para importar.',
        valor: null,
      });
    }
    const impacto = cartera.impactoCaja;
    if (impacto?.totalSalida && !impacto.alcanzaElSaldo) {
      errores.push({
        hoja: 'Créditos de dinero',
        fila: 0,
        campo: 'caja',
        mensaje: impacto.cajaOficinaEncontrada
          ? 'La Caja de Oficina no tiene saldo suficiente.'
          : 'No existe la Caja de Oficina.',
        valor: null,
      });
    }
    const filas = cartera.resumen.porHoja;
    return {
      stock,
      cartera,
      confirmable: errores.length === 0,
      conteos: {
        inventario: stock.resumen.totalFilas,
        clientes: filas.Clientes?.totalFilas ?? 0,
        dinero: filas['Créditos de dinero']?.totalFilas ?? 0,
        articulos: filas['Créditos de artículo']?.totalFilas ?? 0,
      },
      totalErrores: errores.length,
      errores,
      totalAdvertencias: advertencias.length,
      advertencias,
      impactoCaja: impacto,
      filasPorResolver: 0,
      cuadre: true,
    };
  }

  async confirmarIntegralOperativa(
    file: Express.Multer.File,
    usuarioId: string,
  ) {
    const workbook = await this.leerLibroIntegral(file);
    const resultado = await this.prisma.conEventosTrasConfirmar(() =>
      this.prisma.$transaction(
        async (tx) => {
          const { stock, cartera, confirmable, errores } =
            await this.validarIntegralOperativa(workbook, file, tx);
          if (!confirmable)
            throw new BadRequestException({
              message: errores[0].mensaje,
              errores,
            });
          const inventario =
            stock.resumen.totalFilas > 0
              ? await this.persistirInventarioValidado(
                  stock,
                  usuarioId,
                  undefined,
                  tx,
                )
              : null;

          // Artículos históricos sin código comercial: se persisten como
          // ArticuloHistorico bajo un ExpedienteHistorico stub del lote.
          const articulosIntegral =
            await this.resolverArticulosHistoricosIntegral(
              cartera,
              file.buffer,
              usuarioId,
              tx,
            );

          const creditos =
            cartera.resumen.totalFilas > 0
              ? await this.persistirCarteraValidada(
                  cartera,
                  usuarioId,
                  undefined,
                  tx,
                  articulosIntegral,
                )
              : null;
          if (
            creditos &&
            (creditos.creditosNoSoportados || creditos.creditosOmitidos)
          ) {
            throw new BadRequestException(
              'No se importó el archivo: hay créditos no admitidos, duplicados o que cambiaron después de validar.',
            );
          }
          return { inventario, creditos };
        },
        {
          maxWait: 60_000,
          timeout: 600_000,
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        },
      ),
    );
    if (resultado.inventario) this.avisarCambioPorImportacion('INVENTARIO');
    if (resultado.creditos)
      this.avisarCambioPorImportacion('CLIENTES_CREDITOS');
    return resultado;
  }

  // --- Confirmación ---

  async confirmarInventario(
    file: Express.Multer.File,
    creadoPorId: string,
  ): Promise<{
    loteId: string;
    estado: string;
    articulosCreados: number;
    articulosActualizados: number;
    articulosOmitidos: number;
    preciosActualizados: number;
    preciosCreados: number;
    preciosOmitidos: number;
    preciosContadoCreados: number;
    mensajes: string[];
    resumen: ResultadoValidacion['resumen'];
  }> {
    if (!file || !file.buffer) {
      throw new BadRequestException('Archivo no proporcionado');
    }

    // 1. Re-validar
    let resultado: ResultadoValidacion;
    try {
      resultado = await this.inventarioParser.parseAndValidate(
        file.buffer,
        file.originalname,
      );
    } catch {
      throw new BadRequestException(
        'El archivo no es un Excel válido o está dañado.',
      );
    }

    if (resultado.modoHistorico) {
      throw new BadRequestException(
        'Este inventario histórico debe confirmarse desde su expediente aislado.',
      );
    }
    // 2. Bloquear si hay errores
    if (resultado.errores.length > 0) {
      // Registrar lote fallido para trazabilidad
      const lote = await this.prisma.importacionLote.create({
        data: {
          tipo: 'INVENTARIO',
          estado: 'FALLIDO',
          nombreArchivo: repararNombreArchivo(file.originalname),
          totalFilas: resultado.resumen.totalFilas,
          filasValidas: resultado.resumen.filasValidas,
          filasConError: resultado.resumen.filasConError,
          advertencias: resultado.resumen.advertencias,
          resumen: resultado.resumen,
          errores: resultado.errores,
          creadoPorId,
        },
      });

      await this.auditarImportacionFallida(
        lote,
        creadoPorId,
        resultado.errores.length,
      );

      throw new BadRequestException({
        message: `El archivo tiene ${resultado.errores.length} error(es). Corrija los errores antes de confirmar.`,
        loteId: lote.id,
        errores: resultado.errores.slice(0, 20), // Primeros 20 errores
        totalErrores: resultado.errores.length,
      });
    }

    return this.persistirInventarioValidado(resultado, creadoPorId);
  }

  async persistirInventarioValidado(
    resultado: ResultadoValidacion,
    creadoPorId: string,
    apertura?: {
      tx: TransaccionPrisma;
      expedienteId: string;
      fechaCorte: string | null;
    },
    txIntegral?: TransaccionPrisma,
  ) {
    if (resultado.tipo !== 'inventario' || resultado.errores.length) {
      throw new BadRequestException(
        'El inventario contiene filas que no pasaron la validación.',
      );
    }
    const articulos = resultado.articulos ?? [];
    const precios = resultado.precios ?? [];
    if (
      apertura &&
      articulos.some((a) => a.esActualizacion || a.yaExiste || a.costo === null)
    ) {
      throw new BadRequestException(
        'La apertura es para productos nuevos con costo conocido; no modifica el catálogo actual.',
      );
    }

    // 3. Ejecutar dentro de transacción
    let articulosCreados = 0;
    let articulosActualizados = 0;
    let articulosOmitidos = 0;
    let preciosActualizados = 0;
    // Códigos marcados como ACTUALIZAR: sus precios se corrigen, no se omiten.
    const articulosPorCodigo = new Map<string, boolean>(
      articulos.map((art) => [art.codigo, Boolean(art.esActualizacion)]),
    );
    let preciosCreados = 0;
    let preciosOmitidos = 0;
    let preciosContadoCreados = 0;
    const mensajes: string[] = [];
    const registrosInventario = new Map<string, RegistroInventarioImportado>();
    let loteId = '';

    const snapshotProducto = (
      producto: ProductoParaSnapshot,
    ): ProductoImportadoSnapshot => ({
      nombre: String(producto.nombre ?? ''),
      descripcion: producto.descripcion ?? null,
      categoria: String(producto.categoria ?? ''),
      categoriaId: producto.categoriaId ?? null,
      marca: producto.marca ?? null,
      modelo: producto.modelo ?? null,
      costo: Number(producto.costo ?? 0),
      stock: Number(producto.stock ?? 0),
      stockMinimo: Number(producto.stockMinimo ?? 0),
      activo: Boolean(producto.activo),
      eliminadoEn: producto.eliminadoEn
        ? new Date(producto.eliminadoEn).toISOString()
        : null,
      ocultoArchivadosEn: producto.ocultoArchivadosEn
        ? new Date(producto.ocultoArchivadosEn).toISOString()
        : null,
    });

    // Catálogo, precios, stock, asiento y lote se confirman juntos. Si falla
    // cualquiera, la transacción deja todo como estaba.
    const ejecutar = async (tx: TransaccionPrisma) => {
      // El archivo trae la categoría escrita a mano. Se resuelve una sola vez
      // contra el catálogo para que el artículo importado quede enlazado
      // igual que uno creado a mano, y no solo con el nombre suelto.
      const categoriasPorNombre = await this.resolverCategoriasArticulo(
        tx,
        articulos.map((art) => art.categoria),
      );
      const idCategoria = (nombre: unknown) =>
        categoriasPorNombre.get(normalizarNombreCategoria(nombre)) ?? null;

      // Crear o verificar artículos (idempotencia por código)
      for (const art of articulos) {
        // Esta guarda no se cumple nunca: el parser rechaza la fila cuando falta
        // (`inventario.parser.ts:293` para el costo, `388` y `550` para el precio) y
        // este metodo se niega a confirmar si `resultado.errores` trae algo. Esta aqui
        // porque el tipo ahora dice la verdad —el valor puede ser null— y sin ella
        // habria que castear al escribir en la base.
        if (art.costo === null) continue;
        const existe = await tx.producto.findUnique({
          where: { codigo: art.codigo },
        });

        if (art.esActualizacion) {
          if (!existe) {
            articulosOmitidos++;
            continue;
          }

          // Se corrigen los datos del artículo; los precios se actualizan más
          // abajo, junto con los que se agregan por primera vez.
          const despues = await tx.producto.update({
            where: { id: existe.id },
            data: {
              nombre: art.nombre,
              descripcion: art.descripcion || null,
              categoria: art.categoria,
              categoriaId: idCategoria(art.categoria),
              marca: art.marca || null,
              modelo: art.modelo || null,
              costo: art.costo,
              stock: art.stock ?? 0,
              stockMinimo: art.stockMinimo ?? 0,
              activo: art.activo !== 'NO',
            },
          });

          // Solo la diferencia: el stock que ya estaba contabilizado no se
          // vuelve a sumar porque el archivo lo repita.
          const asientoReferenceId = `IMP-INV-${randomUUID()}`;
          await this.asentarInventario(tx, {
            codigo: art.codigo,
            unidades: Number(art.stock ?? 0) - Number(existe.stock ?? 0),
            costoUnitario: Number(art.costo || 0),
            usuarioId: creadoPorId,
            referenceId: asientoReferenceId,
          });

          registrosInventario.set(art.codigo, {
            productoId: existe.id,
            codigo: art.codigo,
            nombre: art.nombre,
            accion: 'ACTUALIZADO',
            antes: snapshotProducto(existe),
            despues: snapshotProducto(despues),
            preciosCreados: [],
            preciosActualizados: [],
            asientoReferenceIds:
              Number(art.stock ?? 0) !== Number(existe.stock ?? 0) &&
              Number(art.costo || 0) > 0
                ? [asientoReferenceId]
                : [],
          });

          articulosActualizados++;
          continue;
        }

        if (existe) {
          // El artículo ya estaba creado: se respetan sus datos actuales y más
          // abajo solo se le agregan las opciones de precio que aún no tenga.
          articulosOmitidos++;
          registrosInventario.set(art.codigo, {
            productoId: existe.id,
            codigo: art.codigo,
            nombre: existe.nombre,
            accion: 'EXISTENTE',
            despues: snapshotProducto(existe),
            preciosCreados: [],
            preciosActualizados: [],
            asientoReferenceIds: [],
          });
          continue;
        }

        const creado = await tx.producto.create({
          data: {
            codigo: art.codigo,
            nombre: art.nombre,
            descripcion: art.descripcion || null,
            categoria: art.categoria,
            categoriaId: idCategoria(art.categoria),
            marca: art.marca || null,
            modelo: art.modelo || null,
            costo: art.costo,
            stock: art.stock ?? 0,
            stockMinimo: art.stockMinimo ?? 0,
            activo: art.activo !== 'NO',
          },
        });

        const asientoReferenceId = `IMP-INV-${randomUUID()}`;
        await this.asentarInventario(tx, {
          apertura: !!apertura,
          codigo: art.codigo,
          unidades: Number(art.stock ?? 0),
          costoUnitario: Number(art.costo || 0),
          usuarioId: creadoPorId,
          referenceId: asientoReferenceId,
        });

        registrosInventario.set(art.codigo, {
          productoId: creado.id,
          codigo: art.codigo,
          nombre: art.nombre,
          accion: 'CREADO',
          despues: snapshotProducto(creado),
          preciosCreados: [],
          preciosActualizados: [],
          asientoReferenceIds:
            Number(art.stock ?? 0) > 0 && Number(art.costo || 0) > 0
              ? [asientoReferenceId]
              : [],
        });

        articulosCreados++;
      }

      // Crear precios (idempotencia por código + meses)
      const productoIdPorCodigo = new Map<string, string | null>();
      for (const precio of precios) {
        // Ver la nota del bucle de articulos: el parser ya rechazo la fila si faltan.
        if (precio.meses === null || precio.precio === null) continue;
        const regInv = registrosInventario.get(precio.codigoProducto);
        let productoIdPrecio = regInv?.productoId ?? null;
        if (!productoIdPrecio) {
          if (productoIdPorCodigo.has(precio.codigoProducto)) {
            productoIdPrecio =
              productoIdPorCodigo.get(precio.codigoProducto) ?? null;
          } else {
            const producto = await tx.producto.findUnique({
              where: { codigo: precio.codigoProducto },
              select: { id: true },
            });
            productoIdPrecio = producto?.id ?? null;
            productoIdPorCodigo.set(precio.codigoProducto, productoIdPrecio);
          }
        }

        if (!productoIdPrecio) {
          preciosOmitidos++;
          continue;
        }

        // Un producto recién creado en esta misma transacción no tiene precios previos.
        const existePrecio =
          regInv?.accion === 'CREADO'
            ? null
            : await tx.precioProducto.findFirst({
                where: { productoId: productoIdPrecio, meses: precio.meses },
                select: { id: true, meses: true, precio: true, activo: true },
              });

        if (existePrecio) {
          const seActualiza = articulosPorCodigo.get(precio.codigoProducto);
          if (seActualiza) {
            const precioActualizado = await tx.precioProducto.update({
              where: { id: existePrecio.id },
              data: {
                precio: precio.precio,
                activo: precio.activo !== 'NO',
              },
            });
            registrosInventario
              .get(precio.codigoProducto)
              ?.preciosActualizados.push({
                id: existePrecio.id,
                meses: existePrecio.meses,
                antes: {
                  precio: Number(existePrecio.precio),
                  activo: existePrecio.activo,
                },
                despues: {
                  precio: Number(precioActualizado.precio),
                  activo: precioActualizado.activo,
                },
              });
            preciosActualizados++;
          } else {
            preciosOmitidos++;
          }
          continue;
        }

        const precioCreado = await tx.precioProducto.create({
          data: {
            productoId: productoIdPrecio,
            meses: precio.meses,
            precio: precio.precio,
            activo: precio.activo !== 'NO',
          },
        });
        registrosInventario.get(precio.codigoProducto)?.preciosCreados.push({
          id: precioCreado.id,
          meses: Number(precioCreado.meses),
          despues: {
            precio: Number(precioCreado.precio),
            activo: precioCreado.activo,
          },
        });
        preciosCreados++;
        // El precio de contado se guarda como una opción de 0 meses.
        if (Number(precio.meses) === 0) preciosContadoCreados++;
      }

      const lote = await tx.importacionLote.create({
        data: {
          tipo: 'INVENTARIO',
          estado: 'CONFIRMADO',
          nombreArchivo: repararNombreArchivo(resultado.archivo),
          totalFilas: resultado.resumen.totalFilas,
          filasValidas: resultado.resumen.filasValidas,
          filasConError: resultado.resumen.filasConError,
          advertencias: resultado.resumen.advertencias,
          resumen: {
            ...resultado.resumen,
            ...(apertura
              ? {
                  expedienteHistoricoId: apertura.expedienteId,
                  existenciasDeApertura: true,
                  fechaCorte: apertura.fechaCorte,
                }
              : {}),
            creado: {
              articulos: articulosCreados,
              precios: preciosCreados,
              inventario: [...registrosInventario.values()].filter(
                (registro) =>
                  registro.accion !== 'EXISTENTE' ||
                  registro.preciosCreados.length > 0,
              ),
            },
          },
          creadoPorId,
          confirmadoEn: new Date(),
        },
      });
      loteId = lote.id;

      await tx.registroAuditoria.create({
        data: {
          usuarioId: creadoPorId,
          accion: 'IMPORTACION_INVENTARIO_CONFIRMADA',
          entidad: 'ImportacionLote',
          entidadId: lote.id,
          valoresNuevos: {
            nombreArchivo: lote.nombreArchivo,
            totalFilas: lote.totalFilas,
            filasValidas: lote.filasValidas,
            articulosCreados,
            articulosActualizados,
            preciosCreados,
            preciosContadoCreados,
          },
          cambios: {
            origen: origenDeImportacion(txIntegral, apertura),
          },
        },
      });
    };
    if (apertura) await ejecutar(apertura.tx);
    else if (txIntegral) await ejecutar(txIntegral);
    else
      await this.prisma.$transaction(ejecutar, {
        maxWait: 60_000,
        timeout: 600_000,
      });

    if (articulosActualizados > 0) {
      mensajes.push(
        `${articulosActualizados} artículo(s) actualizados y ${preciosActualizados} precio(s) corregidos.`,
      );
    }
    if (articulosOmitidos > 0) {
      mensajes.push(
        `${articulosOmitidos} artículo(s) ya existían en el sistema: se conservaron sus datos y solo se agregaron las opciones de precio que faltaban.`,
      );
    }
    if (preciosContadoCreados > 0) {
      mensajes.push(
        `Se registraron ${preciosContadoCreados} precio(s) de contado.`,
      );
    }
    if (preciosOmitidos > 0) {
      mensajes.push(
        `${preciosOmitidos} opción(es) de precio ya estaban registradas y no se duplicaron.`,
      );
    }

    if (!apertura && !txIntegral) this.avisarCambioPorImportacion('INVENTARIO');

    return {
      loteId,
      estado: 'CONFIRMADO',
      articulosCreados,
      articulosActualizados,
      articulosOmitidos,
      preciosActualizados,
      preciosCreados,
      preciosOmitidos,
      preciosContadoCreados,
      mensajes,
      resumen: resultado.resumen,
    };
  }

  async confirmarClientesCreditos(
    file: Express.Multer.File,
    creadoPorId: string,
  ): Promise<{
    loteId: string;
    clientesCreados: number;
    clientesActualizados: number;
    clientesOmitidos: number;
    clientesAsignadosARuta: number;
    clientesSinRuta: number;
    creditosHistoricosCreados: number;
    creditosOperativosCreados: number;
    creditosOmitidos: number;
    creditosNoSoportados: number;
    creditosActualizados: number;
    articulosDescontados: number;
    creditosAvanzados: number;
    cuotasPagadasImportadas: number;
    transaccionesCreadas: number;
    asientosCreados: number;
    cuotasCreadas: number;
    mensajes: string[];
    resumen: ResultadoValidacion['resumen'];
  }> {
    if (!file || !file.buffer) {
      throw new BadRequestException('Archivo no proporcionado');
    }

    // 1. Re-validar
    let resultado: ResultadoValidacion;
    try {
      resultado = await this.clientesCreditosParser.parseAndValidate(
        file.buffer,
        file.originalname,
      );
    } catch {
      throw new BadRequestException(
        'El archivo no es un Excel válido o está dañado.',
      );
    }

    if (resultado.modoHistorico) {
      throw new BadRequestException(
        'Esta cartera histórica debe confirmarse desde su expediente aislado. No autoriza cobranza.',
      );
    }
    // 2. Bloquear si hay errores
    if (resultado.errores.length > 0) {
      const lote = await this.prisma.importacionLote.create({
        data: {
          tipo: 'CLIENTES_CREDITOS',
          estado: 'FALLIDO',
          nombreArchivo: repararNombreArchivo(file.originalname),
          totalFilas: resultado.resumen.totalFilas,
          filasValidas: resultado.resumen.filasValidas,
          filasConError: resultado.resumen.filasConError,
          advertencias: resultado.resumen.advertencias,
          resumen: resultado.resumen,
          errores: resultado.errores,
          creadoPorId,
        },
      });

      await this.auditarImportacionFallida(
        lote,
        creadoPorId,
        resultado.errores.length,
      );

      throw new BadRequestException({
        message: `El archivo tiene ${resultado.errores.length} error(es). Corrija los errores antes de confirmar.`,
        loteId: lote.id,
        errores: resultado.errores.slice(0, 20),
        totalErrores: resultado.errores.length,
      });
    }

    return this.persistirCarteraValidada(resultado, creadoPorId);
  }

  /**
   * Crea (o reutiliza) un ExpedienteHistorico stub vinculado al lote integral
   * y genera ArticuloHistorico para cada crédito de artículo histórico cuyo
   * código coincide con el patrón ART-HIST-* (sin producto comercial).
   *
   * El stub usa como huella el SHA-256 del buffer del archivo y el preparador
   * 'INTEGRAL'. La restricción unique garantiza idempotencia si el mismo
   * archivo se confirma más de una vez (en el mismo lote el prestamo se omite
   * por idempotencyKey, así que no hay duplicación).
   *
   * No genera asientos contables, movimientos de caja ni descuentos de stock.
   */
  private async resolverArticulosHistoricosIntegral(
    cartera: ResultadoValidacion,
    fileBuffer: Buffer,
    creadoPorId: string,
    tx: TransaccionPrisma,
  ): Promise<ArticulosIntegralHistorica> {
    const creditos = cartera.creditos ?? [];
    const artHistoricos = creditos.filter(
      (c) =>
        c.tipoPrestamo === 'ARTICULO' &&
        c.tipoCarga === 'HISTORICA' &&
        c.descontarCaja === 'NO' &&
        c.productoCodigo &&
        esCodigoArticuloHistorico(c.productoCodigo),
    );
    if (artHistoricos.length === 0) return new Map();

    const huella = createHash('sha256').update(fileBuffer).digest('hex');

    // Upsert stub de expediente: se crea si no existe y se reutiliza si ya
    // existe (mismo archivo ya confirmado → idempotencia a nivel de lote).
    const expediente = await tx.expedienteHistorico.upsert({
      where: {
        huellaCartera_huellaInventario_preparador_esquema_reglas: {
          huellaCartera: huella,
          huellaInventario: huella,
          preparador: 'INTEGRAL',
          esquema: 1,
          reglas: 'INTEGRAL',
        },
      },
      create: {
        huellaCartera: huella,
        huellaInventario: huella,
        preparador: 'INTEGRAL',
        esquema: 1,
        reglas: 'INTEGRAL',
        estado: 'IMPORTADO',
        creadoPorId,
      },
      update: {},
      select: { id: true },
    });

    const mapa = new Map<string, { articuloHistoricoId: string }>();
    for (const cred of artHistoricos) {
      const codigo = cred.productoCodigo;
      // Idempotencia: si el ArticuloHistorico ya existe (reintento) lo reutiliza.
      const existente = await tx.articuloHistorico.findFirst({
        where: { expedienteId: expediente.id, referencia: codigo },
        select: { id: true },
      });
      const articuloId = existente
        ? existente.id
        : (
            await tx.articuloHistorico.create({
              data: {
                expedienteId: expediente.id,
                referencia: codigo,
                // codigoOrigen y descripcion null: artículo histórico sin
                // código comercial, tal como los 5 créditos verificados.
                codigoOrigen: null,
                descripcion: null,
                evidencia: {
                  origen: 'IMPORTACION_INTEGRAL',
                  numeroPrestamo: cred.numeroPrestamo,
                  fila: cred.fila,
                },
              },
              select: { id: true },
            })
          ).id;
      mapa.set(cred.numeroPrestamo, { articuloHistoricoId: articuloId });
    }
    return mapa;
  }

  async persistirCarteraValidada(
    resultado: ResultadoValidacion,
    creadoPorId: string,
    historico?: ContextoPersistenciaHistorica,
    txIntegral?: TransaccionPrisma,
    articulosIntegral?: ArticulosIntegralHistorica,
  ) {
    if (
      resultado.errores.length > 0 ||
      (historico &&
        (resultado.clientes?.some(
          (cli) => cli.esActualizacion || !historico.documentos.has(cli.cc),
        ) ||
          resultado.creditos?.some(
            (cred) =>
              cred.esActualizacion ||
              cred.tipoCarga !== 'HISTORICA' ||
              cred.descontarCaja !== 'NO',
          )))
    )
      throw new BadRequestException(
        'La cartera contiene filas no admitidas para esta confirmación.',
      );
    const clientes = resultado.clientes ?? [];

    // Mapeo de NivelRiesgo (operativo a Prisma)
    const mapNivelRiesgo = (nivel: string): 'VERDE' | 'AMARILLO' | 'ROJO' => {
      const n = (nivel || '').toUpperCase();
      if (n === 'PRECAUCION' || n === 'MODERADO') return 'AMARILLO';
      if (n === 'CRITICO') return 'ROJO';
      return 'VERDE'; // MINIMO, LEVE o por defecto
    };

    let clientesCreados = 0;
    let clientesActualizados = 0;
    let clientesOmitidos = 0;
    let creditosActualizados = 0;
    let articulosDescontados = 0;
    // Se guardan los ids creados para poder revertir el lote más adelante.
    const idsClientesCreados: string[] = [];
    const idsClientesActualizados: string[] = [];
    const idsPrestamosActualizados: string[] = [];
    const clientesPorAsignar: Array<{ clienteId: string; rutaCodigo: string }> =
      [];
    const idsPrestamosCreados: string[] = [];
    let creditosHistoricosCreados = 0;
    let creditosOperativosCreados = 0;
    let creditosOmitidos = 0;
    let creditosNoSoportados = 0;
    let creditosAvanzados = 0;
    let cuotasPagadasImportadas = 0;
    let transaccionesCreadas = 0;
    let asientosCreados = 0;
    let cuotasCreadas = 0;
    const mensajes: string[] = [];
    let clientesAsignadosARuta = 0;
    // Los que NO se pudieron asignar. Se devuelve aparte del mensaje para que
    // la pantalla pueda enseñarlo como cifra y no solo como texto.
    let clientesSinRutaImportados = 0;

    let loteId = '';

    const ejecutar = async (tx: TransaccionPrisma) => {
      /**
       * Traduccion `numero de amarre del archivo -> cedula guardada`.
       *
       * Hace falta porque en la plantilla la columna de cedula puede traer un numero
       * corto (1, 2, 3…) que solo une las filas entre si, y el sistema le pone una
       * cedula PROVISIONAL al crear el cliente. Los creditos del archivo apuntan al
       * cliente por ese numero, asi que sin esta tabla quedarian colgados.
       *
       * Se llena tambien con las cedulas de verdad (se traducen a si mismas) para que
       * la busqueda del credito sea una sola, sin ramas.
       */
      const clientePorAmarre = new Map<string, string>();

      for (const cli of clientes) {
        // Idempotencia por DNI o código
        // Se busca sin filtrar por eliminadoEn a proposito: si la cedula
        // ya existe pero el cliente estaba borrado, hay que darse cuenta.
        // Con un numero de amarre NO se busca por `dni`: la cedula guardada es la
        // provisional, no el "1" del archivo. Buscar por dni ahi encontraria a
        // cualquier cliente que de verdad tenga la cedula 1.
        const esAmarre =
          esMarcadorDeCedula(cli.cc) || esReferenciaHistoricaCliente(cli.cc);
        const documentoHistorico = historico?.documentos.get(cli.cc);
        const dniOriginal = historico
          ? documentoHistorico
          : esAmarre
            ? null
            : cli.cc;
        const existente = await tx.cliente.findFirst({
          where: {
            OR: [
              ...(dniOriginal ? [{ dni: dniOriginal }] : []),
              { codigo: cli.codigoImp },
              { idempotencyKey: cli.codigoImp },
            ],
          },
          select: { id: true, eliminadoEn: true, dni: true },
        });

        // Un cliente borrado que vuelve a aparecer en una importacion se
        // reactiva. Antes se contaba como "omitido" y se seguia de largo:
        // los creditos de la fila terminaban colgados de un cliente borrado,
        // asi que salian en mora pero su perfil daba 404 y no aparecia en el
        // listado. Si se esta importando con creditos vivos, el cliente esta
        // vivo.
        if (historico && existente) {
          throw new BadRequestException(
            `Ya existe un cliente para la referencia de la fila ${cli.fila}; vincúlelo antes de continuar.`,
          );
        }
        if (existente?.eliminadoEn) {
          await tx.cliente.update({
            where: { id: existente.id },
            data: { eliminadoEn: null },
          });
        }

        if (cli.esActualizacion) {
          if (!existente) {
            clientesOmitidos++;
            continue;
          }

          // Solo se sobreescribe lo que trae el archivo: una columna vacía en el
          // Excel no borra el dato que ya tiene el cliente.
          const cambios: Record<string, unknown> = {
            nombres: cli.nombres,
            apellidos: cli.apellidos,
            telefono: cli.telefono,
            nivelRiesgo: mapNivelRiesgo(cli.nivelRiesgo),
          };

          const opcionales: Array<[string, string]> = [
            ['correo', cli.correo],
            ['direccion', cli.direccion],
            ['referencia', cli.referencia],
            ['referencia1Nombre', cli.referencia1Nombre],
            ['referencia1Telefono', cli.referencia1Telefono],
            ['referencia2Nombre', cli.referencia2Nombre],
            ['referencia2Telefono', cli.referencia2Telefono],
          ];
          opcionales.forEach(([campo, valor]) => {
            if (valor) cambios[campo] = valor;
          });

          await tx.cliente.update({
            where: { id: existente.id },
            data: cambios,
          });

          clientesActualizados++;
          idsClientesActualizados.push(existente.id);
          clientesPorAsignar.push({
            clienteId: existente.id,
            rutaCodigo: cli.rutaCodigo,
          });
          continue;
        }

        if (existente) {
          // Aunque no se cree nada, el credito de este archivo tiene que encontrarlo.
          clientePorAmarre.set(cli.cc, existente.id);
          clientesOmitidos++;
          continue;
        }

        const dniAGuardar = dniOriginal ?? null;

        const clienteCreado = await tx.cliente.create({
          data: {
            codigo: cli.codigoImp || cli.cc, // Fallback si no viene algo único
            idempotencyKey: cli.codigoImp, // Usamos el código importación del excel
            dni: dniAGuardar,
            nombres: cli.nombres,
            apellidos: cli.apellidos,
            correo: cli.correo || null,
            telefono: cli.telefono,
            direccion: cli.direccion || null,
            referencia: cli.referencia || null,
            referencia1Nombre: cli.referencia1Nombre || null,
            referencia1Telefono: cli.referencia1Telefono || null,
            referencia2Nombre: cli.referencia2Nombre || null,
            referencia2Telefono: cli.referencia2Telefono || null,
            nivelRiesgo: mapNivelRiesgo(cli.nivelRiesgo),
            creadoPorId,
            estadoAprobacion: 'APROBADO',
            aprobadoPorId: creadoPorId,
            // Si la ruta viene en el excel y es válida, deberíamos asignarla?
            // Por el momento lo agregamos simple si aplica.
          },
        });
        clientePorAmarre.set(cli.cc, clienteCreado.id);
        clientesCreados++;
        idsClientesCreados.push(clienteCreado.id);
        clientesPorAsignar.push({
          clienteId: clienteCreado.id,
          rutaCodigo: cli.rutaCodigo,
        });
      }

      // Asignación a ruta. La ruta la llevan los créditos, así que aquí
      // solo se deja lista la asignación de la ruta que trae el archivo;
      // las de otras rutas se recalculan al final, cuando ya se sabe qué
      // créditos quedaron en cada una.
      const clientesConRuta = new Map<string, string>();
      /*
       * Los que se quedan sin ruta, y por que.
       *
       * Aqui habia dos `continue` en silencio: la fila que no trae codigo
       * de ruta y el codigo que no existe en el sistema. En los dos casos
       * el cliente se queda sin asignacion y, mas abajo, sus creditos se
       * crean SIN `rutaId` —porque solo se les pone la ruta a los que
       * estan en `clientesConRuta`—.
       *
       * Un credito sin ruta no entra en la jornada de nadie: existe,
       * devenga mora y nadie va a cobrarlo. Medido en la base de
       * desarrollo: 25 de 60 creditos vivos sin ruta, y cinco clientes con
       * 8, 4, 4, 3 y 3 creditos cada uno sin una sola, la mayoria ya
       * EN_MORA.
       *
       * No se corta la importacion por esto —los datos del cliente sirven
       * igual y cortar un lote entero por una fila es peor—, pero deja de
       * ser invisible: va en el informe, con el motivo y con que hacer.
       */
      const clientesSinRutaPorFila: string[] = [];
      const clientesConCodigoDeRutaDesconocido: string[] = [];
      const clientesRecienCreadosSet = new Set(idsClientesCreados);
      const rutasPorCodigo = new Map<
        string,
        { id: string; cobradorId: string } | null
      >();

      for (const asignacion of clientesPorAsignar) {
        if (!asignacion.rutaCodigo) {
          clientesSinRutaPorFila.push(asignacion.clienteId);
          continue;
        }

        let ruta = rutasPorCodigo.get(asignacion.rutaCodigo);
        if (ruta === undefined) {
          ruta = await tx.ruta.findFirst({
            where: { codigo: asignacion.rutaCodigo, eliminadoEn: null },
            select: { id: true, cobradorId: true },
          });
          rutasPorCodigo.set(asignacion.rutaCodigo, ruta);
        }

        if (!ruta) {
          clientesConCodigoDeRutaDesconocido.push(asignacion.rutaCodigo);
          continue;
        }

        clientesConRuta.set(asignacion.clienteId, ruta.id);

        // Un cliente creado en esta transacción aún no tiene asignaciones previas.
        const yaAsignado = clientesRecienCreadosSet.has(asignacion.clienteId)
          ? null
          : await tx.asignacionRuta.findFirst({
              where: {
                clienteId: asignacion.clienteId,
                rutaId: ruta.id,
                fechaEspecifica: null,
              },
              select: { id: true },
            });

        if (yaAsignado) {
          await tx.asignacionRuta.update({
            where: { id: yaAsignado.id },
            data: { activa: true, cobradorId: ruta.cobradorId },
          });
        } else {
          await tx.asignacionRuta.create({
            data: {
              rutaId: ruta.id,
              clienteId: asignacion.clienteId,
              cobradorId: ruta.cobradorId,
              activa: true,
            },
          });
        }

        clientesAsignadosARuta++;
      }

      // V2.3 usa CAJA-OFICINA como caja institucional para importaciones administrativas.
      // La resolución por caja de ruta queda pendiente para una fase posterior.
      const cajaOficina = await tx.caja.findFirst({
        where: { codigo: 'CAJA-OFICINA' },
      });

      let saldoDisponibleCajaOficina = cajaOficina
        ? Number(cajaOficina.saldoActual || 0)
        : 0;

      // Procesar créditos
      const creditos = resultado.creditos ?? [];
      const roundMoney = (value: number) => pesos(value);
      const hayCreditoOperativoEfectivo = creditos.some(
        (cred) =>
          cred.tipoCarga === 'OPERATIVA' &&
          cred.descontarCaja === 'SI' &&
          cred.tipoPrestamo === 'EFECTIVO',
      );

      if (hayCreditoOperativoEfectivo) {
        mensajes.push(
          'V2.3 usa CAJA-OFICINA como caja institucional para créditos operativos importados.',
        );
      }

      // ── Que combinaciones de credito sabe importar el sistema ────────────
      //
      // Dos columnas del Excel deciden si el credito mueve plata:
      //
      //   tipo_carga               -> solo fija el valor POR DEFECTO de la
      //                               siguiente columna. No decide nada por
      //                               si sola. OPERATIVA no quiere decir que
      //                               el dinero salga hoy: puede ser un
      //                               credito que ya venia funcionando.
      //   descontar_dinero_de_caja -> esta si decide. Es la que dice si hay
      //                               que sacar el desembolso de la caja.
      //
      // De ahi salen tres casos soportados:
      //
      //   HISTORICA + NO       -> solo se registra la deuda. La plata salio
      //                           antes de que existiera el sistema, asi que
      //                           tocar la caja hoy la descuadraria.
      //   OPERATIVA + SI + EFECTIVO -> desembolso real: sale de CAJA-OFICINA.
      //   OPERATIVA + ARTICULO      -> entrega mercancia, no efectivo:
      //                           descuenta stock y registra la venta.
      //
      // OPERATIVA + NO (credito ya operando que no debe mover caja) todavia
      // no esta implementado: esas filas se saltan y se avisan abajo.
      for (const cred of creditos) {
        // Igual que en los bucles de inventario: el parser ya rechazo la fila si la
        // fecha del credito falta o la frecuencia no es una de las cuatro, y este
        // metodo se niega a confirmar cuando `resultado.errores` trae algo. La guarda
        // no se cumple nunca; esta para que el tipo diga la verdad sin castear.
        if (!cred.fechaCredito) continue;
        if (!esFrecuenciaPago(cred.frecuenciaPago)) continue;
        const fechaCredito = cred.fechaCredito;
        const frecuenciaPago = cred.frecuenciaPago;
        // La cuota inicial es opcional de verdad: sin ella es cero.
        const cuotaInicial = cred.cuotaInicial ?? 0;
        const isHistorica =
          cred.tipoCarga === 'HISTORICA' && cred.descontarCaja === 'NO';
        const isOperativaEfectivo =
          cred.tipoCarga === 'OPERATIVA' &&
          cred.descontarCaja === 'SI' &&
          cred.tipoPrestamo === 'EFECTIVO';
        // Un crédito de artículo entrega mercancía, no efectivo: descuenta
        // stock y registra la venta, en vez de desembolsar de la caja.
        const isOperativaArticulo =
          cred.tipoCarga === 'OPERATIVA' && cred.tipoPrestamo === 'ARTICULO';

        if (!isHistorica && !isOperativaEfectivo && !isOperativaArticulo) {
          creditosNoSoportados++;
          if (cred.tipoCarga === 'OPERATIVA' && cred.descontarCaja === 'NO') {
            mensajes.push(
              `Fila ${cred.fila}: La importación operativa sin afectación de caja se implementará en una fase posterior.`,
            );
          }
          continue;
        }

        if (isOperativaEfectivo && cuotaInicial > 0) {
          creditosNoSoportados++;
          mensajes.push(
            `Fila ${cred.fila}: La cuota inicial en créditos operativos de efectivo aún no está soportada.`,
          );
          continue;
        }

        // Idempotencia de préstamo
        const prestamoExistente = await tx.prestamo.findFirst({
          where: {
            OR: [
              { numeroPrestamo: cred.numeroPrestamo },
              { idempotencyKey: cred.codigoImp },
            ],
          },
          select: {
            id: true,
            cantidadCuotas: true,
            cargaHistoricaEn: true,
            costoArticulo: true,
          },
        });

        if (!cred.esActualizacion && prestamoExistente) {
          creditosOmitidos++;
          continue;
        }

        // Buscar cliente. `clientePorAmarre` ya contiene el id cuando el cliente
        // vino en el archivo (evita una consulta por cada crédito).
        const clienteId = clientePorAmarre.get(cred.ccCliente);
        if (historico && !clienteId)
          throw new BadRequestException(
            `La referencia de cliente para la fila ${cred.fila} no se resolvió.`,
          );
        const cliente = clienteId
          ? { id: clienteId }
          : await tx.cliente.findUnique({
              where: esReferenciaClienteRegistrado(cred.ccCliente)
                ? {
                    codigo: cred.ccCliente.slice(4),
                    AND: { dni: null },
                    eliminadoEn: null,
                  }
                : { dni: cred.ccCliente },
              select: { id: true },
            });

        if (!cliente) {
          // El cliente debería existir si pasó la validación, si no, omitimos por seguridad
          creditosOmitidos++;
          continue;
        }

        if (isOperativaEfectivo) {
          if (!cajaOficina) {
            throw new BadRequestException(
              'No se encontró la caja institucional CAJA-OFICINA para desembolsos importados.',
            );
          }
          if (!cajaOficina.activa) {
            throw new BadRequestException(
              'La caja CAJA-OFICINA no está activa.',
            );
          }
          const montoDesembolso = Number(cred.monto);
          if (saldoDisponibleCajaOficina < montoDesembolso) {
            throw new BadRequestException(
              `La caja CAJA-OFICINA no tiene saldo suficiente para confirmar el crédito operativo (Fila ${cred.fila}). Saldo disponible: ${saldoDisponibleCajaOficina}, Monto: ${montoDesembolso}`,
            );
          }

          // Solo control acumulado para validar el lote completo.
          // El movimiento real de caja lo hace ledgerService.registrarDesembolso()
          // dentro de esta misma transacción mediante cajaDelta.
          saldoDisponibleCajaOficina = roundMoney(
            saldoDisponibleCajaOficina - montoDesembolso,
          );
        }

        let productoId: string | undefined;
        let precioProductoId: string | undefined;
        let precioVentaArticulo: number | undefined;
        let costoArticulo: number | undefined;
        let margenArticulo: number | undefined;

        const articuloHistorico = historico?.articulos.get(cred.numeroPrestamo);
        const articuloIntegral = articulosIntegral?.get(cred.numeroPrestamo);
        const articuloHistoricoId =
          articuloHistorico?.articuloHistoricoId ??
          articuloIntegral?.articuloHistoricoId;
        productoId = articuloHistorico?.productoId;
        if (
          historico &&
          cred.tipoPrestamo === 'ARTICULO' &&
          !articuloHistorico
        ) {
          throw new BadRequestException(
            `Falta resolver el artículo histórico de la fila ${cred.fila}.`,
          );
        }
        // Crédito de artículo histórico resuelto via articulosIntegral: ya
        // tiene articuloHistoricoId; no hace falta buscar producto en BD.
        const esCreditoArticuloHistoricoIntegral =
          Boolean(articuloIntegral) && cred.tipoPrestamo === 'ARTICULO';
        if (
          cred.tipoPrestamo === 'ARTICULO' &&
          !historico &&
          !esCreditoArticuloHistoricoIntegral
        ) {
          const producto = await tx.producto.findUnique({
            where: { codigo: cred.productoCodigo },
            select: {
              id: true,
              costo: true,
              precios: {
                where: {
                  meses: plazoMesesPersistido(Number(cred.plazoMeses)),
                  activo: true,
                },
                select: {
                  id: true,
                  precio: true,
                },
                take: 1,
              },
            },
          });

          if (producto) {
            productoId = producto.id;
            // El catálogo de hoy no acredita el costo ni el plan de una venta anterior.
            if (!isHistorica) {
              precioProductoId = producto.precios[0]?.id;
              costoArticulo =
                producto.costo == null ? undefined : Number(producto.costo);
            }
          }
        }

        // Cálculos financieros
        const monto = Number(cred.monto);

        // Precio de venta del artículo: lo que el cliente paga en total,
        // que es lo que se financia más lo que dio de inicial.
        //
        // Antes se tomaba el precio del catálogo. Mientras el monto salía
        // del propio catálogo daba igual, pero si alguien escribía un monto
        // a mano —la columna Monto de la hoja de artículo lo permite— el
        // asiento acreditaba el precio de lista mientras la cartera cargaba
        // el monto real. Los débitos no cuadraban con los créditos y
        // `registrarAsiento` abortaba la importación entera con un
        // "Desbalance contable" que no le decía nada al usuario. Y el
        // margen guardado tampoco era el de la venta que de verdad ocurrió.
        const cuotaInicialArticulo = pesos(cred.cuotaInicial || 0);
        // Solo los formatos anteriores sin precio declarado llegan con el neto como dato fuente.
        const precioVentaReal =
          cred.precioVentaPactado ?? pesos(monto + cuotaInicialArticulo);
        if (cred.tipoPrestamo === 'ARTICULO') {
          precioVentaArticulo = precioVentaReal;
          margenArticulo =
            costoArticulo !== undefined
              ? pesos(precioVentaReal - costoArticulo)
              : undefined;
        }
        // Fraccionario para calcular el interés, entero para guardar: es lo
        // mismo que hace createLoan, donde la columna plazoMeses es Int.
        const plazoMeses = Number(cred.plazoMeses);
        const plazoMesesGuardado = Number(
          cred.plazoMesesPersistir ?? plazoMesesPersistido(plazoMeses),
        );
        const esArticulo = cred.tipoPrestamo === 'ARTICULO';
        const tasaInteres = esArticulo ? 0 : Number(cred.tasaInteres || 0);
        const cantidadCuotas = Number(cred.cantidadCuotas);

        // El interés depende del método elegido: Interés simple aplica la tasa
        // por cada mes de plazo, y Amortización una sola vez sobre el capital.
        // En créditos de artículo el recargo ya viene dentro del precio financiado.
        const interesTotal = esArticulo
          ? 0
          : calcularInteresTotal(
              cred.tipoAmortizacion || TIPO_AMORTIZACION_POR_DEFECTO,
              monto,
              tasaInteres,
              plazoMeses,
            );
        const totalPrestamo = roundMoney(monto + interesTotal);

        // Pre-calcular fechas de cuotas con la MISMA función que usa la
        // creación manual y el editor: quincena = 14 días, semanal = 7,
        // diario salta domingos y mensual recorta al último día del mes.
        // Antes este bucle sumaba días a mano y se desviaba en esos dos
        // casos (domingo en diario, desborde de mes en mensual).
        const fechaBaseCuotas = cred.fechaPrimerCobro || fechaCredito;
        const fechasCuotas: Date[] = Array.from(
          { length: cantidadCuotas },
          (_, i) =>
            calcularFechaVencimiento(
              fechaBaseCuotas,
              i + 1,
              cred.frecuenciaPago as FrecuenciaPago,
            ),
        );

        const fechaFin = fechasCuotas[fechasCuotas.length - 1];

        const planCuotas: PlanCuota[] = construirPlanCuotas({
          tipoAmortizacion:
            cred.tipoAmortizacion || TIPO_AMORTIZACION_POR_DEFECTO,
          monto,
          interesTotal,
          cantidadCuotas,
          fechasVencimiento: fechasCuotas,
        });

        // Créditos que ya venían cobrándose antes de usar el sistema.
        // Lo abonado llega en una sola cifra: el parser ya resolvió si
        // vino de la columna nueva o de las dos viejas. La cascada reparte
        // ese total entre las cuotas, cobrando interés y capital en orden.
        const avance = aplicarAvanceHistorico(
          planCuotas,
          0,
          Number(cred.totalAbonado || 0),
          cred.fechaUltimoPago || null,
        );

        if (avance.montoNoAplicado > 0) {
          mensajes.push(
            `Fila ${cred.fila}: quedaron ${avance.montoNoAplicado} sin aplicar porque superaban el total del crédito.`,
          );
        }

        const saldoPendiente = roundMoney(totalPrestamo - avance.totalPagado);
        const estadoPrestamo = resolverEstadoPrestamoImportado(
          planCuotas,
          saldoPendiente,
        );

        if (avance.cuotasPagadas > 0 || avance.totalPagado > 0) {
          creditosAvanzados++;
        }

        if (cred.esActualizacion) {
          if (!prestamoExistente) {
            creditosOmitidos++;
            continue;
          }

          // Un crédito con movimientos de caja o asientos contables no se puede
          // reescribir por Excel: habría que reversar contabilidad.
          const movimientos = await tx.transaccion.count({
            where: {
              tipoReferencia: 'PRESTAMO',
              referenciaId: prestamoExistente.id,
            },
          });

          if (movimientos > 0) {
            creditosNoSoportados++;
            mensajes.push(
              `Fila ${cred.fila}: el crédito ${cred.numeroPrestamo} tiene movimientos de caja registrados y no se puede actualizar por importación.`,
            );
            continue;
          }

          if (Number(prestamoExistente.cantidadCuotas) !== cantidadCuotas) {
            creditosNoSoportados++;
            mensajes.push(
              `Fila ${cred.fila}: no se puede cambiar la cantidad de cuotas de ${prestamoExistente.cantidadCuotas} a ${cantidadCuotas} por importación.`,
            );
            continue;
          }

          await tx.prestamo.update({
            where: { id: prestamoExistente.id },
            data: {
              monto,
              ...(esArticulo && {
                precioVentaArticulo,
                margenArticulo:
                  prestamoExistente.costoArticulo != null
                    ? pesos(
                        precioVentaReal -
                          Number(prestamoExistente.costoArticulo),
                      )
                    : null,
              }),
              tasaInteres,
              tasaInteresMora: cred.tasaInteresMora ?? 0,
              plazoMeses: plazoMesesGuardado,
              tipoAmortizacion:
                cred.tipoAmortizacion || TIPO_AMORTIZACION_POR_DEFECTO,
              interesTotal,
              saldoPendiente,
              totalPagado: avance.totalPagado,
              capitalPagado: avance.capitalPagado,
              interesPagado: avance.interesPagado,
              estado: estadoPrestamo,
              garantia: cred.garantia || null,
              // Corregir una fila no cambia el día en que entró en cartera.
              cargaHistoricaEn:
                prestamoExistente.cargaHistoricaEn ??
                (isHistorica ? new Date() : null),
              notas: cred.notas || null,
              cuotaInicial: cred.cuotaInicial || 0,
            },
          });

          // Se reescriben las cuotas en su sitio; no hay pagos que las
          // referencien, porque eso ya se rechazó al validar.
          for (const cuota of planCuotas) {
            await tx.cuota.updateMany({
              where: {
                prestamoId: prestamoExistente.id,
                numeroCuota: cuota.numeroCuota,
              },
              data: {
                fechaVencimiento: cuota.fechaVencimiento,
                monto: cuota.monto,
                montoCapital: cuota.montoCapital,
                montoInteres: cuota.montoInteres,
                estado: cuota.estado,
                montoPagado: cuota.montoPagado,
                fechaPago: cuota.fechaPago,
              },
            });
          }

          creditosActualizados++;
          idsPrestamosActualizados.push(prestamoExistente.id);
          if (avance.cuotasPagadas > 0) creditosAvanzados++;
          cuotasPagadasImportadas += avance.cuotasPagadas;
          continue;
        }

        const prestamo = await tx.prestamo.create({
          data: {
            numeroPrestamo: cred.numeroPrestamo,
            idempotencyKey: cred.codigoImp,
            clienteId: cliente.id,
            productoId,
            articuloHistoricoId,
            precioProductoId,
            precioVentaArticulo,
            costoArticulo,
            margenArticulo,
            tipoPrestamo: cred.tipoPrestamo,
            tipoAmortizacion:
              cred.tipoAmortizacion || TIPO_AMORTIZACION_POR_DEFECTO,
            monto,
            tasaInteres,
            tasaInteresMora: cred.tasaInteresMora || 0,
            plazoMeses: plazoMesesGuardado,
            frecuenciaPago,
            cantidadCuotas,
            fechaInicio: fechaCredito,
            fechaPrimerCobro: cred.fechaPrimerCobro || fechaCredito,
            fechaFin,
            estado: historico ? 'BORRADOR' : estadoPrestamo,
            soloPruebaHistorica: !!historico,
            creadoPorId,
            aprobadoPorId: historico ? null : creadoPorId,
            estadoAprobacion: historico ? 'PENDIENTE' : 'APROBADO',
            interesTotal,
            saldoPendiente,
            totalPagado: avance.totalPagado,
            capitalPagado: avance.capitalPagado,
            interesPagado: avance.interesPagado,
            interesMoraPagado: 0,

            // Nota V2.2: En importación histórica, cuotaInicial se conserva como dato informativo
            // y no reduce el saldoPendiente ni el cálculo de cuotas históricas.
            cuotaInicial: cred.cuotaInicial || 0,
            estadoSincronizacion: 'PENDIENTE',
            garantia: cred.garantia || null,
            // Queda constancia de que este credito vino de una carga
            // historica. Sus cuotas pagadas no tienen Pago ni recibo
            // detras, a proposito, y sin esta marca eso parece un dato
            // perdido. `isHistorica` ya distingue HISTORICA+NO de una
            // carga operativa, que si desembolsa y si mueve caja.
            cargaHistoricaEn: isHistorica ? new Date() : null,
            notas: cred.notas || null,
          },
        });

        idsPrestamosCreados.push(prestamo.id);

        if (isOperativaEfectivo || isOperativaArticulo) {
          creditosOperativosCreados++;
        } else {
          creditosHistoricosCreados++;
        }

        // ── Crédito operativo de artículo: sale mercancía, no efectivo ──
        if (isOperativaArticulo) {
          if (!productoId) {
            throw new BadRequestException(
              `Fila ${cred.fila}: no se encontró el artículo ${cred.productoCodigo} para descontar del inventario.`,
            );
          }

          // updateMany con la guarda de stock: si otro proceso vendió la
          // última unidad, el count queda en 0 y se aborta el lote.
          const descuento = await tx.producto.updateMany({
            where: { id: productoId, stock: { gt: 0 } },
            data: { stock: { decrement: 1 } },
          });

          if (descuento.count !== 1) {
            throw new BadRequestException(
              `Fila ${cred.fila}: el artículo ${cred.productoCodigo} no tiene stock disponible.`,
            );
          }

          articulosDescontados++;

          const inicial = cuotaInicialArticulo;
          const precioVenta = precioVentaReal;

          // La cuota inicial entra en efectivo a la caja de oficina.
          if (inicial > 0 && cajaOficina) {
            await tx.transaccion.create({
              data: {
                numeroTransaccion: `IMP-INI-${prestamo.id.slice(0, 24)}`,
                idempotencyKey: `IMP-INICIAL-${prestamo.id}`,
                cajaId: cajaOficina.id,
                clienteId: cliente.id,
                tipo: 'INGRESO',
                monto: inicial,
                descripcion: `Cuota inicial de crédito de artículo importado #${cred.numeroPrestamo}`,
                creadoPorId,
                tipoReferencia: 'PRESTAMO',
                referenciaId: prestamo.id,
              },
            });
            transaccionesCreadas++;
          }

          const asiento = await this.ledgerService.registrarVentaArticulo(
            {
              prestamoId: prestamo.id,
              precioVenta,
              costoArticulo: costoArticulo ?? 0,
              montoFinanciado: monto,
              cuotaInicial: inicial,
              cajaId: inicial > 0 ? cajaOficina?.id : undefined,
              accountCodeCaja:
                inicial > 0 && cajaOficina
                  ? this.getAccountCodeCaja(cajaOficina)
                  : undefined,
              createdBy: creadoPorId,
            },
            tx,
          );
          if (asiento) asientosCreados++;
        }

        // Si es operativo, registrar transacción de desembolso
        if (isOperativaEfectivo && cajaOficina) {
          const montoDesembolso = Number(cred.monto);
          await tx.transaccion.create({
            data: {
              numeroTransaccion: `IMP-DES-${prestamo.id.slice(0, 24)}`,
              idempotencyKey: `IMP-DESEMBOLSO-${prestamo.id}`,
              cajaId: cajaOficina.id,
              clienteId: cliente.id,
              tipo: 'EGRESO',
              monto: montoDesembolso,
              descripcion: `Desembolso de crédito operativo importado #${cred.numeroPrestamo}`,
              creadoPorId,
              tipoReferencia: 'PRESTAMO',
              referenciaId: prestamo.id,
            },
          });
          transaccionesCreadas++;

          const accountCodeOrigen = this.getAccountCodeCaja(cajaOficina);

          const journalEntry = await this.ledgerService.registrarDesembolso(
            {
              prestamoId: prestamo.id,
              monto: montoDesembolso,
              cajaOrigenId: cajaOficina.id,
              accountCodeOrigen,
              createdBy: creadoPorId,
            },
            tx,
          );
          if (journalEntry) {
            asientosCreados++;
          }
        }

        // Crear cuotas con el estado que ya traen del cobro previo.
        // Se insertan en bloque: una cartera real son miles de cuotas, y una
        // inserción por cuota agota el tiempo de la transacción.
        await tx.cuota.createMany({
          data: planCuotas.map((cuota) => ({
            prestamoId: prestamo.id,
            numeroCuota: cuota.numeroCuota,
            fechaVencimiento: cuota.fechaVencimiento,
            monto: cuota.monto,
            montoCapital: cuota.montoCapital,
            montoInteres: cuota.montoInteres,
            montoInteresMora: 0,
            estado: cuota.estado,
            montoPagado: cuota.montoPagado,
            fechaPago: cuota.fechaPago,
          })),
        });
        cuotasCreadas += planCuotas.length;
        cuotasPagadasImportadas += planCuotas.filter(
          (cuota) => cuota.estado === 'PAGADA',
        ).length;
      }

      // La ruta la lleva el crédito: se le pone la del cliente y luego se
      // recalculan sus asignaciones, para no sacarlo de rutas donde
      // todavía tiene créditos de otra importación.
      if (clientesConRuta.size > 0 && idsPrestamosCreados.length > 0) {
        const porRuta = new Map<string, string[]>();
        for (const [clienteId, rutaId] of clientesConRuta) {
          const lista = porRuta.get(rutaId) || [];
          lista.push(clienteId);
          porRuta.set(rutaId, lista);
        }

        for (const [rutaId, clienteIds] of porRuta) {
          await tx.prestamo.updateMany({
            where: {
              id: { in: idsPrestamosCreados },
              clienteId: { in: clienteIds },
            },
            data: { rutaId },
          });
        }
      }

      // El expediente crea clientes nuevos: su ruta declarada también
      // se conserva cuando no tienen ningún crédito en esta selección.
      // Los clientes recién creados ya recibieron su única asignación en este lote.
      if (!historico) {
        for (const clienteId of clientesConRuta.keys()) {
          if (clientesRecienCreadosSet.has(clienteId)) continue;
          await sincronizarAsignacionesCliente(tx, clienteId);
        }
      }

      /*
       * El aviso de los que quedaron sin ruta.
       *
       * Va con el motivo separado porque se arreglan de forma distinta: la
       * fila sin codigo se corrige en el archivo; el codigo desconocido,
       * creando la ruta o corrigiendo el codigo. Y con los codigos que
       * fallaron, que es lo que se busca a mano cuando el informe solo
       * dice «no se pudo».
       */
      const aviso = avisoDeClientesSinRuta(
        clientesSinRutaPorFila,
        clientesConCodigoDeRutaDesconocido,
      );
      if (aviso) mensajes.push(aviso);

      clientesSinRutaImportados =
        clientesSinRutaPorFila.length +
        clientesConCodigoDeRutaDesconocido.length;

      // 4. Registrar lote confirmado dentro de la transacción
      const lote = await tx.importacionLote.create({
        data: {
          tipo: 'CLIENTES_CREDITOS',
          estado: 'CONFIRMADO',
          nombreArchivo: repararNombreArchivo(resultado.archivo),
          totalFilas: resultado.resumen.totalFilas,
          filasValidas: resultado.resumen.filasValidas,
          filasConError: resultado.resumen.filasConError,
          advertencias: resultado.resumen.advertencias,
          // Se registra qué creó este lote para poder deshacerlo después.
          resumen: {
            ...resultado.resumen,
            creado: {
              clientes: idsClientesCreados,
              prestamos: idsPrestamosCreados,
              clientesActualizados: idsClientesActualizados,
              prestamosActualizados: idsPrestamosActualizados,
              conMovimientosContables: creditosOperativosCreados > 0,
            },
            ...(historico
              ? { expedienteHistoricoId: historico.expedienteId }
              : {}),
          },
          creadoPorId,
          confirmadoEn: new Date(),
        },
      });
      loteId = lote.id;

      await tx.registroAuditoria.create({
        data: {
          usuarioId: creadoPorId,
          accion: 'IMPORTACION_CLIENTES_CREDITOS_CONFIRMADA',
          entidad: 'ImportacionLote',
          entidadId: lote.id,
          valoresNuevos: {
            nombreArchivo: lote.nombreArchivo,
            totalFilas: lote.totalFilas,
            filasValidas: lote.filasValidas,
            clientesCreados,
            clientesActualizados,
            creditosHistoricosCreados,
            creditosOperativosCreados,
            creditosActualizados,
          },
          cambios: {
            origen: origenDeImportacion(txIntegral, historico),
            expedienteHistoricoId: historico?.expedienteId ?? null,
          },
        },
      });

      // 5. Enlazar lo creado con su lote.
      //
      // El lote se registra al final de la transaccion, cuando los
      // clientes y prestamos ya existen, asi que el enlace se hace ahora.
      // El resumen del lote ya guardaba estos ids, pero eso solo permite ir
      // del lote a los registros; la columna permite el camino inverso, que
      // es el que necesitan el detalle del credito y las aprobaciones para
      // decir de donde salio.
      if (idsClientesCreados.length > 0) {
        await tx.cliente.updateMany({
          where: { id: { in: idsClientesCreados } },
          data: { loteImportacionId: lote.id },
        });
      }
      if (idsPrestamosCreados.length > 0) {
        await tx.prestamo.updateMany({
          where: { id: { in: idsPrestamosCreados } },
          data: { loteImportacionId: lote.id },
        });
      }
    };
    try {
      if (historico) await ejecutar(historico.tx);
      else if (txIntegral) await ejecutar(txIntegral);
      else
        await this.prisma.$transaction(ejecutar, {
          maxWait: 60_000,
          timeout: 600_000,
        });
    } catch (error) {
      if (historico || txIntegral) throw error;
      const loteFallido = await this.prisma.importacionLote.create({
        data: {
          tipo: 'CLIENTES_CREDITOS',
          estado: 'FALLIDO',
          nombreArchivo: repararNombreArchivo(resultado.archivo),
          totalFilas: resultado.resumen.totalFilas,
          filasValidas: resultado.resumen.filasValidas,
          filasConError: resultado.resumen.filasConError,
          advertencias: resultado.resumen.advertencias,
          resumen: resultado.resumen,
          errores: [
            {
              hoja: 'GLOBAL',
              fila: 0,
              campo: 'confirmacion',
              mensaje:
                error instanceof Error
                  ? error.message
                  : 'Error inesperado confirmando importación',
              valor: null,
            },
          ],
          creadoPorId,
        },
      });

      await this.auditarImportacionFallida(loteFallido, creadoPorId, 1);

      throw error;
    }

    mensajes.push('Clientes y créditos confirmados correctamente.');

    if (!historico && !txIntegral)
      this.avisarCambioPorImportacion('CLIENTES_CREDITOS');

    return {
      loteId,
      clientesCreados,
      clientesActualizados,
      clientesOmitidos,
      clientesAsignadosARuta,
      clientesSinRuta: clientesSinRutaImportados,
      creditosHistoricosCreados,
      creditosOperativosCreados,
      creditosOmitidos,
      creditosNoSoportados,
      creditosActualizados,
      articulosDescontados,
      creditosAvanzados,
      cuotasPagadasImportadas,
      transaccionesCreadas,
      asientosCreados,
      cuotasCreadas,
      mensajes,
      resumen: resultado.resumen,
    };
  }

  /**
   * Deja cada categoria del archivo dada de alta en el catalogo del sistema.
   *
   * La importacion guardaba la categoria solo como texto libre en el producto,
   * asi que una categoria que llegaba por archivo no existia para el resto del
   * sistema: no salia en el desplegable al crear un articulo a mano, ni servia
   * para filtrar el inventario. Ahora se busca por nombre y, si no esta, se
   * crea con tipo ARTICULO, que es el que usa el catalogo de productos.
   *
   * La comparacion ignora mayusculas, acentos y espacios sobrantes para que
   * "Celulares", "celulares" y "Celualres " no acaben siendo tres categorias
   * distintas. Se reutiliza siempre la que ya existiera: nunca se renombra ni
   * se toca una categoria creada a mano.
   */
  private async resolverCategoriasArticulo(
    // Mismo tipado que el resto de ayudantes transaccionales del servicio.
    tx: TransaccionPrisma,
    nombres: unknown[],
  ): Promise<Map<string, string>> {
    const porClave = new Map<string, string>();

    const pedidas = new Map<string, string>();
    for (const nombre of nombres) {
      const clave = normalizarNombreCategoria(nombre);
      if (!clave || pedidas.has(clave)) continue;
      pedidas.set(clave, String(nombre).trim());
    }
    if (pedidas.size === 0) return porClave;

    const existentes = await tx.categoria.findMany({
      where: { tipo: 'ARTICULO', eliminadoEn: null },
      select: { id: true, nombre: true },
    });
    for (const categoria of existentes) {
      const clave = normalizarNombreCategoria(categoria.nombre);
      if (clave && !porClave.has(clave)) porClave.set(clave, categoria.id);
    }

    for (const [clave, nombre] of pedidas) {
      if (porClave.has(clave)) continue;
      const creada = await tx.categoria.create({
        data: { nombre, tipo: 'ARTICULO', activa: true },
        select: { id: true },
      });
      porClave.set(clave, creada.id);
    }

    return porClave;
  }
}
