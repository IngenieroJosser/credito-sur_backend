import { BadRequestException, ConflictException } from '@nestjs/common';
import { EstadoCuota, EstadoPrestamo, Prisma } from '@prisma/client';
import { huellaSnapshot } from '../importaciones/preparacion/calendario-historico';
import {
  aplicarAvanceHistorico,
  resolverEstadoPrestamoImportado,
  type PlanCuota,
} from '../importaciones/avance-historico';
import {
  derivarPlazoMeses,
  plazoMesesPersistido,
} from '../importaciones/interes-credito';
import { anexarSeguimientoPrestamo } from '../common/anexar-seguimiento';
import { pesos } from '../common/dinero.util';
import type { UsuarioAutenticado } from '../common/types';
import type { TransaccionPrisma } from '../prisma/prisma.service';
import type {
  ConfirmarPlanAdministrativoDto,
  EditarPlanAdministrativoDto,
} from './dto/editar-plan-administrativo.dto';
import { recalcularResumenMoraCliente } from './mora.service';
import {
  registrarAjusteVentaContable,
  resolverAjustesDeCapital,
  type AjusteVentaEdicion,
  type Calculadora,
  type CreditoEdicion,
  type EntradaEdicion,
  type InstantaneaPlan,
  type LedgerEdicion,
  type ResultadoEdicionPlan,
} from './editar-plan-administrativo';

/**
 * Reconstrucción completa del plan de un crédito histórico importado.
 *
 * La importación pudo dejar un plan ficticio (cuotas que el cliente nunca
 * pactó). Cuando ninguna cuota tiene dinero real detrás —sin DetallePago,
 * prórroga, cargo de mora ni ajuste— el plan entero es reemplazable: se
 * genera el plan nuevo con el mismo motor de siempre y el abonado total se
 * redistribuye en cascada con la regla de la importación (interés primero,
 * capital después). Capital, interés total, abonado y saldo se conservan
 * —salvo el capital de un EFECTIVO histórico, cuyo valor importado se puede
 * corregir aquí—; lo que cambia es la forma del plan.
 *
 * Todo queda en la misma transacción Serializable + FOR UPDATE que la
 * edición administrativa: simulación devuelve huella, confirmación exige
 * huella vigente + motivo + autorización como corrección.
 */

const ESTADO_POR_CUOTA: Record<PlanCuota['estado'], EstadoCuota> = {
  PENDIENTE: EstadoCuota.PENDIENTE,
  PARCIAL: EstadoCuota.PARCIAL,
  PAGADA: EstadoCuota.PAGADA,
};

/**
 * Campos que la reconstrucción no admite: el dinero del crédito no se toca.
 * `tasaInteres` sí se admite en EFECTIVO: la reconstrucción recalcula el
 * plan completo con la tasa nueva y el abonado se redistribuye en cascada;
 * el delta de interés ya entra en `saldoEsperado`.
 *
 * `monto` (capital) se admite solo en EFECTIVO de carga histórica: si el
 * valor importado está mal —la tarjeta física dice otro—, la edición normal
 * no puede corregirlo porque las cuotas vencidas quedan protegidas y la
 * propuesta no puede bajarles el importe. Aquí el plan entero se rehace con
 * el capital real y su delta entra en `saldoEsperado`. La cartera histórica
 * no tiene asiento por crédito (la importación no contabiliza), así que no
 * hay ajuste contable que registrar por este cambio.
 */
const CAMPOS_PROHIBIDOS: (keyof EditarPlanAdministrativoDto)[] = [
  'monto',
  'cuotaInicial',
  'precioPactado',
  'productoId',
  'tipoAmortizacion',
  'fechaInicio',
  'fechaSiguienteCuota',
  'correccionesCuotas',
];

interface ContextoReconstruccion {
  id: string;
  credito: CreditoEdicion;
  entrada: EntradaEdicion;
  cambios: EditarPlanAdministrativoDto;
  calculado: ReturnType<Calculadora>;
  actor: UsuarioAutenticado;
  confirmar?: ConfirmarPlanAdministrativoDto;
  hoy: string;
  ledger?: LedgerEdicion;
  generarNumero?: (prefijo: string) => string;
}

