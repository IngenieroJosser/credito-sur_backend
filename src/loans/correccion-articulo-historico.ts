import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  EstadoCuota,
  EstadoPrestamo,
  EstadoSincronizacion,
  Prisma,
  RolUsuario,
} from '@prisma/client';
import type { UsuarioAutenticado } from '../common/types';
import { codigoDeError } from '../common/error.util';
import { prepararCorreccionFinanciera } from '../importaciones/preparacion/ajuste-financiero-historico';
import { huellaSnapshot } from '../importaciones/preparacion/calendario-historico';
import type {
  PrismaService,
  TransaccionPrisma,
} from '../prisma/prisma.service';
import { getBogotaDayKey } from '../utils/date-utils';
import type {
  ConfirmarCorreccionArticuloHistoricoDto,
  SimularCorreccionArticuloHistoricoDto,
} from './dto/corregir-articulo-historico.dto';
import {
  guardarCuotasFuturas,
  leerFechaDeEdicion,
  proyectarCuotasRestantes,
} from './edicion-plan-con-historial';

type CreditoArticulo = NonNullable<
  Awaited<ReturnType<typeof cargarCreditoArticulo>>
>;

async function cargarCreditoArticulo(
  tx: TransaccionPrisma,
  id: string,
  condiciones: SimularCorreccionArticuloHistoricoDto,
) {
  const credito = await tx.prestamo.findFirst({
    where: { id, eliminadoEn: null },
    include: {
      cuotas: { orderBy: { numeroCuota: 'asc' } },
      pagos: {
        where: { reversion: null },
        orderBy: { id: 'asc' },
        include: { detalles: { orderBy: { id: 'asc' } } },
      },
    },
  });
  if (!credito) throw new NotFoundException('Crédito no encontrado.');
  if (
    condiciones.version !== undefined &&
    condiciones.version !== credito.version
  ) {
    throw new ConflictException(
      'El crédito cambió. Vuelva a abrir el expediente antes de corregirlo.',
    );
  }
  if (credito.tipoPrestamo !== 'ARTICULO' || !credito.cargaHistoricaEn) {
    throw new BadRequestException(
      'Esta corrección es para artículos de carga histórica.',
    );
  }
  return credito;
}

async function cargarMarcasCredito(
  tx: TransaccionPrisma,
  credito: CreditoArticulo,
) {
  const id = credito.id;
  const [movimiento, asiento] = await Promise.all([
    tx.transaccion.findFirst({
      where: { referenciaId: id },
      select: { id: true },
    }),
    tx.journalEntry.findFirst({
      where: { referenceId: id },
      select: { id: true },
    }),
  ]);
  return { movimiento, asiento };
}

const num = (n: Prisma.Decimal | null) => (n === null ? null : Number(n));

/*
 * Pago posterior a la carga histórica que solo movió capital: es el único
 * tipo cuyo dinero puede reubicarse cuando el plan se acorta. Cualquier
 * otro (interés, mora, o anterior a la carga) no es reinterpretado por la
 * corrección y sus cuotas no se pueden eliminar.
 */
function pagoConciliadoCapital(
  pago: {
    fechaPago: Date;
    detalles: readonly {
      monto: unknown;
      montoCapital: unknown;
      montoInteres: unknown;
      montoInteresMora: unknown;
    }[];
  },
  fechaCarga: Date,
) {
  return (
    pago.fechaPago >= fechaCarga &&
    pago.detalles.every(
      (d) =>
        Number(d.monto) === Number(d.montoCapital) &&
        Number(d.montoInteres) === 0 &&
        Number(d.montoInteresMora) === 0,
    )
  );
}

