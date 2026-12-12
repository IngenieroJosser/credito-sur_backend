import { NotFoundException } from '@nestjs/common';
import type { TransaccionPrisma } from '../prisma/prisma.service';
import { getBogotaDayKey, getBogotaStartEndOfDay } from '../utils/date-utils';
import { calcularDiasMoraOperativos } from '../loans/mora.service';
import { UMBRALES_DE_MORA } from '../common/clasificacion-de-mora';
import {
  generarExcelRutaCobrador,
  generarPDFRutaCobrador,
  type RutaCobradorRow,
  type RutaCobradorMeta,
} from '../templates/exports';

/**
 * La hoja de ruta del cobrador, en Excel o en PDF.
 *
 * Estaba en `routes.service.ts` como `exportarRuta`, 330 lineas. Hace dos
 * lecturas --la ruta con sus asignaciones y los registros de visita del dia
 * operativo-- y todo lo demas es calculo: armar una fila por credito y
 * entregarselas a la plantilla.
 *
 * **La comprobacion de permisos NO esta aqui**: se queda en el servicio, que
 * es la autoridad sobre quien puede ver que ruta. Esta funcion recibe un
 * `rutaId` ya autorizado y no sabe quien pregunta, a proposito.
 *
 * La salida esta caracterizada en `la-exportacion-de-la-ruta-sale-igual.spec.ts`,
 * con la huella del Excel celda por celda y la del PDF.
 */
type VisitaRuta = {
  clienteId: string;
  fechaVisita: string;
  estadoVisita: string;
  notas: string | null;
};

type FilaRuta = {
  nro: number;
  cliente: string;
  cc: string;
  telefono: string;
  direccion: string;
  numeroPrestamo: string;
  cuota: number;
  fechaCuota: string;
  saldo: number;
  estadoPrestamo: string;
  diasMora: number;
  semaforo: 'VERDE' | 'AMARILLO' | 'ROJO';
  estadoVisita?: string | null;
  notasVisita?: string | null;
};

type AsignacionRuta = NonNullable<
  Awaited<ReturnType<typeof cargarRutaConDetalle>>
>['asignaciones'][number];

function datosComunesCliente(c: AsignacionRuta['cliente'], gestionRuta?: VisitaRuta) {
  return {
    cliente: `${c.nombres} ${c.apellidos}`,
    cc: c.dni ?? '',
    telefono: c.telefono || '—',
    direccion: c.direccion || '—',
    estadoVisita: gestionRuta?.estadoVisita || null,
    notasVisita: gestionRuta?.notas || null,
  };
}

function filaSinPrestamo(
  c: AsignacionRuta['cliente'],
  gestionRuta: VisitaRuta | undefined,
  nro: number,
): FilaRuta {
  // Cliente sin préstamo activo — incluir igualmente con datos vacios
  return {
    nro,
    ...datosComunesCliente(c, gestionRuta),
    numeroPrestamo: '—',
    cuota: 0,
    fechaCuota: '—',
    saldo: 0,
    estadoPrestamo: 'SIN_PRESTAMO',
    diasMora: 0,
    semaforo: 'VERDE',
  };
}

function semaforoDe(diasMora: number, estadoPrestamo: string) {
  /*
   * El umbral de ROJO es el canonico (`UMBRALES_DE_MORA.critico`, 8 dias);
   * antes estaba escrito a mano como `> 7`, que dice lo mismo hoy pero se
   * separaria en cuanto la politica cambiara. Un credito que el cron ya
   * marco `EN_MORA` sigue saliendo en rojo aunque su cuota en curso no
   * aparezca vencida, para no aflojar lo que el sistema ya señalo.
   */
  if (diasMora >= UMBRALES_DE_MORA.critico || estadoPrestamo === 'EN_MORA') {
    return 'ROJO' as const;
  }
  return diasMora > 0 ? ('AMARILLO' as const) : ('VERDE' as const);
}

function filaDePrestamo(
  c: AsignacionRuta['cliente'],
  p: AsignacionRuta['cliente']['prestamos'][number],
  gestionRuta: VisitaRuta | undefined,
  nro: number,
  hoy: Date,
): FilaRuta {
  const proxCuota = p.cuotas[0];

  /*
   * Los dias de mora salen de la MISMA funcion que usa el resto del
   * sistema (`mora.service`), no de una resta de milisegundos propia.
   * Para la frecuencia DIARIO esa funcion no cuenta los domingos, que no
   * son dias de cobro; la resta local contaba dias corridos y daba una
   * cifra distinta a la del listado y el expediente para el mismo credito.
   */
  const diasMora = proxCuota
    ? calcularDiasMoraOperativos(
        new Date(proxCuota.fechaVencimiento),
        hoy,
        p.frecuenciaPago,
      )
    : 0;

  return {
    nro,
    ...datosComunesCliente(c, gestionRuta),
    numeroPrestamo: p.numeroPrestamo,
    cuota: proxCuota ? Number(proxCuota.monto) : 0,
    fechaCuota: proxCuota
      ? new Date(proxCuota.fechaVencimiento).toLocaleDateString('es-CO')
      : '—',
    saldo: Number(p.saldoPendiente),
    estadoPrestamo: p.estado,
    diasMora,
    semaforo: semaforoDe(diasMora, p.estado),
  };
}

