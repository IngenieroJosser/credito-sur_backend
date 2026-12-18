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
      extensiones: { select: { id: true }, take: 1 },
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
  const [movimiento, asiento, reprogramacion] = await Promise.all([
    tx.transaccion.findFirst({
      where: { referenciaId: id },
      select: { id: true },
    }),
    tx.journalEntry.findFirst({
      where: { referenceId: id },
      select: { id: true },
    }),
    tx.aprobacion.findFirst({
      where: {
        referenciaId: { in: [id, ...credito.cuotas.map((c) => c.id)] },
        OR: [
          {
            tipoAprobacion: { in: ['PRORROGA_PAGO', 'REPROGRAMACION_CUOTA'] },
            estado: { in: ['PENDIENTE', 'APROBADO'] },
          },
          { tipoAprobacion: 'PAGO_TRANSFERENCIA', estado: 'PENDIENTE' },
        ],
      },
      select: { id: true },
    }),
  ]);
  return { movimiento, asiento, reprogramacion };
}

const num = (n: Prisma.Decimal | null) => (n === null ? null : Number(n));

function contextoFinanciero(
  credito: CreditoArticulo,
  marcas: { movimiento: unknown; asiento: unknown; reprogramacion: unknown },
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
      monto: Number(c.monto),
      capital: Number(c.montoCapital),
      pagado: Number(c.montoPagado),
      estado: c.estado,
      fechaPago: c.fechaPago?.toISOString() ?? null,
    })),
    pagos: pagos.map((p) => ({
      monto: Number(p.montoTotal),
      valido:
        p.fechaPago >= credito.cargaHistoricaEn! && // validado no nulo en cargarCreditoArticulo
        p.detalles.every(
          (d) =>
            Number(d.monto) === Number(d.montoCapital) &&
            Number(d.montoInteres) === 0 &&
            Number(d.montoInteresMora) === 0,
        ),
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
   * Un plan más corto elimina las cuotas que sobren: solo se puede quitar
   * una cuota que no tenga pagos reales, prórroga, mora ni vencimiento ya
   * cumplido. El abonado supuesto de la importación no protege: se
   * redistribuye sobre las cuotas que quedan.
   */
  const conservadasPosibles = calendarioEntrada
    ? Math.min(cantidad, credito.cuotas.length)
    : credito.cuotas.length;
  const eliminadas = credito.cuotas.slice(conservadasPosibles);
  if (
    calendarioEntrada &&
    eliminadas.some(
      (c) =>
        conPago.has(c.id) ||
        c.extensionId !== null ||
        c.fechaVencimientoProrroga !== null ||
        Number(c.montoInteresMora) !== 0 ||
        (c.estado !== EstadoCuota.PENDIENTE &&
          c.estado !== EstadoCuota.PAGADA &&
          c.estado !== EstadoCuota.PARCIAL) ||
        getBogotaDayKey(c.fechaVencimientoProrroga ?? c.fechaVencimiento) <=
          hoy,
    )
  ) {
    throw new BadRequestException(
      'El plan no puede eliminar cuotas con pagos reales, prórrogas, mora o ya vencidas.',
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
      )
    : null;
  if (
    calendario?.conservadas.length &&
    (calendarioEntrada?.fechaInicio || primerCobro)
  ) {
    throw new BadRequestException(
      'El inicio y el primer cobro tienen historial. Indique el próximo vencimiento del tramo futuro.',
    );
  }
  if (!calendario) return null;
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
  };
}

function estadoNuevoDelPlan(
  estadoAnterior: EstadoPrestamo,
  plan: ReturnType<typeof prepararCorreccionFinanciera>,
  hoy: string,
) {
  if (estadoAnterior === EstadoPrestamo.BORRADOR) return estadoAnterior;
  return plan.cambios.some(
    (c) =>
      c.despues.pagado < c.despues.monto &&
      getBogotaDayKey(new Date(c.despues.vence)) < hoy,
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
  const { cuotas, pagos } = credito;
  const hoy = getBogotaDayKey();
  const estadoAnterior = credito.estado;
  try {
    const plan = prepararCorreccionFinanciera(
      {
        tipo: credito.tipoPrestamo,
        estado: estadoAnterior,
        fechaCarga: credito.cargaHistoricaEn!.toISOString(),
        ajustesConocidos: Boolean(
          marcas.reprogramacion ||
          credito.extensiones.length ||
          cuotas.some((c) => c.extensionId || c.fechaVencimientoProrroga),
        ),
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