function contextoFinanciero(
  credito: CreditoArticulo,
  marcas: { movimiento: unknown; asiento: unknown },
) {
  const { cuotas, pagos } = credito;
  return {
    ficha: {
      monto: Number(credito.monto),
      precio: num(credito.precioVentaArticulo),
      inicial: Number(credito.cuotaInicial),
      saldo: Number(credito.saldoPendiente),
      pagado: Number(credito.totalPagado),
      capitalPagado: Number(credito.capitalPagado),
      margen: num(credito.margenArticulo),
    },
    costo: num(credito.costoArticulo),
    tieneContabilidadDirecta: Boolean(
      marcas.movimiento || marcas.asiento || credito.precioProductoId,
    ),
    tieneInteresOMora: [
      credito.interesTotal,
      credito.interesCondonado,
      credito.interesPagado,
      credito.interesMoraPagado,
      ...cuotas.flatMap((c) => [c.montoInteres, c.montoInteresMora]),
    ].some((n) => Number(n) !== 0),
    cuotas: cuotas.map((c) => ({
      id: c.id,
      numero: c.numeroCuota,
      vence: c.fechaVencimiento.toISOString(),
      prorroga: c.fechaVencimientoProrroga?.toISOString() ?? null,
      monto: Number(c.monto),
      capital: Number(c.montoCapital),
      pagado: Number(c.montoPagado),
      estado: c.estado,
      fechaPago: c.fechaPago?.toISOString() ?? null,
    })),
    pagos: pagos.map((p) => ({
      monto: Number(p.montoTotal),
      valido: pagoConciliadoCapital(p, credito.cargaHistoricaEn!), // validado no nulo en cargarCreditoArticulo
      detalles: p.detalles.map((d) => ({
        cuotaId: d.cuotaId,
        capital: Number(d.montoCapital),
      })),
    })),
  };
}

