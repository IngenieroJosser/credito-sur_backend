/*
 * Diagnostica (y opcionalmente revierte) el impacto en caja/stock de créditos
 * creados con fechaInicio pasada (registro retroactivo) que NO fueron marcados
 * como cartera previa y por eso movieron caja/saldos al momento de crearse.
 *
 * Contexto (medido sobre backup 2026-12-21): ART-000001/000002/000006 fueron
 * creados hoy con fechaInicio antigua (2026-10/11/08) y generaron transacción
 * de "Cuota inicial crédito artículo" fechada en la fechaInicio (pasada),
 * afectando saldo de caja y (al crearse) stock/contabilidad.
 *
 * Qué hace --aplicar (solo los IDs/números indicados):
 *  - verifica que el crédito calce (fechaInicio < día de creación, sin
 *    cargaHistoricaEn, sin pagos/reversiones) y localiza sus transacciones
 *    automáticas (CUOTA_INICIAL/PRESTAMO por referenciaId=prestamo.id).
 *  - revierte el saldoActual de la caja por el monto de esas transacciones,
 *    elimina las transacciones y los asientos contables automáticos del
 *    desembolso/venta (referenceId=prestamo.id) y marca cargaHistoricaEn.
 *  - repone stock del producto (cantidadProducto) para créditos ARTICULO.
 *  - NO toca créditos con fechaInicio >= día de creación ni cartera previa.
 *
 * Uso:
 *   # 1. Solo lectura (diagnóstico)
 *   DATABASE_URL=... npx ts-node --transpile-only \
 *     scripts/revertir-impacto-caja-creditos-retroactivos.ts --diagnostico
 *
 *   # 2. Aplicar a IDs concretos (revisados en el diagnóstico)
 *   DATABASE_URL=... npx ts-node --transpile-only \
 *     scripts/revertir-impacto-caja-creditos-retroactivos.ts --aplicar \
 *     --ids ART-000001,ART-000002,ART-000006 --motivo "Carga retroactiva: no debió mover caja"
 *
 * Opciones:
 *   --creado-desde YYYY-MM-DD   (default: hoy Bogotá) filtra préstamos creados desde
 *   --creado-hasta YYYY-MM-DD   (default: creado-desde) filtra préstamos creados hasta
 *   --ids <lista|@archivo>      limitar a estos préstamos (id o numeroPrestamo)
 *   --salida <ruta.json>        escribe el informe
 */
import 'dotenv/config';
const { leerPrivado, reservarSalida } = require('./archivos-privados');
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

type Modo = 'diagnostico' | 'aplicar';

function hoyBogotaKey(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function dayKeyBogota(value: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value);
}

function leerIds(bruto: string | undefined): string[] {
  if (!bruto) return [];
  let texto = bruto;
  if (bruto.startsWith('@')) texto = leerPrivado(bruto.slice(1), '.txt', 1024 * 1024).toString('utf8');
  const ids = texto
    .replace(/^\uFEFF/, '')
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (!ids.length) throw new Error('La lista de créditos está vacía.');
  return [...new Set(ids)];
}

function inicioDiaBogota(key: string): Date {
  return new Date(`${key}T00:00:00-05:00`);
}
function finDiaBogota(key: string): Date {
  return new Date(`${key}T23:59:59.999-05:00`);
}

let salida: { escribir: (texto: string) => void; cerrar: () => void } | undefined;

