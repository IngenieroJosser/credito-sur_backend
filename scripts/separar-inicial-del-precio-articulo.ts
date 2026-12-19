/*
 * Separa la cuota inicial del precio del artículo en créditos históricos
 * importados con el parser viejo, que guardaba
 * `precioVentaArticulo = monto + cuotaInicial` cuando el Excel no traía
 * «Precio total pactado» y la columna «Total financiado» en realidad
 * traía el precio de venta.
 *
 * Corrección por crédito: precio pactado real = precioVentaArticulo - cuotaInicial.
 * El capital financiado queda en precio - inicial y las cuotas se reparten
 * con la misma lógica de «Editar crédito» (corregirArticuloHistorico):
 * conserva pagos reales, redistribuye el abonado histórico y audita.
 *
 * NO decide solo qué créditos estaban mal: la firma `precio = monto + inicial`
 * también se cumple en créditos correctos. El modo diagnóstico lista los
 * candidatos y el modo aplicar exige la lista explícita de IDs.
 *
 * Uso (backend, con DATABASE_URL apuntando a la base a corregir):
 *
 *   # 1. Diagnóstico de solo lectura: candidatos y viabilidad de la corrección
 *   DATABASE_URL=... npx ts-node --transpile-only \
 *     scripts/separar-inicial-del-precio-articulo.ts --diagnostico \
 *     --salida informe.json
 *
 *   # 2. Aplicar solo los créditos revisados (uno por línea o separados por coma)
 *   DATABASE_URL=... npx ts-node --transpile-only \
 *     scripts/separar-inicial-del-precio-articulo.ts --aplicar \
 *     --ids 4cdd36cd-...,f68..., --motivo "Precio pactado real según soporte"
 *
 * Opciones:
 *   --ids <lista|@archivo>   IDs de Prestamo (uuid) o numeroPrestamo, separados
 *                            por coma, espacio o línea. También acepta @ruta
 *                            a un .txt/.json con la lista.
 *   --todos-candidatos       En --diagnostico lista todos los ARTICULO
 *                            históricos con inicial > 0 (no solo firma exacta).
 *   --actor <correo>         Usuario ADMIN/SUPER_ADMINISTRADOR que firma la
 *                            auditoría. Por defecto el primero activo.
 *   --motivo <texto>         Motivo de la corrección (obligatorio en --aplicar).
 *   --salida <ruta>          JSON con el detalle por crédito.
 */
import 'dotenv/config';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { UsuarioAutenticado } from '../src/common/types';
import { corregirArticuloHistorico } from '../src/loans/correccion-articulo-historico';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

const MOTIVO_POR_DEFECTO =
  'Corrección de precio pactado: la inicial se había sumado al valor del artículo en la importación.';

function leerIds(bruto: string | undefined): string[] {
  if (!bruto) return [];
  let texto = bruto;
  if (bruto.startsWith('@')) texto = readFileSync(bruto.slice(1), 'utf8'); // NOSONAR: script operativo, la ruta la digita el operador
  const ids = texto
    .replace(/^\uFEFF/, '')
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  return [...new Set(ids)];
}

/** Pool de abonos históricos: lo aplicado a cuotas menos pagos reales (igual que EditarPrestamoModal). */
async function poolAbonosHistoricos(prestamoId: string): Promise<number> {
  const cuotas = await prisma.cuota.findMany({
    where: { prestamoId },
    select: { montoPagado: true },
  });
  const pagos = await prisma.pago.findMany({
    where: { prestamoId, reversion: null },
    select: { detalles: { select: { montoCapital: true } } },
  });
  const enCuotas = cuotas.reduce((s, c) => s + Number(c.montoPagado), 0);
  const pagadoReal = pagos.reduce(
    (s, p) =>
      s + p.detalles.reduce((t, d) => t + Number(d.montoCapital), 0),
    0,
  );
  return Math.max(0, Math.round(enCuotas - pagadoReal));
}

async function cargarActor(correo?: string): Promise<UsuarioAutenticado> {
  const actor = await prisma.usuario.findFirst({
    where: {
      estado: 'ACTIVO',
      eliminadoEn: null,
      rol: { in: ['ADMIN', 'SUPER_ADMINISTRADOR'] },
      ...(correo ? { correo } : {}),
    },
    orderBy: { creadoEn: 'asc' },
  });
  if (!actor) throw new Error('No hay un administrador activo para firmar la corrección.');
  return { id: actor.id, correo: actor.correo, rol: actor.rol };
}