function validarCamposDeReconstruccion(
  cambios: EditarPlanAdministrativoDto,
  credito: CreditoEdicion,
) {
  const sinInicialArticulo =
    credito.tipoPrestamo === 'ARTICULO' && cambios.cuotaInicial === 0;
  // EFECTIVO de carga histórica: aquí sí se puede fijar el capital importado.
  const admiteCapital =
    credito.tipoPrestamo === 'EFECTIVO' && !!credito.cargaHistoricaEn;
  const prohibidos = CAMPOS_PROHIBIDOS.filter(
    (campo) =>
      cambios[campo] !== undefined &&
      !(sinInicialArticulo && campo === 'cuotaInicial') &&
      !(admiteCapital && campo === 'monto'),
  );
  if (prohibidos.length) {
    throw new BadRequestException(
      'La reconstrucción del plan solo cambia el número de cuotas, la frecuencia, el plazo, el primer vencimiento y la tasa de interés ' +
        '(o el capital de un préstamo de efectivo histórico, o retirar la cuota inicial a 0 en artículos). Precio y método se ajustan con la edición normal.',
    );
  }
  if (cambios.cantidadCuotas === undefined) {
    throw new BadRequestException(
      'Indique el nuevo número de cuotas para reconstruir el plan.',
    );
  }
}

/**
 * La reconstrucción borra las filas de cuota: solo es posible cuando ninguna
 * tiene una relación financiera real que quedaría colgada.
 */
async function verificarCuotasReemplazables(
  tx: TransaccionPrisma,
  credito: CreditoEdicion,
) {
  /*
   * Solo bloquea cuotas con pagos de caja real (DetallePago vinculado a una
   * Transaccion de tipo 'PAGO'). Los DetallePago de correcciones
   * administrativas no tienen Transaccion de caja y no deben bloquear la
   * reconstrucción del plan.
   */
  const cuotasConDetalles = credito.cuotas.filter((c) => c._count.detallesPago > 0);
  if (cuotasConDetalles.length > 0) {
    const pagoIds = await tx.detallePago.findMany({
      where: { cuotaId: { in: cuotasConDetalles.map((c) => c.id) } },
      select: { pago: { select: { numeroPago: true } } },
    });
    const numeroPagos = pagoIds.map((d) => d.pago.numeroPago);
    const trxCount = numeroPagos.length > 0
      ? await tx.transaccion.count({
          where: { referenciaId: { in: numeroPagos }, tipoReferencia: 'PAGO' },
        })
      : 0;
    if (trxCount > 0) {
      const conPagos = cuotasConDetalles[0];
      throw new BadRequestException(
        `La cuota ${conPagos.numeroCuota} tiene pagos reales de caja: no se puede reconstruir el plan.`,
      );
    }
  }
  const conProrroga = credito.cuotas.find(
    (c) =>
      c.extensionId ||
      c.fechaVencimientoProrroga ||
      c.estado === EstadoCuota.PRORROGADA,
  );
  if (conProrroga) {
    throw new BadRequestException(
      `La cuota ${conProrroga.numeroCuota} tiene una prórroga registrada: no se puede reconstruir el plan.`,
    );
  }
  const conMora = credito.cuotas.find((c) => Number(c.montoInteresMora) > 0);
  if (conMora) {
    throw new BadRequestException(
      `La cuota ${conMora.numeroCuota} tiene cargos de mora: no se puede reconstruir el plan.`,
    );
  }
  if (Number(credito.interesCondonado) > 0) {
    throw new BadRequestException(
      'El crédito tiene interés condonado: la reconstrucción no puede repartirlo. Concilie ese valor primero.',
    );
  }
}

/** El plan viejo puede venir descuadrado frente a la cabecera; se devuelve si conciliaba o no. */
function verificarConciliacionActual(credito: CreditoEdicion): boolean {
  const suma = (sel: (c: CreditoEdicion['cuotas'][number]) => number) =>
    pesos(credito.cuotas.reduce((s, c) => s + sel(c), 0));
  const totalPagado = suma((c) => Number(c.montoPagado));
  const saldo = suma((c) => Number(c.monto) - Number(c.montoPagado));
  const capital = suma((c) => Number(c.montoCapital));
  const interes = suma((c) => Number(c.montoInteres));
  return (
    totalPagado === pesos(Number(credito.totalPagado)) &&
    saldo === pesos(Number(credito.saldoPendiente)) &&
    capital === pesos(Number(credito.monto)) &&
    interes === pesos(Number(credito.interesTotal))
  );
}