function resolverCalendario(
  credito: CreditoArticulo,
  plan: ReturnType<typeof prepararCorreccionFinanciera>,
  condiciones: SimularCorreccionArticuloHistoricoDto,
  hoy: string,
) {
  const calendarioEntrada = condiciones.calendario;
  const inicio =
    leerFechaDeEdicion(calendarioEntrada?.fechaInicio) ?? credito.fechaInicio;
  const primerCobro = leerFechaDeEdicion(calendarioEntrada?.fechaPrimerCobro);
  const primeraFutura = leerFechaDeEdicion(
    calendarioEntrada?.fechaSiguienteCuota,
  );
  const primera = primerCobro ?? primeraFutura;
  const frecuencia =
    calendarioEntrada?.frecuenciaPago ?? credito.frecuenciaPago;
  const cantidad =
    calendarioEntrada?.cantidadCuotas ?? credito.cantidadCuotas;
  if (
    calendarioEntrada &&
    (!Number.isInteger(cantidad) ||
      cantidad < 1 ||
      cantidad > 1000 ||
      (primerCobro && primeraFutura) ||
      (primera && getBogotaDayKey(primera) < getBogotaDayKey(inicio)))
  ) {
    throw new BadRequestException(
      'Revise la cantidad de cuotas y sus vencimientos.',
    );
  }
  const conPago = new Set(
    credito.pagos.flatMap((p) => p.detalles.map((d) => d.cuotaId)),
  );
  /*
   * Un plan más corto elimina las cuotas que sobren: el abonado supuesto
   * de la importación no protege —se redistribuye sobre las cuotas que
   * quedan— y el pago real de una cuota eliminada tampoco bloquea: su
   * dinero se reubica en cascada sobre el plan nuevo (ver abajo). Solo
   * bloquea el detalle de un pago que la corrección no puede reinterpretar
   * porque no es capital puro posterior a la carga histórica.
   */
  const conPagoBloqueante = new Set(
    credito.pagos
      .filter((p) => !pagoConciliadoCapital(p, credito.cargaHistoricaEn!))
      .flatMap((p) => p.detalles.map((d) => d.cuotaId)),
  );
  const conservadasPosibles = calendarioEntrada
    ? Math.min(cantidad, credito.cuotas.length)
    : credito.cuotas.length;
  const eliminadas = credito.cuotas.slice(conservadasPosibles);
  if (calendarioEntrada && eliminadas.some((c) => conPagoBloqueante.has(c.id))) {
    throw new BadRequestException(
      'No se pueden eliminar cuotas que ya tienen pagos reales registrados.',
    );
  }
  const calendario = calendarioEntrada
    ? proyectarCuotasRestantes(
        credito.cuotas.slice(0, conservadasPosibles).map((c, i) => ({
          ...c,
          monto: plan.cambios[i].despues.monto,
          montoCapital: plan.cambios[i].despues.capital,
          montoInteres: 0,
          montoInteresMora: 0,
          montoPagado: plan.cambios[i].despues.pagado,
          estado: plan.cambios[i].despues.estado as EstadoCuota,
          detalles: Number(conPago.has(c.id)),
        })),
        {
          capital: plan.despues.monto,
          interes: 0,
          condonado: 0,
          saldo: plan.despues.saldo,
        },
        {
          capital: plan.despues.monto,
          interes: 0,
          cantidad,
          frecuencia,
          cambiaFrecuencia: frecuencia !== credito.frecuenciaPago,
          primeraFutura: primera,
        },
        hoy,
        /*
         * Esta corrección siempre ajusta importes: si el nuevo precio e
         * inicial dejan la obligación cubierta por el abonado, el plan
         * liquida el crédito (estado PAGADO) igual que cuando no viene
         * calendario. Sin esta opción la proyección rechazaba el mismo
         * plan solo por incluir fechas.
         */
        { permitirLiquidar: true, historiaAsumida: true },
      )
    : null;
  /*
   * La corrección de artículo histórico ya opera sobre un calendario
   * importado: inicio y primer cobro también son corregibles aunque haya
   * cuotas conservadas.
   */
  if (!calendario) return null;
  /*
   * El pago real que estaba sobre una cuota eliminada no puede quedar
   * colgado de una fila que se borra ni desaparecer del plan: su dinero
   * se reubica en cascada sobre las cuotas que quedan —primero las
   * conservadas, luego las futuras— detrás del abonado ya repartido.
   * `reubicacionPagosReales` deja el detalle cuota por cuota para que la
   * confirmación reapunte los DetallePago a las filas que sobreviven.
   * Si el dinero real no cabe en la deuda del plan nuevo es un excedente
   * y se rechaza igual que un pago que supere su cuota.
   */
  const reubicacionPagosReales: { numeroCuota: number; monto: number }[] = [];
  let realPorReubicar = plan.cambios
    .slice(conservadasPosibles)
    .reduce((s, c) => s + c.pagoReal, 0);
  if (realPorReubicar > 0) {
    const objetivos = [
      ...calendario.conservadas.map((cuota, i) => ({
        cuota,
        cambio: plan.cambios[i] as
          | (typeof plan.cambios)[number]
          | undefined,
      })),
      ...calendario.futuras.map((cuota) => ({ cuota, cambio: undefined })),
    ];
    for (const { cuota, cambio } of objetivos) {
      if (realPorReubicar <= 0) break;
      const capacidad = Math.max(
        0,
        Math.round(cuota.monto - cuota.montoPagado),
      );
      const aplica = Math.min(capacidad, realPorReubicar);
      if (aplica <= 0) continue;
      cuota.montoPagado += aplica;
      realPorReubicar -= aplica;
      reubicacionPagosReales.push({
        numeroCuota: cuota.numeroCuota,
        monto: aplica,
      });
      if (cambio) {
        cambio.despues.pagado += aplica;
        const pagado = cambio.despues.pagado;
        const monto = Number(cambio.despues.monto);
        cambio.despues.estado =
          pagado >= monto
            ? 'PAGADA'
            : cambio.antes.estado === 'PRORROGADA'
              ? 'PRORROGADA'
              : pagado > 0
                ? 'PARCIAL'
                : cambio.antes.estado === 'VENCIDA'
                  ? 'VENCIDA'
                  : 'PENDIENTE';
        cuota.estado =
          ESTADOS_CUOTA_CORRECCION[cambio.despues.estado] ??
          EstadoCuota.VENCIDA;
      } else {
        cuota.estado =
          cuota.montoPagado >= cuota.monto
            ? EstadoCuota.PAGADA
            : cuota.montoPagado > 0
              ? EstadoCuota.PARCIAL
              : EstadoCuota.PENDIENTE;
      }
    }
    if (realPorReubicar > 0) {
      throw new BadRequestException(
        'Los pagos reales de las cuotas eliminadas exceden la deuda del nuevo plan: ajuste el número de cuotas o los abonos.',
      );
    }
  }
  return {
    conservadas: calendario.conservadas.length,
    futuras: calendario.futuras,
    cantidad,
    frecuencia,
    inicio,
    plazo: calendarioEntrada?.plazoMeses ?? credito.plazoMeses,
    primerCobro: calendario.conservadas.length
      ? credito.fechaPrimerCobro
      : calendario.futuras[0]?.fechaVencimiento,
    reubicacionPagosReales,
  };
}

