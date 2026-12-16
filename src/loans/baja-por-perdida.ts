import { randomUUID } from 'crypto';
import { TipoTransaccion } from '@prisma/client';
import type { TransaccionPrisma } from '../prisma/prisma.service';
import type { JournalLineDto, LedgerService } from '../accounting/ledger.service';
import { recalcularResumenMoraCliente } from './mora.service';

const generarNumeroTransaccion = (prefix = 'TRX') =>
  `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`;

type PrestamoParaBaja = {
  id: string;
  numeroPrestamo: string;
  tipoPrestamo: string;
  clienteId: string;
  saldoPendiente: unknown;
};

/**
 * Reversa el impacto contable de la venta de un crédito de artículo al
 * archivar el crédito como pérdida: devuelve la inicial a la caja, saca la
 * cartera financiada de 1.3.1 y deshace costo/venta (1.5 contra 5.1).
 * Idempotente por `ARCHIVO:<prestamoId>`: una segunda llamada no duplica.
 */
export async function reversarImpactoContableArticuloArchivado(
  tx: TransaccionPrisma,
  prestamo: { id: string; numeroPrestamo: string; tipoPrestamo: string },
  userId: string,
  ledgerService: LedgerService,
) {
  if (String(prestamo.tipoPrestamo || '').toUpperCase() !== 'ARTICULO')
    return;

  const asientoVenta = await tx.journalEntry.findFirst({
    where: {
      referenceType: 'VENTA_ARTICULO',
      referenceId: prestamo.id,
    },
    include: { lines: true },
  });

  if (!asientoVenta?.id) return;

  const asientoReverso = await tx.journalEntry.findFirst({
    where: {
      referenceType: 'AJUSTE',
      referenceId: `ARCHIVO:${prestamo.id}`,
    },
    select: { id: true },
  });

  if (asientoReverso?.id) return;

  const linesOriginales = asientoVenta.lines || [];
  const cajaLine = linesOriginales.find((line) => line.cajaId);
  const cuotaInicial = linesOriginales
    .filter((line) => line.cajaId)
    .reduce((sum: number, line) => {
      return (
        sum + Number(line.debitAmount || 0) - Number(line.creditAmount || 0)
      );
    }, 0);
  const precioVenta = linesOriginales
    .filter((line) => String(line.accountCode || '').startsWith('3.'))
    .reduce((sum: number, line) => {
      return (
        sum + Number(line.creditAmount || 0) - Number(line.debitAmount || 0)
      );
    }, 0);
  const montoFinanciado = linesOriginales
    .filter((line) => String(line.accountCode || '') === '1.3.1')
    .reduce((sum: number, line) => {
      return (
        sum + Number(line.debitAmount || 0) - Number(line.creditAmount || 0)
      );
    }, 0);
  const costoArticulo = linesOriginales
    .filter((line) => String(line.accountCode || '') === '5.1')
    .reduce((sum: number, line) => {
      return (
        sum + Number(line.debitAmount || 0) - Number(line.creditAmount || 0)
      );
    }, 0);

  const trxCuotaInicial =
    cuotaInicial > 0
      ? await tx.transaccion.findFirst({
          where: {
            tipo: TipoTransaccion.INGRESO,
            tipoReferencia: 'CUOTA_INICIAL',
            referenciaId: prestamo.id,
          },
          select: { id: true, cajaId: true },
        })
      : null;
  const cajaId = cajaLine?.cajaId || trxCuotaInicial?.cajaId;

  if (cuotaInicial > 0 && cajaId) {
    await tx.transaccion.create({
      data: {
        numeroTransaccion: generarNumeroTransaccion('REV'),
        cajaId,
        tipo: TipoTransaccion.EGRESO,
        monto: cuotaInicial,
        descripcion: `Reverso cuota inicial por archivo crédito artículo #${prestamo.numeroPrestamo}`,
        creadoPorId: userId,
        tipoReferencia: 'REVERSO_CUOTA_INICIAL',
        referenciaId: prestamo.id,
      },
    });
  }

  const lines: JournalLineDto[] = [];
  if (precioVenta > 0) {
    lines.push({ accountCode: '3.4', debitAmount: precioVenta });
  }
  if (cuotaInicial > 0 && cajaId) {
    lines.push({
      accountCode: cajaLine?.accountCode || '1.1.1',
      creditAmount: cuotaInicial,
      cajaId,
      cajaDelta: -cuotaInicial,
    });
  }
  if (montoFinanciado > 0) {
    lines.push({ accountCode: '1.3.1', creditAmount: montoFinanciado });
  }
  if (costoArticulo > 0) {
    lines.push(
      { accountCode: '1.5', debitAmount: costoArticulo },
      { accountCode: '5.1', creditAmount: costoArticulo },
    );
  }

  if (lines.length >= 2) {
    await ledgerService.registrarAsiento(
      {
        referenceType: 'AJUSTE',
        referenceId: `ARCHIVO:${prestamo.id}`,
        description: `Reverso venta de artículo por archivo de crédito #${prestamo.numeroPrestamo}`,
        createdBy: userId,
        lines,
      },
      tx,
    );
  }
}

/**
 * Efectos contables y de riesgo de dar un crédito de baja como pérdida.
 * Es el MISMO conjunto para los tres caminos que llegan a PERDIDA:
 * `archiveLoan`, `deleteLoan` y la aprobación BAJA_POR_PERDIDA. Antes cada
 * uno hacía una parte distinta y el riesgo del cliente quedaba viejo.
 *
 * - ARTICULO: reversa la venta (inicial a caja, cartera, costo/venta).
 * - Dinero: castigo de cartera 1.3.1 contra castigo, solo si hay saldo.
 * - Riesgo: el crédito sale del cálculo de mora en la misma transacción.
 */
export async function aplicarEfectosBajaPorPerdida(
  tx: TransaccionPrisma,
  prestamo: PrestamoParaBaja,
  actorId: string,
  ledgerService: LedgerService,
) {
  await reversarImpactoContableArticuloArchivado(
    tx,
    prestamo,
    actorId,
    ledgerService,
  );

  if (String(prestamo.tipoPrestamo || '').toUpperCase() !== 'ARTICULO') {
    const castigoPrevio = await tx.journalEntry.findFirst({
      where: { referenceType: 'CASTIGO_CARTERA', referenceId: prestamo.id },
      select: { id: true },
    });
    const saldo = Number(prestamo.saldoPendiente);
    if (!castigoPrevio?.id && saldo > 0) {
      await ledgerService.registrarBajaCartera(
        { prestamoId: prestamo.id, monto: saldo, createdBy: actorId },
        tx,
      );
    }
  }

  await recalcularResumenMoraCliente(tx, prestamo.clienteId);
}