async function cargarRutaConDetalle(db: TransaccionPrisma, rutaId: string) {
  return db.ruta.findFirst({
    where: { id: rutaId, eliminadoEn: null },

    include: {
      cobrador: {
        select: { nombres: true, apellidos: true, telefono: true },
      },

      supervisor: { select: { nombres: true, apellidos: true } },

      asignaciones: {
        where: { activa: true },

        orderBy: { ordenVisita: 'asc' },

        include: {
          cliente: {
            select: {
              // `id` hace falta: mas abajo se busca la visita del dia con
              // `visitasMap.get(c.id)`. Sin el, la busqueda se hacia con
              // undefined y NUNCA encontraba nada, asi que la ruta exportada
              // salia siempre sin estado de visita y sin las notas del
              // cobrador. Compilaba porque el cliente de Prisma era `any`.
              id: true,

              nombres: true,

              apellidos: true,

              dni: true,

              telefono: true,

              direccion: true,

              prestamos: {
                where: {
                  estado: { in: ['ACTIVO', 'EN_MORA'] },
                  eliminadoEn: null,
                },

                orderBy: { creadoEn: 'asc' },

                select: {
                  id: true,

                  numeroPrestamo: true,

                  monto: true,

                  saldoPendiente: true,

                  estado: true,

                  frecuenciaPago: true,

                  cuotas: {
                    where: {
                      estado: {
                        in: ['PENDIENTE', 'VENCIDA', 'PARCIAL', 'PRORROGADA'],
                      },
                    },

                    orderBy: { numeroCuota: 'asc' },

                    take: 1,

                    select: {
                      monto: true,
                      fechaVencimiento: true,
                      estado: true,
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
}

export async function construirExportacionDeRuta(
  db: TransaccionPrisma,
  rutaId: string,
  formato: 'excel' | 'pdf',
): Promise<Buffer> {
  // ── 1. Consultar ruta con todos los datos necesarios ──────────────────────

  const ruta = await cargarRutaConDetalle(db, rutaId);

  if (!ruta) throw new NotFoundException('Ruta no encontrada');

  // ── 2. Aplanar los datos por fila (una fila por préstamo activo) ───────────

  const { startDate: hoy } = getBogotaStartEndOfDay(new Date());

  const fechaKey = getBogotaDayKey(hoy);

  const registrosVisitas = await db.registroVisita.findMany({
    where: {
      rutaId,
      fechaVisita: fechaKey,
    },
    select: {
      clienteId: true,
      fechaVisita: true,
      estadoVisita: true,
      notas: true,
    },
  });

  const visitasMap = new Map<string, VisitaRuta>(
    registrosVisitas.map((r: VisitaRuta) => [r.clienteId, r]),
  );

  const filas: FilaRuta[] = [];

  let nro = 1;

  for (const asig of ruta.asignaciones) {
    const c = asig.cliente;
    const gestionRuta = visitasMap.get(c.id);

    if (c.prestamos.length === 0) {
      filas.push(filaSinPrestamo(c, gestionRuta, nro++));
      continue;
    }

    for (const p of c.prestamos) {
      filas.push(filaDePrestamo(c, p, gestionRuta, nro++, hoy));
    }
  }

  const fechaExport = new Date().toLocaleDateString('es-CO', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });

  const cobradorNombre = `${ruta.cobrador.nombres} ${ruta.cobrador.apellidos}`;

  const totalSaldo = filas.reduce((s, f) => s + f.saldo, 0);

  const totalCuota = filas.reduce((s, f) => s + f.cuota, 0);

  const enMora = filas.filter((f) => f.semaforo === 'ROJO').length;

  const fechaArchivo = getBogotaDayKey(new Date());

  const meta: RutaCobradorMeta = {
    rutaNombre: ruta.nombre,

    rutaCodigo: ruta.codigo,

    cobradorNombre,

    fechaExport,

    totalClientes: ruta.asignaciones.length,

    enMora,

    totalCuota,

    totalSaldo,
  };

  const filasTpl: RutaCobradorRow[] = filas.map((f) => ({
    nro: f.nro,

    cliente: f.cliente,

    cc: f.cc,

    telefono: f.telefono,

    direccion: f.direccion,

    numeroPrestamo: f.numeroPrestamo,

    cuota: f.cuota,

    fechaCuota: f.fechaCuota,

    saldo: f.saldo,

    estadoPrestamo: f.estadoPrestamo,

    diasMora: f.diasMora,

    semaforo: f.semaforo,

    estadoVisita: f.estadoVisita,

    notasVisita: f.notasVisita,
  }));

  if (formato === 'excel') {
    const out = await generarExcelRutaCobrador(filasTpl, meta, fechaArchivo);

    return out.data;
  }

  const out = await generarPDFRutaCobrador(filasTpl, meta, fechaArchivo);

  return out.data;
}