function estadoNuevoDelPlan(
  estadoAnterior: EstadoPrestamo,
  plan: ReturnType<typeof prepararCorreccionFinanciera>,
  hoy: string,
) {
  if (estadoAnterior === EstadoPrestamo.BORRADOR) return estadoAnterior;
  if (plan.despues.saldo <= 0) return EstadoPrestamo.PAGADO;
  return plan.cambios.some(
    (c) =>
      c.despues.pagado < c.despues.monto &&
      getBogotaDayKey(new Date(c.despues.prorroga ?? c.despues.vence)) < hoy,
  )
    ? EstadoPrestamo.EN_MORA
    : EstadoPrestamo.ACTIVO;
}

async function preparar(
  tx: TransaccionPrisma,
  id: string,
  condiciones: SimularCorreccionArticuloHistoricoDto,
) {
  const credito = await cargarCreditoArticulo(tx, id, condiciones);
  const marcas = await cargarMarcasCredito(tx, credito);
  const { pagos } = credito;
  const hoy = getBogotaDayKey();
  const estadoAnterior = credito.estado;
  try {
    const plan = prepararCorreccionFinanciera(
      {
        tipo: credito.tipoPrestamo,
        estado: estadoAnterior,
        fechaCarga: credito.cargaHistoricaEn!.toISOString(),
      },
      contextoFinanciero(credito, marcas),
      {
        precio: condiciones.precio,
        inicial: condiciones.inicial,
        abonosPosterioresALaInicial: condiciones.abonosPosterioresALaInicial,
        cuotas: condiciones.calendario?.cantidadCuotas,
      },
      hoy,
    );
    const propuestaCalendario = resolverCalendario(
      credito,
      plan,
      condiciones,
      hoy,
    );
    const estadoNuevo = estadoNuevoDelPlan(estadoAnterior, plan, hoy);
    const huella = huellaSnapshot({
      id,
      version: credito.version,
      estadoAnterior,
      estadoNuevo,
      plan,
      propuestaCalendario,
      notas: [credito.notas, condiciones.notas ?? credito.notas],
      pagos: pagos.map((p) => ({
        id: p.id,
        fecha: p.fechaPago,
        detalles: p.detalles.map((d) => d.id),
      })),
    });
    return {
      plan,
      huella,
      estadoAnterior,
      estadoNuevo,
      version: credito.version,
      notasAnteriores: credito.notas,
      propuestaCalendario,
      condicionesAnteriores: {
        fechaInicio: credito.fechaInicio.toISOString(),
        fechaPrimerCobro: credito.fechaPrimerCobro?.toISOString() ?? null,
        cantidad: credito.cantidadCuotas,
        plazo: credito.plazoMeses,
        frecuencia: credito.frecuenciaPago,
      },
    };
  } catch (error) {
    throw new BadRequestException(
      error instanceof Error
        ? error.message
        : 'No se pudo conciliar el crédito.',
    );
  }
}

const ESTADOS_CUOTA_CORRECCION: Record<string, EstadoCuota> = {
  PENDIENTE: EstadoCuota.PENDIENTE,
  PAGADA: EstadoCuota.PAGADA,
  PARCIAL: EstadoCuota.PARCIAL,
  PRORROGADA: EstadoCuota.PRORROGADA,
  VENCIDA: EstadoCuota.VENCIDA,
};

type PlanCorreccion = ReturnType<typeof prepararCorreccionFinanciera>;

async function aplicarCambiosCuotas(
  tx: TransaccionPrisma,
  prestamoId: string,
  cambios: PlanCorreccion['cambios'],
) {
  for (const { antes, despues } of cambios) {
    if (
      antes.monto === despues.monto &&
      antes.pagado === despues.pagado &&
      antes.estado === despues.estado &&
      antes.fechaPago === despues.fechaPago
    )
      continue;
    await tx.cuota.update({ // NOSONAR: secuencial a proposito dentro de la transaccion/bucle
      where: { id: antes.id, prestamoId },
      data: {
        monto: despues.monto,
        montoCapital: despues.capital,
        montoPagado: despues.pagado,
        // La fecha del último abono informado sigue a la frontera del pool:
        // si la corrección la movió de cuota, aquí queda donde corresponde.
        fechaPago: despues.fechaPago ? new Date(despues.fechaPago) : null,
        estado:
          ESTADOS_CUOTA_CORRECCION[despues.estado] ?? EstadoCuota.VENCIDA,
      },
    });
  }
}

