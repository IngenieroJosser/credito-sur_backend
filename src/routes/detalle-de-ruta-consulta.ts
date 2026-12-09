import { Prisma, EstadoPrestamo } from '@prisma/client';

/**
 * La forma de la consulta del DETALLE de una ruta.
 *
 * ── Por qué está aquí y no dentro del método ────────────────────────────────
 *
 * `routes.service.ts` tiene 50 métodos y `findOne` es, con diferencia, el más
 * largo: 804 líneas, de las cuales 173 eran este árbol de `include`. Medido así:
 * 8 `await` de Prisma y 22 `map`/`filter`/`reduce` repartidos en el resto. El
 * tamaño no venía de la lógica, venía de la forma de los datos.
 *
 * Esto es un traslado literal: el mismo árbol, con los mismos filtros, en un
 * sitio donde se puede leer de una vez. No cambia ninguna consulta ni ningún
 * resultado, y la paridad la vigilan las pruebas de `findOne` que ya existían
 * más `detalle-de-ruta-consulta.spec.ts`, que comprueba los filtros que sí son
 * reglas —el `rutaId` de las asignaciones anidadas, las cuotas futuras y el
 * `activa: true` del recuento—.
 *
 * Toma dos parámetros porque los necesita de verdad: el id de la ruta, para el
 * filtro anidado, y el inicio del día en Bogotá, para no traerse las cuotas
 * futuras.
 */
export function includeDelDetalleDeRuta(rutaId: string, hoyInicioUTC: Date) {
  /*
   * `satisfies` y no una anotacion de tipo: anotar el retorno como
   * `Prisma.RutaInclude` ensancha el arbol y `findFirst` deja de saber que
   * trae `asignacion.cliente`. Medido: dos errores de tipo en el propio
   * `findOne`, que es la senal de que el tipo declarado habia tapado lo que el
   * tipo inferido sabia. `satisfies` valida la forma y conserva los literales.
   */
  return {
    cobrador: {
      select: {
        id: true,

        nombres: true,

        apellidos: true,

        correo: true,

        telefono: true,

        rol: true,
      },
    },

    supervisor: {
      select: {
        id: true,

        nombres: true,

        apellidos: true,

        correo: true,

        telefono: true,

        rol: true,
      },
    },
    coordinador: {
      select: {
        id: true,

        nombres: true,

        apellidos: true,

        correo: true,

        telefono: true,

        rol: true,
      },
    },

    asignaciones: {
      where: { activa: true },

      include: {
        cliente: {
          include: {
            prestamos: {
              where: {
                /*
                 * Solo los creditos DE ESTA RUTA.
                 *
                 * De aqui sale `prestamosActivos`, y de ahi la meta, la
                 * deuda y el `porcentajeMora` del detalle: es la cartera
                 * de la ruta, no la lista de creditos de cada cliente.
                 * Sin este filtro contaba los creditos del cliente en
                 * otras rutas y los que no tienen ninguna.
                 *
                 * El listado ya lo acota asi, y sin esto la MISMA ruta
                 * daba dos moras: medido, 67,91 en la lista y 71,41 en el
                 * detalle. Lo encontro `/code-review` sobre el commit del
                 * refactor; la invariante es la de §3 y su centinela
                 * `ruta-del-credito-no-del-cliente.spec.ts`.
                 */
                rutaId,
                OR: [
                  { estado: EstadoPrestamo.ACTIVO },

                  { estado: EstadoPrestamo.EN_MORA },
                ],
              },

              include: {
                cuotas: {
                  where: {
                    OR: [
                      {
                        estado: {
                          in: ['PENDIENTE', 'VENCIDA', 'PARCIAL', 'PRORROGADA'],
                        },
                      },
                      {
                        estado: 'PAGADA',
                        fechaVencimiento: { gte: hoyInicioUTC },
                      },
                    ],
                  },

                  take: 100,

                  select: {
                    id: true,

                    numeroCuota: true,

                    monto: true,

                    estado: true,

                    fechaVencimiento: true,

                    fechaVencimientoProrroga: true,

                    extensionId: true,
                  },
                },

                extensiones: {
                  orderBy: { creadoEn: 'desc' },

                  take: 1,

                  select: {
                    id: true,

                    nuevaFechaVencimiento: true,

                    creadoEn: true,
                  },
                },
              },
            },
          },
        },
      },

      orderBy: { ordenVisita: 'asc' },
    },

    cajas: {
      where: { activa: true },

      select: {
        id: true,

        codigo: true,

        nombre: true,

        saldoActual: true,
      },
    },

    gastos: {
      where: { estadoAprobacion: 'APROBADO' },

      take: 10,

      orderBy: { fechaGasto: 'desc' },
    },

    _count: {
      select: {
        asignaciones: {
          where: { activa: true },
        },

        gastos: true,
      },
    },
  } satisfies Prisma.RutaInclude;
}