async function main() {
  const { values } = parseArgs({
    options: {
      diagnostico: { type: 'boolean', default: false },
      aplicar: { type: 'boolean', default: false },
      ids: { type: 'string' },
      'creado-desde': { type: 'string' },
      'creado-hasta': { type: 'string' },
      motivo: { type: 'string' },
      salida: { type: 'string' },
    },
    strict: true,
  });

  const modo: Modo = values.aplicar ? 'aplicar' : 'diagnostico';
  const idsFiltro = leerIds(values.ids);
  if (modo === 'aplicar' && !idsFiltro.length) throw new Error('--aplicar requiere --ids explícitos.');
  if (values.salida) salida = reservarSalida(values.salida, '.json');
  const desde = values['creado-desde'] || hoyBogotaKey();
  const hasta = values['creado-hasta'] || desde;
  const motivo =
    (values.motivo || '').trim() ||
    'Registro retroactivo digitado tarde: no debía mover caja/saldos.';

  const where: any = {
    eliminadoEn: null,
    creadoEn: { gte: inicioDiaBogota(desde), lte: finDiaBogota(hasta) },
    cargaHistoricaEn: null,
  };
  if (idsFiltro.length > 0) {
    where.OR = [{ id: { in: idsFiltro } }, { numeroPrestamo: { in: idsFiltro } }];
  }

  const prestamos = await prisma.prestamo.findMany({
    where,
    orderBy: { creadoEn: 'desc' },
    select: {
      id: true,
      numeroPrestamo: true,
      fechaInicio: true,
      creadoEn: true,
      monto: true,
      cuotaInicial: true,
      tipoPrestamo: true,
      estado: true,
      cargaHistoricaEn: true,
      productoId: true,
      cantidadProducto: true,
      cliente: { select: { nombres: true, apellidos: true, dni: true } },
    },
  });

  const informe: any[] = [];
  for (const p of prestamos) {
    const inicioKey = dayKeyBogota(p.fechaInicio);
    const creadoKey = dayKeyBogota(p.creadoEn);
    const retroactivo = inicioKey < creadoKey;
    if (!retroactivo) continue;

    const transacciones = await prisma.transaccion.findMany({
      where: {
        referenciaId: p.id,
        tipoReferencia: { in: ['CUOTA_INICIAL', 'PRESTAMO'] },
      },
      select: {
        id: true,
        tipo: true,
        monto: true,
        fechaTransaccion: true,
        creadoEn: true,
        cajaId: true,
        descripcion: true,
        tipoReferencia: true,
        numeroTransaccion: true,
      },
      orderBy: { creadoEn: 'asc' },
    });
    const asientos =
      (await (prisma as any).journalEntry?.findMany?.({
        where: {
          referenceId: p.id,
          referenceType: { in: ['DESEMBOLSO', 'VENTA_ARTICULO'] },
        },
        select: { id: true, referenceType: true, date: true, description: true },
      })) ?? [];
    const pagosReales = await prisma.pago.count({
      where: { prestamoId: p.id, reversion: null },
    });

    informe.push({
      id: p.id,
      numeroPrestamo: p.numeroPrestamo,
      cliente:
        [p.cliente?.nombres, p.cliente?.apellidos].filter(Boolean).join(' ') || null,
      dni: p.cliente?.dni ?? null,
      tipoPrestamo: p.tipoPrestamo,
      estado: p.estado,
      fechaInicio: inicioKey,
      creadoEn: p.creadoEn.toISOString(),
      creadoDiaBogota: creadoKey,
      monto: Number(p.monto),
      cuotaInicial: Number(p.cuotaInicial ?? 0),
      productoId: p.productoId,
      cantidadProducto: p.cantidadProducto,
      retroactivo,
      pagosReales,
      transacciones: transacciones.map((t) => ({
        id: t.id,
        tipo: t.tipo,
        monto: Number(t.monto),
        fechaTransaccion: t.fechaTransaccion.toISOString(),
        fechaTransaccionDia: dayKeyBogota(t.fechaTransaccion),
        cajaId: t.cajaId,
        tipoReferencia: t.tipoReferencia,
        descripcion: t.descripcion,
        numeroTransaccion: t.numeroTransaccion,
      })),
      asientos,
      accionSugerida:
        pagosReales === 0 && (transacciones.length > 0 || asientos.length > 0)
          ? 'REVERSAR_IMPACTO_Y_MARCAR_HISTORICO'
          : transacciones.length === 0 && asientos.length === 0
            ? 'SOLO_MARCAR_HISTORICO'
            : 'REVISAR_MANUAL',
    });
  }

  if (modo === 'diagnostico') {
    const resumen = {
      modo,
      creadoDesde: desde,
      creadoHasta: hasta,
      candidatos: informe.length,
      conImpactoCaja: informe.filter((i) => i.transacciones.length > 0).length,
      totalImpactoNeto: informe
        .flatMap((i) => i.transacciones)
        .reduce(
          (s: number, t: any) => s + (t.tipo === 'INGRESO' ? t.monto : -t.monto),
          0,
        ),
    };
    console.log(JSON.stringify({ resumen, items: informe }, null, 2));
    salida?.escribir(JSON.stringify({ resumen, items: informe }, null, 2));
    await prisma.$disconnect();
    await pool.end();
    return;
  }

  const aplicados: any[] = [];
  for (const item of informe) {
    if (
      idsFiltro.length &&
      !idsFiltro.includes(item.id) &&
      !idsFiltro.includes(item.numeroPrestamo)
    ) {
      continue;
    }
    if (item.pagosReales > 0) {
      aplicados.push({
        id: item.id,
        numeroPrestamo: item.numeroPrestamo,
        estado: 'OMITIDO',
        razon: 'tiene pagos reales',
      });
      continue;
    }
    if (item.transacciones.length === 0 && item.asientos.length === 0) {
      await prisma.prestamo.update({
        where: { id: item.id },
        data: { cargaHistoricaEn: new Date() },
      });
      aplicados.push({
        id: item.id,
        numeroPrestamo: item.numeroPrestamo,
        estado: 'MARCADO_HISTORICO',
      });
      continue;
    }

    await prisma.$transaction(async (tx) => {
      // 1) revertir saldo de caja por cada transacción automática
      for (const t of item.transacciones) {
        const delta = t.tipo === 'INGRESO' ? -Number(t.monto) : Number(t.monto);
        if (t.cajaId) {
          await tx.caja.update({
            where: { id: t.cajaId },
            data: { saldoActual: { increment: delta } },
          });
        }
        await tx.transaccion.delete({ where: { id: t.id } });
      }

      // 2) reponer stock si fue artículo (se descontó al crear)
      if (item.tipoPrestamo === 'ARTICULO' && item.productoId) {
        const cantidad = Number.isFinite(Number(item.cantidadProducto))
          ? Math.max(1, Math.trunc(Number(item.cantidadProducto)))
          : 1;
        await tx.producto.update({
          where: { id: item.productoId },
          data: { stock: { increment: cantidad } },
        });
      }

      // 3) eliminar asientos contables automáticos del préstamo (líneas por cascade/manual)
      const asientosIds = item.asientos.map((a: any) => a.id).filter(Boolean);
      if (asientosIds.length > 0) {
        await (tx as any).journalLine?.deleteMany?.({
          where: { entryId: { in: asientosIds } },
        });
        await (tx as any).journalEntry?.deleteMany?.({
          where: { id: { in: asientosIds } },
        });
      }

      // 4) marcar como histórico (para que no se trate como crédito vivo de caja) y auditar
      await tx.prestamo.update({
        where: { id: item.id },
        data: {
          cargaHistoricaEn: new Date(),
          notas: `[AJUSTE] ${motivo}`,
        },
      });
      await tx.registroAuditoria.create({
        data: {
          accion: 'AJUSTE_SISTEMA',
          entidad: 'Prestamo',
          entidadId: item.id,
          valoresAnteriores: {
            transacciones: item.transacciones,
            asientos: item.asientos,
            cargaHistoricaEn: null,
          } as any,
          valoresNuevos: {
            transaccionesRevertidas: item.transacciones.length,
            asientosEliminados: asientosIds.length,
            cargaHistoricaEn: 'marcado',
          } as any,
          cambios: {
            motivo,
            tipo: 'REVERSAR_IMPACTO_CAJA_RETROACTIVO',
            numeroPrestamo: item.numeroPrestamo,
            fechaInicio: item.fechaInicio,
            creadoEn: item.creadoEn,
            transaccionesRevertidas: item.transacciones.map((t: any) => t.id),
            asientosEliminados: asientosIds,
            stockRepuesto: item.tipoPrestamo === 'ARTICULO' ? (item.cantidadProducto ?? 1) : 0,
          } as any,
        },
      });
    });

    aplicados.push({
      id: item.id,
      numeroPrestamo: item.numeroPrestamo,
      estado: 'APLICADO',
      transaccionesRevertidas: item.transacciones.length,
      asientosEliminados: item.asientos.length,
    });
  }

  const resultado = { modo, creadoDesde: desde, creadoHasta: hasta, motivo, aplicados };
  console.log(JSON.stringify(resultado, null, 2));
  salida?.escribir(JSON.stringify(resultado, null, 2));
  await prisma.$disconnect();
  await pool.end();
}

main().finally(() => salida?.cerrar()).catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  await pool.end();
  process.exit(1);
});