async function registrarAuditoriaCorreccion(
  tx: TransaccionPrisma,
  actor: UsuarioAutenticado,
  prestamoId: string,
  revision: Awaited<ReturnType<typeof preparar>>,
  condiciones: SimularCorreccionArticuloHistoricoDto,
  confirmar: ConfirmarCorreccionArticuloHistoricoDto,
) {
  const { plan, estadoAnterior, estadoNuevo, propuestaCalendario } = revision;
  await tx.registroAuditoria.create({
    data: {
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      accion: 'CORREGIR_ARTICULO_HISTORICO',
      entidad: 'Prestamo',
      entidadId: prestamoId,
      valoresAnteriores: {
        ...plan.antes,
        notas: revision.notasAnteriores,
        estado: estadoAnterior,
        condiciones: revision.condicionesAnteriores,
        cuotas: plan.cambios.map((c) => ({ ...c.antes })),
      },
      valoresNuevos: {
        ...plan.despues,
        notas: condiciones.notas ?? revision.notasAnteriores,
        estado: estadoNuevo,
        cuotas: plan.cambios
          .slice(0, propuestaCalendario?.conservadas ?? plan.cambios.length)
          .map((c) => ({ ...c.despues })),
        ...(propuestaCalendario
          ? {
              calendario: {
                ...propuestaCalendario,
                inicio: propuestaCalendario.inicio.toISOString(),
                primerCobro: propuestaCalendario.primerCobro?.toISOString() ?? null,
                futuras: propuestaCalendario.futuras.map(cuota => ({
                  ...cuota, fechaVencimiento: cuota.fechaVencimiento.toISOString(),
                })),
              },
            }
          : {}),
      },
      cambios: {
        motivo: confirmar.motivo,
        tipoCambio: 'CORRECCION',
        huella: revision.huella,
        pagosReales: plan.pagosPosterioresConservados,
      },
    },
  });
}

/*
 * Los DetallePago de los pagos reales no pueden quedar apuntando a cuotas
 * que la corrección eliminó: se borran y se recrean sobre las cuotas que
 * recibieron ese dinero (`reubicacionPagosReales`), en el mismo orden en
 * que el dinero se repartió. El total del pago no cambia; solo cambia la
 * cuota que lo recibe — igual que la corrección de Carmen Bejarano.
 */
async function reubicarDetallesDePagosReales(
  tx: TransaccionPrisma,
  prestamoId: string,
  pagos: CreditoArticulo['pagos'],
  plan: PlanCorreccion,
  propuesta: NonNullable<ReturnType<typeof resolverCalendario>>,
) {
  if (propuesta.reubicacionPagosReales.length === 0) return;
  const eliminadas = new Set(
    plan.cambios
      .slice(propuesta.conservadas + propuesta.futuras.length)
      .map((c) => c.antes.id),
  );
  const cuotas = await tx.cuota.findMany({
    where: { prestamoId },
    orderBy: { numeroCuota: 'asc' },
    select: { id: true, numeroCuota: true },
  });
  const porNumero = new Map(cuotas.map((c) => [c.numeroCuota, c.id]));
  const destinos = propuesta.reubicacionPagosReales.map((r) => {
    const cuotaId = porNumero.get(r.numeroCuota);
    if (!cuotaId) {
      throw new ConflictException(
        'La cuota que recibe el pago reubicado no existe en el plan nuevo.',
      );
    }
    return { cuotaId, restante: r.monto };
  });
  for (const pago of pagos) {
    const huerfanos = pago.detalles.filter((d) => eliminadas.has(d.cuotaId));
    if (huerfanos.length === 0) continue;
    let porReubicar = huerfanos.reduce((s, d) => s + Number(d.monto), 0);
    await tx.detallePago.deleteMany({
      where: {
        pagoId: pago.id,
        cuotaId: { in: huerfanos.map((d) => d.cuotaId) },
      },
    });
    for (const destino of destinos) {
      if (porReubicar <= 0) break;
      if (destino.restante <= 0) continue;
      const aplica = Math.min(destino.restante, porReubicar);
      await tx.detallePago.create({
        data: {
          pagoId: pago.id,
          cuotaId: destino.cuotaId,
          monto: aplica,
          montoCapital: aplica,
          montoInteres: 0,
          montoInteresMora: 0,
        },
      });
      destino.restante -= aplica;
      porReubicar -= aplica;
    }
    if (porReubicar > 0) {
      throw new ConflictException(
        'No se pudo reubicar todo el pago real en el plan nuevo.',
      );
    }
  }
}

