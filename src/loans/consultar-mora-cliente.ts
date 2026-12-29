import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { getBogotaStartEndOfDay } from '../utils/date-utils';
import { diasMaximosDeMora, etiquetaMora, filtroCuotasVencidas, nivelRiesgoPorDias } from './resumen-mora-cliente';

export async function consultarMoraCliente(
  prisma: PrismaService,
  clienteId: string,
  actor?: { id?: string; rol?: string } | null,
) {
  const { startDate: hoy } = getBogotaStartEndOfDay(new Date());

  /*
   * El endpoint admite COBRADOR y SUPERVISOR y el clienteId va en la URL:
   * sin este alcance cualquier cobrador leia la mora de cualquier cliente
   * —deuda, dias vencidos, riesgo— con solo conocer el id. Es el mismo
   * criterio con el que `clients.service` decide que clientes ve cada uno.
   */
  const rol = String(actor?.rol || '').toUpperCase();
  const alcance: Prisma.ClienteWhereInput =
    rol === 'COBRADOR' && actor?.id
      ? {
          asignacionesRuta: {
            some: {
              activa: true,
              OR: [
                { cobradorId: actor.id },
                { ruta: { cobradorId: actor.id } },
              ],
            },
          },
        }
      : rol === 'SUPERVISOR' && actor?.id
        ? {
            asignacionesRuta: {
              some: {
                activa: true,
                ruta: { supervisorId: actor.id },
              },
            },
          }
        : {};

  const cliente = await prisma.cliente.findFirst({
    where: { id: clienteId, ...alcance },
    select: {
      id: true,
      nombres: true,
      apellidos: true,
      nivelRiesgo: true,
      asignacionesRuta: {
        where: { activa: true },
        take: 1,
        select: {
          ruta: {
            select: {
              nombre: true,
              zona: true,
              cobrador: { select: { nombres: true, apellidos: true } },
            },
          },
        },
      },
      prestamos: {
        where: {
          estado: { in: ['ACTIVO', 'EN_MORA'] },
          eliminadoEn: null,
        },
        select: {
          numeroPrestamo: true,
          saldoPendiente: true,
          frecuenciaPago: true,
          cuotas: {
            where: filtroCuotasVencidas(prisma, hoy),
            orderBy: { fechaVencimiento: 'asc' },
            select: {
              fechaVencimiento: true,
              fechaVencimientoProrroga: true,
              monto: true,
              montoPagado: true,
            },
          },
        },
      },
    },
  });

  if (!cliente) return null;

  const diasMoraMax = diasMaximosDeMora(cliente.prestamos, hoy);
  let cuotasVencidasTotal = 0;
  let montoVencidoTotal = 0;

  for (const p of cliente.prestamos) {
    cuotasVencidasTotal += p.cuotas.length;
    for (const c of p.cuotas) {
      montoVencidoTotal += Number(c.monto) - Number(c.montoPagado);
    }
  }

  const asignacion = cliente.asignacionesRuta[0];
  const ruta = asignacion?.ruta;

  return {
    clienteId,
    clienteNombre: `${cliente.nombres} ${cliente.apellidos}`,
    diasEnMora: diasMoraMax,
    nivelRiesgo: diasMoraMax > 0 ? nivelRiesgoPorDias(diasMoraMax) : 'VERDE',
    etiqueta: etiquetaMora(diasMoraMax),
    cuotasVencidas: cuotasVencidasTotal,
    montoVencido: montoVencidoTotal,
    ruta: ruta
      ? {
          nombre: ruta.nombre,
          zona: ruta.zona,
          cobrador: ruta.cobrador
            ? `${ruta.cobrador.nombres} ${ruta.cobrador.apellidos}`
            : 'Sin cobrador',
        }
      : null,
  };
}
