import { BadRequestException, ConflictException } from '@nestjs/common';
import { EstadoCuota, EstadoPrestamo, Prisma } from '@prisma/client';
import type { LedgerService } from '../accounting/ledger.service';
import type { UsuarioAutenticado } from '../common/types';
import { huellaSnapshot } from '../importaciones/preparacion/calendario-historico';
import { getBogotaDayKey } from '../utils/date-utils';
import { recalcularResumenMoraCliente } from './mora.service';
import type { TransaccionPrisma } from '../prisma/prisma.service';
import type {
  CreditoEdicion,
  ResultadoEdicionPlan,
} from './editar-plan-administrativo';
import type {
  ConfirmarPlanAdministrativoDto,
  EditarPlanAdministrativoDto,
} from './dto/editar-plan-administrativo.dto';

export const RECIBO_HISTORICO = 'RECIBO_HISTORICO';

type Recibo = {
  id: string;
  numero: number;
  aplicado: number;
  recibido: number;
};

/** Reconstruye únicamente la procedencia del dinero ya aplicado; no crea recaudo. */
export function vincularRecibosHistoricos(cuotas: readonly Recibo[]) {
  const origenes = cuotas
    .filter((c) => c.recibido > c.aplicado)
    .map((c) => ({ id: c.id, disponible: c.recibido - c.aplicado }));
  const enlaces: {
    cuotaOrigenId: string;
    cuotaDestinoId: string;
    monto: number;
  }[] = [];
  for (const destino of cuotas.filter((c) => c.aplicado > c.recibido)) {
    let falta = destino.aplicado - destino.recibido;
    for (const origen of origenes) {
      const monto = Math.min(falta, origen.disponible);
      if (monto <= 0) continue;
      enlaces.push({
        cuotaOrigenId: origen.id,
        cuotaDestinoId: destino.id,
        monto,
      });
      origen.disponible -= monto;
      falta -= monto;
    }
    if (falta !== 0)
      throw new BadRequestException(
        'Los recibos no concilian con el capital aplicado.',
      );
  }
  if (origenes.some((o) => o.disponible !== 0)) {
    throw new BadRequestException(
      'Los recibos no concilian con el capital aplicado.',
    );
  }
  return enlaces;
}

/** Proyección de cobertura, no de recibos: reconoce cada importe en origen
 * y cubre el remanente de obligaciones en orden. No altera el valor pactado. */
export function proyectarCoberturaHistorica<
  T extends Recibo & { obligacion: number },
>(cuotas: readonly T[], total: number) {
  const plan = cuotas.map((c) => ({
    ...c,
    aplicado: Math.min(c.recibido, c.obligacion),
  }));
  let restante = total - plan.reduce((s, c) => s + c.aplicado, 0);
  return plan.map((c) => {
    const extra = Math.min(restante, c.obligacion - c.aplicado);
    restante -= extra;
    return { ...c, aplicado: c.aplicado + extra };
  });
}