interface Candidato {
  id: string;
  numeroPrestamo: string;
  documento: string | null;
  cliente: string | null;
  precio: number;
  monto: number;
  inicial: number;
  saldo: number;
  cantidadCuotas: number;
  estado: string;
  precioNuevo: number;
  firmaExacta: boolean;
}

async function listarCandidatos(): Promise<Candidato[]> {
  const prestamos = await prisma.prestamo.findMany({
    where: {
      eliminadoEn: null,
      tipoPrestamo: 'ARTICULO',
      cargaHistoricaEn: { not: null },
      cuotaInicial: { gt: 0 },
      precioVentaArticulo: { not: null },
    },
    select: {
      id: true,
      numeroPrestamo: true,
      monto: true,
      precioVentaArticulo: true,
      cuotaInicial: true,
      saldoPendiente: true,
      cantidadCuotas: true,
      estado: true,
      cliente: { select: { dni: true, nombres: true, apellidos: true } },
    },
    orderBy: { numeroPrestamo: 'asc' },
  });
  return prestamos.map((p) => {
    const precio = Number(p.precioVentaArticulo);
    const monto = Number(p.monto);
    const inicial = Number(p.cuotaInicial);
    return {
      id: p.id,
      numeroPrestamo: p.numeroPrestamo,
      documento: p.cliente?.dni ?? null,
      cliente: p.cliente
        ? `${p.cliente.nombres ?? ''} ${p.cliente.apellidos ?? ''}`.trim()
        : null,
      precio,
      monto,
      inicial,
      saldo: Number(p.saldoPendiente),
      cantidadCuotas: p.cantidadCuotas,
      estado: p.estado,
      precioNuevo: precio - inicial,
      firmaExacta: precio - monto === inicial,
    };
  });
}

