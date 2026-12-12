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

async function preparar(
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
  const movimiento = await tx.transaccion.findFirst({
    where: { referenciaId: id },
    select: { id: true },
  });
  const asiento = await tx.journalEntry.findFirst({
    where: { referenceId: id },
    select: { id: true },
  });
  const reprogramacion = await tx.aprobacion.findFirst({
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
  });
  const { cuotas, pagos } = credito;
  const num = (n: Prisma.Decimal | number) => Number(n);
  const nullable = (n: Prisma.Decimal | null) =>
    n === null ? null : Number(n);
  const hoy = getBogotaDayKey();
  const estadoAnterior = credito.estado;
  try {
    const plan = prepararCorreccionFinanciera(
      {
        tipo: credito.tipoPrestamo,
        estado: estadoAnterior,
        fechaCarga: credito.cargaHistoricaEn.toISOString(),
        ajustesConocidos: Boolean(
          reprogramacion ||
          credito.extensiones.length ||
          cuotas.some((c) => c.extensionId || c.fechaVencimientoProrroga),
        ),
      },
      {
        ficha: {
          monto: num(credito.monto),
          precio: nullable(credito.precioVentaArticulo),
          inicial: num(credito.cuotaInicial),
          saldo: num(credito.saldoPendiente),
          pagado: num(credito.totalPagado),
          capitalPagado: num(credito.capitalPagado),
          margen: nullable(credito.margenArticulo),
        },
        costo: nullable(credito.costoArticulo),
        tieneContabilidadDirecta: Boolean(
          movimiento || asiento || credito.precioProductoId,
        ),
        tieneInteresOMora: [
          credito.interesTotal,
          credito.interesCondonado,
          credito.interesPagado,
          credito.interesMoraPagado,
          ...cuotas.flatMap((c) => [c.montoInteres, c.montoInteresMora]),
        ].some((n) => num(n) !== 0),
        cuotas: cuotas.map((c) => ({
          id: c.id,
          numero: c.numeroCuota,
          vence: c.fechaVencimiento.toISOString(),
          monto: num(c.monto),
          capital: num(c.montoCapital),
          pagado: num(c.montoPagado),
          estado: c.estado,
          fechaPago: c.fechaPago?.toISOString() ?? null,
        })),
        pagos: pagos.map((p) => ({
          monto: num(p.montoTotal),
          valido:
            p.fechaPago >= credito.cargaHistoricaEn! &&
            p.detalles.every(
              (d) =>
                num(d.monto) === num(d.montoCapital) &&
                num(d.montoInteres) === 0 &&
                num(d.montoInteresMora) === 0,
            ),
          detalles: p.detalles.map((d) => ({
            cuotaId: d.cuotaId,
            capital: num(d.montoCapital),
          })),
        })),
      },
      {
        precio: condiciones.precio,
        inicial: condiciones.inicial,
        abonosPosterioresALaInicial: condiciones.abonosPosterioresALaInicial,
      },
      hoy,
    );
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
      pagos.flatMap((p) => p.detalles.map((d) => d.cuotaId)),
    );
    const calendario = calendarioEntrada
      ? proyectarCuotasRestantes(
          cuotas.map((c, i) => ({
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
    const propuestaCalendario = calendario
      ? {
          conservadas: calendario.conservadas.length,
          futuras: calendario.futuras,
          cantidad,
          frecuencia,
          inicio,
          plazo: calendarioEntrada?.plazoMeses ?? credito.plazoMeses,
          primerCobro: calendario.conservadas.length
            ? credito.fechaPrimerCobro
            : calendario.futuras[0]?.fechaVencimiento,
        }
      : null;
    const estadoNuevo =
      estadoAnterior === EstadoPrestamo.BORRADOR
        ? estadoAnterior
        : plan.cambios.some(
              (c) =>
                c.despues.pagado < c.despues.monto &&
                getBogotaDayKey(new Date(c.despues.vence)) < hoy,
            )
          ? EstadoPrestamo.EN_MORA
          : EstadoPrestamo.ACTIVO;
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
        const {
          plan,
          estadoAnterior,
          estadoNuevo,
          version,
          propuestaCalendario,
        } = revision;
        for (const { antes, despues } of plan.cambios) {
          if (
            antes.monto === despues.monto &&
            antes.pagado === despues.pagado &&
            antes.estado === despues.estado
          )
            continue;
          await tx.cuota.update({
            where: { id: antes.id, prestamoId: id },
            data: {
              monto: despues.monto,
              montoCapital: despues.capital,
              montoPagado: despues.pagado,
              estado:
                'PENDIENTE' === despues.estado
                  ? EstadoCuota.PENDIENTE
                  : despues.estado === 'PAGADA'
                    ? EstadoCuota.PAGADA
                    : despues.estado === 'PARCIAL'
                      ? EstadoCuota.PARCIAL
                      : EstadoCuota.VENCIDA,
            },
          });
        }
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
        await tx.registroAuditoria.create({
          data: {
            usuarioId: actor.id,
            rolUsuario: actor.rol,
            accion: 'CORREGIR_ARTICULO_HISTORICO',
            entidad: 'Prestamo',
            entidadId: id,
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
                .slice(
                  0,
                  propuestaCalendario?.conservadas ?? plan.cambios.length,
                )
                .map((c) => ({ ...c.despues })),
              ...(propuestaCalendario
                ? {
                    calendario: JSON.parse(
                      JSON.stringify(propuestaCalendario),
                    ) as Prisma.InputJsonValue,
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