export async function conciliarRecibosHistoricos(
  tx: TransaccionPrisma,
  credito: CreditoEdicion,
  cambios: EditarPlanAdministrativoDto,
  actor: UsuarioAutenticado,
  confirmar?: ConfirmarPlanAdministrativoDto,
  ledger?: Pick<LedgerService, 'registrarAsiento'>,
): Promise<ResultadoEdicionPlan | null> {
  const correcciones = cambios.correccionesCuotas ?? [];
  if (
    !credito.cargaHistoricaEn ||
    credito.tipoPrestamo !== 'ARTICULO' ||
    !correcciones.some((c) => c.montoPagado !== undefined)
  )
    return null;
  const ajustes = await tx.ajusteCuota.findMany({
    where: { prestamoId: credito.id },
    orderBy: { id: 'asc' },
  });
  const tieneConciliacion = ajustes.some(
    (a) => a.tratamiento === RECIBO_HISTORICO,
  );
  const noAdmiteConciliacion = () => {
    if (
      tieneConciliacion &&
      correcciones.some(
        (c) =>
          c.montoPagado !== undefined &&
          ajustes.some(
            (a) =>
              a.tratamiento === RECIBO_HISTORICO &&
              (a.cuotaOrigenId === c.cuotaId || a.cuotaDestinoId === c.cuotaId),
          ),
      )
    ) {
      throw new ConflictException(
        'Estos recibos históricos están conciliados. No cambie su aplicación mediante una edición de obligaciones o pagos posteriores.',
      );
    }
    return null;
  };
  if (
    Object.keys(cambios).some(
      (k) =>
        ![
          'version',
          'correccionesCuotas',
          'huella',
          'motivo',
          'tipoCambio',
          'autorizaAjusteCartera',
        ].includes(k),
    )
  )
    return noAdmiteConciliacion();
  const porId = new Map(correcciones.map((c) => [c.cuotaId, c]));
  if (
    porId.size !== correcciones.length ||
    correcciones.some((c) => !credito.cuotas.some((q) => q.id === c.cuotaId))
  )
    return null;
  if (
    credito.cuotas.some((q) => {
      const c = porId.get(q.id);
      return (
        q._count.detallesPago > 0 ||
        q.extensionId ||
        Number(q.montoInteres) !== 0 ||
        Number(q.montoInteresMora) !== 0 ||
        (c &&
          (c.montoCapital !== Number(q.montoCapital) ||
            c.montoInteres !== 0 ||
            (c.montoInteresMora ?? 0) !== 0))
      );
    }) ||
    Number(credito.interesTotal) !== 0 ||
    Number(credito.interesMoraPagado) !== 0 ||
    Number(credito.interesPagado) !== 0 ||
    Number(credito.interesCondonado) !== 0
  )
    return noAdmiteConciliacion();

  const cobertura = credito.cuotas.reduce(
    (s, q) => s + Number(q.montoPagado),
    0,
  );
  if (
    cobertura !== Number(credito.capitalPagado) ||
    cobertura !== Number(credito.monto) - Number(credito.saldoPendiente) ||
    credito.cuotas.reduce((s, q) => s + Number(q.monto), 0) !==
      Number(credito.monto)
  )
    return noAdmiteConciliacion();
  if (
    ajustes.some(
      (a) =>
        !['SALDO_FAVOR', 'CAPITAL', RECIBO_HISTORICO].includes(a.tratamiento) ||
        (a.tratamiento === 'CAPITAL' && a.journalEntryId) ||
        a.pagoOrigenId ||
        a.transaccionId ||
        Number(a.montoInteres) ||
        Number(a.montoInteresMora),
    )
  )
    throw new ConflictException(
      'Existen ajustes históricos con efectos contables o pagos asociados. No se puede redistribuir estos recibos sin conciliarlos.',
    );
  const sinOrigen = ajustes.some(
    (a) =>
      !a.cuotaOrigenId || (a.tratamiento === 'CAPITAL' && !a.cuotaDestinoId),
  );
  if (
    sinOrigen &&
    credito.cuotas.some(
      (q) =>
        (Number(q.montoPagado) > 0 ||
          ajustes.some(
            (a) => a.cuotaOrigenId === q.id || a.cuotaDestinoId === q.id,
          )) &&
        porId.get(q.id)?.montoPagado === undefined,
    )
  ) {
    throw new BadRequestException(
      'Existen excedentes antiguos sin cuota de origen. Incluya en el lote todos los recibos de las cuotas abonadas o relacionadas con esos ajustes para poder conciliarlos.',
    );
  }
  let filas = credito.cuotas.map((q) => {
    const aplicado = Number(q.montoPagado);
    const enviado = ajustes
      .filter((a) => a.cuotaOrigenId === q.id)
      .reduce((s, a) => s + Number(a.monto), 0);
    const recibido = ajustes
      .filter((a) => a.cuotaDestinoId === q.id)
      .reduce((s, a) => s + Number(a.monto), 0);
    const anterior = aplicado + enviado - recibido;
    return {
      id: q.id,
      numero: q.numeroCuota,
      aplicado,
      obligacion: Number(q.monto),
      anterior,
      recibido: porId.get(q.id)?.montoPagado ?? anterior,
    };
  });
  const total = filas.reduce((s, q) => s + q.recibido, 0);
  const hayExceso = filas.some(
    (q) =>
      q.recibido > Number(credito.cuotas.find((c) => c.id === q.id)!.monto),
  );
  const cambiaSaldo = total !== cobertura;
  const loteCompleto = credito.cuotas.every(
    (q) =>
      (Number(q.montoPagado) === 0 &&
        !ajustes.some(
          (a) => a.cuotaOrigenId === q.id || a.cuotaDestinoId === q.id,
        )) ||
      porId.get(q.id)?.montoPagado !== undefined,
  );
  const conciliaImportes = (hayExceso || ajustes.length > 0) && loteCompleto;
  if (total !== cobertura) {
    // Un recibo superior a la cuota junto a cobertura histórica posterior puede
    // estar contando dos veces la cascada de importación. No adivinar.
    const origenesNuevos = filas.filter(
      (q) => q.recibido > q.aplicado && q.recibido > q.anterior,
    );
    const posteriorSinRevisar = origenesNuevos.some((q) =>
      filas.some(
        (d) => d.numero > q.numero && d.aplicado > 0 && !porId.has(d.id),
      ),
    );
    if (
      !conciliaImportes &&
      ((hayExceso && posteriorSinRevisar) ||
        sinOrigen ||
        ajustes.some((a) => a.tratamiento === RECIBO_HISTORICO) ||
        (ajustes.length > 0 && Number(credito.totalPagado) !== cobertura))
    ) {
      throw new BadRequestException(
        'Los recibos no concilian con el saldo registrado. Incluya las cuotas posteriores que contienen abonos distribuidos al importar y corrija sus recibos a cero solo si no hubo un pago independiente. No se incrementará el dinero recibido por duplicado.',
      );
    }
    if (!conciliaImportes) return null;
    if (total < 0 || total > Number(credito.monto)) {
      throw new BadRequestException(
        'Los recibos históricos no pueden superar la obligación financiada.',
      );
    }
  }
  if (!hayExceso && !ajustes.length) return null;
  if (await tx.pago.count({ where: { prestamoId: credito.id } })) {
    throw new ConflictException('El crédito tiene pagos registrados. Concilie esos movimientos desde el historial antes de redistribuir sus recibos históricos.');
  }
  if (filas.some((q) => !Number.isSafeInteger(q.recibido) || q.recibido < 0)) {
    throw new BadRequestException(
      'Los recibos deben ser valores enteros no negativos.',
    );
  }
  if (cambiaSaldo) filas = proyectarCoberturaHistorica(filas, total);
  const saldoFinal = Number(credito.monto) - total;
  const hoy = getBogotaDayKey();
  const estadoCuota = (
    q: CreditoEdicion['cuotas'][number],
    aplicado: number,
  ) => {
    if (aplicado >= Number(q.monto)) return EstadoCuota.PAGADA;
    if (getBogotaDayKey(q.fechaVencimientoProrroga ?? q.fechaVencimiento) < hoy)
      return EstadoCuota.VENCIDA;
    return aplicado > 0 ? EstadoCuota.PARCIAL : EstadoCuota.PENDIENTE;
  };
  const porCuota = new Map(filas.map((c) => [c.id, c]));
  const estadoFinal = !cambiaSaldo
    ? credito.estado
    : saldoFinal === 0
      ? EstadoPrestamo.PAGADO
      : credito.cuotas.some(
            (q) =>
              estadoCuota(q, porCuota.get(q.id)!.aplicado) ===
              EstadoCuota.VENCIDA,
          )
        ? EstadoPrestamo.EN_MORA
        : EstadoPrestamo.ACTIVO;
  const enlaces = vincularRecibosHistoricos(filas);
  const viejosContables = ajustes.filter(
    (a) => a.tratamiento === 'SALDO_FAVOR' && a.journalEntryId,
  );
  const asientos = await tx.journalEntry.findMany({
    where: {
      id: { in: [...new Set(viejosContables.map((a) => a.journalEntryId!))] },
    },
    include: { lines: true },
    orderBy: { id: 'asc' },
  });
  // Solo se revierte el asiento identificado por el ajuste, nunca otros
  // movimientos del crédito. Los asientos de caja no se admiten aquí.
  for (const a of asientos) {
    const totalAjustes = viejosContables
      .filter((x) => x.journalEntryId === a.id)
      .reduce((s, x) => s + Number(x.monto), 0);
    const debito = a.lines.reduce((s, l) => s + Number(l.debitAmount), 0);
    const creditoTotal = a.lines.reduce(
      (s, l) => s + Number(l.creditAmount),
      0,
    );
    if (
      a.referenceId !== credito.id ||
      a.referenceType !== 'AJUSTE' ||
      debito !== totalAjustes ||
      creditoTotal !== totalAjustes ||
      a.lines.some(
        (l) =>
          l.cajaId ||
          !(
            (l.accountCode === '1.3.1' && Number(l.creditAmount) === 0) ||
            (l.accountCode === '2.4' && Number(l.debitAmount) === 0)
          ),
      )
    ) {
      throw new ConflictException(
        'El excedente anterior tiene un asiento que requiere conciliación contable explícita.',
      );
    }
  }
  if (
    asientos.length !==
    new Set(viejosContables.map((a) => a.journalEntryId)).size
  )
    throw new ConflictException('Falta el asiento del excedente anterior.');
  if (cambiaSaldo) {
    // Una corrección de recibos anteriores al sistema no es un recaudo nuevo.
    // Si hay otro asiento o movimiento asociado a la obligación, no se altera
    // su saldo contable sin una conciliación explícita.
    const [otrosAsientos, movimientos] = await Promise.all([
      tx.journalEntry.count({
        where: {
          referenceId: credito.id,
          id: { notIn: asientos.map((a) => a.id) },
        },
      }),
      tx.transaccion.count({ where: { referenciaId: credito.id } }),
    ]);
    if (otrosAsientos || movimientos)
      throw new ConflictException(
        'El crédito tiene otros movimientos contabilizados. Concilie el ajuste de saldo antes de modificar los recibos históricos.',
      );
  }
  const huella = huellaSnapshot({
    id: credito.id,
    version: credito.version,
    saldo: credito.saldoPendiente,
    saldoFinal,
    estadoFinal,
    total: credito.totalPagado,
    filas,
    ajustes,
    enlaces,
    asientos,
  });
  const cuotas = credito.cuotas.map((q) => ({
    numeroCuota: q.numeroCuota,
    monto: Number(q.monto),
    montoCapital: Number(q.montoCapital),
    montoInteres: 0,
    montoPagado: porCuota.get(q.id)!.aplicado,
    fechaVencimiento: q.fechaVencimiento,
    fechaVencimientoProrroga: q.fechaVencimientoProrroga,
  }));
  const correccionesCuotas = filas
    .filter((q) => q.anterior !== q.recibido)
    .map((q) => {
      const monto = Number(credito.cuotas.find((c) => c.id === q.id)!.monto);
      const datos = {
        monto,
        montoCapital: monto,
        montoInteres: 0,
        montoInteresMora: 0,
      };
      return {
        cuotaId: q.id,
        numeroCuota: q.numero,
        antes: { ...datos, montoPagado: q.anterior },
        despues: { ...datos, montoPagado: q.recibido },
      };
    });
  const resultado = {
    huella,
    interesTotal: 0,
    totalFinal: Number(credito.monto),
    ajusteCartera: null,
    ajusteVenta: null,
    cambioArticulo: null,
    ajusteCorreccion: null,
    estadoPropuesto: estadoFinal,
    cuotaProyectada: null,
    plazoInteresMeses: null,
    cuotas,
    cuotasConservadas: cuotas.length,
    saldoPendiente: saldoFinal,
    correccionesCuotas,
    excedente: { total: 0, remanentes: [], saldoAFavor: 0 },
    recibosHistoricosConciliados: total,
  };
  if (!confirmar) return resultado;
  if (confirmar.huella !== huella)
    throw new ConflictException(
      'El crédito cambió después de la simulación. Revise nuevamente.',
    );
  if (!confirmar.autorizaAjusteCartera || confirmar.tipoCambio !== 'CORRECCION')
    throw new BadRequestException(
      'Confirme la corrección de los recibos históricos.',
    );
  if (
    tieneConciliacion &&
    ajustes.every((a) => a.tratamiento === RECIBO_HISTORICO) &&
    !correccionesCuotas.length &&
    Number(credito.totalPagado) === total
  )
    return resultado;
  if (asientos.length && !ledger)
    throw new ConflictException(
      'No está disponible la reversión contable del excedente anterior.',
    );
  const reversas: string[] = [];
  for (const a of asientos) {
    const previa = await tx.journalEntry.findFirst({
      where: { referenceType: 'AJUSTE', referenceId: `REVERSA:${a.id}` },
    });
    if (previa)
      throw new ConflictException(
        'El asiento del excedente ya fue reversado. Revise la conciliación.',
      );
    const reversa = await ledger!.registrarAsiento(
      {
        referenceType: 'AJUSTE',
        referenceId: `REVERSA:${a.id}`,
        description:
          'Conciliación de recibos históricos: reversión del excedente duplicado',
        createdBy: actor.id,
        lines: a.lines.map((l) => ({
          accountCode: l.accountCode,
          debitAmount: Number(l.creditAmount),
          creditAmount: Number(l.debitAmount),
        })),
      },
      tx,
    );
    reversas.push(reversa.id);
  }
  // Son proyecciones de la aplicación histórica, no pagos ni recibos.
  // Se archivan íntegramente en la auditoría antes de reemplazar sus enlaces.
  await tx.registroAuditoria.create({
    data: {
      usuarioId: actor.id,
      rolUsuario: actor.rol,
      accion: 'CONCILIAR_RECIBOS_HISTORICOS',
      entidad: 'Prestamo',
      entidadId: credito.id,
      valoresAnteriores: JSON.parse(
        JSON.stringify({
          totalPagado: credito.totalPagado,
          capitalPagado: credito.capitalPagado,
          saldoPendiente: credito.saldoPendiente,
          estado: credito.estado,
          ajustes,
          cuotas: credito.cuotas.map((q) => ({
            id: q.id,
            aplicado: q.montoPagado,
            estado: q.estado,
            fechaPago: q.fechaPago,
          })),
          filas: filas.map((q) => ({ id: q.id, recibido: q.anterior })),
        }),
      ) as Prisma.InputJsonValue,
      valoresNuevos: {
        totalPagado: total,
        capitalPagado: total,
        saldoPendiente: saldoFinal,
        estado: estadoFinal,
        cobertura: filas.map((q) => ({ id: q.id, aplicado: q.aplicado })),
        recibos: filas.map((q) => ({ id: q.id, recibido: q.recibido })),
        enlaces,
        reversas,
      },
      cambios: {
        motivo: confirmar.motivo,
        saldoAnterior: Number(credito.saldoPendiente),
        saldoPendiente: saldoFinal,
      },
    },
  });
  if (ajustes.length)
    await tx.ajusteCuota.deleteMany({
      where: { id: { in: ajustes.map((a) => a.id) } },
    });
  if (enlaces.length)
    await tx.ajusteCuota.createMany({
      data: enlaces.map((e) => ({
        ...e,
        prestamoId: credito.id,
        montoCapital: e.monto,
        tratamiento: RECIBO_HISTORICO,
        creadoPorId: actor.id,
      })),
    });
  await tx.prestamo.update({
    where: { id: credito.id, version: credito.version },
    data: {
      totalPagado: total,
      capitalPagado: total,
      saldoPendiente: saldoFinal,
      estado: estadoFinal,
      version: { increment: 1 },
      estadoSincronizacion: 'PENDIENTE',
    },
  });
  // Una cuota cubierta mediante la distribución importada no es un recibo.
  if (cambiaSaldo) {
    for (const q of credito.cuotas) {
      const fila = porCuota.get(q.id)!;
      await tx.cuota.update({
        where: { id: q.id },
        data: {
          montoPagado: fila.aplicado,
          estado: estadoCuota(q, fila.aplicado),
          ...(fila.recibido === 0 ? { fechaPago: null } : {}),
        },
      });
    }
    await recalcularResumenMoraCliente(tx, credito.clienteId);
  }
  await tx.cuota.updateMany({
    where: {
      id: {
        in: filas
          .filter((q) => q.recibido === 0 && q.aplicado > 0)
          .map((q) => q.id),
      },
    },
    data: { fechaPago: null },
  });
  return resultado;
}