async function simularUno(
  candidato: Candidato,
  actor: UsuarioAutenticado,
): Promise<{ ok: true; revision: unknown } | { ok: false; error: string }> {
  try {
    const abonos = await poolAbonosHistoricos(candidato.id);
    const condiciones = {
      precio: candidato.precioNuevo,
      inicial: candidato.inicial,
      abonosPosterioresALaInicial: abonos,
    };
    const revision = await corregirArticuloHistorico(
      prisma as unknown as PrismaService,
      candidato.id,
      actor,
      condiciones,
    );
    return { ok: true, revision };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function aplicarUno(
  candidato: Candidato,
  actor: UsuarioAutenticado,
  motivo: string,
): Promise<{ ok: boolean; detalle: string }> {
  const condiciones = {
    precio: candidato.precioNuevo,
    inicial: candidato.inicial,
    abonosPosterioresALaInicial: await poolAbonosHistoricos(candidato.id),
  };
  try {
    const revision = await corregirArticuloHistorico(
      prisma as unknown as PrismaService,
      candidato.id,
      actor,
      condiciones,
    );
    const huella = (revision as { huella?: string }).huella;
    if (!huella) throw new Error('La simulación no devolvió huella.');
    await corregirArticuloHistorico(
      prisma as unknown as PrismaService,
      candidato.id,
      actor,
      condiciones,
      { ...condiciones, huella, motivo, tipoCambio: 'CORRECCION' },
    );
    return { ok: true, detalle: 'corregido' };
  } catch (error) {
    return {
      ok: false,
      detalle: error instanceof Error ? error.message : String(error),
    };
  }
}

async function main() { // NOSONAR: script operativo de una sola pasada, la complejidad es el flujo diagnóstico/aplicar
  const { values } = parseArgs({
    options: {
      diagnostico: { type: 'boolean' },
      aplicar: { type: 'boolean' },
      'todos-candidatos': { type: 'boolean' },
      ids: { type: 'string' },
      actor: { type: 'string' },
      motivo: { type: 'string' },
      salida: { type: 'string' },
    },
  });
  if (!process.env.DATABASE_URL) {
    throw new Error('Defina DATABASE_URL con la base a revisar/corregir.');
  }

  const actor = await cargarActor(values.actor);
  const candidatos = await listarCandidatos();
  const porId = new Map(candidatos.map((c) => [c.id, c]));
  const porNumero = new Map(candidatos.map((c) => [c.numeroPrestamo, c]));

  const resolver = (ref: string): Candidato | undefined =>
    porId.get(ref) ?? porNumero.get(ref);

  if (values.diagnostico || (!values.aplicar && !values.ids)) {
    const seleccion = values.ids
      ? leerIds(values.ids)
          .map(resolver)
          .filter((c): c is Candidato => Boolean(c))
      : candidatos;
    const informe: Record<string, unknown>[] = [];
    let correctos = 0;
    let corregibles = 0;
    for (const c of seleccion) { // NOSONAR: secuencial a proposito (rate limit / orden de transaccion)
      const sim = await simularUno(c, actor);
      const fila: Record<string, unknown> = {
        id: c.id,
        numeroPrestamo: c.numeroPrestamo,
        documento: c.documento,
        cliente: c.cliente,
        estado: c.estado,
        precioActual: c.precio,
        inicial: c.inicial,
        financiadoActual: c.monto,
        saldoActual: c.saldo,
        precioNuevo: c.precioNuevo,
        financiadoNuevo: c.precioNuevo - c.inicial,
        firmaExacta: c.firmaExacta,
      };
      if (!sim.ok) {
        fila.resultado = 'NO_CORREGIBLE';
        fila.motivo = sim.error;
      } else {
        const revision = sim.revision as {
          plan: { despues: { monto: number; saldo: number; pagado: number } };
        };
        fila.resultado = 'CORREGIBLE';
        fila.despues = revision.plan.despues;
        corregibles++;
      }
      if (c.firmaExacta) correctos++;
      informe.push(fila);
      const detalleSim = sim.ok ? '' : ` (${sim.error})`;
      console.log(
        `${c.numeroPrestamo} cc=${c.documento ?? '-'} ${c.cliente ?? ''} | ` +
          `precio ${c.precio} → ${c.precioNuevo} | financiado ${c.monto} → ${c.precioNuevo - c.inicial} | ` +
          `${fila.resultado}${detalleSim}`,
      );
    }
    const resumen = {
      candidatos: candidatos.length,
      evaluados: seleccion.length,
      firmaExacta: correctos,
      corregibles,
      detalle: informe,
    };
    if (values.salida) {
      writeFileSync(values.salida, JSON.stringify(resumen, null, 2) + '\n'); // NOSONAR: ruta de salida digitada por el operador
      console.log(`Informe guardado en ${values.salida}`);
    }
    return;
  }

  if (!values.ids) {
    throw new Error('--aplicar requiere --ids con la lista de créditos revisados.');
  }
  const motivo = (values.motivo ?? '').trim() || MOTIVO_POR_DEFECTO;
  if (motivo.length < 10 || motivo.length > 500) {
    throw new Error('El motivo debe tener entre 10 y 500 caracteres.');
  }
  const referencias = leerIds(values.ids);
  const resultados: Record<string, unknown>[] = [];
  for (const ref of referencias) { // NOSONAR: secuencial a proposito (rate limit / orden de transaccion)
    const c = resolver(ref);
    if (!c) {
      resultados.push({ ref, ok: false, detalle: 'no es un candidato (ARTICULO histórico con inicial y precio)' });
      console.log(`${ref}: no es candidato`);
      continue;
    }
    const r = await aplicarUno(c, actor, motivo);
    resultados.push({ id: c.id, numeroPrestamo: c.numeroPrestamo, ...r });
    const estadoAplicar = r.ok ? 'CORREGIDO' : `FALLO — ${r.detalle}`;
    console.log(`${c.numeroPrestamo}: ${estadoAplicar}`);
  }
  if (values.salida) {
    writeFileSync(values.salida, JSON.stringify(resultados, null, 2) + '\n'); // NOSONAR: ruta de salida digitada por el operador
  }
  const fallos = resultados.filter((r) => r.ok === false).length;
  console.log(`Listo: ${resultados.length - fallos} corregidos, ${fallos} con error.`);
  if (fallos > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