function filaInstantanea(c: {
  numeroCuota: number;
  monto: number;
  montoCapital: number;
  montoInteres: number;
  montoPagado: number;
  fechaVencimiento: Date;
  fechaVencimientoProrroga?: Date | null;
}) {
  return {
    numeroCuota: c.numeroCuota,
    monto: c.monto,
    montoCapital: c.montoCapital,
    montoInteres: c.montoInteres,
    montoPagado: c.montoPagado,
    fechaVencimiento: c.fechaVencimiento,
    fechaVencimientoProrroga: c.fechaVencimientoProrroga ?? null,
  };
}

function construirInstantaneasReconstruccion(
  credito: CreditoEdicion,
  planCuotas: readonly PlanCuota[],
  estado: EstadoPrestamo,
  saldoFinal: number,
  frecuencia: CreditoEdicion['frecuenciaPago'],
  plazoNuevo: number,
  montoNuevo: number,
  inicialNueva: number,
  tasaNueva: number,
  interesNuevo: number,
): { antes: InstantaneaPlan; despues: InstantaneaPlan } {
  const precio =
    credito.precioVentaArticulo === null
      ? null
      : Number(credito.precioVentaArticulo);
  const base = {
    interes: Number(credito.interesTotal),
    notas: credito.notas,
    plazo: credito.plazoMeses,
    tasa: Number(credito.tasaInteres),
    tipo: credito.tipoAmortizacion,
    fechaInicio: credito.fechaInicio,
    productoId: credito.productoId,
    costoArticulo:
      credito.costoArticulo === null ? null : Number(credito.costoArticulo),
  };
  const despuesBase = { ...base, tasa: tasaNueva, interes: interesNuevo };
  const antes: InstantaneaPlan = {
    ...base,
    monto: Number(credito.monto),
    inicial: Number(credito.cuotaInicial),
    precio,
    saldo: Number(credito.saldoPendiente),
    estado: credito.estado,
    frecuencia: credito.frecuenciaPago,
    fechaPrimerCobro: credito.fechaPrimerCobro,
    cuotas: credito.cuotas.map((c) =>
      filaInstantanea({
        numeroCuota: c.numeroCuota,
        monto: Number(c.monto),
        montoCapital: Number(c.montoCapital),
        montoInteres: Number(c.montoInteres),
        montoPagado: Number(c.montoPagado),
        fechaVencimiento: c.fechaVencimiento,
        fechaVencimientoProrroga: c.fechaVencimientoProrroga,
      }),
    ),
  };
  const despues: InstantaneaPlan = {
    ...despuesBase,
    monto: montoNuevo,
    inicial: inicialNueva,
    precio:
      precio ??
      (credito.tipoPrestamo === 'ARTICULO' ? montoNuevo + inicialNueva : null),
    saldo: saldoFinal,
    estado,
    frecuencia,
    plazo: plazoNuevo,
    fechaPrimerCobro: planCuotas[0]?.fechaVencimiento,
    cuotas: planCuotas.map((c) =>
      filaInstantanea({
        numeroCuota: c.numeroCuota,
        monto: c.monto,
        montoCapital: c.montoCapital,
        montoInteres: c.montoInteres,
        montoPagado: c.montoPagado,
        fechaVencimiento: c.fechaVencimiento,
      }),
    ),
  };
  return { antes, despues };
}

/**
 * Las `fechaPago` del plan viejo son un dato que la reconstrucción no puede
 * borrar: `aplicarAvanceHistorico` deja todas en null salvo la última,
 * porque en la IMPORTACIÓN la única fecha real conocida es la del último
 * abono. Pero aquí el plan viejo ya traía una fecha por cuota abonada y
 * borrarlas todas se veía como «se quitaron las fechas de pago».
 *
 * El plan nuevo tiene otra forma (otro número de cuotas), así que no hay
 * correspondencia cuota a cuota: se traduce por DINERO. Cada cuota nueva
 * con abonado hereda la fecha de la cuota vieja cuyo acumulado de pagos
 * cubre ese mismo tramo — es decir, «cuándo había llegado la plata que la
 * pagó». Las cuotas viejas sin fecha propia heredan la última fecha
 * conocida hacia adelante, así ninguna fecha registrada se pierde y la
 * última abonada sigue llevando la fecha del último pago informado.
 */
