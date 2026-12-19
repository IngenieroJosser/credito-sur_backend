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
  FrecuenciaPago,
  Prisma,
  RolUsuario,
} from '@prisma/client';
import { codigoDeError } from '../common/error.util';
import { huellaSnapshot } from '../importaciones/preparacion/calendario-historico';
import type { UsuarioAutenticado } from '../common/types';
import type { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { getBogotaDayKey } from '../utils/date-utils';
import type {
  ConfirmarPlanAdministrativoDto,
  EditarPlanAdministrativoDto,
} from './dto/editar-plan-administrativo.dto';
import { leerFechaDeEdicion } from './edicion-plan-con-historial';
import { estadoEfectivoCredito } from './loans.service';
import { recalcularResumenMoraCliente } from './mora.service';
import { anexarSeguimientoPrestamo } from '../common/anexar-seguimiento';
import { calcularFechaVencimiento } from './utils/amortizacion.utils';

/*
 * Corrección exclusivamente de calendario para créditos de carga
 * histórica.
 *
 * El importador anterior generó cronogramas con intervalos equivocados
 * (quincenas de 15 días en vez de 14). Corregirlos cuota a cuota es
 * inviable y el editor de plan no sirve: `proyectarCuotasRestantes`
 * exige al menos una cuota futura sin proteger y estas carteras las
 * tienen todas cubiertas por abonos históricos.
 *
 * Este modo reescribe SOLO `fechaVencimiento` (y el `estado` derivado)
 * de cada cuota, conservando íntegros: numeración e identidad, capital,
 * intereses, abonos históricos, pagos reales, DetallePago, comprobantes,
 * cargos de mora, saldos y cualquier otro dato financiero. No genera
 * asientos, transacciones ni movimientos de caja.
 *
 * Las prórrogas tampoco bloquean: `fechaVencimientoProrroga` y la fecha de
 * la `ExtensionPago` se corren el mismo delta que el vencimiento, así la
 * extensión conserva su corrimiento respecto a la cuota. Solo se excluyen
 * las solicitudes de prórroga o reprogramación aún pendientes, porque
 * escribirían fechas encima de las que este modo acaba de corregir.
 */

type TxCliente = TransaccionPrisma;
type CreditoParaCalendario = Prisma.PrestamoGetPayload<{
  include: {
    cuotas: {
      include: {
        extension: { select: { id: true; nuevaFechaVencimiento: true } };
      };
    };
  };
}>;
type CuotaCalendario = CreditoParaCalendario['cuotas'][number];
interface CuotaCalendarioNueva {
  cuota: CuotaCalendario;
  fechaVencimiento: Date;
  /** Prórroga corrida el mismo delta que el vencimiento (null si no tiene). */
  fechaVencimientoProrroga: Date | null;
  estado: EstadoCuota;
}

/** Estado que corresponde a la cuota con su nueva fecha efectiva. */
function estadoDeCuotaCorreccion(
  estado: EstadoCuota,
  fechaEfectiva: Date,
  hoyKey: string,
): EstadoCuota {
  if (
    estado === EstadoCuota.PAGADA ||
    estado === EstadoCuota.PARCIAL ||
    estado === EstadoCuota.PRORROGADA
  ) {
    return estado;
  }
  return getBogotaDayKey(fechaEfectiva) < hoyKey
    ? EstadoCuota.VENCIDA
    : EstadoCuota.PENDIENTE;
}

/** Recalcula solo las fechas de vencimiento; todo lo demás se conserva. */
function construirCalendarioNuevo(
  credito: CreditoParaCalendario,
  primerCobro: Date,
  frecuencia: FrecuenciaPago,
): CuotaCalendarioNueva[] {
  const hoy = getBogotaDayKey();
  return credito.cuotas.map((cuota, indice) => {
    const fechaVencimiento = calcularFechaVencimiento(
      primerCobro,
      indice + 1,
      frecuencia,
    );
    /*
     * La prórroga se corre el mismo delta que el vencimiento de SU cuota:
     * la extensión conserva el corrimiento que el cliente ya tenía pactado
     * (p. ej. "15 días después del vencimiento") en vez de quedar anclada a
     * una fecha del cronograma viejo.
     */
    const delta = fechaVencimiento.getTime() - cuota.fechaVencimiento.getTime();
    const fechaVencimientoProrroga = cuota.fechaVencimientoProrroga
      ? new Date(cuota.fechaVencimientoProrroga.getTime() + delta)
      : null;
    return {
      cuota,
      fechaVencimiento,
      fechaVencimientoProrroga,
      estado: estadoDeCuotaCorreccion(
        cuota.estado,
        fechaVencimientoProrroga ?? fechaVencimiento,
        hoy,
      ),
    };
  });
}

/**
 * Lee el crédito con bloqueo (solo al confirmar) y aplica todas las
 * exclusiones del modo solo-calendario. Devuelve el crédito listo.
 */
async function cargarYValidarCreditoCalendario(
  tx: TxCliente,
  id: string,
  cambios: EditarPlanAdministrativoDto,
  confirmar?: ConfirmarPlanAdministrativoDto,
): Promise<CreditoParaCalendario> {
  if (confirmar)
    await tx.$queryRaw`SELECT id FROM "Prestamo" WHERE id = ${id} FOR UPDATE`;
  const credito = await tx.prestamo.findFirst({
    where: { id, eliminadoEn: null },
    include: {
      cuotas: {
        orderBy: { numeroCuota: 'asc' },
        include: {
          extension: { select: { id: true, nuevaFechaVencimiento: true } },
        },
      },
    },
  });
  if (!credito) throw new NotFoundException('Crédito no encontrado.');
  if (cambios.version !== credito.version) {
    throw new ConflictException(
      'El crédito cambió. Vuelva a abrir el expediente para editarlo.',
    );
  }
  if (!credito.cargaHistoricaEn) {
    throw new BadRequestException(
      'La corrección de calendario completo está disponible para créditos de carga histórica.',
    );
  }
  if (
    credito.estado !== EstadoPrestamo.ACTIVO &&
    credito.estado !== EstadoPrestamo.EN_MORA
  ) {
    throw new BadRequestException(
      'Para corregir el calendario de un crédito cerrado se requiere autorizar su reapertura y conciliar su cierre.',
    );
  }
  if (!credito.cuotas.length) {
    throw new BadRequestException('El crédito no tiene cuotas.');
  }
  /*
   * Los cargos de mora (`montoInteresMora`) son importes: este modo no los
   * toca, así que no estorban. Las prórrogas sí se mueven con la cuota
   * (ver `construirCalendarioNuevo`). Solo bloquean las solicitudes de
   * prórroga o reprogramación aún pendientes: aprobarlas después escribiría
   * fechas encima del calendario recién corregido.
   */
  const revisionPendiente = await tx.aprobacion.findFirst({
    where: {
      estado: 'PENDIENTE',
      referenciaId: {
        in: [id, ...credito.cuotas.map((c) => c.id)],
      },
      tipoAprobacion: { in: [...TIPOS_REVISION_PENDIENTE] },
    },
    select: { id: true },
  });
  if (revisionPendiente) {
    throw new BadRequestException(
      'Resuelva primero el pago por transferencia o la solicitud pendiente de revisión.',
    );
  }
  if (
    cambios.cantidadCuotas !== undefined &&
    cambios.cantidadCuotas !== credito.cuotas.length
  ) {
    throw new BadRequestException(
      'La corrección de calendario conserva el número de cuotas del crédito.',
    );
  }
  return credito;
}

const CLAVES_PROHIBIDAS = [
  'monto',
  'precioPactado',
  'cuotaInicial',
  'tasaInteres',
  'tipoAmortizacion',
  'plazoMeses',
  'productoId',
  'correccionesCuotas',
  'tratamientoExcedente',
  'fechaSiguienteCuota',
] as const;

const TIPOS_REVISION_PENDIENTE = [
  'REPROGRAMACION_CUOTA',
  'PRORROGA_PAGO',
] as const;

export async function editarSoloCalendario(
  prisma: PrismaService,
  id: string,
  cambios: EditarPlanAdministrativoDto,
  actor: UsuarioAutenticado,
  confirmar?: ConfirmarPlanAdministrativoDto,
) {
  if (
    actor.rol !== RolUsuario.ADMIN &&
    actor.rol !== RolUsuario.SUPER_ADMINISTRADOR
  ) {
    throw new ForbiddenException(
      'Esta edición del plan solo está disponible para la administración.',
    );
  }
  for (const clave of CLAVES_PROHIBIDAS) {
    if (cambios[clave] !== undefined) {
      throw new BadRequestException(
        'La corrección de calendario no admite cambios de capital, precio, inicial, tasa, método, plazo, artículo ni corrección de cuotas. Use el editor de plan para eso.',
      );
    }
  }
  try {
    return await prisma.$transaction(
      async (tx) => {
        const credito = await cargarYValidarCreditoCalendario(tx, id, cambios, confirmar);
        const evaluacion = evaluarCalendario(credito, cambios, id);
        if (!confirmar) return evaluacion.resultado;
        if (confirmar.huella !== evaluacion.huella) {
          throw new ConflictException(
            'El crédito cambió después de la simulación. Revise el nuevo calendario antes de guardar.',
          );
        }
        await persistirCorreccionCalendario(tx, {
          id,
          credito,
          cambios,
          confirmar,
          actor,
          evaluacion,
        });
        return evaluacion.resultado;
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

const filaCuotaCalendario = (c: CuotaCalendario) => ({
  id: c.id,
  numeroCuota: c.numeroCuota,
  fechaVencimiento: c.fechaVencimiento.toISOString(),
  fechaVencimientoProrroga: c.fechaVencimientoProrroga?.toISOString() ?? null,
  monto: Number(c.monto),
  montoPagado: Number(c.montoPagado),
  estado: c.estado,
});

const filaCuotaNuevaCalendario = (n: CuotaCalendarioNueva) => ({
  ...filaCuotaCalendario(n.cuota),
  fechaVencimiento: n.fechaVencimiento.toISOString(),
  fechaVencimientoProrroga: n.fechaVencimientoProrroga?.toISOString() ?? null,
  estado: n.estado,
});

const fechaDeCuotaCambiada = (n: CuotaCalendarioNueva) => ({
  cuotaId: n.cuota.id,
  numeroCuota: n.cuota.numeroCuota,
  antes: n.cuota.fechaVencimiento.toISOString(),
  despues: n.fechaVencimiento.toISOString(),
  prorrogaAntes: n.cuota.fechaVencimientoProrroga?.toISOString() ?? null,
  prorrogaDespues: n.fechaVencimientoProrroga?.toISOString() ?? null,
  estadoAntes: n.cuota.estado,
  estadoDespues: n.estado,
});

/**
 * La simulación del modo solo-calendario: valida las fechas propuestas,
 * construye el calendario nuevo y arma la respuesta (y la huella cuando
 * hay confirmación) sin tocar la base.
 */
function evaluarCalendario(
  credito: CreditoParaCalendario,
  cambios: EditarPlanAdministrativoDto,
  id: string,
) {
  const inicio =
    leerFechaDeEdicion(cambios.fechaInicio) ?? credito.fechaInicio;
  const primerCobro = leerFechaDeEdicion(cambios.fechaPrimerCobro);
  if (!primerCobro) {
    throw new BadRequestException(
      'Indique la fecha del primer vencimiento contractual.',
    );
  }
  if (getBogotaDayKey(primerCobro) < getBogotaDayKey(inicio)) {
    throw new BadRequestException(
      'El primer vencimiento no puede ser anterior al inicio del crédito.',
    );
  }
  const frecuencia =
    (cambios.frecuenciaPago as FrecuenciaPago | undefined) ??
    credito.frecuenciaPago;
  const hoy = getBogotaDayKey();

  const nuevas = construirCalendarioNuevo(credito, primerCobro, frecuencia);
  for (let i = 1; i < nuevas.length; i++) {
    if (
      getBogotaDayKey(nuevas[i].fechaVencimiento)! <=
      getBogotaDayKey(nuevas[i - 1].fechaVencimiento)!
    ) {
      throw new BadRequestException(
        'Las fechas propuestas no quedan en orden creciente.',
      );
    }
  }
  const cambiaFechaCuota = (n: CuotaCalendarioNueva) =>
    getBogotaDayKey(n.fechaVencimiento) !==
      getBogotaDayKey(n.cuota.fechaVencimiento) ||
    (n.fechaVencimientoProrroga?.getTime() ?? null) !==
      (n.cuota.fechaVencimientoProrroga?.getTime() ?? null);
  const fechasCambiadas = nuevas.filter(
    (n) => cambiaFechaCuota(n) || n.estado !== n.cuota.estado,
  );
  if (!fechasCambiadas.length) {
    throw new BadRequestException(
      'El calendario propuesto es igual al registrado.',
    );
  }
  const vencidas = nuevas.filter(
    (n) =>
      n.estado !== EstadoCuota.PAGADA &&
      Number(n.cuota.monto) > Number(n.cuota.montoPagado) &&
      getBogotaDayKey(
        n.fechaVencimientoProrroga ?? n.fechaVencimiento,
      ) < hoy,
  ).length;
  const estadoNuevo = estadoEfectivoCredito(credito.estado, vencidas);
  const fechaFin = new Date(
    Math.max(
      ...nuevas.map(
        (n) => (n.fechaVencimientoProrroga ?? n.fechaVencimiento).getTime(),
      ),
    ),
  );

  const cuotasAntes = credito.cuotas.map(filaCuotaCalendario);
  const cuotasDespues = nuevas.map(filaCuotaNuevaCalendario);
  const condicionesAnteriores = {
    estado: credito.estado,
    frecuencia: credito.frecuenciaPago,
    cantidadCuotas: credito.cantidadCuotas,
    fechaInicio: credito.fechaInicio.toISOString(),
    fechaPrimerCobro: credito.fechaPrimerCobro?.toISOString() ?? null,
    fechaFin: credito.fechaFin?.toISOString() ?? null,
    notas: credito.notas,
  };
  const condicionesNuevas = {
    estado: estadoNuevo,
    frecuencia,
    cantidadCuotas: credito.cantidadCuotas,
    fechaInicio: inicio.toISOString(),
    fechaPrimerCobro: primerCobro.toISOString(),
    fechaFin: fechaFin.toISOString(),
    notas: cambios.notas ?? credito.notas,
  };
  const huella = huellaSnapshot({
    id,
    version: credito.version,
    soloCalendario: true,
    antes: { ...condicionesAnteriores, cuotas: cuotasAntes },
    despues: { ...condicionesNuevas, cuotas: cuotasDespues },
  });

  const interesTotal = Number(credito.interesTotal);
  const resultado = {
    huella,
    interesTotal,
    totalFinal:
      Number(credito.monto) +
      interesTotal -
      Number(credito.interesCondonado),
    cuotaProyectada: null,
    plazoInteresMeses: null,
    cuotas: nuevas.map((n) => ({
      numeroCuota: n.cuota.numeroCuota,
      fechaVencimiento: n.fechaVencimiento,
      monto: Number(n.cuota.monto),
      montoCapital: Number(n.cuota.montoCapital),
      montoInteres: Number(n.cuota.montoInteres),
      montoPagado: Number(n.cuota.montoPagado),
    })),
    cuotasConservadas: nuevas.length,
    saldoPendiente: Number(credito.saldoPendiente),
    pagado: Number(credito.totalPagado),
    estadoPropuesto: estadoNuevo,
    ajusteCartera: null,
    ajusteVenta: null,
    cambioArticulo: null,
    ajusteCorreccion: null,
    correccionesCuotas: [],
    excedente: null,
    calendario: {
      antes: condicionesAnteriores,
      despues: condicionesNuevas,
    },
    fechasCambiadas: fechasCambiadas.map(fechaDeCuotaCambiada),
  };

  return {
    inicio,
    primerCobro,
    frecuencia,
    nuevas,
    fechasCambiadas,
    estadoNuevo,
    fechaFin,
    condicionesAnteriores,
    condicionesNuevas,
    cuotasAntes,
    cuotasDespues,
    huella,
    resultado,
  };
}

/**
 * La confirmación del modo solo-calendario: reescribe fecha y estado de
 * cada cuota cambiada, actualiza el crédito y deja la auditoría.
 */
async function persistirCorreccionCalendario(
  tx: TxCliente,
  args: {
    id: string;
    credito: CreditoParaCalendario;
    cambios: EditarPlanAdministrativoDto;
    confirmar: ConfirmarPlanAdministrativoDto;
    actor: UsuarioAutenticado;
    evaluacion: ReturnType<typeof evaluarCalendario>;
  },
) {
  const { id, credito, cambios, confirmar, actor, evaluacion } = args;
  const {
    nuevas,
    frecuencia,
    inicio,
    primerCobro,
    fechaFin,
    estadoNuevo,
    fechasCambiadas,
    condicionesAnteriores,
    condicionesNuevas,
    cuotasAntes,
    cuotasDespues,
    huella,
  } = evaluacion;

  for (const n of nuevas) {
    const cambiaFecha =
      getBogotaDayKey(n.fechaVencimiento) !==
        getBogotaDayKey(n.cuota.fechaVencimiento) ||
      (n.fechaVencimientoProrroga?.getTime() ?? null) !==
        (n.cuota.fechaVencimientoProrroga?.getTime() ?? null);
    if (!cambiaFecha && n.estado === n.cuota.estado) continue;
    await tx.cuota.update({ // NOSONAR: secuencial a proposito dentro de la transaccion/bucle
      where: { id: n.cuota.id, prestamoId: id },
      data: {
        ...(getBogotaDayKey(n.fechaVencimiento) !==
        getBogotaDayKey(n.cuota.fechaVencimiento)
          ? { fechaVencimiento: n.fechaVencimiento }
          : {}),
        ...(n.fechaVencimientoProrroga?.getTime() !==
        n.cuota.fechaVencimientoProrroga?.getTime()
          ? { fechaVencimientoProrroga: n.fechaVencimientoProrroga }
          : {}),
        ...(n.estado !== n.cuota.estado ? { estado: n.estado } : {}),
      },
    });
    /*
     * La ExtensionPago guarda la fecha de la prórroga como dato propio:
     * se corre el mismo delta para que el registro y la cuota sigan
     * contando la misma historia.
     */
    if (
      n.cuota.extension &&
      n.fechaVencimientoProrroga &&
      n.fechaVencimientoProrroga.getTime() !==
        n.cuota.extension.nuevaFechaVencimiento.getTime()
    ) {
      await tx.extensionPago.update({ // NOSONAR: secuencial a proposito dentro de la transaccion/bucle
        where: { id: n.cuota.extension.id },
        data: { nuevaFechaVencimiento: n.fechaVencimientoProrroga },
      });
    }
  }
  await tx.prestamo.update({
    where: { id, version: credito.version, eliminadoEn: null },
    data: {
      frecuenciaPago: frecuencia,
      fechaInicio: inicio,
      fechaPrimerCobro: primerCobro,
      fechaFin,
      estado: estadoNuevo,
      notas: cambios.notas,
      version: { increment: 1 },
      estadoSincronizacion: EstadoSincronizacion.PENDIENTE,
    },
  });
  // El calendario corregido cambia qué cuotas están vencidas: el resumen de
  // mora del cliente se recalcula aquí, no en la corrida de las 6 a. m.
  await recalcularResumenMoraCliente(tx, credito.clienteId);
  await anexarSeguimientoPrestamo(tx, id, {
    autorId: actor.id,
    accion: 'Calendario del crédito corregido',
    detalle: confirmar.motivo,
  });
  await tx.registroAuditoria.create({
    data: {
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      accion: 'CORREGIR_CALENDARIO_HISTORICO',
      entidad: 'Prestamo',
      entidadId: id,
      valoresAnteriores: { ...condicionesAnteriores, cuotas: cuotasAntes },
      valoresNuevos: { ...condicionesNuevas, cuotas: cuotasDespues },
      cambios: {
        motivo: confirmar.motivo,
        tipoCambio: confirmar.tipoCambio,
        huella,
        soloCalendario: true,
        fechas: fechasCambiadas.map(fechaDeCuotaCambiada),
      },
    },
  });
}
