import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EstadoCuota, EstadoPrestamo, Prisma } from '@prisma/client';
import { anexarSeguimientoPrestamo } from '../common/anexar-seguimiento';
import { codigoDeError } from '../common/error.util';
import type { UsuarioAutenticado } from '../common/types';
import { huellaSnapshot } from '../importaciones/preparacion/calendario-historico';
import type { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { getBogotaDayKey } from '../utils/date-utils';
import type { ConfirmarPlanAdministrativoDto, EditarPlanAdministrativoDto } from './dto/editar-plan-administrativo.dto';
import { recalcularResumenMoraCliente } from './mora.service';

type Editar = (
  datos: EditarPlanAdministrativoDto,
  confirmar: ConfirmarPlanAdministrativoDto | undefined,
  tx: TransaccionPrisma,
) => Promise<{ huella: string; cuotas: { numeroCuota: number; montoPagado: number }[]; saldoPendiente: number }>;

const diaBogota = (dia: string) => new Date(`${dia}T00:00:00-05:00`);

async function leerCuotas(tx: TransaccionPrisma, id: string) {
  const credito = await tx.prestamo.findFirst({
    where: { id, eliminadoEn: null },
    select: {
      version: true, estado: true, clienteId: true, saldoPendiente: true,
      fechaInicio: true, fechaFin: true, cargaHistoricaEn: true,
      cuotas: {
        orderBy: { numeroCuota: 'asc' },
        select: {
          id: true, numeroCuota: true, estado: true, monto: true, montoPagado: true,
          fechaVencimiento: true, fechaVencimientoProrroga: true, fechaPago: true, extensionId: true,
          detallesPago: { where: { pago: { reversion: null } }, select: { pago: { select: { numeroPago: true } } } },
        },
      },
    },
  });
  if (!credito) throw new NotFoundException('Crédito no encontrado.');
  return credito;
}

type Credito = Awaited<ReturnType<typeof leerCuotas>>;

async function prepararFechas(
  tx: TransaccionPrisma,
  credito: Credito,
  datos: EditarPlanAdministrativoDto,
  plan: Awaited<ReturnType<Editar>> | undefined,
) {
  const porId = new Map(credito.cuotas.map(c => [c.id, c]));
  const proyectadas = new Map(plan?.cuotas.map(c => [c.numeroCuota, c]));
  const fechas = datos.fechasCuotas!;
  const ids = new Set(fechas.map(f => f.cuotaId));
  const valores = datos.correccionesCuotas ?? [];
  if (ids.size !== fechas.length || new Set(valores.map(c => c.cuotaId)).size !== valores.length) {
    throw new BadRequestException('Cada cuota solo puede corregirse una vez por lote.');
  }
  const recibos = credito.cuotas.flatMap(c => c.detallesPago.map(d => d.pago.numeroPago));
  const pagos = new Set(recibos.length ? (await tx.transaccion.findMany({
    where: { tipoReferencia: 'PAGO', referenciaId: { in: recibos } },
    select: { referenciaId: true },
  })).map(t => t.referenciaId) : []);
  const tieneCobro = (c: Credito['cuotas'][number]) =>
    c.detallesPago.some(d => pagos.has(d.pago.numeroPago));
  // La validación del abono se hace en el plan, también cuando no hay fechas.
  const hoy = getBogotaDayKey();
  return fechas.map(f => {
    const cuota = porId.get(f.cuotaId);
    if (!cuota) throw new BadRequestException('Una cuota no pertenece a este crédito.');
    return prepararFechaCuota(
      f, cuota, hoy, tieneCobro(cuota), Boolean(credito.cargaHistoricaEn),
      Number(proyectadas.get(cuota.numeroCuota)?.montoPagado ?? cuota.montoPagado),
    );
  });
}

function prepararFechaCuota(
  f: NonNullable<EditarPlanAdministrativoDto['fechasCuotas']>[number],
  c: Credito['cuotas'][number], hoy: string, cobroReal: boolean, historica: boolean, abonado: number,
) {
  const anterior = c.fechaVencimientoProrroga ?? c.fechaVencimiento;
  const antes = { vencimiento: getBogotaDayKey(anterior), abono: c.fechaPago ? getBogotaDayKey(c.fechaPago) : null };
  const vencimiento = f.nuevaFechaVencimiento;
  const abono = f.nuevaFechaPago;
  const prefijo = `Cuota ${c.numeroCuota}: `;
  if (!vencimiento && !abono) throw new BadRequestException(prefijo + 'indique una fecha.');
  if (vencimiento === antes.vencimiento) throw new BadRequestException(prefijo + 'el vencimiento no cambió.');
  if (abono) {
    if (abono > hoy) throw new BadRequestException(prefijo + 'la fecha del abono no puede ser futura.');
    if (cobroReal) throw new BadRequestException(prefijo + 'corrija la fecha del pago real desde su historial.');
    if (abono === antes.abono) throw new BadRequestException(prefijo + 'la fecha del abono no cambió.');
    if (!historica && abonado <= 0) throw new BadRequestException(prefijo + 'no hay un abono registrado.');
  }
  return {
    cuotaId: c.id, numeroCuota: c.numeroCuota, antes,
    despues: { vencimiento: vencimiento ?? antes.vencimiento, abono: abono ?? antes.abono },
  };
}

async function cambiarVencimiento(
  tx: TransaccionPrisma, c: Credito['cuotas'][number], dia: string, hoy: string,
) {
  const fecha = diaBogota(dia);
  const cambio: Prisma.CuotaUpdateInput = {};
  if (c.fechaVencimientoProrroga) {
    cambio.fechaVencimientoProrroga = c.fechaVencimientoProrroga = fecha;
    if (c.extensionId) {
      await tx.extensionPago.update({ where: { id: c.extensionId }, data: { nuevaFechaVencimiento: fecha } });
    }
  } else {
    cambio.fechaVencimiento = c.fechaVencimiento = fecha;
  }
  if (c.estado === EstadoCuota.PENDIENTE || c.estado === EstadoCuota.VENCIDA) {
    cambio.estado = c.estado = dia < hoy ? EstadoCuota.VENCIDA : EstadoCuota.PENDIENTE;
  }
  return cambio;
}

async function aplicarFechas(
  tx: TransaccionPrisma, id: string, credito: Credito,
  fechas: Awaited<ReturnType<typeof prepararFechas>>,
  actor: UsuarioAutenticado, motivo: string, soloFechas: boolean,
) {
  const porId = new Map(credito.cuotas.map(c => [c.id, c]));
  const hoy = getBogotaDayKey();
  for (const { cuotaId, antes, despues } of fechas) {
    const c = porId.get(cuotaId);
    if (!c) throw new ConflictException('El plan cambió. Revise las cuotas antes de guardar.');
    const cambio: Prisma.CuotaUpdateInput = despues.vencimiento !== antes.vencimiento
      ? await cambiarVencimiento(tx, c, despues.vencimiento, hoy) : {};
    if (despues.abono && despues.abono !== antes.abono) cambio.fechaPago = diaBogota(despues.abono);
    await tx.cuota.update({ where: { id: cuotaId, prestamoId: id }, data: cambio });
  }
  const fechaFin = new Date(Math.max(...credito.cuotas.map(c => (c.fechaVencimientoProrroga ?? c.fechaVencimiento).getTime())));
  let estado = credito.estado;
  if (estado === EstadoPrestamo.ACTIVO || estado === EstadoPrestamo.EN_MORA) {
    estado = credito.cuotas.some(c => c.estado === EstadoCuota.VENCIDA) ? EstadoPrestamo.EN_MORA : EstadoPrestamo.ACTIVO;
  }
  await tx.prestamo.update({
    where: { id, version: credito.version },
    data: { fechaFin, estado, estadoSincronizacion: 'PENDIENTE', ...(soloFechas ? { version: { increment: 1 } } : {}) },
  });
  await recalcularResumenMoraCliente(tx, credito.clienteId);
  await tx.registroAuditoria.create({ data: {
    usuarioId: actor.id, rolUsuario: actor.rol, accion: 'CORREGIR_FECHAS_CUOTAS',
    entidad: 'Prestamo', entidadId: id, cambios: { motivo, fechas },
  } });
  if (soloFechas) await anexarSeguimientoPrestamo(tx, id, { autorId: actor.id, accion: 'Fechas de cuotas corregidas', detalle: motivo });
}

/** El plan financiero y las fechas comparten la transacción y la huella, incluso en una conciliación histórica. */
export async function corregirLoteCuotas(
  prisma: PrismaService, id: string, datos: EditarPlanAdministrativoDto,
  actor: UsuarioAutenticado, editar: Editar, confirmar?: ConfirmarPlanAdministrativoDto,
) {
  if (actor.rol !== 'ADMIN' && actor.rol !== 'SUPER_ADMINISTRADOR') throw new ForbiddenException();
  const valores = datos.correccionesCuotas;
  if (Object.keys(datos).some(k => !['version','correccionesCuotas','fechasCuotas','motivo','huella','tipoCambio','autorizaAjusteCartera'].includes(k) && datos[k as keyof EditarPlanAdministrativoDto] !== undefined)) {
    throw new BadRequestException('Corrija las cuotas sin combinar el lote con una reconstrucción del plan.');
  }
  const cambios = { version: datos.version, correccionesCuotas: valores };
  try {
    return await prisma.$transaction(async tx => {
      if (confirmar) await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${id} FOR UPDATE`;
      const credito = await leerCuotas(tx, id);
      if (datos.version !== credito.version) throw new ConflictException('El crédito cambió. Vuelva a abrir el expediente.');
      const plan = valores?.length ? await editar(cambios, undefined, tx) : undefined;
      const fechas = await prepararFechas(tx, credito, datos, plan);
      const huella = huellaSnapshot({ id, credito, fechas, plan: plan?.huella });
      const resultado = { ...plan, huella, fechasCuotas: fechas, saldoPendiente: plan?.saldoPendiente ?? Number(credito.saldoPendiente) };
      if (!confirmar) return resultado;
      if (confirmar.huella !== huella) throw new ConflictException('Las cuotas cambiaron. Vuelva a simular el lote.');
      if (plan) await editar(cambios, { ...cambios, motivo: confirmar.motivo, tipoCambio: confirmar.tipoCambio, autorizaAjusteCartera: confirmar.autorizaAjusteCartera, huella: plan.huella }, tx);
      await aplicarFechas(tx, id, plan ? await leerCuotas(tx, id) : credito, fechas, actor, confirmar.motivo, !plan);
      return resultado;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 });
  } catch (error) {
    if (['P2025', 'P2034'].includes(codigoDeError(error) ?? '')) throw new ConflictException('El crédito cambió durante la corrección. Vuelva a simular.');
    throw error;
  }
}