function conservarFechasPagoDelPlanAnterior(
  planCuotas: PlanCuota[],
  cuotasViejas: CreditoEdicion['cuotas'],
  fechaUltimoPago: Date | null,
) {
  let acumulado = 0;
  let ultimaFecha: Date | null = null;
  const marcas: { hasta: number; fecha: Date | null }[] = [];
  for (const c of [...cuotasViejas].sort(
    (a, b) => a.numeroCuota - b.numeroCuota,
  )) {
    acumulado += Number(c.montoPagado);
    if (c.fechaPago) ultimaFecha = c.fechaPago;
    marcas.push({ hasta: pesos(acumulado), fecha: ultimaFecha });
  }
  if (!marcas.length) return;

  let acumuladoNuevo = 0;
  let ultimaConAbono: PlanCuota | null = null;
  for (const c of planCuotas) {
    acumuladoNuevo += Number(c.montoPagado);
    if (Number(c.montoPagado) <= 0) continue;
    ultimaConAbono = c;
    const hastaNuevo = pesos(acumuladoNuevo);
    const marca =
      marcas.find((m) => m.hasta >= hastaNuevo) ?? marcas[marcas.length - 1];
    c.fechaPago = marca.fecha;
  }
  if (fechaUltimoPago && ultimaConAbono) {
    ultimaConAbono.fechaPago = fechaUltimoPago;
  }
}

/**
 * Simula o confirma la reconstrucción. Devuelve el mismo resultado que la
 * edición administrativa para que el modal no distinga el origen del plan.
 */
