import { Prisma } from '@prisma/client';
import { normalizarParaBusqueda, tokensNormalizadosDeBusqueda } from '../common/busqueda-por-palabras';
import { FRASES } from '../users/actividad-legible';
import type { PrismaService } from '../prisma/prisma.service';

export interface FiltrosAuditoria {
  search?: string;
  nivel?: string;
  rutaId?: string;
}

type Condicion = Prisma.RegistroAuditoriaWhereInput;

function porAccion(partes: string[]): Condicion {
  return { OR: partes.map(contains => ({ accion: { contains, mode: 'insensitive' } })) };
}

const advertencia = porAccion(['FALLIDO', 'ERROR', 'RECHAZ']);
const critica: Condicion = {
  AND: [{ NOT: advertencia }, porAccion(['APROBAR', 'ELIMINAR', 'CERRAR'])],
};

export async function filtrosAuditoria(db: PrismaService, filtros: FiltrosAuditoria): Promise<Condicion> {
  const AND: Condicion[] = [];
  if (filtros.nivel === 'CRITICO') AND.push(critica);
  if (filtros.nivel === 'ADVERTENCIA') AND.push(advertencia);
  if (filtros.nivel === 'INFORMATIVO') AND.push({ NOT: [advertencia, critica] });
  if (filtros.rutaId) AND.push({ entidad: { equals: 'Ruta', mode: 'insensitive' }, entidadId: filtros.rutaId });

  const tokens = tokensNormalizadosDeBusqueda(filtros.search ?? '');
  if (!tokens.length) return { AND };

  // Resolver las referencias de todos los términos juntas, no por evento.
  const where = { OR: tokens.map(contains => ({ busquedaNorm: { contains } })) };
  const select = { id: true, busquedaNorm: true } as const;
  const entidades = await Promise.all([
    db.cliente.findMany({ where, select }),
    db.ruta.findMany({ where, select }),
    db.prestamo.findMany({ where, select }),
    db.producto.findMany({ where, select }),
    db.pago.findMany({ where, select }),
    db.gasto.findMany({ where, select }),
    db.usuario.findMany({ where, select }),
  ]);
  const nombres = ['Cliente', 'Ruta', 'Prestamo', 'Producto', 'Pago', 'Gasto', 'Usuario'];
  for (const token of tokens) {
    const texto = { contains: token, mode: 'insensitive' as const };
    const acciones = Object.keys(FRASES).filter(a => normalizarParaBusqueda(FRASES[a]).includes(token));
    const OR: Condicion[] = [
      { usuario: { busquedaNorm: { contains: token } } },
      { entidad: texto }, { entidadId: texto }, { accion: texto }, { endpoint: texto },
      { accion: { in: acciones } },
    ];
    entidades.forEach((filas, i) => {
      const ids = filas.filter(f => f.busquedaNorm?.includes(token)).map(f => f.id);
      if (ids.length) OR.push({ entidad: { equals: nombres[i], mode: 'insensitive' }, entidadId: { in: ids } });
    });
    AND.push({ OR });
  }
  return { AND };
}
