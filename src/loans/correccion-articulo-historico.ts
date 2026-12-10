import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EstadoCuota, EstadoPrestamo, EstadoSincronizacion, Prisma, RolUsuario } from '@prisma/client';
import type { UsuarioAutenticado } from '../common/types';
import { codigoDeError } from '../common/error.util';
import { prepararCorreccionFinanciera } from '../importaciones/preparacion/ajuste-financiero-historico';
import { huellaSnapshot } from '../importaciones/preparacion/calendario-historico';
import type { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { getBogotaDayKey } from '../utils/date-utils';
import type { ConfirmarCorreccionArticuloHistoricoDto, SimularCorreccionArticuloHistoricoDto } from './dto/corregir-articulo-historico.dto';

async function preparar(tx: TransaccionPrisma, id: string, condiciones: SimularCorreccionArticuloHistoricoDto) {
  const credito = await tx.prestamo.findFirst({
    where: { id, eliminadoEn: null },
    include: {
      cuotas: { orderBy: { numeroCuota: 'asc' } },
      pagos: { orderBy: { id: 'asc' }, include: { detalles: { orderBy: { id: 'asc' } } } },
      extensiones: { select: { id: true }, take: 1 },
    },
  });
  if (!credito) throw new NotFoundException('Crédito no encontrado.');
  if (credito.tipoPrestamo !== 'ARTICULO' || !credito.cargaHistoricaEn) {
    throw new BadRequestException('Esta corrección es para artículos de carga histórica.');
  }
  const movimiento = await tx.transaccion.findFirst({ where: { referenciaId: id }, select: { id: true } });
  const asiento = await tx.journalEntry.findFirst({ where: { referenceId: id }, select: { id: true } });
  const reprogramacion = await tx.aprobacion.findFirst({
    where: {
      referenciaId: { in: [id, ...credito.cuotas.map(c => c.id)] },
      tipoAprobacion: { in: ['PRORROGA_PAGO', 'REPROGRAMACION_CUOTA'] },
      estado: { in: ['PENDIENTE', 'APROBADO'] },
    }, select: { id: true },
  });
  const { cuotas, pagos } = credito;
  const num = (n: Prisma.Decimal | number) => Number(n);
  const nullable = (n: Prisma.Decimal | null) => n === null ? null : Number(n);
  const hoy = getBogotaDayKey();
  const estadoAnterior = credito.estado;
  try {
    const plan = prepararCorreccionFinanciera({
      tipo: credito.tipoPrestamo, estado: estadoAnterior, fechaCarga: credito.cargaHistoricaEn.toISOString(),
      ajustesConocidos: Boolean(reprogramacion || credito.extensiones.length ||
        cuotas.some(c => c.extensionId || c.fechaVencimientoProrroga)),
    }, {
      ficha: {
        monto: num(credito.monto), precio: nullable(credito.precioVentaArticulo), inicial: num(credito.cuotaInicial),
        saldo: num(credito.saldoPendiente), pagado: num(credito.totalPagado), capitalPagado: num(credito.capitalPagado),
        margen: nullable(credito.margenArticulo),
      },
      costo: nullable(credito.costoArticulo),
      tieneContabilidadDirecta: Boolean(movimiento || asiento || credito.precioProductoId),
      tieneInteresOMora: [credito.interesTotal, credito.interesCondonado, credito.interesPagado,
        credito.interesMoraPagado, ...cuotas.flatMap(c => [c.montoInteres, c.montoInteresMora])].some(n => num(n) !== 0),
      cuotas: cuotas.map(c => ({
        id: c.id, numero: c.numeroCuota, vence: c.fechaVencimiento.toISOString(),
        monto: num(c.monto), capital: num(c.montoCapital), pagado: num(c.montoPagado),
        estado: c.estado, fechaPago: c.fechaPago?.toISOString() ?? null,
      })),
      pagos: pagos.map(p => ({
        monto: num(p.montoTotal),
        valido: p.fechaPago >= credito.cargaHistoricaEn! && p.detalles.every(d =>
          num(d.monto) === num(d.montoCapital) && num(d.montoInteres) === 0 && num(d.montoInteresMora) === 0),
        detalles: p.detalles.map(d => ({ cuotaId: d.cuotaId, capital: num(d.montoCapital) })),
      })),
    }, { precio: condiciones.precio, inicial: condiciones.inicial,
      abonosPosterioresALaInicial: condiciones.abonosPosterioresALaInicial }, hoy);
    const estadoNuevo = estadoAnterior === EstadoPrestamo.BORRADOR ? estadoAnterior
      : plan.cambios.some(c => c.despues.pagado < c.despues.monto &&
          getBogotaDayKey(new Date(c.despues.vence)) < hoy)
        ? EstadoPrestamo.EN_MORA : EstadoPrestamo.ACTIVO;
    const huella = huellaSnapshot({
      id, version: credito.version, estadoAnterior, estadoNuevo, plan,
      pagos: pagos.map(p => ({ id: p.id, fecha: p.fechaPago, detalles: p.detalles.map(d => d.id) })),
    });
    return { plan, huella, estadoAnterior, estadoNuevo, version: credito.version };
  } catch (error) {
    throw new BadRequestException(error instanceof Error ? error.message : 'No se pudo conciliar el crédito.');
  }
}

export async function corregirArticuloHistorico(
  prisma: PrismaService, id: string, actor: UsuarioAutenticado,
  condiciones: SimularCorreccionArticuloHistoricoDto, confirmar?: ConfirmarCorreccionArticuloHistoricoDto,
) {
  if (actor.rol !== RolUsuario.ADMIN && actor.rol !== RolUsuario.SUPER_ADMINISTRADOR) {
    throw new ForbiddenException('Solo Admin y Super Administrador pueden confirmar correcciones de cartera.');
  }
  try {
    return await prisma.$transaction(async tx => {
      if (confirmar) await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${id} FOR UPDATE`;
      const revision = await preparar(tx, id, condiciones);
      if (!confirmar) return revision;
      if (revision.huella !== confirmar.huella) {
        throw new ConflictException('El crédito o la propuesta cambió. Vuelva a simular antes de confirmar.');
      }
      const { plan, estadoAnterior, estadoNuevo, version } = revision;
      for (const { antes, despues } of plan.cambios) {
        if (antes.monto === despues.monto && antes.pagado === despues.pagado && antes.estado === despues.estado) continue;
        await tx.cuota.update({
          where: { id: antes.id, prestamoId: id },
          data: { monto: despues.monto, montoCapital: despues.capital, montoPagado: despues.pagado,
            estado: 'PENDIENTE' === despues.estado ? EstadoCuota.PENDIENTE :
              despues.estado === 'PAGADA' ? EstadoCuota.PAGADA :
              despues.estado === 'PARCIAL' ? EstadoCuota.PARCIAL : EstadoCuota.VENCIDA },
        });
      }
      const nuevo = plan.despues;
      await tx.prestamo.update({
        where: { id, version },
        data: {
          monto: nuevo.monto, precioVentaArticulo: nuevo.precio, cuotaInicial: nuevo.inicial,
          saldoPendiente: nuevo.saldo, totalPagado: nuevo.pagado, capitalPagado: nuevo.capitalPagado,
          margenArticulo: nuevo.margen, estado: estadoNuevo, version: { increment: 1 },
          estadoSincronizacion: EstadoSincronizacion.PENDIENTE,
        },
      });
      await tx.registroAuditoria.create({
        data: {
          usuarioId: actor.id, rolUsuario: actor.rol, accion: 'CORREGIR_ARTICULO_HISTORICO', entidad: 'Prestamo', entidadId: id,
          valoresAnteriores: { ...plan.antes, estado: estadoAnterior, cuotas: plan.cambios.map(c => ({ ...c.antes })) },
          valoresNuevos: { ...plan.despues, estado: estadoNuevo, cuotas: plan.cambios.map(c => ({ ...c.despues })) },
          cambios: { motivo: confirmar.motivo, huella: revision.huella, pagosReales: plan.pagosPosterioresConservados },
        },
      });
      return revision;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (['P2025', 'P2034'].includes(codigoDeError(error) ?? '')) {
      throw new ConflictException('Alguien modificó el crédito mientras se guardaba. Vuelva a simular.');
    }
    throw error;
  }
}