export async function reconstruirPlanHistorico(
  tx: TransaccionPrisma,
  ctx: ContextoReconstruccion,
): Promise<ResultadoEdicionPlan> {
  const {
    id,
    credito,
    entrada,
    cambios,
    calculado,
    actor,
    confirmar,
    hoy,
    ledger,
    generarNumero,
  } = ctx;
  validarCamposDeReconstruccion(cambios, credito);
  await verificarCuotasReemplazables(tx, credito);
  const planAnteriorConciliado = verificarConciliacionActual(credito);
  const sinInicialArticulo =
    credito.tipoPrestamo === 'ARTICULO' && cambios.cuotaInicial === 0;
  const montoNuevo = sinInicialArticulo
    ? entrada.monto
    : pesos(calculado.monto);
  const interesNuevo = pesos(calculado.interesTotal);
  const inicialNueva = sinInicialArticulo ? 0 : Number(credito.cuotaInicial);
  const ajusteVenta: AjusteVentaEdicion | null =
    sinInicialArticulo && Number(credito.cuotaInicial) !== 0
      ? (await resolverAjustesDeCapital(tx, entrada, cambios, ledger))
          .ajusteVenta
      : null;
  const filas = calculado.cuotas as Array<{
    numeroCuota?: number;
    fechaVencimiento: Date;
    monto?: number;
    montoCapital?: number;
    montoInteres?: number;
  }>;
  if (
    filas.length !== cambios.cantidadCuotas ||
    filas.some(
      (c, i) =>
        c.numeroCuota !== i + 1 ||
        !c.fechaVencimiento ||
        ![c.monto, c.montoCapital, c.montoInteres].every(
          (n) => typeof n === 'number' && Number.isFinite(n),
        ),
    )
  ) {
    throw new BadRequestException(
      'El plan calculado no tiene la cantidad de cuotas indicada.',
    );
  }

  const frecuencia = entrada.frecuencia;
  const planCuotas: PlanCuota[] = filas.map((c) => ({
    numeroCuota: c.numeroCuota as number,
    fechaVencimiento: c.fechaVencimiento,
    montoCapital: c.montoCapital as number,
    montoInteres: c.montoInteres as number,
    monto: c.monto as number,
    montoPagado: 0,
    capitalPagado: 0,
    interesPagado: 0,
    estado: 'PENDIENTE',
    fechaPago: null,
  }));

  const totalAbonado = pesos(
    credito.cuotas.reduce((s, c) => s + Number(c.montoPagado), 0),
  );
  const fechasPago = credito.cuotas
    .map((c) => c.fechaPago)
    .filter((f): f is Date => f !== null)
    .map((f) => f.getTime());
  const fechaUltimoPago = fechasPago.length
    ? new Date(Math.max(...fechasPago))
    : null;

  const avance = aplicarAvanceHistorico(
    planCuotas,
    0,
    totalAbonado,
    fechaUltimoPago,
  );
  if (avance.montoNoAplicado > 0) {
    throw new BadRequestException(
      'El dinero abonado supera el total del plan reconstruido: aumente el número de cuotas o concilie el abonado.',
    );
  }
  conservarFechasPagoDelPlanAnterior(
    planCuotas,
    credito.cuotas,
    fechaUltimoPago,
  );
  const totalPlan = pesos(planCuotas.reduce((s, c) => s + c.monto, 0));
  const saldoFinal = pesos(totalPlan - avance.totalPagado);
  const saldoEsperado = pesos(
    Number(credito.saldoPendiente) +
      (montoNuevo - Number(credito.monto)) +
      (interesNuevo - Number(credito.interesTotal)),
  );
  if (planAnteriorConciliado && saldoFinal !== saldoEsperado) {
    throw new BadRequestException(
      'El saldo resultante no coincide con el registrado. Revise los soportes antes de reconstruir el plan.',
    );
  }
  const estado = resolverEstadoPrestamoImportado(
    planCuotas,
    saldoFinal,
    new Date(`${hoy}T23:59:59-05:00`),
  ) as EstadoPrestamo;

  // El plazo acompaña a la nueva forma del plan: si el usuario no lo envió
  // explícito se deriva de cuotas y frecuencia, para que el registro no
  // quede con el plazo viejo.
  const plazoNuevo = plazoMesesPersistido(
    cambios.plazoMeses ?? derivarPlazoMeses(planCuotas.length, frecuencia),
  );

  const tasaNueva =
    credito.tipoPrestamo === 'ARTICULO'
      ? 0
      : (cambios.tasaInteres ?? Number(credito.tasaInteres));
  const { antes, despues } = construirInstantaneasReconstruccion(
    credito,
    planCuotas,
    estado,
    saldoFinal,
    frecuencia,
    plazoNuevo,
    montoNuevo,
    inicialNueva,
    tasaNueva,
    interesNuevo,
  );
  const huella = huellaSnapshot({
    id,
    version: credito.version,
    antes,
    despues,
    ajusteVenta,
    reconstruccionPlan: true,
    totalesPagados: [
      credito.totalPagado,
      credito.capitalPagado,
      credito.interesPagado,
      credito.interesMoraPagado,
    ],
    cuotas: credito.cuotas.map((c) => [
      c.id,
      c._count.detallesPago,
      c.estado,
      c.fechaPago,
      c.extensionId,
      Number(c.montoInteresMora),
    ]),
  });

  const resultado: ResultadoEdicionPlan = {
    huella,
    interesTotal: interesNuevo,
    totalFinal:
      montoNuevo +
      interesNuevo -
      Number(credito.interesCondonado),
    ajusteCartera: null,
    ajusteVenta,
    cambioArticulo: null,
    ajusteCorreccion: null,
    estadoPropuesto: estado,
    cuotaProyectada: planCuotas[0]?.monto ?? null,
    plazoInteresMeses: calculado.plazoInteresMeses,
    cuotas: despues.cuotas,
    cuotasConservadas: 0,
    saldoPendiente: saldoFinal,
    correccionesCuotas: [],
    excedente: {
      total: 0,
      remanentes: [],
      saldoAFavor: 0,
    },
  };
  if (!confirmar) return resultado;

  if (confirmar.huella !== huella) {
    throw new ConflictException(
      'El crédito cambió después de la simulación. Revise el nuevo plan antes de guardar.',
    );
  }
  if (
    !confirmar.autorizaAjusteCartera ||
    confirmar.tipoCambio !== 'CORRECCION'
  ) {
    throw new BadRequestException(
      'La reconstrucción del plan reemplaza todas las cuotas: autorícela como corrección de datos antes de guardar.',
    );
  }

  if (ajusteVenta) {
    await registrarAjusteVentaContable(
      tx,
      id,
      credito,
      actor,
      ajusteVenta,
      ledger,
      generarNumero,
    );
  }
  await tx.ajusteCuota?.updateMany?.({
    where: { prestamoId: id },
    data: { cuotaOrigenId: null, cuotaDestinoId: null },
  });
  await tx.cuota.deleteMany({ where: { prestamoId: id } });
  await tx.cuota.createMany({
    data: planCuotas.map((c) => ({
      prestamoId: id,
      numeroCuota: c.numeroCuota,
      fechaVencimiento: c.fechaVencimiento,
      monto: c.monto,
      montoCapital: c.montoCapital,
      montoInteres: c.montoInteres,
      estado: ESTADO_POR_CUOTA[c.estado],
      montoPagado: c.montoPagado,
      fechaPago: c.fechaPago,
    })),
  });
  await tx.prestamo.update({
    where: { id, version: credito.version, eliminadoEn: null },
    data: {
      ...(sinInicialArticulo
        ? { monto: montoNuevo, cuotaInicial: 0 }
        : montoNuevo !== pesos(Number(credito.monto))
          ? { monto: montoNuevo }
          : {}),
      ...(interesNuevo !== pesos(Number(credito.interesTotal))
        ? { interesTotal: interesNuevo }
        : {}),
      cantidadCuotas: planCuotas.length,
      frecuenciaPago: frecuencia,
      plazoMeses: plazoNuevo,
      ...(credito.tipoPrestamo !== 'ARTICULO' &&
      cambios.tasaInteres !== undefined &&
      cambios.tasaInteres !== Number(credito.tasaInteres)
        ? { tasaInteres: cambios.tasaInteres }
        : {}),
      fechaPrimerCobro: planCuotas[0]?.fechaVencimiento,
      fechaFin: planCuotas.at(-1)?.fechaVencimiento ?? credito.fechaFin,
      saldoPendiente: saldoFinal,
      totalPagado: avance.totalPagado,
      capitalPagado: avance.capitalPagado,
      interesPagado: avance.interesPagado,
      estado,
      notas: cambios.notas,
      version: { increment: 1 },
      estadoSincronizacion: 'PENDIENTE' as const,
    },
  });
  await recalcularResumenMoraCliente(tx, credito.clienteId);
  await anexarSeguimientoPrestamo(tx, id, {
    autorId: actor.id,
    accion: 'Plan del crédito reconstruido (histórico)',
    detalle: confirmar.motivo,
  });
  const json = (data: unknown) =>
    structuredClone(data) as Prisma.InputJsonValue;
  await tx.registroAuditoria.create({
    data: {
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      accion: 'RECONSTRUIR_PLAN_HISTORICO',
      entidad: 'Prestamo',
      entidadId: id,
      valoresAnteriores: json(antes),
      valoresNuevos: json(despues),
      cambios: {
        motivo: confirmar.motivo,
        tipoCambio: confirmar.tipoCambio,
        cantidadCuotasAnterior: credito.cantidadCuotas,
        cantidadCuotasNueva: planCuotas.length,
        totalAbonado: totalAbonado,
        saldoFinal,
        // Detalle completo para la revisión posterior: la instantánea de la
        // huella no guarda estado ni fechaPago por cuota.
        cuotasAnteriores: credito.cuotas.map((c) => ({
          id: c.id,
          numeroCuota: c.numeroCuota,
          estado: c.estado,
          monto: Number(c.monto),
          montoCapital: Number(c.montoCapital),
          montoInteres: Number(c.montoInteres),
          montoPagado: Number(c.montoPagado),
          fechaVencimiento: c.fechaVencimiento,
          fechaVencimientoProrroga: c.fechaVencimientoProrroga,
          fechaPago: c.fechaPago,
        })),
        cuotasNuevas: planCuotas.map((c) => ({
          numeroCuota: c.numeroCuota,
          estado: c.estado,
          monto: c.monto,
          montoCapital: c.montoCapital,
          montoInteres: c.montoInteres,
          montoPagado: c.montoPagado,
          fechaVencimiento: c.fechaVencimiento,
          fechaPago: c.fechaPago,
        })),
      },
    },
  });
  return resultado;
}
