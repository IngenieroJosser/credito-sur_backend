import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EstadoCuota, EstadoPrestamo, Prisma, RolUsuario, TipoTransaccion, type Prestamo } from '@prisma/client';
import { codigoDeError } from '../common/error.util';
import type { LedgerService } from '../accounting/ledger.service';
import type { UpdateLoanData, UsuarioAutenticado } from '../common/types';
import { huellaSnapshot } from '../importaciones/preparacion/calendario-historico';
import type { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { unidadesDeJson } from '../common/json.util';
import { getBogotaDayKey } from '../utils/date-utils';
import type { ConfirmarPlanAdministrativoDto, EditarPlanAdministrativoDto } from './dto/editar-plan-administrativo.dto';
import { estadoDePlanEditado, guardarCuotasFuturas, leerFechaDeEdicion, proyectarCuotasRestantes } from './edicion-plan-con-historial';
import { editarSoloCalendario } from './editar-solo-calendario';
import {
  aplicarCorreccionesCuotas, distribuirExcedente,
  type CuotaCorreccion, type CuotaCorregida, type ResultadoExcedente,
} from './correccion-cuota-obligacion';

type Calculadora = (prestamo: Prestamo, propuesta: UpdateLoanData) => {
  monto: number; interesTotal: number; cantidad: number; plazoInteresMeses: number | null;
  cuotas: { fechaVencimiento: Date }[];
};

async function cajaDeDevolucion(
  tx: TransaccionPrisma, prestamoId: string, remanentes: ResultadoExcedente['remanentes'],
) {
  const detalles = await tx.detallePago.findMany({
    where: {
      cuotaId: { in: remanentes.map(r => r.origenCuotaId) },
      pago: { prestamoId, reversion: null },
    },
    select: { cuotaId: true, monto: true, pago: { select: { numeroPago: true, montoTotal: true } } },
  });
  const porCuota = new Map<string, number>();
  const pagos = new Map<string, Prisma.Decimal>();
  for (const d of detalles) {
    porCuota.set(d.cuotaId, (porCuota.get(d.cuotaId) ?? 0) + Number(d.monto));
    pagos.set(d.pago.numeroPago, d.pago.montoTotal);
  }
  if (remanentes.some(r => (porCuota.get(r.origenCuotaId) ?? 0) < r.monto)) {
    throw new BadRequestException('La devolución requiere pagos vigentes comprobables. Concilie el excedente antes de devolver dinero.');
  }
  const ingresos = await tx.transaccion.findMany({
    where: { tipoReferencia: 'PAGO', referenciaId: { in: [...pagos.keys()] }, tipo: 'INGRESO' },
    select: { cajaId: true, referenciaId: true, monto: true },
  });
  const cajas = new Set(ingresos.map(t => t.cajaId));
  if (cajas.size !== 1 || ingresos.length !== pagos.size ||
      new Set(ingresos.map(t => t.referenciaId)).size !== pagos.size ||
      ingresos.some(t => !t.referenciaId || !pagos.get(t.referenciaId)?.eq(t.monto))) {
    throw new BadRequestException('No se puede acreditar una única caja receptora. Concilie los ingresos antes de devolver el excedente.');
  }
  const caja = await tx.caja.findFirst({
    where: { id: ingresos[0].cajaId, activa: true },
    select: { id: true, codigo: true, tipo: true, nombre: true },
  });
  if (!caja) throw new BadRequestException('La caja receptora no está activa.');
  return { cajaId: caja.id, nombre: caja.nombre, cuentaCaja: caja.codigo === 'CAJA-BANCO'
    ? '1.1.2' : caja.tipo === 'RUTA' ? '1.2.1' : '1.1.1' };
}

export async function editarPlanAdministrativo(
  prisma: PrismaService, id: string, cambios: EditarPlanAdministrativoDto, actor: UsuarioAutenticado,
  calcular: Calculadora, confirmar?: ConfirmarPlanAdministrativoDto,
  ledger?: Pick<LedgerService, 'registrarAjusteCartera' | 'registrarAjusteVentaArticulo' | 'registrarAjusteCostoArticulo' | 'registrarExcedenteCuota'>,
  generarNumero?: (prefijo: string) => string,
) {
  if (actor.rol !== RolUsuario.ADMIN && actor.rol !== RolUsuario.SUPER_ADMINISTRADOR) {
    throw new ForbiddenException('Esta edición del plan solo está disponible para la administración.');
  }
  // La corrección exclusivamente de calendario no reparte importes: tiene
  // su propio camino porque el plan protegido no admite redistribución.
  if (cambios.soloCalendario) {
    return editarSoloCalendario(prisma, id, cambios, actor, confirmar);
  }
  try {
    return await prisma.$transaction(async tx => {
      if (confirmar) await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${id} FOR UPDATE`;
      const credito = await tx.prestamo.findFirst({
        where: { id, eliminadoEn: null },
        include: { cuotas: { orderBy: { numeroCuota: 'asc' }, include: {
          _count: { select: { detallesPago: true } },
          ajustesDestino: { select: { monto: true, montoCapital: true, montoInteres: true, montoInteresMora: true } },
          detallesPago: {
            where: { pago: { reversion: null } },
            select: { monto: true, montoCapital: true, montoInteres: true, montoInteresMora: true },
          },
        } } },
      });
      if (!credito) throw new NotFoundException('Crédito no encontrado.');
      if (cambios.version !== credito.version) {
        throw new ConflictException('El crédito cambió. Vuelva a abrir el expediente para editarlo.');
      }
      const corrigeLiquidado = credito.estado === EstadoPrestamo.PAGADO && Boolean(cambios.correccionesCuotas?.length);
      if ((!corrigeLiquidado && credito.estado === EstadoPrestamo.PAGADO) || credito.estado === EstadoPrestamo.INCUMPLIDO ||
          credito.estado === EstadoPrestamo.PERDIDA) {
        throw new BadRequestException('Para cambiar el saldo de un crédito cerrado se requiere autorizar su reapertura y conciliar su cierre.');
      }
      const hoy = getBogotaDayKey();
      const articulo = credito.tipoPrestamo === 'ARTICULO';
      if (articulo && (cambios.tasaInteres !== undefined || cambios.tipoAmortizacion !== undefined)) {
        throw new BadRequestException('El crédito de artículo no admite tasa ni método de interés.');
      }
      if (!articulo && (cambios.precioPactado !== undefined || cambios.cuotaInicial !== undefined)) {
        throw new BadRequestException('El precio y la inicial solo corresponden a créditos de artículo.');
      }
      if (cambios.productoId !== undefined && !articulo) {
        throw new BadRequestException('El artículo asociado solo corresponde a créditos de artículo.');
      }
      if (cambios.fechaPrimerCobro && cambios.fechaSiguienteCuota) {
        throw new BadRequestException('Indique el primer cobro o la primera cuota futura, no ambos.');
      }
      const correcciones = cambios.correccionesCuotas ?? [];
      if (corrigeLiquidado && (cambios.frecuenciaPago !== undefined || cambios.cantidadCuotas !== undefined ||
          cambios.fechaSiguienteCuota !== undefined || cambios.productoId !== undefined)) {
        throw new BadRequestException('En un crédito liquidado corrija primero las cuotas afectadas.');
      }
      if (correcciones.length && (
        cambios.monto !== undefined || cambios.precioPactado !== undefined ||
        cambios.cuotaInicial !== undefined || cambios.tasaInteres !== undefined ||
        cambios.tipoAmortizacion !== undefined || cambios.plazoMeses !== undefined
      )) {
        throw new BadRequestException(
          'La corrección de cuotas no se combina con cambios de capital, precio, inicial, tasa, método ni plazo. Corrija las cuotas o el plan, no ambos.',
        );
      }
      const frecuencia = cambios.frecuenciaPago ?? credito.frecuenciaPago;
      const inicial = cambios.cuotaInicial ?? Number(credito.cuotaInicial);
      const editaPrecio = cambios.precioPactado !== undefined || cambios.cuotaInicial !== undefined;
      const editaCapital = editaPrecio || (cambios.monto !== undefined && cambios.monto !== Number(credito.monto));
      const precioAnterior = credito.precioVentaArticulo === null ? null : Number(credito.precioVentaArticulo);
      const precio = cambios.precioPactado !== undefined ? Number(cambios.precioPactado) : precioAnterior;
      if (articulo && editaCapital && precio == null) {
        throw new BadRequestException('Informe el precio pactado para calcular el capital financiado.');
      }
      const monto = articulo && editaCapital && precio !== null ? precio - inicial : cambios.monto ?? Number(credito.monto);
      if (![monto, inicial].every(n => Number.isFinite(n) && n >= 0 && n < 10_000_000_000) ||
          (editaCapital && ![monto, inicial].every(Number.isSafeInteger))) {
        throw new BadRequestException('Ingrese importes válidos en pesos enteros.');
      }
      const inicio = leerFechaDeEdicion(cambios.fechaInicio) ?? credito.fechaInicio;
      const primerCobro = leerFechaDeEdicion(cambios.fechaPrimerCobro);
      const primeraFutura = leerFechaDeEdicion(cambios.fechaSiguienteCuota);
      const nuevaPrimera = primerCobro ?? primeraFutura;
      if (nuevaPrimera && getBogotaDayKey(nuevaPrimera) < getBogotaDayKey(inicio)) {
        throw new BadRequestException('El primer vencimiento no puede ser anterior al inicio del crédito.');
      }
      let ajusteCartera: { desembolsoId: string; diferenciaCapital: number } | null = null;
      let ajusteVenta: {
        precioAnterior: number; precioNuevo: number;
        inicialAnterior: number; inicialNueva: number;
        cajaId: string | null; cuentaCaja: string | null;
      } | null = null;
      // La fecha de origen solo re-ancla el calendario: el interés simple ya está
      // prefijado y las cuotas exigibles se conservan, así que corregirla no mueve
      // caja ni cartera. El ajuste contable se exige únicamente cuando cambian los
      // importes (capital, precio pactado o inicial).
      if (editaCapital) {
        const asiento = await tx.journalEntry.findFirst({ where: { referenceId: id }, select: { id: true } });
        const movimiento = await tx.transaccion.findFirst({ where: { referenciaId: id }, select: { id: true } });
        const desembolsado = !credito.cargaHistoricaEn &&
          (credito.estado === EstadoPrestamo.ACTIVO || credito.estado === EstadoPrestamo.EN_MORA);
        if (asiento || movimiento || desembolsado) {
          if (articulo) {
            const venta = await tx.journalEntry.findFirst({
              where: { referenceType: 'VENTA_ARTICULO', referenceId: id },
              include: { lines: true },
            });
            if (!venta) {
              throw new BadRequestException('El precio pactado o la inicial de una venta de artículo contabilizada requieren un ajuste contable autorizado.');
            }
            const inicialAnterior = Number(credito.cuotaInicial);
            const dInicial = inicial - inicialAnterior;
            const lineasCaja = venta.lines.filter(l => l.cajaId);
            const cajaLine = lineasCaja.length === 1 ? lineasCaja[0] : null;
            const cajaId = cajaLine?.cajaId ?? null;
            const cuentaCaja = cajaLine?.accountCode ?? null;
            if (dInicial !== 0 && (!cajaId || !cuentaCaja)) {
              throw new BadRequestException('No hay una única caja receptora acreditada para ajustar la inicial. Concilie la venta antes de continuar.');
            }
            ajusteVenta = {
              precioAnterior: precioAnterior ?? Number(credito.monto) + inicialAnterior,
              precioNuevo: precio ?? Number(credito.monto) + inicialAnterior,
              inicialAnterior, inicialNueva: inicial, cajaId, cuentaCaja,
            };
          } else {
            const desembolso = ledger && desembolsado && credito.tipoPrestamo === 'EFECTIVO' &&
              credito.estadoAprobacion === 'APROBADO' && cambios.fechaInicio === undefined
              ? await tx.journalEntry.findFirst({
                  where: { referenceId: id, referenceType: 'DESEMBOLSO',
                    lines: { some: { accountCode: '1.3.1', debitAmount: { gt: 0 } } } },
                  select: { id: true },
                })
              : null;
            if (!desembolso) {
              throw new BadRequestException('El capital, el precio pactado o la inicial de una operación contabilizada requieren un ajuste contable autorizado.');
            }
            ajusteCartera = { desembolsoId: desembolso.id, diferenciaCapital: monto - Number(credito.monto) };
          }
        }
      }
      let cambioArticulo: {
        productoAnteriorId: string | null; productoNuevoId: string;
        nombreAnterior: string | null; nombreNuevo: string;
        unidades: number; costoAnterior: number; costoNuevo: number;
      } | null = null;
      if (articulo && cambios.productoId !== undefined && cambios.productoId !== credito.productoId) {
        const unidades = unidadesDeJson(credito.cantidadProducto);
        const nuevo = await tx.producto.findFirst({
          where: { id: cambios.productoId, activo: true, eliminadoEn: null },
          select: { id: true, nombre: true, costo: true, stock: true },
        });
        if (!nuevo) {
          throw new BadRequestException('El artículo indicado no existe o no está disponible.');
        }
        const anterior = credito.productoId
          ? await tx.producto.findUnique({
              where: { id: credito.productoId },
              select: { nombre: true },
            })
          : null;
        if (!credito.cargaHistoricaEn && Number(nuevo.stock) < unidades) {
          throw new BadRequestException(`Stock insuficiente: se necesitan ${unidades} unidades de este producto.`);
        }
        cambioArticulo = {
          productoAnteriorId: credito.productoId,
          productoNuevoId: nuevo.id,
          nombreAnterior: anterior?.nombre ?? null,
          nombreNuevo: nuevo.nombre,
          unidades,
          costoAnterior: Number(credito.costoArticulo ?? 0),
          costoNuevo: Number(nuevo.costo) * unidades,
        };
      }
      const revisionPendiente = await tx.aprobacion.findFirst({
        where: {
          estado: 'PENDIENTE', referenciaId: { in: [id, ...credito.cuotas.map(c => c.id)] },
          tipoAprobacion: { in: ['PAGO_TRANSFERENCIA', 'REPROGRAMACION_CUOTA', 'PRORROGA_PAGO', 'BAJA_POR_PERDIDA'] },
        }, select: { id: true },
      });
      if (revisionPendiente) {
        throw new BadRequestException('Resuelva primero el pago por transferencia o la solicitud pendiente de revisión.');
      }
      const calculado = calcular(credito, { ...cambios, monto });
      const recalculaInteres = editaCapital || cambios.tasaInteres !== undefined ||
        cambios.tipoAmortizacion !== undefined || cambios.plazoMeses !== undefined;
      const interesTotal = recalculaInteres ? calculado.interesTotal : Number(credito.interesTotal);
      const cuotas = credito.cuotas.map(c => ({
        ...c, monto: Number(c.monto), montoCapital: Number(c.montoCapital),
        montoInteres: Number(c.montoInteres), montoPagado: Number(c.montoPagado),
        montoInteresMora: Number(c.montoInteresMora), detalles: c._count.detallesPago,
        pagos: [...c.detallesPago, ...(c.ajustesDestino ?? [])].reduce((s, d) => ({
          capital: s.capital + Number(d.montoCapital), interes: s.interes + Number(d.montoInteres),
          mora: s.mora + Number(d.montoInteresMora), monto: s.monto + Number(d.monto),
        }), { capital: 0, interes: 0, mora: 0, monto: 0 }),
      }));
      // Corrección directa de la obligación: las cuotas corregidas se
      // conservan íntegras (mismo id y relaciones) y los totales del crédito
      // se derivan de ellas. Los pagos recibidos no se tocan.
      const { cuotas: cuotasCorregidas, excedentes } = correcciones.length
        ? aplicarCorreccionesCuotas(cuotas as CuotaCorreccion[], correcciones)
        : { cuotas: cuotas as unknown as CuotaCorregida[], excedentes: [] };
      const deltaCapital = correcciones.length
        ? cuotasCorregidas.reduce((s, c) => s + c.montoCapital - c.antes.montoCapital, 0) : 0;
      const deltaInteres = correcciones.length
        ? cuotasCorregidas.reduce((s, c) => s + c.montoInteres - c.antes.montoInteres, 0) : 0;
      const deltaObligacion = correcciones.length
        ? cuotasCorregidas.reduce((s, c) => s + c.monto - c.antes.monto, 0) : 0;
      const montoEfectivo = correcciones.length ? Number(credito.monto) + deltaCapital : monto;
      const interesTotalEfectivo = correcciones.length ? Number(credito.interesTotal) + deltaInteres : interesTotal;
      const precioEfectivo = articulo && !editaPrecio && credito.precioVentaArticulo !== null
        ? Number(credito.precioVentaArticulo) + deltaCapital
        : precio;
      const idsProtegidos = new Set(correcciones.map(c => c.cuotaId));
      const soloProducto = cambioArticulo && Object.entries(cambios).every(([k, valor]) => valor === undefined ||
        ['version', 'productoId', 'notas', 'motivo', 'huella', 'tipoCambio', 'autorizaAjusteCartera'].includes(k));
      const plan = soloProducto
        ? { conservadas: cuotasCorregidas, futuras: [], saldo: Number(credito.saldoPendiente) }
        : proyectarCuotasRestantes(cuotasCorregidas, {
        capital: Number(credito.monto) + deltaCapital,
        interes: Number(credito.interesTotal) + deltaInteres,
        // El saldo base son las obligaciones pendientes tras la corrección:
        // el cambio de importe más el excedente que quedó sin obligación.
        saldo: Number(credito.saldoPendiente) + deltaObligacion +
          excedentes.reduce((s, e) => s + e.monto, 0),
        condonado: Number(credito.interesCondonado),
      }, {
        capital: montoEfectivo, interes: interesTotalEfectivo, frecuencia, cantidad: calculado.cantidad,
        cambiaFrecuencia: frecuencia !== credito.frecuenciaPago,
        primeraFutura: nuevaPrimera ?? (cambios.fechaInicio ? calculado.cuotas[0]?.fechaVencimiento : undefined),
      }, hoy, {
        idsProtegidos,
        permitirLiquidar: correcciones.length > 0,
      });
      if (plan.conservadas.length && (cambios.fechaInicio !== undefined || primerCobro)) {
        throw new BadRequestException('El inicio y el primer cobro tienen historial. Puede programar la primera cuota futura sin cambiar esas fechas.');
      }
      const { conservadas, futuras } = plan;
      const nuevas = [...conservadas, ...futuras] as unknown as CuotaCorreccion[];
      // Las cuotas futuras aún no tienen fila: se les agregan los campos del
      // motor para que la distribución del excedente las pueda tocar; sus
      // ids reales se resuelven después de persistirlas.
      for (const c of nuevas) {
        if ((c as { pagos?: unknown }).pagos === undefined) {
          Object.assign(c, {
            id: `futura-${c.numeroCuota}`,
            fechaVencimientoProrroga: null, fechaPago: null, extensionId: null,
            detalles: 0, pagos: { capital: 0, interes: 0, mora: 0, monto: 0 },
          });
        }
      }
      if (excedentes.length && !cambios.tratamientoExcedente) {
        throw new BadRequestException('La corrección genera un excedente a favor del cliente: indique su tratamiento.');
      }
      const excedenteResult: ResultadoExcedente = excedentes.length
        ? distribuirExcedente(nuevas, excedentes, cambios.tratamientoExcedente!, hoy)
        : { cuotasTocadas: new Set<number>(), aplicaciones: [], remanentes: [], interesCondonadoAdicional: 0 };
      // El dinero del excedente ya estaba recibido: aplicarlo a cuotas
      // reduce la obligación pendiente; lo que queda sin aplicar es saldo
      // a favor del cliente (pasivo propio), no deuda suya.
      const excedenteAplicado = excedenteResult.aplicaciones.reduce((s, a) => s + a.monto, 0);
      const remanenteTotal = excedenteResult.remanentes.reduce((s, r) => s + r.monto, 0);
      const saldoFinal = Math.max(0, plan.saldo - excedenteAplicado - excedenteResult.interesCondonadoAdicional);
      const fechaPrimerCobro = conservadas.length > 0 ? credito.fechaPrimerCobro
        : futuras[0]?.fechaVencimiento;
      const estado = soloProducto ? credito.estado : saldoFinal <= 0 && nuevas.every(c => c.estado === EstadoCuota.PAGADA)
        ? EstadoPrestamo.PAGADO
        : estadoDePlanEditado(corrigeLiquidado ? EstadoPrestamo.ACTIVO : credito.estado, conservadas, hoy);
      const tabla = (filas: typeof nuevas) => filas.map(c => ({
        numeroCuota: c.numeroCuota, monto: c.monto, montoCapital: c.montoCapital, montoInteres: c.montoInteres,
        montoPagado: c.montoPagado, fechaVencimiento: c.fechaVencimiento,
        fechaVencimientoProrroga: 'fechaVencimientoProrroga' in c ? c.fechaVencimientoProrroga : null,
      }));
      const antes = {
        monto: Number(credito.monto), inicial: Number(credito.cuotaInicial),
        precio: precioAnterior, interes: Number(credito.interesTotal), saldo: Number(credito.saldoPendiente),
        notas: credito.notas, estado: credito.estado, plazo: credito.plazoMeses, frecuencia: credito.frecuenciaPago,
        tasa: Number(credito.tasaInteres), tipo: credito.tipoAmortizacion, fechaInicio: credito.fechaInicio,
        fechaPrimerCobro: credito.fechaPrimerCobro, productoId: credito.productoId,
        costoArticulo: credito.costoArticulo === null ? null : Number(credito.costoArticulo),
        cuotas: tabla(cuotas),
      };
      const despues = {
        monto: montoEfectivo, inicial, precio: precioEfectivo, interes: interesTotalEfectivo, saldo: saldoFinal, notas: cambios.notas ?? credito.notas, estado,
        plazo: cambios.plazoMeses ?? credito.plazoMeses, frecuencia, tasa: cambios.tasaInteres ?? Number(credito.tasaInteres),
        tipo: cambios.tipoAmortizacion ?? credito.tipoAmortizacion,
        fechaInicio: inicio, fechaPrimerCobro,
        productoId: cambioArticulo?.productoNuevoId ?? credito.productoId,
        costoArticulo: cambioArticulo ? cambioArticulo.costoNuevo
          : credito.costoArticulo === null ? null : Number(credito.costoArticulo),
        cuotas: tabla(nuevas),
      };
      const correccionesInfo = correcciones.length
        ? cuotasCorregidas
          .filter(c => c.monto !== c.antes.monto || c.montoCapital !== c.antes.montoCapital ||
            c.montoInteres !== c.antes.montoInteres || c.montoInteresMora !== c.antes.montoInteresMora ||
            c.montoPagado !== c.antes.montoPagado)
          .map(c => ({
            cuotaId: c.id, numeroCuota: c.numeroCuota, antes: c.antes,
            despues: {
              monto: c.monto, montoCapital: c.montoCapital, montoInteres: c.montoInteres,
              montoInteresMora: c.montoInteresMora, montoPagado: c.montoPagado,
            },
          }))
        : [];
      const excedenteInfo = {
        total: excedentes.reduce((s, e) => s + e.monto, 0),
        tratamiento: cambios.tratamientoExcedente ?? null,
        aplicaciones: excedenteResult.aplicaciones,
        remanentes: excedenteResult.remanentes,
        interesCondonadoAdicional: excedenteResult.interesCondonadoAdicional,
        saldoAFavor: remanenteTotal,
      };
      // La corrección de obligación solo genera ajuste contable cuando el
      // crédito ya está contabilizado (asiento, movimiento o desembolsado).
      // Sin correcciones no hay nada que consultar ni ajustar.
      const desembolsado = !credito.cargaHistoricaEn &&
        (credito.estado === EstadoPrestamo.ACTIVO || credito.estado === EstadoPrestamo.EN_MORA);
      let contabilizado = false;
      if (correcciones.length) {
        const asientoPrevia = await tx.journalEntry.findFirst({
          where: { referenceId: id }, select: { id: true },
        });
        const movimientoPrevio = await tx.transaccion.findFirst({
          where: { referenciaId: id }, select: { id: true },
        });
        contabilizado = Boolean(asientoPrevia || movimientoPrevio || desembolsado);
      }
      let ajusteCorreccion: {
        tipo: 'EFECTIVO' | 'ARTICULO';
        diferenciaCapital: number;
        precioAnterior: number | null;
        precioNuevo: number | null;
      } | null = null;
      if (correcciones.length && contabilizado &&
          (deltaCapital !== 0 || (articulo && precioEfectivo !== precioAnterior))) {
        if (articulo) {
          if (precioEfectivo !== precioAnterior) {
            const venta = await tx.journalEntry.findFirst({
              where: { referenceType: 'VENTA_ARTICULO', referenceId: id },
              select: { id: true },
            });
            if (!venta) {
              throw new BadRequestException('La corrección del capital de una venta de artículo contabilizada requiere un ajuste contable autorizado.');
            }
            ajusteCorreccion = {
              tipo: 'ARTICULO', diferenciaCapital: deltaCapital,
              precioAnterior, precioNuevo: precioEfectivo,
            };
          }
        } else if (deltaCapital !== 0) {
          const desembolso = await tx.journalEntry.findFirst({
            where: { referenceId: id, referenceType: 'DESEMBOLSO',
              lines: { some: { accountCode: '1.3.1', debitAmount: { gt: 0 } } } },
            select: { id: true },
          });
          if (!desembolso) {
            throw new BadRequestException('La corrección del capital de una operación contabilizada requiere un ajuste contable autorizado.');
          }
          ajusteCorreccion = {
            tipo: 'EFECTIVO', diferenciaCapital: deltaCapital,
            precioAnterior: null, precioNuevo: null,
          };
        }
      }
      const devolucion = remanenteTotal > 0 && cambios.tratamientoExcedente === 'DEVOLUCION'
        ? await cajaDeDevolucion(tx, id, excedenteResult.remanentes) : null;
      if (devolucion && !ledger?.registrarExcedenteCuota) {
        throw new BadRequestException('La devolución requiere el registro contable de la salida.');
      }
      const huella = huellaSnapshot({ id, version: credito.version, antes, despues, ajusteCartera, ajusteVenta, cambioArticulo, ajusteCorreccion, devolucion,
        correccionesCuotas: correccionesInfo, excedente: excedenteInfo,
        totalesPagados: [credito.totalPagado, credito.capitalPagado, credito.interesPagado, credito.interesMoraPagado],
        cuotas: cuotas.map(c => [c.id, c.detalles, c.estado, c.fechaPago, c.extensionId, c.montoInteresMora]),
      });
      const resultado = {
        huella, interesTotal: interesTotalEfectivo, devolucion,
        totalFinal: montoEfectivo + interesTotalEfectivo - Number(credito.interesCondonado) - excedenteResult.interesCondonadoAdicional,
        ajusteCartera, ajusteVenta, cambioArticulo, ajusteCorreccion,
        estadoPropuesto: estado,
        cuotaProyectada: futuras[0]?.monto ?? null, plazoInteresMeses: calculado.plazoInteresMeses,
        cuotas: despues.cuotas, cuotasConservadas: conservadas.length, saldoPendiente: saldoFinal,
        correccionesCuotas: correccionesInfo, excedente: excedenteInfo,
      };
      if (!confirmar) return resultado;
      if (confirmar.huella !== huella) {
        throw new ConflictException('El crédito cambió después de la simulación. Revise el nuevo plan antes de guardar.');
      }
      const requiereAutorizacion = Boolean(
        ajusteCartera || ajusteVenta || cambioArticulo || ajusteCorreccion ||
        corrigeLiquidado || correccionesInfo.length > 0 || excedenteInfo.total > 0,
      );
      if (requiereAutorizacion && (!confirmar.autorizaAjusteCartera || confirmar.tipoCambio !== 'CORRECCION')) {
        throw new BadRequestException('Autorice el ajuste de cartera como corrección de datos antes de guardar.');
      }
      await guardarCuotasFuturas(tx, id, cuotasCorregidas.slice(conservadas.length), futuras);
      // Las cuotas conservadas corregidas o tocadas por el excedente se
      // actualizan aquí: `guardarCuotasFuturas` solo escribe la zona futura.
      const numerosTocados = excedenteResult.cuotasTocadas;
      const idsCorregidas = new Set(correcciones.map(c => c.cuotaId));
      for (const c of conservadas) {
        if (!numerosTocados.has(c.numeroCuota) && !idsCorregidas.has(c.id)) continue;
        await tx.cuota.update({
          where: { id: c.id, prestamoId: id },
          data: {
            monto: c.monto, montoCapital: c.montoCapital, montoInteres: c.montoInteres,
            montoInteresMora: c.montoInteresMora, montoPagado: c.montoPagado, estado: c.estado, fechaPago: c.fechaPago,
          },
        });
      }
      await tx.prestamo.update({
        where: { id, version: credito.version, eliminadoEn: null },
        data: {
          monto: montoEfectivo,
          cuotaInicial: editaPrecio ? inicial : undefined,
          precioVentaArticulo: editaPrecio ? precio
            : correcciones.length && articulo && precioEfectivo !== precioAnterior ? precioEfectivo : undefined,
          margenArticulo: cambioArticulo && precio !== null ? precio - cambioArticulo.costoNuevo
            : editaPrecio && precio !== null && credito.costoArticulo !== null ? precio - Number(credito.costoArticulo)
            : correcciones.length && articulo && precioEfectivo !== null && credito.costoArticulo !== null
              ? precioEfectivo - Number(credito.costoArticulo) : undefined,
          saldoPendiente: saldoFinal, interesTotal: interesTotalEfectivo,
          interesCondonado: excedenteResult.interesCondonadoAdicional > 0
            ? Number(credito.interesCondonado) + excedenteResult.interesCondonadoAdicional : undefined,
          tasaInteres: cambios.tasaInteres, tipoAmortizacion: cambios.tipoAmortizacion,
          plazoMeses: cambios.plazoMeses !== undefined ? Math.max(1, Math.round(cambios.plazoMeses)) : undefined,
          cantidadCuotas: correcciones.length || soloProducto ? nuevas.length : calculado.cantidad,
          frecuenciaPago: frecuencia, fechaInicio: inicio, fechaPrimerCobro,
          fechaFin: soloProducto ? credito.fechaFin : nuevas.at(-1)?.fechaVencimiento ?? credito.fechaFin, estado, notas: cambios.notas,
          productoId: cambioArticulo?.productoNuevoId,
          precioProductoId: cambioArticulo ? null : undefined,
          costoArticulo: cambioArticulo ? cambioArticulo.costoNuevo : undefined,
          version: { increment: 1 }, estadoSincronizacion: 'PENDIENTE',
        },
      });
      const json = (data: typeof antes | typeof despues) => JSON.parse(JSON.stringify(data)) as Prisma.InputJsonValue;
      const asientoAjuste = ajusteCartera && ledger
        ? await ledger.registrarAjusteCartera({
            prestamoId: id,
            montoDiferencia: ajusteCartera.diferenciaCapital,
            createdBy: actor.id,
          }, tx)
        : null;
      const dInicialVenta = ajusteVenta ? ajusteVenta.inicialNueva - ajusteVenta.inicialAnterior : 0;
      if (ajusteVenta && dInicialVenta !== 0) {
        if (!ajusteVenta.cajaId || !generarNumero) {
          throw new BadRequestException('No se pudo resolver la caja del ajuste de la cuota inicial.');
        }
        await tx.transaccion.create({ data: {
          numeroTransaccion: generarNumero('AJS'),
          cajaId: ajusteVenta.cajaId,
          tipo: dInicialVenta > 0 ? TipoTransaccion.INGRESO : TipoTransaccion.EGRESO,
          monto: Math.abs(dInicialVenta),
          descripcion: `Ajuste de cuota inicial por corrección — crédito artículo #${credito.numeroPrestamo}`,
          creadoPorId: actor.id,
          tipoReferencia: 'AJUSTE_CUOTA_INICIAL',
          referenciaId: id,
        } });
      }
      const asientoVentaAjuste = ajusteVenta && ledger?.registrarAjusteVentaArticulo
        ? await ledger.registrarAjusteVentaArticulo({
            prestamoId: id,
            precioAnterior: ajusteVenta.precioAnterior,
            precioNuevo: ajusteVenta.precioNuevo,
            inicialAnterior: ajusteVenta.inicialAnterior,
            inicialNueva: ajusteVenta.inicialNueva,
            cajaId: ajusteVenta.cajaId ?? undefined,
            cuentaCaja: ajusteVenta.cuentaCaja ?? undefined,
            createdBy: actor.id,
          }, tx)
        : null;
      if (dInicialVenta !== 0 && !asientoVentaAjuste?.id) {
        throw new ConflictException('No se pudo contabilizar la corrección de la inicial.');
      }
      let asientoCostoAjuste = null;
      if (cambioArticulo) {
        if (!credito.cargaHistoricaEn) {
          const movido = await tx.producto.updateMany({
            where: { id: cambioArticulo.productoNuevoId, stock: { gte: cambioArticulo.unidades } },
            data: { stock: { decrement: cambioArticulo.unidades } },
          });
          if (movido.count !== 1) {
            throw new BadRequestException('Stock insuficiente: el artículo de reemplazo no tiene unidades disponibles.');
          }
          if (cambioArticulo.productoAnteriorId &&
              cambioArticulo.productoAnteriorId !== cambioArticulo.productoNuevoId) {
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
        asientoCostoAjuste = ventaContabilizada && ledger?.registrarAjusteCostoArticulo
          ? await ledger.registrarAjusteCostoArticulo({
              prestamoId: id,
              costoAnterior: cambioArticulo.costoAnterior,
              costoNuevo: cambioArticulo.costoNuevo,
              createdBy: actor.id,
            }, tx)
          : null;
      }
      // Ajuste contable de la corrección de obligación: capital por el
      // mecanismo de cartera (EFECTIVO) o de venta (ARTICULO), según la
      // naturaleza del crédito. El interés no se reconoce hasta cobrarse.
      let asientoCorreccion = null;
      if (ajusteCorreccion && ledger) {
        if (ajusteCorreccion.tipo === 'EFECTIVO' && ajusteCorreccion.diferenciaCapital !== 0) {
          asientoCorreccion = await ledger.registrarAjusteCartera({
            prestamoId: id,
            montoDiferencia: ajusteCorreccion.diferenciaCapital,
            createdBy: actor.id,
          }, tx);
        } else if (ajusteCorreccion.tipo === 'ARTICULO' &&
            ajusteCorreccion.precioNuevo !== null && ajusteCorreccion.precioAnterior !== null) {
          asientoCorreccion = await ledger.registrarAjusteVentaArticulo({
            prestamoId: id,
            precioAnterior: ajusteCorreccion.precioAnterior,
            precioNuevo: ajusteCorreccion.precioNuevo,
            inicialAnterior: Number(credito.cuotaInicial),
            inicialNueva: Number(credito.cuotaInicial),
            createdBy: actor.id,
          }, tx);
        }
      }
      // Excedente: redistribución sin asiento (mismo dinero re-designado),
      // saldo a favor como pasivo 2.4, devolución como salida de caja.
      let transaccionDevolucion = null;
      let asientoExcedente = null;
      const esDevolucion = cambios.tratamientoExcedente === 'DEVOLUCION';
      if (remanenteTotal > 0) {
        const capEx = excedenteResult.remanentes.reduce((s, r) => s + r.montoCapital, 0);
        const intEx = excedenteResult.remanentes.reduce((s, r) => s + r.montoInteres, 0);
        const morEx = excedenteResult.remanentes.reduce((s, r) => s + r.montoInteresMora, 0);
        if (devolucion) {
          const { cajaId, cuentaCaja } = devolucion;
          if (!generarNumero) {
            throw new BadRequestException('No se pudo numerar la devolución del excedente.');
          }
          transaccionDevolucion = await tx.transaccion.create({ data: {
            numeroTransaccion: generarNumero('DEV'),
            cajaId,
            tipo: TipoTransaccion.EGRESO,
            monto: remanenteTotal,
            descripcion: `Devolución de excedente por corrección de obligación — crédito #${credito.numeroPrestamo}`,
            creadoPorId: actor.id,
            tipoReferencia: 'DEVOLUCION_EXCEDENTE',
            referenciaId: id,
          } });
          asientoExcedente = await ledger?.registrarExcedenteCuota({
            prestamoId: id, capital: capEx, interes: intEx, mora: morEx,
            contrapartida: { cuentaCaja, cajaId },
            createdBy: actor.id,
          }, tx);
          if (!asientoExcedente?.id) {
            throw new ConflictException('No se pudo contabilizar la devolución. No se registró la salida.');
          }
        } else if (contabilizado && ledger?.registrarExcedenteCuota) {
          asientoExcedente = await ledger.registrarExcedenteCuota({
            prestamoId: id, capital: capEx, interes: intEx, mora: morEx,
            contrapartida: 'SALDO_FAVOR',
            createdBy: actor.id,
          }, tx);
        }
      }
      // Trazabilidad de cada aplicación y de cada remanente en ajustes_cuota.
      const ajustesCuotaIds: string[] = [];
      if (excedenteResult.aplicaciones.length || excedenteResult.remanentes.length) {
        const cuotasPorNumero = new Map(
          (await tx.cuota.findMany({ where: { prestamoId: id }, select: { id: true, numeroCuota: true } }))
            .map(c => [c.numeroCuota, c.id]),
        );
        for (const app of excedenteResult.aplicaciones) {
          const destinoId = cuotasPorNumero.get(app.numeroCuota);
          if (!destinoId) throw new ConflictException('La cuota destino del excedente no existe.');
          const fila = await tx.ajusteCuota.create({ data: {
            prestamoId: id, cuotaOrigenId: app.origenCuotaId, cuotaDestinoId: destinoId,
            monto: app.monto, montoCapital: app.montoCapital,
            montoInteres: app.montoInteres, montoInteresMora: app.montoInteresMora,
            tratamiento: app.tratamiento, creadoPorId: actor.id,
          } });
          ajustesCuotaIds.push(fila.id);
        }
        for (const rem of excedenteResult.remanentes) {
          const fila = await tx.ajusteCuota.create({ data: {
            prestamoId: id, cuotaOrigenId: rem.origenCuotaId,
            monto: rem.monto, montoCapital: rem.montoCapital,
            montoInteres: rem.montoInteres, montoInteresMora: rem.montoInteresMora,
            tratamiento: esDevolucion ? 'DEVOLUCION' : 'SALDO_FAVOR',
            journalEntryId: asientoExcedente?.id ?? null,
            transaccionId: transaccionDevolucion?.id ?? null,
            creadoPorId: actor.id,
          } });
          ajustesCuotaIds.push(fila.id);
        }
      }
      await tx.registroAuditoria.create({ data: {
        usuarioId: actor.id, rolUsuario: actor.rol, accion: 'EDITAR_PLAN_ADMINISTRATIVO',
        entidad: 'Prestamo', entidadId: id, valoresAnteriores: json(antes), valoresNuevos: json(despues),
        cambios: { motivo: confirmar.motivo, tipoCambio: confirmar.tipoCambio, cuotasConservadas: conservadas.length,
          ajusteCartera, ajusteVenta, cambioArticulo, ajusteCorreccion,
          correccionesCuotas: correccionesInfo, excedente: excedenteInfo,
          ajustesCuotaIds, devolucion, transaccionDevolucionId: transaccionDevolucion?.id ?? null,
          asientoAjusteId: asientoAjuste?.id ?? null,
          asientoVentaAjusteId: asientoVentaAjuste?.id ?? null,
          asientoCostoAjusteId: asientoCostoAjuste?.id ?? null,
          asientoCorreccionId: asientoCorreccion?.id ?? null,
          asientoExcedenteId: asientoExcedente?.id ?? null },
      } });
      return resultado;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 });
  } catch (error) {
    if (['P2025', 'P2034'].includes(codigoDeError(error) ?? '')) {
      throw new ConflictException('El crédito cambió durante la edición. Vuelva a simular.');
    }
    throw error;
  }
}
