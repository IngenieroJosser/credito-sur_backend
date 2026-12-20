import { getBogotaDayKeyWithTime } from '../utils/date-utils'

/**
 * Seguimiento del crédito como comentarios.
 *
 * La pestaña «Seguimiento y Comentarios» del detalle del cliente se arma
 * leyendo `Prestamo.notas` (y `Pago.notas`): cada línea con la forma
 * `[fecha · autor] texto` se muestra como un comentario citando el crédito
 * y el elemento. Los formularios que piden justificación —corregir una
 * fecha, archivar, reabrir, editar el plan, revertir un pago— ya guardaban
 * el motivo en auditoría, pero ahí nadie lo ve: el operador que atiende al
 * cliente no tiene por qué revisar el log. Anexando la misma línea a las
 * notas, el motivo aparece en el seguimiento sin duplicar el registro.
 *
 * El formato es el mismo que escribe `agregarComentarioACredito` en el
 * frontend (`lib/clientes/comentarios-del-cliente.tsx`), que es quien lo
 * desglosa.
 */

/** Lo mínimo que hace falta del cliente de Prisma (real o doble de prueba). */
type DelegadoNotas = {
  findUnique: (args: {
    where: { id: string }
    select: { notas: true }
  }) => Promise<{ notas: string | null } | null>
  update: (args: {
    where: { id: string }
    data: { notas: string }
  }) => Promise<unknown>
}

type DbConNotas = {
  prestamo?: DelegadoNotas
  pago?: DelegadoNotas
  usuario?: {
    findUnique: (args: {
      where: { id: string }
      select: { nombres: true; apellidos: true }
    }) => Promise<{ nombres: string | null; apellidos: string | null } | null>
  }
}

/**
 * Resuelve el nombre visible del autor. Si hay `autorId` se intenta leer el
 * usuario; si el delegado no existe (dobles de prueba) o no hay nombre, se
 * usa la etiqueta dada o 'Sistema'. Nunca lanza: el seguimiento es
 * informativo y no debe tumbar la operación que lo origina.
 */
async function resolverAutor(
  db: DbConNotas,
  autorId: string | undefined,
  etiqueta: string | undefined,
): Promise<string> {
  if (etiqueta?.trim()) return etiqueta.trim()
  if (autorId && db.usuario?.findUnique) {
    try {
      const u = await db.usuario.findUnique({
        where: { id: autorId },
        select: { nombres: true, apellidos: true },
      })
      const nombre = [u?.nombres, u?.apellidos].filter(Boolean).join(' ').trim()
      if (nombre) return nombre
    } catch {
      // El nombre es cortesía; el id basta para rastrear en auditoría.
    }
  }
  return 'Sistema'
}

/** La línea tal como la desglosa el frontend: `[AAAA-MM-DD HH:mm · Autor] texto`. */
export function lineaDeSeguimiento(
  autor: string,
  accion: string,
  detalle?: string | null,
): string {
  const fecha = getBogotaDayKeyWithTime(new Date())
  const cola = detalle?.trim() ? `: ${detalle.trim()}` : ''
  return `[${fecha} · ${autor}] ${accion}${cola}`
}

async function anexar(db: DbConNotas, delegado: DelegadoNotas | undefined, id: string, linea: string) {
  if (!delegado?.findUnique || !delegado?.update) return
  const actual = await delegado.findUnique({ where: { id }, select: { notas: true } })
  if (!actual) return
  const notas = [String(actual.notas ?? '').trimEnd(), linea].filter(Boolean).join('\n')
  await delegado.update({ where: { id }, data: { notas } })
}

/**
 * Anexa una línea de seguimiento a `Prestamo.notas` dentro de la transacción
 * de la operación. Tolera dobles de prueba sin los delegados `prestamo` o
 * `usuario`: en producción siempre escribe.
 */
export async function anexarSeguimientoPrestamo(
  db: DbConNotas,
  prestamoId: string,
  opts: { autorId?: string; autor?: string; accion: string; detalle?: string | null },
): Promise<void> {
  try {
    const autor = await resolverAutor(db, opts.autorId, opts.autor)
    await anexar(db, db.prestamo, prestamoId, lineaDeSeguimiento(autor, opts.accion, opts.detalle))
  } catch {
    // El seguimiento informa; nunca debe revertir la operación contable.
  }
}

/** Igual pero sobre `Pago.notas`: el comentario queda citado como "Pago N". */
export async function anexarSeguimientoPago(
  db: DbConNotas,
  pagoId: string,
  opts: { autorId?: string; autor?: string; accion: string; detalle?: string | null },
): Promise<void> {
  try {
    const autor = await resolverAutor(db, opts.autorId, opts.autor)
    await anexar(db, db.pago, pagoId, lineaDeSeguimiento(autor, opts.accion, opts.detalle))
  } catch {
    // idem
  }
}