export async function corregirArticuloHistorico(
  prisma: PrismaService,
  id: string,
  actor: UsuarioAutenticado,
  condiciones: SimularCorreccionArticuloHistoricoDto,
  confirmar?: ConfirmarCorreccionArticuloHistoricoDto,
) {
  if (
    actor.rol !== RolUsuario.ADMIN &&
    actor.rol !== RolUsuario.SUPER_ADMINISTRADOR
  ) {
    throw new ForbiddenException(
      'Solo Admin y Super Administrador pueden confirmar correcciones de cartera.',
    );
  }
  try {
    return await prisma.$transaction(
      async (tx) => {
        if (confirmar)
          await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${id} FOR UPDATE`;
        const revision = await preparar(tx, id, condiciones);
        if (!confirmar) return revision;
        if (revision.huella !== confirmar.huella) {
          throw new ConflictException(
            'El crédito o la propuesta cambió. Vuelva a simular antes de confirmar.',
          );
        }
        const { plan, estadoNuevo, version, propuestaCalendario } = revision;
        await aplicarCambiosCuotas(tx, id, plan.cambios);
        if (propuestaCalendario) {
          /*
           * Los detalles se reapuntan ANTES de guardar el calendario: las
           * filas destino ya existen (las conservadas y las que se
           * reutilizan como futuras conservan su id y numeroCuota), y las
           * cuotas eliminadas no se pueden borrar con detalles colgados.
           */
          await reubicarDetallesDePagosReales(
            tx,
            id,
            await tx.pago.findMany({
              where: { prestamoId: id, reversion: null },
              orderBy: { id: 'asc' },
              include: { detalles: { orderBy: { id: 'asc' } } },
            }),
            plan,
            propuestaCalendario,
          );
          await guardarCuotasFuturas(
            tx,
            id,
            plan.cambios
              .slice(propuestaCalendario.conservadas)
              .map((c) => c.antes),
            propuestaCalendario.futuras,
          );
        }
        const nuevo = plan.despues;
        await tx.prestamo.update({
          where: { id, version },
          data: {
            monto: nuevo.monto,
            precioVentaArticulo: nuevo.precio,
            cuotaInicial: nuevo.inicial,
            saldoPendiente: nuevo.saldo,
            totalPagado: nuevo.pagado,
            capitalPagado: nuevo.capitalPagado,
            margenArticulo: nuevo.margen,
            estado: estadoNuevo,
            version: { increment: 1 },
            notas: condiciones.notas,
            ...(propuestaCalendario && {
              frecuenciaPago: propuestaCalendario.frecuencia,
              cantidadCuotas: propuestaCalendario.cantidad,
              plazoMeses: Math.max(1, Math.round(propuestaCalendario.plazo)),
              fechaInicio: propuestaCalendario.inicio,
              fechaPrimerCobro: propuestaCalendario.primerCobro,
              fechaFin: propuestaCalendario.futuras.at(-1)?.fechaVencimiento,
            }),
            estadoSincronizacion: EstadoSincronizacion.PENDIENTE,
          },
        });
        await registrarAuditoriaCorreccion(
          tx,
          actor,
          id,
          revision,
          condiciones,
          confirmar,
        );
        return revision;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  } catch (error) {
    if (['P2025', 'P2034'].includes(codigoDeError(error) ?? '')) {
      throw new ConflictException(
        'Alguien modificó el crédito mientras se guardaba. Vuelva a simular.',
      );
    }
    throw error;
  }
}
