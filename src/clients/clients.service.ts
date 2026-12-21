import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { CreateClientDto } from './dto/create-client.dto';
import { UpdateClientDto } from './dto/update-client.dto';
import { PrismaService } from '../prisma/prisma.service';
import { getBogotaDayKey } from '../utils/date-utils';
import { calcularDiasMoraCliente } from './dias-mora-cliente';
import { calcularSituacionFinanciera } from './situacion-financiera-cliente';
import {
  UMBRALES_DE_MORA,
  bandaDeMora,
  esClaveDeMora,
  nivelDeMora,
  rangoDeDias,
} from '../common/clasificacion-de-mora';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { ConfiguracionService } from '../configuracion/configuracion.service';
import {
  EstadoAprobacion,
  FrecuenciaPago,
  NivelRiesgo,
  Prisma,
  RolUsuario,
  TipoContenidoMultimedia,
} from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { generarPDFClientes } from '../templates/exports/clientes.template';
import { generarExcelClientesCreditosImportable } from '../templates/exports/importables.template';
import { unoDeLosPermitidos } from '../common/texto.util';
import { auditarSolicitudAprobacion } from '../common/auditoria-solicitud';
import { auditarEdicionCliente } from './auditoria-edicion';
import { recalcularResumenMoraCliente } from '../loans/mora.service';
import { tokensNormalizadosDeBusqueda } from '../common/busqueda-por-palabras';
import { esReferenciaClienteRegistrado } from '../importaciones/cedula-provisional';
import {
  cursorDeltaActualizado,
  idsParaRecuperacion,
} from '../common/cursor-delta';

/**
 * Un archivo que la pantalla manda al guardar un cliente.
 *
 * Los once campos son los que `updateClient` lee para crear la fila de `multimedia`
 * (clients.service.ts:298-334). Todo opcional porque la pantalla no manda siempre lo
 * mismo: la url llega en `url`, en `path` o en `ruta` segun de donde venga el archivo,
 * y esa cascada es justo lo que `any[]` dejaba sin comprobar.
 */
export type ArchivoDeCliente = {
  // Los tres primeros van OBLIGATORIOS, y lo dice el esquema: `tipoContenido`,
  // `tipoArchivo` y `nombreOriginal` son columnas NO nulables de `Multimedia`
  // (schema.prisma:835-838), asi que un archivo sin ellos hace fallar el `createMany`.
  // Con `any[]` eso no se veia en ningun sitio, y este endpoint no tiene DTO, o sea que
  // nada valida el cuerpo en ejecucion: el fallo sale al insertar.
  tipoContenido: TipoContenidoMultimedia;
  tipoArchivo: string;
  nombreOriginal: string;
  formato?: string;
  nombreAlmacenamiento?: string;
  ruta?: string;
  path?: string;
  url?: string;
  tamanoBytes?: number;
  subidoPorId?: string;
};

function agregarAndAlWhere(
  where: Prisma.ClienteWhereInput,
  extra: Prisma.ClienteWhereInput[],
) {
  let previas: Prisma.ClienteWhereInput[] = [];
  if (Array.isArray(where.AND)) previas = where.AND;
  else if (where.AND) previas = [where.AND];
  where.AND = [...previas, ...extra];
}

@Injectable()
export class ClientsService {
  private readonly logger = new Logger(ClientsService.name);

  private isCollector(actor?: { rol?: RolUsuario } | null) {
    return String(actor?.rol || '').toUpperCase() === RolUsuario.COBRADOR;
  }

  /**
   * Scope estándar del cobrador: solo clientes asignados a su ruta activa.
   * Se usa en listados operativos del dashboard.
   */
  private collectorClientScope(
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Prisma.ClienteWhereInput {
    const rol = String(actor?.rol || '').toUpperCase();
    if (!actor?.id) return {};

    if (this.isCollector(actor)) {
      return {
        asignacionesRuta: {
          some: {
            activa: true,
            OR: [{ cobradorId: actor.id }, { ruta: { cobradorId: actor.id } }],
          },
        },
      };
    }

    // El supervisor solo ve clientes con asignacion activa en una ruta suya.
    if (rol === RolUsuario.SUPERVISOR) {
      return {
        asignacionesRuta: {
          some: {
            activa: true,
            ruta: { supervisorId: actor.id },
          },
        },
      };
    }

    return {};
  }

  /**
   * El mismo acotado por ruta, sin exigir que la asignación esté ACTIVA.
   *
   * Solo para la sincronización incremental. Lo que cambia es `activa`, nada
   * más: sigue exigiendo que la asignación sea de este cobrador o de una ruta
   * suya, que es la autorización. Sin esto, un cliente movido a otra ruta
   * nunca volvería a aparecer en el delta del cobrador anterior y su copia
   * local se quedaría con un cliente que ya no le toca.
   *
   * Devuelve `null` cuando no hay nada que acotar (admin, coordinador), para
   * que quien llama borre la clave en vez de dejar un filtro vacío que
   * Prisma interpretaría como «tiene al menos una asignación».
   */
  private scopeSinExigirAsignacionActiva(
    acotado: Prisma.ClienteWhereInput['asignacionesRuta'],
  ): Prisma.ClienteWhereInput['asignacionesRuta'] | null {
    const some = acotado?.some;
    if (!some) return null;

    /*
     * `activa` se quita por nombre, y el resto del criterio se conserva tal
     * cual. Reconstruirlo a mano aquí habría duplicado la regla de quién ve
     * qué, que es exactamente la clase de copia que luego diverge.
     */
    const { activa: _activa, ...sinActiva } = some;
    return { some: sinActiva };
  }

  /**
   * Scope para creación de crédito: el cobrador puede ver todos los clientes
   * disponibles (no eliminados, no en lista negra) igual que el supervisor.
   * Esto le permite asignar un crédito a cualquier cliente activo.
   */
  private creditCreationClientScope(
    actor?: { id?: string; rol?: RolUsuario } | null,
  ): Prisma.ClienteWhereInput {
    if (!this.isCollector(actor)) return {};
    // Para el cobrador en contexto de crédito: excluir solo lista negra.
    // El supervisor no tiene restricción de scope, así que el cobrador tampoco
    // la tendrá al crear un crédito.
    return { enListaNegra: false };
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly notificacionesService: NotificacionesService,
    private readonly notificacionesGateway: NotificacionesGateway,
    private readonly configuracionService: ConfiguracionService,
  ) {}

  private esRolAdminOSuperAdmin(rol?: string | null): boolean {
    const normalized = String(rol || '').toUpperCase();
    return normalized === 'ADMIN' || normalized === 'SUPER_ADMINISTRADOR';
  }

  async create(createClientDto: CreateClientDto) {
    if (!createClientDto.creadoPorId)
      throw new UnauthorizedException('Usuario autenticado requerido');
    // Validar si ya existe un cliente con ese documento
    const clienteExistente = await this.prisma.cliente.findFirst({
      where: { dni: createClientDto.dni },
    });

    if (clienteExistente) {
      if (!clienteExistente.eliminadoEn) {
        throw new ConflictException(
          `Ya existe un cliente activo con ese número de documento: ${createClientDto.dni}`,
        );
      } else {
        throw new ConflictException(
          `El cliente con documento ${createClientDto.dni} ya existe pero está archivado. Restáuralo desde la sección de Archivados.`,
        );
      }
    }

    // Generar código único (simple por ahora)
    const count = await this.prisma.cliente.count();
    const codigo = `C-${(count + 1).toString().padStart(4, '0')}`;

    // Extraer campos que no están en el modelo Cliente o necesitan mapeo
    const {
      rutaId: _rutaId,
      observaciones: _observaciones,
      archivos: _archivos,
      ...clientData
    } = createClientDto;

    const cliente = await this.prisma.cliente.create({
      data: {
        ...clientData,
        codigo,
        creadoPorId: createClientDto.creadoPorId,
        /*
         * `rutaId` y `observaciones` se descartan arriba, y NO es un pendiente
         * —aqui decia «TODO: Manejar asignacion de ruta»—.
         *
         * En este sistema la ruta la lleva el CREDITO (`Prestamo.rutaId`) y
         * `AsignacionRuta` se deriva de los creditos del cliente: lo hace
         * `sincronizar-asignaciones.ts`, que ademas desactiva lo que no
         * corresponda. Crear aqui una asignacion sin credito la dejaria viva
         * hasta la primera sincronizacion y despues desapareceria sola.
         *
         * La consecuencia que si habia que atender: un cliente recien creado
         * no sale en la lista del cobrador ni en la del supervisor, porque las
         * dos filtran por asignacion activa. Ahora el aviso de la pantalla lo
         * dice al crearlo, en vez de dejar pensar que no se guardo.
         */
      },
    });

    this.notificacionesGateway.broadcastClientesActualizados({
      accion: 'CREAR',
      clienteId: cliente.id,
    });
    this.notificacionesGateway.broadcastDashboardsActualizados({
      accion: 'CREAR_CLIENTE',
    });

    return cliente;
  }

  findAll() {
    return this.prisma.cliente.findMany({
      where: { eliminadoEn: null },
      orderBy: { creadoEn: 'desc' },
    });
  }

  findOne(id: string) {
    return this.prisma.cliente.findUnique({
      where: { id },
      include: {
        /**
         * `prestamos: true` trae las columnas del credito pero NO sus cuotas, y el
         * portal del cliente las necesita: contaba las pagadas y las vencidas sobre
         * `p.cuotas`, que llegaba vacio, asi que mostraba 0 cuotas pagadas en todos
         * los creditos.
         *
         * Se piden con `select` acotado a los tres campos que ese calculo usa
         * (`isCuotaNoPagada` mira `estado`, y `resolveFechaEfectivaCuota` mira la
         * fecha y la prorroga). Es un cliente, no una lista: son sus dos o tres
         * creditos, no toda la cartera.
         */
        prestamos: {
          include: {
            cuotas: {
              select: {
                id: true,
                numeroCuota: true,
                estado: true,
                fechaVencimiento: true,
                fechaVencimientoProrroga: true,
                // La suma de mora acumulada del portal sale de aqui.
                montoInteresMora: true,
                // Los abonos de cartera historica viven en la cuota (no hay
                // Pago detras), y el historial del portal los muestra como
                // pagos importados. `monto` es el valor de la cuota.
                monto: true,
                montoPagado: true,
                fechaPago: true,
              },
              orderBy: { numeroCuota: 'asc' },
            },
          },
        },
        /**
         * Lo mismo con los pagos: `pagos: true` no trae `detalles`, y el vinculo
         * pago->cuota vive ahi (`model Pago` no tiene columna `cuotaId`). Sin esto el
         * historial del portal mostraba "cuota 1" en TODOS los pagos.
         */
        pagos: {
          where: { reversion: null },
          orderBy: { fechaPago: 'desc' },
          include: {
            detalles: {
              select: {
                // `id` de la cuota sirve para no duplicar en el historial los
                // abonos que SI tienen Pago: la cuota tambien guarda
                // fechaPago/montoPagado y sin esta clave saldrian dos veces.
                cuota: { select: { id: true, numeroCuota: true } },
              },
            },
          },
        },
        /**
         * Las notas de las visitas de ruta del cliente: son comentarios sobre
         * el credito que la pestana de seguimiento del portal agrupa por
         * prestamo. Solo las que tienen texto; las demas son gestion sin nota.
         */
        registrosVisitas: {
          where: { notas: { not: null } },
          select: {
            id: true,
            prestamoId: true,
            estadoVisita: true,
            notas: true,
            fechaVisita: true,
            creadoEn: true,
            cobrador: { select: { nombres: true, apellidos: true } },
          },
          orderBy: { creadoEn: 'desc' },
          take: 100,
        },
        archivos: {
          where: { estado: 'ACTIVO' },
        },
        /**
         * La ruta asignada. El listado (`getAllClients`) ya la incluia y de ahi
         * componia `rutaNombre`, pero el detalle no, y el portal del cliente la lee
         * del DETALLE: `asignacionesRuta?.[0]?.ruta?.nombre` salia `undefined` y la
         * pantalla mostraba "Sin Ruta" en todos los clientes.
         *
         * Se usa la misma forma que el listado para que las dos respuestas digan lo
         * mismo: solo la asignacion activa, y de la ruta solo lo que se muestra.
         */
        asignacionesRuta: {
          where: { activa: true },
          include: {
            ruta: { select: { id: true, nombre: true, codigo: true } },
          },
          take: 1,
        },
      },
    });
  }

  async update(
    id: string,
    updateClientDto: UpdateClientDto,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const {
      rutaId: _rutaId,
      observaciones: _observaciones,
      archivos,
      creadoPorId: _creadoPorId,
      idempotencyKey: _idempotencyKey,
      version: versionBase,
      ...clientData
    } = updateClientDto;

    // Un cobrador solo puede modificar clientes de sus rutas. Se comprueba
    // con el mismo scope que las lecturas; si no lo alcanza, 404 (no se revela
    // que el cliente existe).
    if (!actor?.id) throw new UnauthorizedException('Usuario autenticado requerido');
    const accesible = await this.prisma.cliente.findFirst({
      where: { id, eliminadoEn: null, ...this.collectorClientScope(actor) },
    });
    if (!accesible) {
      throw new NotFoundException('Cliente no encontrado');
    }

    // El coordinador edita clientes de cualquier ruta en lectura, pero la
    // escritura queda acotada a las que coordina — igual que blacklist,
    // archivado y restauración.
    await this.assertCoordinadorAlcanzaCliente(id, actor);

    // Control de conflictos (bloqueo optimista): si el cliente fue modificado
    // por otra persona/dispositivo DESPUÉS de que este usuario empezó a editar,
    // no sobrescribimos en silencio. Se rechaza como conflicto (409) y el sync
    // lo enruta al pipeline de conflictos para revisión manual. Opcional: solo
    // se verifica si el cliente envió su `version` base.
    if (
      versionBase != null &&
      Number(versionBase) !== Number(accesible.version ?? 1)
    ) {
      throw new ConflictException(
        'El cliente fue modificado por otra persona desde que empezaste a editarlo. Revisa los cambios antes de guardar.',
      );
    }

    const clienteConArchivos = await this.guardarEdicion(
      accesible, clientData,
      archivos && this.archivosDeEdicionParcial(id, archivos, actor.id),
      { id: actor.id, rol: actor.rol }, 'PATCH',
    );

    this.notificacionesGateway.broadcastClientesActualizados({
      accion: 'ACTUALIZAR',
      clienteId: id,
    });

    return clienteConArchivos;
  }

  async remove(
    id: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const userId = actor?.id || '';
    const cliente = await this.prisma.cliente.findUnique({ where: { id } });
    if (!cliente) throw new NotFoundException('Cliente no encontrado');

    // Archivar un cliente archiva también TODOS sus créditos: un coordinador
    // solo puede hacerlo sobre clientes de rutas que coordina, la misma
    // frontera que la lista negra.
    await this.assertCoordinadorAlcanzaCliente(id, actor);

    // El cliente y sus créditos se archivan juntos, en la misma transacción.
    // Antes solo se marcaba el cliente: sus créditos seguían ACTIVOS y aparecían
    // en cartera, mora y cuentas vencidas como deudas de un cliente que ya no
    // existe en el sistema.
    //
    // El cliente y sus créditos comparten la MISMA marca de tiempo de archivado.
    // De ahí sale luego la restauración: solo vuelven los créditos que se
    // archivaron con el cliente, no los que se archivaron por separado antes.
    const momentoArchivado = new Date();

    const { clienteEliminado, idsCreditos } = await this.prisma.$transaction(
      async (tx) => {
        const creditosDelCliente = await tx.prestamo.findMany({
          where: { clienteId: id, eliminadoEn: null },
          select: { id: true },
        });
        const ids = creditosDelCliente.map((p) => p.id);

        const clienteActualizado = await tx.cliente.update({
          where: { id },
          data: { eliminadoEn: momentoArchivado },
        });

        if (ids.length > 0) {
          await tx.prestamo.updateMany({
            where: { id: { in: ids } },
            data: {
              // No se toca `estado`: un crédito que estaba en mora SIGUE en mora.
              // Marcarlo aquí como PERDIDA perdía ese dato y, al restaurar el
              // cliente, el crédito volvía como ACTIVO escondiendo la mora.
              // Para quedar excluido basta `eliminadoEn`.
              eliminadoEn: momentoArchivado,
              estadoSincronizacion: 'PENDIENTE',
            },
          });

          // Cerrar las aprobaciones pendientes de esos créditos: si quedaran
          // PENDIENTES, aprobarlas reviviría un crédito archivado.
          await tx.aprobacion.updateMany({
            where: {
              referenciaId: { in: ids },
              estado: EstadoAprobacion.PENDIENTE,
            },
            data: {
              estado: EstadoAprobacion.RECHAZADO,
              comentarios: 'Crédito archivado junto con su cliente',
              revisadoEn: new Date(),
            },
          });
        }

        // Los créditos archivados dejan de contar para la mora: el riesgo se
        // recalcula en la misma transacción, no en la corrida de las 6 a. m.
        await recalcularResumenMoraCliente(tx, id);

        await this.auditService.create({
          usuarioId: userId,
          accion: 'ELIMINAR_CLIENTE',
          entidad: 'Cliente',
          entidadId: id,
          datosAnteriores: {
            nombres: cliente.nombres,
            apellidos: cliente.apellidos,
            dni: cliente.dni,
          },
          datosNuevos: {
            eliminadoEn: clienteActualizado.eliminadoEn,
            creditosArchivados: ids.length,
          },
        }, tx);
        return { clienteEliminado: clienteActualizado, idsCreditos: ids };
      },
    );

    this.notificacionesGateway.broadcastClientesActualizados({
      accion: 'ELIMINAR',
      clienteId: id,
    });
    if (idsCreditos.length > 0) {
      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'ELIMINAR',
      });
    }

    return clienteEliminado;
  }

  async restore(
    id: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const userId = actor?.id || '';
    const cliente = await this.prisma.cliente.findUnique({ where: { id } });
    if (!cliente) throw new NotFoundException('Cliente no encontrado');

    // La restauración devuelve al cliente y a sus créditos a la operación:
    // mismo perímetro que el archivado, sobre el registro ya archivado.
    await this.assertCoordinadorAlcanzaCliente(id, actor, {
      incluirArchivados: true,
    });

    // La marca de tiempo de archivado identifica a los créditos que se
    // archivaron junto con el cliente (ver `remove`). Sin ella no hay nada que
    // restaurar.
    const marcaArchivado = cliente.eliminadoEn;
    if (!marcaArchivado) {
      throw new BadRequestException('El cliente no está archivado');
    }

    // Restauración espejo del archivado: al volver el cliente también vuelven
    // los créditos que se archivaron con él, para que no quede un cliente activo
    // sin su deuda. Cada crédito recupera el estado que ya tenía —`remove` no se
    // lo pisa—, así un crédito en mora vuelve a mora y no a ACTIVO.
    const { clienteRestaurado, idsCreditos } = await this.prisma.$transaction(
      async (tx) => {
        const creditosArchivados = await tx.prestamo.findMany({
          where: { clienteId: id, eliminadoEn: marcaArchivado },
          select: { id: true },
        });
        const ids = creditosArchivados.map((p) => p.id);

        const clienteActualizado = await tx.cliente.update({
          where: { id },
          data: { eliminadoEn: null },
        });

        if (ids.length > 0) {
          await tx.prestamo.updateMany({
            where: { id: { in: ids } },
            data: {
              eliminadoEn: null,
              estadoSincronizacion: 'PENDIENTE',
            },
          });
        }

        // Los créditos vuelven a contar para la mora: el riesgo se recalcula
        // aquí —las cuotas pudieron vencer mientras el cliente estaba
        // archivado— y no en la corrida de las 6 a. m.
        await recalcularResumenMoraCliente(tx, id);

        await this.auditService.create({
          usuarioId: userId,
          accion: 'RESTAURAR_CLIENTE',
          entidad: 'Cliente',
          entidadId: id,
          datosAnteriores: { eliminadoEn: cliente.eliminadoEn },
          datosNuevos: {
            eliminadoEn: null,
            creditosRestaurados: ids.length,
          },
        }, tx);
        return { clienteRestaurado: clienteActualizado, idsCreditos: ids };
      },
    );

    this.notificacionesGateway.broadcastClientesActualizados({
      accion: 'RESTAURAR',
      clienteId: id,
    });
    if (idsCreditos.length > 0) {
      this.notificacionesGateway.broadcastPrestamosActualizados({
        accion: 'RESTAURAR',
      });
    }

    return clienteRestaurado;
  }

  /**
   * Los días de mora de cada cliente del scope, en SQL.
   *
   * ── Por qué es un fragmento compartido y no dos consultas ─────────────
   *
   * Este mismo cálculo lo necesitan dos cosas: el conteo de las tarjetas de
   * indicadores y el FILTRO por banda del listado. Mientras el conteo era
   * global y el filtro se aplicaba en el navegador sobre la página cargada, la
   * tarjeta podía decir 40 críticos y la lista mostrar 7 —los que cayeron en
   * los primeros 100—. Que las dos salgan del mismo texto es lo que hace que
   * la cifra y la lista digan lo mismo.
   *
   * Reproduce exactamente `calcularDiasMoraOperativos`:
   *  - cuota impaga más antigua por cliente (`DISTINCT ON`);
   *  - días en zona Bogotá;
   *  - frecuencia DIARIO sin domingos, con la misma fórmula cerrada;
   *  - resto de frecuencias, días calendario.
   *
   * Los ids van como parámetro (`= ANY($1)`), no interpolados en el texto.
   */
  private cteDiasDeMora(ids: string[]): Prisma.Sql {
    return Prisma.sql`
      WITH cuota_mas_antigua AS (
                      SELECT DISTINCT ON (pr."clienteId")
                             pr."clienteId",
                             pr."frecuenciaPago"::text AS "frecuenciaPago",
                             c."fechaVencimiento"
                      FROM   "Prestamo" pr
                      JOIN   cuotas c ON c."prestamoId" = pr.id
                      WHERE  pr."clienteId" = ANY(${ids})
                        AND  pr."eliminadoEn" IS NULL
                        AND  c.estado <> 'PAGADA'
                      ORDER BY pr."clienteId",
                               c."fechaVencimiento" ASC
                    ),
                    raw_dias AS (
                      SELECT
                        cl.id AS "clienteId",
                        cma."frecuenciaPago",
                        (NOW() AT TIME ZONE 'America/Bogota')::date -
                        (cma."fechaVencimiento" AT TIME ZONE 'America/Bogota')::date
                        AS dias_cal
                      FROM   "Cliente" cl
                      LEFT JOIN cuota_mas_antigua cma ON cma."clienteId" = cl.id
                      WHERE  cl.id = ANY(${ids})
                        AND  cl."eliminadoEn" IS NULL
                    ),
                    dias_por_cliente AS (
                      SELECT
                        "clienteId",
                        CASE
                          WHEN dias_cal IS NULL OR dias_cal <= 0 THEN 0
                          WHEN UPPER(COALESCE("frecuenciaPago", 'X')) = 'DIARIO' THEN
                            -- Excluir domingos: misma fórmula cerrada que
                            -- calcularDiasMoraOperativos. inicio = dia_semana(venc+1).
                            GREATEST(0, dias_cal - (
                              CASE
                                WHEN EXTRACT(DOW FROM
                                  (NOW() AT TIME ZONE 'America/Bogota')::date - dias_cal + 1
                                )::int = 0
                                THEN 1 + FLOOR((dias_cal - 1) / 7.0)::int
                                ELSE GREATEST(0, FLOOR(
                                  (dias_cal - 1 -
                                    (6 - EXTRACT(DOW FROM
                                      (NOW() AT TIME ZONE 'America/Bogota')::date - dias_cal + 1
                                    )::int)
                                  ) / 7.0 + 1
                                ))::int
                              END
                            ))
                          ELSE dias_cal
                        END AS dias
                      FROM raw_dias
                    )
    `;
  }

  /**
   * Los ids de los clientes que este actor PUEDE tener en su copia local.
   *
   * ── Por qué hace falta ────────────────────────────────────────────────────
   *
   * El delta (`?desde=`) solo sabe decir dos cosas: «esto cambió» y «esto se
   * borró» (`eliminadoEn`). Hay un tercer caso que no cubre y que es de
   * aislamiento, no de comodidad: **un registro puede dejar de estar
   * autorizado sin haber sido borrado**. Un cliente que se reasigna a otra
   * ruta sale del alcance del cobrador anterior, deja de aparecer en su delta
   * —porque ya no está en su scope— y nunca se borra, así que su nombre, su
   * dirección, su teléfono y su deuda se quedan en ese dispositivo para
   * siempre.
   *
   * Y no basta con que el servidor avise de las bajas: cuando se cambia el
   * cobrador de una ruta, las filas de `asignaciones_rutas` pasan a apuntar al
   * NUEVO cobrador (`routes.service.ts`, al actualizar `cobradorId`), así que
   * del anterior no queda rastro que consultar. La única comprobación fiable
   * es al revés: que el dispositivo pregunte qué le corresponde y borre todo
   * lo demás.
   *
   * Se devuelven solo ids, con el mismo `collectorClientScope` que gobierna
   * todas las demás lecturas, para que no haya dos definiciones de alcance.
   */
  async idsAutorizados(actor?: { id?: string; rol?: RolUsuario } | null) {
    const filas = await this.prisma.cliente.findMany({
      where: { eliminadoEn: null, ...this.collectorClientScope(actor) },
      select: { id: true },
    });
    return {
      ids: filas.map((c) => c.id),
      total: filas.length,
      generadoEn: new Date().toISOString(),
    };
  }

  async getAllClients(
    filters: {
      nivelRiesgo?: string;
      ruta?: string;
      search?: string;
      /**
       * Cuando es `true`, el cobrador obtiene todos los clientes no bloqueados
       * (mismo alcance que el supervisor) en lugar del scope restringido a su ruta.
       * Úsese exclusivamente al poblar selectores de creación de crédito.
       */
      forCredit?: boolean;
      /**
       * Sincronización incremental: solo lo que cambió DESPUÉS de esta fecha (ISO).
       * Con `desde` se incluyen además los BORRADOS (filas con `eliminadoEn`),
       * para que la copia offline pueda quitarlos.
       */
      desde?: string;
      cursorId?: string;
      hasta?: string;
      ids?: string;
      /** Página (1-based). Default: 1. */
      page?: number;
      /** Registros por página. Default: 100. Máximo: 200. */
      limit?: number;
      /**
       * Banda de mora operativa: `minimo`, `leve`, `precaucion`, `moderado`,
       * `critico`, o la agrupación gruesa `sinMora` / `riesgoMedio` /
       * `altoRiesgo`.
       *
       * Se evalúa en SQL sobre el scope COMPLETO y antes de paginar. Antes no
       * existía y el navegador filtraba sobre la página cargada: un cliente
       * crítico en la posición 101 no aparecía nunca, mientras la tarjeta de
       * indicadores —que sí contaba sobre todo el scope— lo incluía. La cifra
       * y la lista decían cosas distintas.
       */
      bandaMora?: string;
      /**
       * Frecuencia de pago de alguno de sus créditos (`DIARIO`, `SEMANAL`,
       * `QUINCENAL`, `MENSUAL`). Se resuelve con `prestamos.some` para que un
       * cliente con varios créditos aparezca una sola vez cuando al menos uno
       * coincide, sin duplicarse ni romper conteos, paginación ni exportes.
       */
      frecuencia?: string;
      /**
       * Estado de aprobación del cliente (`PENDIENTE`, `APROBADO`,
       * `RECHAZADO`). El filtro "Pendientes" de la lista se resuelve en SQL
       * sobre el scope completo, no sobre la página visible.
       */
      estadoAprobacion?: string;
    },
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const tInicio = Date.now();
    const mem0 = process.memoryUsage();
    try {
      this.logger.log(
        `[Clients] inicio — RSS=${Math.round(mem0.rss / 1024 / 1024)}MB heap=${Math.round(mem0.heapUsed / 1024 / 1024)}MB filtros=${JSON.stringify(filters)}`,
      );

      const {
        nivelRiesgo = 'all',
        ruta = '',
        search = '',
        forCredit = false,
        desde,
        page: pageRaw = 1,
        limit: limitRaw = 100,
        bandaMora,
        frecuencia,
        estadoAprobacion,
      } = filters;

      // Paginación: tope en 200 para evitar cargar toda la tabla en memoria.
      // Una sola petición sin paginación con 10.000 clientes sube el RSS
      // en +191 MB; con 5 simultáneas supera el límite de 512 MB de Render.
      const limit = Math.min(Math.max(1, Number(limitRaw) || 100), 200);
      const page = Math.max(1, Number(pageRaw) || 1);
      const skip = (page - 1) * limit;

      // Construir filtros de forma segura.
      // En contexto de creación de crédito el cobrador usa el scope amplio
      // (todos los clientes no bloqueados); en el resto de vistas usa el scope
      // restringido a su ruta asignada.
      const delta = cursorDeltaActualizado(
        desde,
        filters.cursorId,
        filters.hasta,
      );
      const ids = idsParaRecuperacion(filters.ids);
      if ((ids || delta) && !actor?.id) throw new UnauthorizedException();
      if (ids && desde)
        throw new BadRequestException('Use IDs o cursor, no ambos.');
      const clientScope =
        !ids && !delta && forCredit && this.isCollector(actor)
          ? this.creditCreationClientScope(actor)
          : this.collectorClientScope(actor);

      const where: Prisma.ClienteWhereInput = {
        eliminadoEn: null, // Solo clientes no eliminados
        ...clientScope,
      };
      if (ids) where.id = { in: ids };

      /*
       * Sincronización incremental (mismo mecanismo que /loans).
       *
       * Con `desde` se devuelve solo lo que cambió después de esa hora, y se
       * LEVANTA el filtro de borrados: un cliente eliminado en el servidor
       * tiene que llegar al teléfono para que lo quite de su copia.
       *
       * ── Lo que aquí NO se puede levantar ─────────────────────────────────
       *
       * Esta rama borraba también `asignacionesRuta`, que para un COBRADOR y
       * un SUPERVISOR no es un filtro de conveniencia: es SU AUTORIZACIÓN. Sin
       * él, el `where` quedaba en un solo `OR` de fechas y la consulta
       * devolvía la cartera entera de la empresa.
       *
       * Y era el camino normal, no un caso raro: la primera sincronización es
       * completa y respeta el scope, pero de la segunda en adelante todas
       * llevan `desde`. O sea que a partir del segundo arranque la copia local
       * de un cobrador se llenaba con nombres, documentos, teléfonos y
       * direcciones de clientes que no son suyos.
       *
       * ── Por qué alguien lo borró, y qué se hace en su lugar ──────────────
       *
       * Porque el scope exige `activa: true`, y hay un caso donde eso estorba:
       * al mover un cliente a otra ruta, su asignación vieja se desactiva, así
       * que con `activa: true` el cliente desaparece del delta y el teléfono
       * del cobrador anterior se queda con una copia vieja para siempre.
       * (Archivar un cliente NO desactiva su asignación —`remove()` no toca
       * `asignaciones_rutas`—, así que para los borrados el filtro nunca
       * estorbaba.)
       *
       * La salida es relajar `activa`, no quitar el acotado: se sigue
       * exigiendo que la asignación sea DE ESTE cobrador, activa o no. Los
       * borrados llegan, los movidos llegan, y los de otra ruta no.
       */
      const desdeFecha = desde ? new Date(desde) : null;
      const esIncremental = Boolean(
        desdeFecha && !Number.isNaN(desdeFecha.getTime()),
      );
      if (delta) {
        delete where.eliminadoEn;
        delete where.asignacionesRuta;
        const borradosScope = this.scopeSinExigirAsignacionActiva(
          clientScope.asignacionesRuta,
        );
        where.AND = [
          delta.filtro,
          {
            OR: [
              { eliminadoEn: null, ...clientScope },
              {
                eliminadoEn: { not: null },
                ...clientScope,
                ...(borradosScope && { asignacionesRuta: borradosScope }),
              },
            ],
          },
        ];
      } else if (esIncremental) {
        delete (where as Record<string, unknown>).eliminadoEn;
        const scopeDeSincronizacion = this.scopeSinExigirAsignacionActiva(
          where.asignacionesRuta,
        );
        if (scopeDeSincronizacion) {
          where.asignacionesRuta = scopeDeSincronizacion;
        } else {
          delete (where as Record<string, unknown>).asignacionesRuta;
        }
        (where as Record<string, unknown>).OR = [
          { actualizadoEn: { gt: desdeFecha } },
          { eliminadoEn: { gt: desdeFecha } },
        ];
      }

      // Filtro por nivel de riesgo
      if (nivelRiesgo !== 'all') {
        // `unoDeLosPermitidos` comprueba Y estrecha. El `includes(x as NivelRiesgo)` de
        // antes validaba pero no estrechaba nada, asi que al asignar seguia siendo texto.
        const nivel = unoDeLosPermitidos(
          nivelRiesgo,
          Object.values(NivelRiesgo),
        );
        if (nivel) {
          where.nivelRiesgo = nivel;
        } else {
          this.logger.warn(`Nivel de riesgo inválido recibido: ${nivelRiesgo}`);
        }
      }

      // Filtro por ruta
      if (ruta && ruta !== '') {
        where.asignacionesRuta = {
          some: {
            ...(where.asignacionesRuta?.some || {}),
            rutaId: ruta,
            activa: true,
          },
        };
      }

      // Filtro por frecuencia de pago de sus créditos.
      // `some` (y no `every` ni un filtro en memoria) para que el cliente
      // aparezca UNA vez cuando al menos uno de sus créditos coincide, aunque
      // tenga otros con otra frecuencia. Al resolverse en SQL respeta la
      // paginación, los conteos y los totales, no solo la página visible.
      if (frecuencia && frecuencia !== '' && frecuencia !== 'all') {
        const frecuenciaValida = unoDeLosPermitidos(
          frecuencia,
          Object.values(FrecuenciaPago),
        );
        if (frecuenciaValida) {
          where.prestamos = {
            some: { eliminadoEn: null, frecuenciaPago: frecuenciaValida },
          };
        } else {
          this.logger.warn(
            `Frecuencia de pago inválida recibida: ${frecuencia}`,
          );
        }
      }

      // Filtro por estado de aprobación: antes "Pendientes" solo se filtraba
      // en el navegador sobre la página cargada, así que un cliente pendiente
      // en la posición 101 no aparecía nunca al filtrar.
      if (
        estadoAprobacion &&
        estadoAprobacion !== '' &&
        estadoAprobacion !== 'all'
      ) {
        const estado = unoDeLosPermitidos(
          estadoAprobacion,
          Object.values(EstadoAprobacion),
        );
        if (estado) {
          where.estadoAprobacion = estado;
        } else {
          this.logger.warn(
            `Estado de aprobación inválido recibido: ${estadoAprobacion}`,
          );
        }
      }

      // Filtro por búsqueda: cada palabra del texto debe aparecer en al
      // menos un campo. Antes se comparaba el texto entero, así que
      // "Yenifer Marin Cordoba" no encontraba a "Yenifer / Marin Cordoba".
      if (search && search.trim() !== '') {
        // Cada palabra contra `busquedaNorm` (texto ya sin tildes), que
        // incluye código, documento, nombres, apellidos, teléfono y correo.
        const busqueda = tokensNormalizadosDeBusqueda(search).map((token) => ({
          OR: [
            { busquedaNorm: { contains: token } },
            {
              // La referencia provisional "REF-…" se escribió sobre el
              // código: conservar el atajo que le quitaba el prefijo.
              codigo: {
                contains: esReferenciaClienteRegistrado(token.toUpperCase())
                  ? token.slice(4)
                  : token,
                mode: 'insensitive' as const,
              },
            },
          ],
        }));
        agregarAndAlWhere(where, busqueda);
      }

      this.logger.log(`Query where clause: ${JSON.stringify(where)}`);

      // En modo incremental solo necesitamos los clientes que cambiaron:
      // sin estadísticas ni relaciones extra. Se aplica el mismo límite de
      // paginación que el modo normal para no bloquear el pool de conexiones.
      if (esIncremental || ids) {
        const t0 = Date.now();
        const mem0 = process.memoryUsage();
        this.logger.log(
          `[Clients incremental] inicio — heap: ${Math.round(mem0.heapUsed / 1024 / 1024)}MB RSS: ${Math.round(mem0.rss / 1024 / 1024)}MB`,
        );
        const clientes = await this.prisma.cliente.findMany({
          where,
          select: {
            id: true,
            codigo: true,
            dni: true,
            nombres: true,
            apellidos: true,
            telefono: true,
            direccion: true,
            correo: true,
            nivelRiesgo: true,
            eliminadoEn: true,
            actualizadoEn: true,
            /*
             * La ruta tiene que viajar en el delta.
             *
             * La pantalla del cobrador sin conexión arma su jornada filtrando
             * los clientes de su copia local por `rutaId`
             * (`VistaCobrador`: `offlineClientes.filter(c => c.rutaId === miRuta.id)`).
             * Este `select` no la traía, así que cada cliente que llegaba por
             * un delta se guardaba sin ruta y DESAPARECÍA de la jornada: el
             * cobrador se quedaba sin ese cliente justo cuando no tiene red
             * para volver a bajarlo todo.
             *
             * Y hace falta que venga aunque el teléfono ya la tenga guardada,
             * porque es el único modo de que un cambio de ruta se propague:
             * con la copia local fusionando campos, sin este dato el cliente
             * se quedaría en la ruta vieja para siempre.
             */
            asignacionesRuta: {
              where: { activa: true },
              select: { rutaId: true },
              take: 1,
            },
          },
          orderBy: delta
            ? [{ actualizadoEn: 'asc' }, { id: 'asc' }]
            : { actualizadoEn: 'asc' },
          take: ids?.length ?? limit,
          skip: delta || ids ? undefined : skip,
        });
        const mem1 = process.memoryUsage();
        this.logger.log(
          `[Clients incremental] fin — ${clientes.length} registros en ${Date.now() - t0}ms, heap: ${Math.round(mem1.heapUsed / 1024 / 1024)}MB RSS: ${Math.round(mem1.rss / 1024 / 1024)}MB`,
        );
        /*
         * `rutaId` plano, igual que en el listado completo.
         *
         * Devolverlo anidado en `asignacionesRuta[0].rutaId` dejaría dos
         * formas distintas para el mismo campo según el endpoint, que es
         * exactamente el error que ya costó varias pantallas leyendo el campo
         * del otro sitio y un `|| 0` tragándose el `undefined`.
         */
        return {
          ...(delta && { deltaClientes: { hasta: delta.hasta } }),
          clientes: clientes.map(({ asignacionesRuta, ...cliente }) => ({
            ...cliente,
            rutaId: asignacionesRuta[0]?.rutaId ?? null,
          })),
        };
      }

      // Obtener clientes con relaciones necesarias
      // Las 5 consultas van en paralelo. Estaban encadenadas con await una tras
      // otra: la lista, y despues tres conteos y un promedio que no dependen de
      // nada. Con la base en la nube cada viaje suma su latencia, asi que el
      // listado tardaba cinco esperas en vez de una. Es lo que lo hacia sentir
      // mucho mas lento que el de creditos.
      const statsScope = this.collectorClientScope(actor);

      /*
       * IDs de todos los clientes del scope (no filtrados, no paginados).
       *
       * Se necesita la lista de IDs para el $queryRaw de estadísticas de mora:
       * Prisma no puede pasar un WhereInput a una consulta raw, pero sí una
       * lista de IDs como parámetro `= ANY($1)`. Con el scope de cobrador
       * restringido a su ruta, los IDs son los de esa ruta; con scope vacío
       * (admin/supervisor) son todos los clientes no eliminados.
       *
       * El `select: { id: true }` mantiene la consulta ligera.
       */
      const idsDelScope = (
        await this.prisma.cliente.findMany({
          where: { eliminadoEn: null, ...statsScope },
          select: { id: true },
        })
      ).map((c) => c.id);

      /*
       * El filtro por banda de mora, en SQL y ANTES de paginar.
       *
       * ── Lo que pasaba ──────────────────────────────────────────────────
       *
       * Este criterio no existía en el backend y el navegador lo aplicaba
       * sobre la página ya cargada —100 clientes—. Un cliente crítico en la
       * posición 101 no aparecía nunca, mientras la tarjeta de indicadores sí
       * lo contaba, porque esa sí se calcula sobre el scope completo. O sea
       * que la tarjeta decía una cifra y la lista enseñaba otra.
       *
       * ── Cómo se hace ───────────────────────────────────────────────────
       *
       * Se piden los ids de la banda con el MISMO fragmento SQL que alimenta
       * los conteos (`cteDiasDeMora`), y se añaden al `where`. Así el total
       * filtrado, la paginación y los registros de la página salen todos del
       * mismo criterio, y las estadísticas globales siguen siendo globales
       * porque se calculan con `statsScope`, no con `where`.
       *
       * Una clave desconocida se ignora en vez de devolver cero resultados:
       * una lista vacía se lee como «no hay clientes en ese estado», que es
       * indistinguible de la verdad.
       */
      if (bandaMora && bandaMora !== 'all') {
        if (!esClaveDeMora(bandaMora)) {
          this.logger.warn(
            `Banda de mora desconocida recibida: ${bandaMora}. Se ignora el filtro.`,
          );
        } else if (idsDelScope.length === 0) {
          where.id = { in: [] };
        } else {
          const rango = rangoDeDias(bandaMora);
          const condicion =
            rango === null
              ? Prisma.sql`TRUE`
              : rango.hasta === null
                ? Prisma.sql`dias >= ${rango.desde}`
                : Prisma.sql`dias >= ${rango.desde} AND dias <= ${rango.hasta}`;

          const filas = await this.prisma.$queryRaw<{ clienteId: string }[]>(
            Prisma.sql`
              ${this.cteDiasDeMora(idsDelScope)}
              SELECT "clienteId"
              FROM dias_por_cliente
              WHERE ${condicion}
            `,
          );
          where.id = { in: filas.map((f) => f.clienteId) };
        }
      }

      const [
        clientesRaw,
        totalFiltrado,
        totalGlobal,
        buenComportamiento,
        enRiesgo,
        promedioScore,
        estadisticasMora,
      ] = await Promise.all([
        this.prisma.cliente.findMany({
          where,
          include: {
            asignacionesRuta: {
              where: { activa: true },
              include: {
                ruta: { select: { id: true, nombre: true, codigo: true } },
              },
              take: 1,
            },
            prestamos: {
              where: { eliminadoEn: null },
              select: {
                id: true,
                estado: true,
                saldoPendiente: true,
                frecuenciaPago: true,
              },
            },
          },
          orderBy: { creadoEn: 'desc' },
          take: limit,
          skip,
        }),
        /*
         * Total FILTRADO: el mismo `where` de la página (search, ruta,
         * nivelRiesgo aplicados). Es el total que corresponde a los
         * resultados que el usuario está viendo.
         */
        this.prisma.cliente.count({
          where,
        }),
        /*
         * Total GLOBAL del scope del usuario, sin los filtros de la
         * consulta: es el que alimentan las tarjetas de indicadores.
         */
        this.prisma.cliente.count({
          where: { eliminadoEn: null, ...statsScope },
        }),
        this.prisma.cliente.count({
          where: {
            eliminadoEn: null,
            ...statsScope,
            nivelRiesgo: 'VERDE',
            puntaje: { gte: 80 },
          },
        }),
        this.prisma.cliente.count({
          where: {
            eliminadoEn: null,
            ...statsScope,
            OR: [{ nivelRiesgo: 'ROJO' }, { nivelRiesgo: 'LISTA_NEGRA' }],
          },
        }),
        this.prisma.cliente.aggregate({
          where: { eliminadoEn: null, ...statsScope },
          _avg: { puntaje: true },
        }),
        /*
         * Estadísticas de mora por bandas, calculadas en SQL sobre todos los
         * clientes del scope (no solo la página).
         *
         * Reproduce exactamente la lógica de calcularDiasMoraOperativos:
         *  - Por cada cliente, cuota impaga más antigua (DISTINCT ON por cliente).
         *  - Días de mora en zona Bogotá (UTC-5 fijo, sin DST).
         *  - Frecuencia DIARIO: se excluyen los domingos del conteo, usando la
         *    misma fórmula cerrada que calcularDiasMoraOperativos en TypeScript.
         *    Esto garantiza paridad exacta entre el indicador individual y el global.
         *  - Resto de frecuencias: días calendario directos.
         *  - Bandas: sinMora ≤0, riesgoMedio 1-4, altoRiesgo ≥5.
         */
        idsDelScope.length > 0
          ? this.prisma.$queryRaw<
              {
                sin_mora: bigint;
                riesgo_medio: bigint;
                alto_riesgo: bigint;
              }[]
            >(Prisma.sql`
              ${this.cteDiasDeMora(idsDelScope)}
              SELECT
                COUNT(*) FILTER (WHERE dias <= 0 OR dias IS NULL) AS sin_mora,
                COUNT(*) FILTER (WHERE dias >= ${UMBRALES_DE_MORA.leve} AND dias <= ${UMBRALES_DE_MORA.moderado - 1})   AS riesgo_medio,
                COUNT(*) FILTER (WHERE dias >= ${UMBRALES_DE_MORA.moderado})                 AS alto_riesgo
              FROM dias_por_cliente
            `)
          : Promise.resolve([
              {
                sin_mora: BigInt(0),
                riesgo_medio: BigInt(0),
                alto_riesgo: BigInt(0),
              },
            ]),
      ]);

      /**
       * La cuota impaga más antigua de cada crédito, y el último pago de cada
       * cliente: una fila por crédito y una por cliente.
       *
       * ── Qué se arregló y cuánto ─────────────────────────────────────────
       *
       * Estas dos cosas se pedían anidadas, con `take: 1` dentro del `include`.
       * Leído así parece una fila por padre, pero Prisma no puede expresar un
       * límite por padre en SQL: trae TODAS las filas que encajan y se queda
       * con la primera de cada grupo en memoria.
       *
       * Medido con 5.024 clientes, 8.014 créditos, 64.064 cuotas impagas y
       * 64.088 pagos: para devolver 5.024 clientes la consulta arrastraba unas
       * 133.000 filas, y el listado tardaba 6,0 segundos y pesaba 2,9 MB.
       *
       * El experimento que lo señaló: marcando como pagadas las cuotas de
       * volumen —con lo que salen del filtro— el mismo listado bajó a 1,87 s.
       * O sea que las cuotas anidadas eran 4,1 de los 6,0 segundos, el 68%.
       *
       * Con `DISTINCT ON` cada consulta devuelve lo que de verdad se usa: 8.012
       * cuotas en vez de 64.048, y 5.015 pagos en vez de 64.088.
       *
       * ── Por qué SQL a mano y no Prisma ──────────────────────────────────
       *
       * `DISTINCT ON` es de Postgres y Prisma no lo genera. La alternativa
       * dentro de Prisma sería una consulta por crédito, que es peor: 8.014
       * viajes a la base.
       *
       * Los ids van como parámetro (`= ANY($1)`) y no interpolados en el
       * texto: son uuid que vienen de la propia base, pero una lista de ids
       * pegada a mano en un SQL es la forma en que empieza una inyección.
       */
      const idsClientes = clientesRaw.map((c) => c.id);
      const idsPrestamos = clientesRaw.flatMap((c) =>
        c.prestamos.map((p) => p.id),
      );

      const [cuotaMasVieja, ultimoPagoPorCliente] = await Promise.all([
        idsPrestamos.length
          ? this.prisma.$queryRaw<
              { prestamoId: string; fechaVencimiento: Date }[]
            >`
              SELECT DISTINCT ON (c."prestamoId")
                     c."prestamoId" AS "prestamoId",
                     c."fechaVencimiento" AS "fechaVencimiento"
              FROM cuotas c
              WHERE c."prestamoId" = ANY(${idsPrestamos})
                AND c.estado <> 'PAGADA'
              ORDER BY c."prestamoId", c."fechaVencimiento" ASC
            `
          : Promise.resolve([]),
        idsClientes.length
          ? this.prisma.$queryRaw<{ clienteId: string; fechaPago: Date }[]>`
              SELECT DISTINCT ON (p."clienteId")
                     p."clienteId" AS "clienteId",
                     p."fechaPago" AS "fechaPago"
              FROM "Pago" p
              WHERE p."clienteId" = ANY(${idsClientes})
                AND NOT EXISTS (SELECT 1 FROM "reversiones_pago" r WHERE r."pagoId" = p.id)
              ORDER BY p."clienteId", p."fechaPago" DESC
            `
          : Promise.resolve([]),
      ]);

      const vencimientoPorPrestamo = new Map(
        cuotaMasVieja.map((f) => [f.prestamoId, f.fechaVencimiento]),
      );
      const fechaUltimoPago = new Map(
        ultimoPagoPorCliente.map((f) => [f.clienteId, f.fechaPago]),
      );

      /**
       * Se vuelve a armar la forma que el resto del método ya esperaba.
       *
       * `cuotas` SIEMPRE es un arreglo, nunca `undefined`, y de eso depende una
       * regla del sistema: `calcularDiasMoraCliente` devuelve `null` —«no se
       * sabe»— justo cuando la relación no vino, y `null` se pinta como un
       * hueco en vez de como «al día». Si aquí se dejara sin poner, los 5.024
       * clientes saldrían con la mora en blanco.
       *
       * Un crédito sin cuota impaga lleva `[]`, que es un dato: no le queda
       * ninguna por pagar.
       */
      const clientesConRelaciones = clientesRaw.map((cliente) => ({
        ...cliente,
        prestamos: cliente.prestamos.map((prestamo) => {
          const vencimiento = vencimientoPorPrestamo.get(prestamo.id);
          return {
            ...prestamo,
            cuotas: vencimiento ? [{ fechaVencimiento: vencimiento }] : [],
          };
        }),
        pagos: fechaUltimoPago.has(cliente.id)
          ? [{ fechaPago: fechaUltimoPago.get(cliente.id) as Date }]
          : [],
      }));

      // Ya no se incluyen las aprobaciones pendientes por separado: todos los
      // clientes se crean en la tabla principal con estado PENDIENTE. Antes quedaba
      // aqui un `const aprobacionesPendientes: unknown[] = []` y treinta lineas que lo
      // recorrian, codigo que no podia ejecutarse nunca porque el arreglo siempre
      // estaba vacio. Se borro.
      this.logger.log(`Found ${clientesRaw.length} active clients`);

      // Transformar clientes reales
      // `clientesConRelaciones` y no `clientesRaw`: es el mismo conjunto con
      // la cuota y el último pago ya pegados. El resto del método no cambia.
      const clientesTransformados = clientesConRelaciones.map((cliente) => {
        try {
          // Calcular score basado en múltiples factores
          let score = cliente.puntaje || 100;
          let tendencia: 'SUBE' | 'BAJA' | 'ESTABLE' = 'ESTABLE';

          // Ajustar score basado en préstamos
          const prestamosActivos = cliente.prestamos.filter(
            (p) => p.estado === 'ACTIVO',
          );
          const prestamosEnMora = cliente.prestamos.filter(
            (p) => p.estado === 'EN_MORA',
          );

          if (prestamosEnMora.length > 0) {
            score -= 20;
            tendencia = 'BAJA';
          } else if (prestamosActivos.length > 0) {
            score += 5;
            tendencia = 'SUBE';
          }

          // Ajustar basado en tiempo desde el último pago
          if (cliente.pagos && cliente.pagos.length > 0) {
            const ultimoPago = cliente.pagos[0].fechaPago;
            const diasDesdeUltimoPago = Math.floor(
              (Date.now() - new Date(ultimoPago).getTime()) /
                (1000 * 60 * 60 * 24),
            );

            if (diasDesdeUltimoPago > 30) {
              score -= 10;
            } else if (diasDesdeUltimoPago <= 7) {
              score += 5;
            }
          }

          // Limitar score entre 0 y 100
          score = Math.max(0, Math.min(100, score));

          // Obtener ruta asignada
          let rutaAsignada = '';
          let rutaNombre = '';

          if (cliente.asignacionesRuta && cliente.asignacionesRuta.length > 0) {
            const asignacion = cliente.asignacionesRuta[0];
            if (asignacion.ruta) {
              rutaAsignada = asignacion.ruta.id;
              rutaNombre = asignacion.ruta.nombre;
            }
          }

          // Obtener última visita (basado en último pago o última interacción)
          let ultimaVisita = 'Nunca';
          if (cliente.pagos && cliente.pagos.length > 0) {
            // `toISOString()` da el dia en UTC: un pago de las 8 de la noche de
            // Bogota se mostraba como del dia siguiente en 'ultima visita'.
            ultimaVisita = getBogotaDayKey(
              new Date(cliente.pagos[0].fechaPago),
            );
          }

          // Calcular deuda total y mora
          const montoTotal = cliente.prestamos.reduce(
            (sum, p) => sum + Number(p.saldoPendiente || 0),
            0,
          );
          const montoMora = cliente.prestamos
            .filter((p) => p.estado === 'EN_MORA')
            .reduce((sum, p) => sum + Number(p.saldoPendiente || 0), 0);

          /*
           * Los dias de mora se calculan UNA vez: de aqui salen el campo,
           * la banda fina y la agrupacion gruesa, asi que no pueden
           * discrepar entre si.
           */
          const diasDeMora = calcularDiasMoraCliente(cliente.prestamos);

          return {
            id: cliente.id,
            codigo: cliente.codigo,
            dni: cliente.dni,
            // version: para el control de conflictos al editar desde la lista.
            version: cliente.version,
            nombres: cliente.nombres,
            apellidos: cliente.apellidos,
            telefono: cliente.telefono,
            correo: cliente.correo,
            direccion: cliente.direccion,
            referencia: cliente.referencia,
            referencia1Nombre: cliente.referencia1Nombre,
            referencia1Telefono: cliente.referencia1Telefono,
            referencia2Nombre: cliente.referencia2Nombre,
            referencia2Telefono: cliente.referencia2Telefono,
            nivelRiesgo: cliente.nivelRiesgo,
            puntaje: cliente.puntaje,
            enListaNegra: cliente.enListaNegra,
            estadoAprobacion: cliente.estadoAprobacion,
            score: Math.round(score),
            tendencia,
            ultimaVisita,
            rutaId: rutaAsignada,
            rutaNombre: rutaNombre,
            montoTotal,
            montoMora,
            // `null` cuando no se puede saber, nunca 0: un cero se pinta en verde
            // como "al dia" y taparia a un cliente con meses de atraso.
            diasMora: diasDeMora,
            /*
             * La banda ya clasificada, para que el frontend no vuelva a
             * elegir umbrales.
             *
             * El componente del listado tenía su propio `calcularNivelMora`
             * con los cortes escritos a mano, y el SQL de las tarjetas los
             * tenía otra vez. Tres copias de los mismos cuatro números. Los
             * dos campos salen ahora de `clasificacion-de-mora.ts`:
             * `nivelMora` es la banda fina para el distintivo de la fila y
             * `bandaMora` la agrupación gruesa que cuentan las tarjetas.
             *
             * Siguen siendo `null` cuando no se sabe, igual que `diasMora`.
             */
            nivelMora: nivelDeMora(diasDeMora),
            bandaMora: bandaDeMora(diasDeMora),
            prestamosActivos: prestamosActivos.length,
          };
        } catch (error) {
          this.logger.error(`Error transforming client ${cliente.id}:`, error);
          return {
            id: cliente.id,
            codigo: cliente.codigo || 'ERROR',
            dni: cliente.dni || '',
            version: cliente.version,
            nombres: cliente.nombres || 'Error',
            apellidos: cliente.apellidos || '',
            telefono: cliente.telefono || '',
            correo: cliente.correo || '',
            direccion: cliente.direccion || '',
            referencia: cliente.referencia || '',
            referencia1Nombre: cliente.referencia1Nombre || '',
            referencia1Telefono: cliente.referencia1Telefono || '',
            referencia2Nombre: cliente.referencia2Nombre || '',
            referencia2Telefono: cliente.referencia2Telefono || '',
            nivelRiesgo: cliente.nivelRiesgo || 'VERDE',
            puntaje: cliente.puntaje || 50,
            enListaNegra: cliente.enListaNegra || false,
            estadoAprobacion: cliente.estadoAprobacion || 'APROBADO',
            score: 50,
            tendencia: 'ESTABLE' as const,
            ultimaVisita: 'Nunca',
            rutaId: '',
            rutaNombre: '',
            montoTotal: 0,
            montoMora: 0,
            // Aqui la transformacion fallo: no se sabe nada de este cliente, asi
            // que tampoco se afirma que este al dia.
            diasMora: null,
            nivelMora: null,
            bandaMora: null,
            prestamosActivos: 0,
          };
        }
      });

      // Ordenar por fecha de creación descendente
      const todosLosClientes = [...clientesTransformados].sort((a, b) => {
        // Se lee por una funcion con el campo opcional en vez de `a.creadoEn`
        // suelto: las dos listas que se combinan no tienen exactamente la misma
        // forma, y antes esto compilaba porque venian del cliente de Prisma
        // tipado como `any`. El `|| 0` se mantiene: una fecha ausente o vacia
        // queda al final, como hasta ahora.
        // El parametro va como `unknown` y el campo se comprueba con `in`: las
        // tres formas que se combinan aqui no coinciden, y pedir un parametro con
        // `creadoEn` no valia para todas.
        const fecha = (registro: unknown) => {
          const valor =
            registro && typeof registro === 'object' && 'creadoEn' in registro
              ? registro.creadoEn
              : undefined;
          if (valor instanceof Date) return valor.getTime();
          if (typeof valor === 'string' || typeof valor === 'number') {
            return new Date(valor).getTime();
          }
          return 0; // `new Date(0).getTime()` es 0: lo mismo que `|| 0`.
        };
        return fecha(b) - fecha(a);
      });

      const resultado = {
        clientes: todosLosClientes,
        estadisticas: {
          total: totalGlobal || 0,
          buenComportamiento: buenComportamiento || 0,
          enRiesgo: enRiesgo || 0,
          scorePromedio: Number(promedioScore._avg?.puntaje?.toFixed(1) || 0),
          /*
           * Conteos de mora por banda, calculados sobre el scope completo.
           *
           * Son números de verdad (no de la página): si hay 143 clientes y
           * solo se devuelven 100, estos tres suman 143, no 100.
           *
           * Las bandas reproducen los umbrales del frontend:
           *   sinMora     → diasMora ≤ 0
           *   riesgoMedio → 1-4 días
           *   altoRiesgo  → ≥ 5 días
           */
          sinMora: Number(estadisticasMora[0]?.sin_mora ?? 0),
          riesgoMedio: Number(estadisticasMora[0]?.riesgo_medio ?? 0),
          altoRiesgo: Number(estadisticasMora[0]?.alto_riesgo ?? 0),
        },
        paginacion: {
          total: totalFiltrado || 0,
          pagina: page,
          limite: limit,
          totalPaginas: Math.ceil((totalFiltrado || 0) / limit),
        },
      };
      const mem1 = process.memoryUsage();
      this.logger.log(
        `[Clients] fin — ${todosLosClientes.length} clientes en ${Date.now() - tInicio}ms, RSS=${Math.round(mem1.rss / 1024 / 1024)}MB heap=${Math.round(mem1.heapUsed / 1024 / 1024)}MB delta-rss=+${Math.round((mem1.rss - mem0.rss) / 1024 / 1024)}MB`,
      );
      return resultado;
    } catch (error) {
      /*
       * El listado de clientes FALLA si no puede leerse. No devuelve ceros.
       *
       * Antes aqui habia «respuesta segura»: `clientes: []` y unas estadisticas
       * con `total: 0`, `enRiesgo: 0` y `scorePromedio: 0`. O sea que ante
       * cualquier fallo de consulta la pantalla decia **que la financiera no
       * tiene clientes**, con sus tarjetas en cero, y no habia forma de
       * distinguirlo de una base recien instalada.
       *
       * Es la regla del proyecto: «un cero en dinero no es un hueco». El error
       * sube al `ErroresClarosFilter` global, que lo traduce.
       */
      this.logger.error('Error in getAllClients:', error);
      throw error;
    }
  }

  async getClientById(
    id: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    this.logger.log(`[DEBUG] getClientById called with ID: ${id}`);
    try {
      const alcance = this.collectorClientScope(actor);
      const cliente = await this.prisma.cliente.findFirst({
        where: {
          id,
          eliminadoEn: null,
          ...alcance,
        },
        include: {
          asignacionesRuta: {
            where: {
              activa: true,
              ruta: { eliminadoEn: null },
              AND: alcance.asignacionesRuta?.some,
            },
            orderBy: [{ creadoEn: 'asc' }, { id: 'asc' }],
            include: {
              ruta: true,
              cobrador: {
                select: {
                  id: true,
                  nombres: true,
                  apellidos: true,
                  telefono: true,
                },
              },
            },
          },
          prestamos: {
            where: { eliminadoEn: null },
            include: {
              producto: true,
              cuotas: true,
              pagos: {
                where: { reversion: null },
                include: {
                  detalles: true,
                },
              },
            },
            orderBy: { creadoEn: 'desc' },
          },
          pagos: {
            where: { reversion: null },
            include: {
              prestamo: true,
              cobrador: true,
              archivos: {
                where: { estado: 'ACTIVO' },
              },
              detalles: {
                include: {
                  cuota: true,
                },
              },
            },
            orderBy: { fechaPago: 'desc' },
            take: 10,
          },
          creadoPor: {
            select: {
              id: true,
              nombres: true,
              apellidos: true,
              rol: true,
            },
          },
          aprobadoPor: {
            select: {
              id: true,
              nombres: true,
              apellidos: true,
              rol: true,
            },
          },
          archivos: {
            where: { estado: 'ACTIVO' },
          },
        },
      });

      // Log de archivos devueltos
      if (cliente && cliente.archivos) {
        this.logger.log(
          `[DEBUG] Cliente ${id} - Archivos ACTIVOS devueltos: ${cliente.archivos.length}`,
        );
        cliente.archivos.forEach((a, i: number) => {
          this.logger.log(
            `  [${i}] ${a.tipoContenido} - ${a.tipoArchivo} - Estado: ${a.estado} - URL: ${a.url}`,
          );
        });
      }

      if (!cliente) {
        if (this.isCollector(actor)) {
          throw new NotFoundException('Cliente no encontrado');
        }

        this.logger.log(
          `[DEBUG] Cliente no encontrado en tabla principal, buscando en aprobaciones: ${id}`,
        );
        // Si no es un cliente aprobado, buscamos si es una solicitud pendiente
        const aprobacion = await this.prisma.aprobacion.findUnique({
          where: { id },
          include: { solicitadoPor: true },
        });

        if (aprobacion) {
          this.logger.log(
            `[DEBUG] Aprobación encontrada. Tipo: ${aprobacion.tipoAprobacion}, Estado: ${aprobacion.estado}`,
          );
          if (aprobacion.tipoAprobacion === 'NUEVO_CLIENTE') {
            const datos = JSON.parse(aprobacion.datosSolicitud as string);
            return {
              id: aprobacion.id,
              codigo: aprobacion.referenciaId || 'PENDIENTE',
              ...datos,
              estadoAprobacion: aprobacion.estado,
              creadoEn: aprobacion.creadoEn,
              creadoPor: aprobacion.solicitadoPor,
            };
          }
        } else {
          this.logger.warn(
            `[DEBUG] No se encontró la aprobación con ID: ${id}`,
          );
        }

        throw new NotFoundException('Cliente no encontrado');
      }

      const hoy = new Date();
      const creditos = cliente.prestamos ?? [];
      return {
        ...cliente,
        situacionFinanciera: calcularSituacionFinanciera(creditos, hoy),
        prestamos: creditos.map((credito) => ({
          ...credito,
          situacionFinanciera: calcularSituacionFinanciera([credito], hoy),
        })),
      };
    } catch (error) {
      this.logger.error(`Error getting client ${id}:`, error);
      throw error;
    }
  }

  async createClient(data: CreateClientDto) {
    const solicitadoPorId = data.creadoPorId;
    if (!solicitadoPorId)
      throw new UnauthorizedException('Usuario autenticado requerido');
    try {
      const idempotencyKey =
        data.idempotencyKey?.toString().trim() || undefined;

      if (idempotencyKey) {
        const clientePorClave = await this.prisma.cliente.findFirst({
          where: { idempotencyKey },
        });

        if (clientePorClave) {
          const aprobacionPorClave = await this.prisma.aprobacion.findFirst({
            where: { idempotencyKey },
            select: { id: true, referenciaId: true },
          });

          return {
            mensaje: 'Cliente ya registrado previamente.',
            aprobacionId: aprobacionPorClave?.id || null,
            clienteId: clientePorClave.id,
            clienteCodigo: clientePorClave.codigo,
            idempotentReplay: true,
          };
        }
      }

      // Validar si ya existe un cliente con ese documento
      const clienteExistente = await this.prisma.cliente.findFirst({
        where: { dni: data.dni },
      });

      if (clienteExistente) {
        // Si está activo, no permitimos duplicar
        if (!clienteExistente.eliminadoEn) {
          throw new ConflictException(
            `Ya existe un cliente activo con ese número de documento: ${data.dni}`,
          );
        }

        // Si fue rechazado (y quedó archivado), permitimos reintento: restaurar + nueva aprobación
        if (clienteExistente.estadoAprobacion === 'RECHAZADO') {
          const solicitante = await this.prisma.usuario.findUnique({
            where: { id: solicitadoPorId },
            select: { id: true, rol: true },
          });

          if (!solicitante) {
            throw new NotFoundException('Usuario solicitante no encontrado');
          }

          const autoAprobar =
            (await this.configuracionService.shouldAutoApproveClients()) ||
            this.esRolAdminOSuperAdmin(solicitante.rol);
          const estadoInicial = autoAprobar ? 'APROBADO' : 'PENDIENTE';

          const { clienteRestaurado, aprobacion } = await this.prisma.$transaction(async (tx) => {
            const clienteRestaurado = await tx.cliente.update({
              where: { id: clienteExistente.id, version: clienteExistente.version, eliminadoEn: clienteExistente.eliminadoEn },
              data: {
                eliminadoEn: null,
                version: { increment: 1 },
                estadoAprobacion: estadoInicial,
                aprobadoPorId: autoAprobar ? solicitadoPorId : null,
                nombres: data.nombres,
                apellidos: data.apellidos,
                telefono: data.telefono,
                correo: data.correo,
                direccion: data.direccion,
                referencia: data.referencia,
                referencia1Nombre: data.referencia1Nombre,
                referencia1Telefono: data.referencia1Telefono,
                referencia2Nombre: data.referencia2Nombre,
                referencia2Telefono: data.referencia2Telefono,
                creadoPorId: solicitadoPorId,
                idempotencyKey,
              },
            });

            let adjuntos: { anteriores: string[]; nuevos: string[] } | undefined;
            // Si viene multimedia en el reintento, la adjuntamos también
            if (
              data.archivos &&
              Array.isArray(data.archivos) &&
              data.archivos.length > 0
            ) {
              const ids = async () => (await tx.multimedia.findMany({
                where: { clienteId: clienteRestaurado.id, estado: 'ACTIVO' }, select: { id: true },
              })).map(a => a.id);
              const anteriores = await ids();
              await tx.multimedia.updateMany({
                where: {
                  clienteId: clienteRestaurado.id,
                  estado: 'ACTIVO',
                },
                data: {
                  estado: 'ELIMINADO',
                },
              });

              await tx.multimedia.createMany({
                data: data.archivos.map((archivo) => ({
                  clienteId: clienteRestaurado.id,
                  tipoContenido: archivo.tipoContenido,
                  tipoArchivo: archivo.tipoArchivo,
                  formato: archivo.nombreOriginal?.split('.').pop() || 'bin',
                  nombreOriginal: archivo.nombreOriginal,
                  nombreAlmacenamiento:
                    archivo.nombreAlmacenamiento || archivo.nombreOriginal,
                  ruta: archivo.ruta || archivo.path || '',
                  url:
                    archivo.url ||
                    archivo.path ||
                    (archivo.nombreAlmacenamiento
                      ? `/uploads/${archivo.nombreAlmacenamiento}`
                      : null),
                  tamanoBytes: archivo.tamanoBytes,
                  subidoPorId: solicitadoPorId,
                  esPrincipal: archivo.tipoContenido === 'FOTO_PERFIL',
                  estado: 'ACTIVO',
                })),
              });
              adjuntos = { anteriores, nuevos: await ids() };
            }
            await auditarEdicionCliente(tx, solicitante, clienteExistente, clienteRestaurado, 'REENVIO', adjuntos);
            const creada = await tx.aprobacion.create({
              data: {
                tipoAprobacion: 'NUEVO_CLIENTE',
                idempotencyKey,
                referenciaId: clienteRestaurado.id,
                tablaReferencia: 'Cliente',
                solicitadoPorId: solicitadoPorId,
                estado: estadoInicial,
                datosSolicitud: JSON.stringify({
                  dni: data.dni,
                  nombres: data.nombres,
                  apellidos: data.apellidos,
                  telefono: data.telefono,
                  correo: data.correo,
                  direccion: data.direccion,
                  referencia: data.referencia,
                  referencia1Nombre: data.referencia1Nombre,
                  referencia1Telefono: data.referencia1Telefono,
                  referencia2Nombre: data.referencia2Nombre,
                  referencia2Telefono: data.referencia2Telefono,
                  archivos: data.archivos || [],
                  idempotencyKey: idempotencyKey || null,
                }),
                ...(autoAprobar
                  ? { aprobadoPorId: solicitadoPorId, revisadoEn: new Date() }
                  : {}),
              },
            });
            await auditarSolicitudAprobacion(tx, creada);
            return { clienteRestaurado, aprobacion: creada };
          });

          if (!autoAprobar) {
            try {
              await this.notificacionesService.notifyApprovers({
                titulo: 'Nuevo cliente requiere aprobación',
                mensaje: `Se reenvió la solicitud del cliente (${data.nombres} ${data.apellidos}). Requiere revisión.`,
                tipo: 'CLIENTE',
                entidad: 'Aprobacion',
                entidadId: aprobacion.id,
                metadata: {
                  tipoAprobacion: 'NUEVO_CLIENTE',
                  clienteId: clienteRestaurado.id,
                  solicitanteId: solicitadoPorId,
                  dni: data.dni,
                  nombres: data.nombres,
                  apellidos: data.apellidos,
                  reenviado: true,
                },
              });
            } catch {
              // silencioso
            }

            try {
              await this.notificacionesService.create({
                usuarioId: solicitadoPorId,
                titulo: 'Solicitud reenviada',
                mensaje:
                  'Tu solicitud fue reenviada con éxito y quedó pendiente de aprobación.',
                tipo: 'INFORMATIVO',
                entidad: 'Aprobacion',
                entidadId: aprobacion.id,
                metadata: {
                  tipoAprobacion: 'NUEVO_CLIENTE',
                  clienteId: clienteRestaurado.id,
                  reenviado: true,
                },
              });
            } catch {
              // silencioso
            }
          }

          this.notificacionesGateway.broadcastClientesActualizados({
            accion: 'REENVIAR',
            clienteId: clienteRestaurado.id,
          });

          return {
            mensaje: autoAprobar
              ? 'Cliente restaurado y aprobado automáticamente.'
              : 'Cliente restaurado y solicitud reenviada. Pendiente de aprobación.',
            aprobacionId: aprobacion.id,
            clienteId: clienteRestaurado.id,
            clienteCodigo: clienteRestaurado.codigo,
            reenviado: true,
          };
        }

        // Otros casos archivados (archivado manual, etc.) deben restaurarse desde Archivados
        throw new ConflictException(
          `El cliente con documento ${data.dni} ya existe pero está archivado. Restáuralo desde la sección de Archivados.`,
        );
      }

      const solicitante = await this.prisma.usuario.findUnique({
        where: { id: solicitadoPorId },
        select: { id: true, rol: true },
      });

      if (!solicitante) {
        throw new NotFoundException('Usuario solicitante no encontrado');
      }

      // Generar código único para el cliente
      const codigo = `CLI-${Date.now().toString().slice(-6)}`;

      // Flujo de aprobación: ADMIN y SUPER_ADMINISTRADOR siempre autoaprueban
      const autoAprobar =
        (await this.configuracionService.shouldAutoApproveClients()) ||
        this.esRolAdminOSuperAdmin(solicitante.rol);
      const estadoInicial = autoAprobar ? 'APROBADO' : 'PENDIENTE';

      // 1. Crear el cliente en la base de datos
      const cliente = await this.prisma.cliente.create({
        data: {
          codigo,
          idempotencyKey,
          dni: data.dni,
          nombres: data.nombres,
          apellidos: data.apellidos,
          telefono: data.telefono,
          correo: data.correo,
          direccion: data.direccion,
          referencia: data.referencia,
          referencia1Nombre: data.referencia1Nombre,
          referencia1Telefono: data.referencia1Telefono,
          referencia2Nombre: data.referencia2Nombre,
          referencia2Telefono: data.referencia2Telefono,
          creadoPorId: solicitadoPorId,
          estadoAprobacion: estadoInicial,
          ...(autoAprobar ? { aprobadoPorId: solicitadoPorId } : {}),
          nivelRiesgo: 'VERDE',
          puntaje: 100,
        },
      });

      // 2. Crear multimedia si viene en la solicitud
      if (
        data.archivos &&
        Array.isArray(data.archivos) &&
        data.archivos.length > 0
      ) {
        await this.prisma.multimedia.createMany({
          data: data.archivos.map((archivo) => ({
            clienteId: cliente.id,
            tipoContenido: archivo.tipoContenido,
            tipoArchivo: archivo.tipoArchivo,
            formato: archivo.nombreOriginal?.split('.').pop() || 'bin',
            nombreOriginal: archivo.nombreOriginal,
            nombreAlmacenamiento:
              archivo.nombreAlmacenamiento || archivo.nombreOriginal,
            ruta: archivo.ruta || archivo.path || '',
            url:
              archivo.url ||
              archivo.path ||
              (archivo.nombreAlmacenamiento
                ? archivo.nombreAlmacenamiento.includes('/') ||
                  archivo.nombreAlmacenamiento.length > 20
                  ? archivo.nombreAlmacenamiento
                  : `/uploads/${archivo.nombreAlmacenamiento}`
                : null),
            tamanoBytes: archivo.tamanoBytes,
            subidoPorId: solicitadoPorId,
            esPrincipal: archivo.tipoContenido === 'FOTO_PERFIL',
            estado: 'ACTIVO',
          })),
        });
      }

      // 3. Crear el registro de aprobación referenciando al cliente
      const aprobacion = await this.prisma.$transaction(async (tx) => {
        const creada = await tx.aprobacion.create({
          data: {
            tipoAprobacion: 'NUEVO_CLIENTE',
            idempotencyKey,
            referenciaId: cliente.id,
            tablaReferencia: 'Cliente',
            solicitadoPorId: solicitadoPorId,
            estado: estadoInicial,
            datosSolicitud: JSON.stringify({
              dni: data.dni,
              nombres: data.nombres,
              apellidos: data.apellidos,
              telefono: data.telefono,
              correo: data.correo,
              direccion: data.direccion,
              referencia: data.referencia,
              referencia1Nombre: data.referencia1Nombre,
              referencia1Telefono: data.referencia1Telefono,
              referencia2Nombre: data.referencia2Nombre,
              referencia2Telefono: data.referencia2Telefono,
              archivos: data.archivos || [],
              idempotencyKey: idempotencyKey || null,
            }),
            ...(autoAprobar
              ? { aprobadoPorId: solicitadoPorId, revisadoEn: new Date() }
              : {}),
          },
        });
        await auditarSolicitudAprobacion(tx, creada);
        return creada;
      });

      if (!autoAprobar) {
        let nombreSolicitante = 'Usuario';
        try {
          const solicitante = await this.prisma.usuario.findUnique({
            where: { id: solicitadoPorId },
            select: { nombres: true, apellidos: true },
          });
          if (solicitante) {
            nombreSolicitante =
              `${solicitante.nombres} ${solicitante.apellidos}`.trim() ||
              nombreSolicitante;
          }
        } catch {
          // silencioso
        }

        try {
          await this.notificacionesService.notifyApprovers({
            titulo: 'Nuevo cliente requiere aprobación',
            mensaje: `${nombreSolicitante} creó un nuevo cliente (${data.nombres} ${data.apellidos}). Requiere revisión.`,
            tipo: 'CLIENTE',
            entidad: 'Aprobacion',
            entidadId: aprobacion.id,
            metadata: {
              tipoAprobacion: 'NUEVO_CLIENTE',
              clienteId: cliente.id,
              solicitanteId: solicitadoPorId,
              dni: data.dni,
              nombres: data.nombres,
              apellidos: data.apellidos,
            },
          });
        } catch (error) {
          // No se corta la operacion principal por esto, pero se deja
          // registrado: en silencio nadie se entera de que fallo.
          this.logger.warn('No se pudo notificar el cliente nuevo', error);
        }

        try {
          await this.notificacionesService.create({
            usuarioId: solicitadoPorId,
            titulo: 'Solicitud enviada',
            mensaje:
              'Tu solicitud fue enviada con éxito y quedó pendiente de aprobación.',
            tipo: 'INFORMATIVO',
            entidad: 'Aprobacion',
            entidadId: aprobacion.id,
            metadata: {
              tipoAprobacion: 'NUEVO_CLIENTE',
              clienteId: cliente.id,
            },
          });
        } catch (error) {
          // No se corta la operacion principal por esto, pero se deja
          // registrado: en silencio nadie se entera de que fallo.
          this.logger.warn(
            'No se pudo notificar la aprobacion del cliente',
            error,
          );
        }
      }

      this.notificacionesGateway.broadcastClientesActualizados({
        accion: 'CREAR',
        clienteId: cliente.id,
      });
      this.notificacionesGateway.broadcastDashboardsActualizados({
        accion: 'CREAR_CLIENTE',
      });

      this.logger.log(
        `[DEBUG] Cliente creado con estado ${estadoInicial} (ID: ${cliente.id}) y aprobación creada (ID: ${aprobacion.id}).`,
      );
      return {
        mensaje: autoAprobar
          ? 'Cliente creado y aprobado automáticamente.'
          : 'Cliente creado exitosamente. Pendiente de aprobación.',
        aprobacionId: aprobacion.id,
        clienteId: cliente.id,
        clienteCodigo: codigo,
      };
    } catch (error) {
      // Un error que YA trae su mensaje y su codigo sale tal cual.
      //
      // Sin esto, el `throw new InternalServerErrorException` del final de este
      // mismo catch se tragaba las validaciones de arriba y las convertia en
      // "Error interno del servidor". El caso que lo delato, medido contra la
      // base de pruebas: registrar un cliente con un documento que ya existe
      // lanza `ConflictException('Ya existe un cliente activo con ese numero de
      // documento: 77777771')` en la linea 1003, y la persona recibia un 500
      // generico. Es el error mas comun del dia a dia —el mismo cliente
      // apuntado dos veces— y era justo el que no se explicaba.
      if (error instanceof HttpException) {
        throw error;
      }

      // Prisma errors (DB constraints, invalid relations, etc.)
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        this.logger.error(
          `[CLIENTS] Prisma error creating client (code=${error.code}): ${error.message}`,
        );

        // Unique constraint (e.g. dni/codigo)
        if (error.code === 'P2002') {
          const target = (error.meta?.target as string[]) || [];
          if (target.includes('dni')) {
            throw new ConflictException(
              `Ya existe un cliente registrado con el documento: ${data.dni}.`,
            );
          }
          if (target.includes('codigo')) {
            throw new ConflictException(
              `Ya existe un cliente con el código generado automáticamente. Por favor reintente registrarlo.`,
            );
          }
          throw new ConflictException(
            'Ya existe un cliente con esos datos (DNI o Código duplicado).',
          );
        }

        // FK constraint (e.g. creadoPorId/aprobadoPorId/subidoPorId)
        if (error.code === 'P2003') {
          throw new BadRequestException(
            'Datos inválidos: referencia relacionada no existe (usuario/relación).',
          );
        }

        throw new BadRequestException({
          message: 'Datos inválidos para crear el cliente.',
          code: error.code,
          meta: error.meta,
        });
      }

      if (error instanceof Prisma.PrismaClientValidationError) {
        this.logger.error(
          `[CLIENTS] Prisma validation error creating client: ${error.message}`,
        );
        throw new BadRequestException({
          message: 'Datos inválidos para crear el cliente.',
          details: error.message,
        });
      }

      this.logger.error('Error creating client:', error);
      throw new InternalServerErrorException('Error interno del servidor');
    }
  }

  // Los cinco campos que el revisor puede corregir al aprobar, y nada mas: son los que
  // se leen abajo con `datosAprobados?.campo || datosSolicitud.campo`.
  async approveClient(
    id: string,
    aprobadoPorId: string,
    datosAprobados?: {
      dni?: string;
      nombres?: string;
      apellidos?: string;
      telefono?: string;
      correo?: string;
      direccion?: string;
      referencia?: string;
    },
  ) {
    try {
      // Primero encontrar la aprobación
      const aprobacion = await this.prisma.aprobacion.findUnique({
        where: { id },
      });

      if (!aprobacion) {
        throw new NotFoundException('Aprobación no encontrada');
      }

      if (aprobacion.tipoAprobacion !== 'NUEVO_CLIENTE') {
        throw new BadRequestException('Tipo de aprobación inválido');
      }

      // Parsear datos de solicitud
      const datosSolicitud = JSON.parse(aprobacion.datosSolicitud as string);

      // El cliente ya fue creado con estado PENDIENTE, ahora lo activamos
      const cliente = await this.prisma.$transaction(async (tx) => {
        // Reclamo atómico: solo una revisión puede ganar la solicitud. Sin
        // esto, aprobar dos veces (o aprobar y luego rechazar por otro
        // camino) reescribía el estado y volvía a notificar; y el rechazo
        // posterior archivaba un cliente que ya estaba activo.
        const reclamo = await tx.aprobacion.updateMany({
          where: { id, estado: EstadoAprobacion.PENDIENTE },
          data: {
            estado: EstadoAprobacion.APROBADO,
            aprobadoPorId,
            revisadoEn: new Date(),
            datosAprobados: datosAprobados
              ? JSON.stringify(datosAprobados)
              : undefined,
          },
        });
        if (reclamo.count !== 1) {
          throw new BadRequestException(
            'Esta solicitud ya fue revisada por otro usuario',
          );
        }

        const anterior = await tx.cliente.findUniqueOrThrow({ where: { id: aprobacion.referenciaId } });
        const actualizado = await tx.cliente.update({
          where: { id: anterior.id, version: anterior.version },
          data: {
            estadoAprobacion: 'APROBADO',
            version: { increment: 1 },
            aprobadoPorId: aprobadoPorId,
            // Actualizar datos si cambiaron durante la aprobación
            dni: datosAprobados?.dni || datosSolicitud.dni,
            nombres: datosAprobados?.nombres || datosSolicitud.nombres,
            apellidos: datosAprobados?.apellidos || datosSolicitud.apellidos,
            telefono: datosAprobados?.telefono || datosSolicitud.telefono,
            correo: datosAprobados?.correo || datosSolicitud.correo,
            direccion: datosAprobados?.direccion || datosSolicitud.direccion,
            referencia: datosAprobados?.referencia || datosSolicitud.referencia,
          },
        });

        // Los archivos ya fueron creados en createClient, no es necesario volver a crearlos aquí

        await auditarEdicionCliente(tx, { id: aprobadoPorId }, anterior, actualizado, 'APROBACION');
        return actualizado;
      });

      // Notificar al solicitante que su cliente fue aprobado
      const aprobadorInfo = await this.prisma.usuario.findUnique({
        where: { id: aprobadoPorId },
        select: { nombres: true, apellidos: true },
      });

      await this.notificacionesService.create({
        usuarioId: aprobacion.solicitadoPorId,
        titulo: 'Cliente Aprobado',
        mensaje: `Tu solicitud de cliente ${datosSolicitud.nombres} ${datosSolicitud.apellidos} (DNI: ${datosSolicitud.dni}) ha sido aprobada por ${aprobadorInfo?.nombres} ${aprobadorInfo?.apellidos}`,
        tipo: 'APROBACION',
        entidad: 'Cliente',
        entidadId: cliente.id,
        metadata: {
          accion: 'APROBADO',
          clienteNombre: `${datosSolicitud.nombres} ${datosSolicitud.apellidos}`,
          clienteDni: datosSolicitud.dni,
          aprobadoPor: `${aprobadorInfo?.nombres} ${aprobadorInfo?.apellidos}`,
        },
      });

      return cliente;
    } catch (error) {
      this.logger.error(`Error approving client ${id}:`, error);
      throw error;
    }
  }

  async rejectClient(id: string, rechazadoPorId: string, razon?: string) {
    try {
      // Encontrar la aprobación
      const aprobacion = await this.prisma.aprobacion.findUnique({
        where: { id },
      });

      if (!aprobacion) {
        throw new NotFoundException('Aprobación no encontrada');
      }

      if (aprobacion.tipoAprobacion !== 'NUEVO_CLIENTE') {
        throw new BadRequestException('Tipo de aprobación inválido');
      }

      // Parsear datos de solicitud
      const datosSolicitud = JSON.parse(aprobacion.datosSolicitud as string);

      const clienteRechazado = await this.prisma.$transaction(async (tx) => {
        // Mismo reclamo atómico que en approveClient: una solicitud ya
        // revisada (aprobada o rechazada) no se puede volver a decidir, y
        // sin la condición dos revisiones simultáneas pasarían juntas.
        const reclamo = await tx.aprobacion.updateMany({
          where: { id, estado: EstadoAprobacion.PENDIENTE },
          data: {
            aprobadoPorId: rechazadoPorId,
            estado: EstadoAprobacion.RECHAZADO,
            datosAprobados: razon ? JSON.stringify({ razon }) : undefined,
            revisadoEn: new Date(),
          },
        });
        if (reclamo.count !== 1) {
          throw new BadRequestException(
            'Esta solicitud ya fue revisada por otro usuario',
          );
        }

        // También actualizamos el estado del cliente a RECHAZADO
        const actualizado = await tx.cliente.update({
          where: { id: aprobacion.referenciaId },
          data: {
            estadoAprobacion: 'RECHAZADO',
            eliminadoEn: new Date(), // Lo ocultamos de la lista normal
          },
        });

        // Registrar en auditoría
        await this.auditService.create({
          usuarioId: rechazadoPorId,
          accion: 'RECHAZAR_CLIENTE',
          entidad: 'Cliente',
          entidadId: actualizado.id,
          datosAnteriores: {
            nombres: actualizado.nombres,
            apellidos: actualizado.apellidos,
            dni: actualizado.dni,
          },
          datosNuevos: {
            estadoAprobacion: 'RECHAZADO',
            razon,
          },
        }, tx);
        return actualizado;
      });

      // Notificar al solicitante que su cliente fue rechazado
      const rechazadorInfo = await this.prisma.usuario.findUnique({
        where: { id: rechazadoPorId },
        select: { nombres: true, apellidos: true },
      });

      await this.notificacionesService.create({
        usuarioId: aprobacion.solicitadoPorId,
        titulo: 'Cliente Rechazado',
        mensaje: `Tu solicitud de cliente ${datosSolicitud.nombres} ${datosSolicitud.apellidos} (DNI: ${datosSolicitud.dni}) ha sido rechazada por ${rechazadorInfo?.nombres} ${rechazadorInfo?.apellidos}${razon ? `. Razón: ${razon}` : ''}`,
        tipo: 'APROBACION',
        entidad: 'Aprobacion',
        entidadId: id,
        metadata: {
          accion: 'RECHAZADO',
          clienteNombre: `${datosSolicitud.nombres} ${datosSolicitud.apellidos}`,
          clienteDni: datosSolicitud.dni,
          rechazadoPor: `${rechazadorInfo?.nombres} ${rechazadorInfo?.apellidos}`,
          razon: razon || 'No especificada',
        },
      });

      return {
        mensaje: 'Solicitud de cliente rechazada exitosamente',
        aprobacionId: id,
      };
    } catch (error) {
      this.logger.error(`Error rejecting client ${id}:`, error);
      throw error;
    }
  }

  async updateClient(
    id: string,
    data: {
      nombres?: string;
      apellidos?: string;
      dni?: string | null;
      telefono?: string;
      correo?: string;
      direccion?: string;
      referencia?: string;
      referencia1Nombre?: string;
      referencia1Telefono?: string;
      referencia2Nombre?: string;
      referencia2Telefono?: string;
      nivelRiesgo?: NivelRiesgo;
      puntaje?: number;
      archivos?: ArchivoDeCliente[];
      version?: number;
    },
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    if (!actor?.id) throw new UnauthorizedException('Usuario autenticado requerido');
    try {
      const cliente = await this.prisma.cliente.findFirst({
        where: {
          id,
          eliminadoEn: null,
        },
      });

      if (!cliente) {
        throw new NotFoundException('Cliente no encontrado');
      }

      // PUT es solo oficina/coordinación, pero el coordinador sigue acotado
      // a los clientes de las rutas que coordina.
      await this.assertCoordinadorAlcanzaCliente(id, actor);

      if (
        data.version != null &&
        Number(data.version) !== Number(cliente.version || 1)
      ) {
        throw new ConflictException(
          'El cliente fue actualizado por otro usuario. Recarga la información antes de guardar.',
        );
      }

      // Separar archivos de los datos del cliente
      const { archivos, version: _version, ...clientData } = data;

      /*
       * Corregir el número de documento (por ejemplo, documentos provisionales
       * de clientes históricos) sigue teniendo que ser único entre los activos.
       * Si se dejara pasar, el índice único de PostgreSQL reventaría con un
       * error crudo; aquí se traduce a un mensaje que la empleada de cartera
       * puede entender y corregir.
       */
      if (typeof clientData.dni === 'string') {
        clientData.dni = await this.validarDniUnicoCliente(
          clientData.dni,
          cliente,
          id,
        );
      }

      /*
       * PUT no pasa por DTO: `nivelRiesgo` y `puntaje` llegan crudos. Sin
       * esta validacion un enum inventado hacia reventar Prisma con un 500
       * y un puntaje fuera de rango quedaba guardado — el PATCH si valida
       * ambos por la via del DTO.
       */
      if (clientData.nivelRiesgo != null) {
        const nivel = unoDeLosPermitidos(
          clientData.nivelRiesgo,
          Object.values(NivelRiesgo),
        );
        if (!nivel) {
          throw new BadRequestException(
            `Nivel de riesgo inválido: ${String(clientData.nivelRiesgo)}.`,
          );
        }
        clientData.nivelRiesgo = nivel;
      }
      if (clientData.puntaje != null) {
        const puntaje = Number(clientData.puntaje);
        if (!Number.isFinite(puntaje) || puntaje < 0 || puntaje > 100) {
          throw new BadRequestException(
            'El puntaje debe ser un número entre 0 y 100.',
          );
        }
        clientData.puntaje = puntaje;
      }

      return await this.guardarEdicion(
        cliente,
        {
          ...clientData,
          ultimaActualizacionRiesgo:
            clientData.nivelRiesgo || clientData.puntaje != null ? new Date() : undefined,
        },
        archivos && this.archivosDeEdicion(id, archivos, actor.id),
        { id: actor.id, rol: actor.rol }, 'PUT',
      );
    } catch (error) {
      this.logger.error(`Error updating client ${id}:`, error);
      throw error;
    }
  }

  private async validarDniUnicoCliente(
    dni: string,
    cliente: { dni: string | null },
    id: string,
  ): Promise<string | null> {
    const dniLimpio = dni.trim();
    if (dniLimpio && dniLimpio !== (cliente.dni ?? '')) {
      const duplicado = await this.prisma.cliente.findFirst({
        where: { dni: dniLimpio, eliminadoEn: null, NOT: { id } },
        select: { nombres: true, apellidos: true },
      });
      if (duplicado) {
        throw new ConflictException(
          `Ya existe un cliente activo con ese número de documento: ${duplicado.nombres} ${duplicado.apellidos}.`,
        );
      }
    }
    return dniLimpio || null;
  }

  private async guardarEdicion(
    anterior: import('@prisma/client').Cliente,
    datos: Prisma.ClienteUncheckedUpdateInput,
    adjuntos: Prisma.MultimediaCreateManyInput[] | undefined,
    actor: { id: string; rol?: RolUsuario },
    origen: 'PATCH' | 'PUT',
  ) {
    const { id, version } = anterior;
    // La versión leída protege también el antes/después de la auditoría.
    return this.prisma.$transaction(async (tx) => {
      const nuevo = await tx.cliente.update({
        where: { id, version, eliminadoEn: null },
        data: { ...datos, version: { increment: 1 } },
      });
      const activos = { clienteId: id, estado: 'ACTIVO' as const };
      const anteriores = adjuntos && await tx.multimedia.findMany({
        where: activos, select: { id: true },
      });
      if (adjuntos) {
        await tx.multimedia.updateMany({
          where: activos, data: { estado: 'ELIMINADO', eliminadoEn: new Date() },
        });
        if (adjuntos.length) await tx.multimedia.createMany({ data: adjuntos });
      }
      const archivos = await tx.multimedia.findMany({ where: activos });
      await auditarEdicionCliente(tx, actor, anterior, nuevo, origen,
        anteriores && {
          anteriores: anteriores.map(a => a.id),
          nuevos: archivos.map(a => a.id),
        },
      );
      return { ...nuevo, archivos };
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2025') {
          throw new ConflictException('El cliente cambió durante la edición. Recargue su expediente.');
        }
        if (error.code === 'P2002' && datos.dni) {
          throw new ConflictException('Ya existe un cliente con ese documento.');
        }
      }
      throw error;
    });
  }

  private archivosDeEdicion(
    clienteId: string, archivos: ArchivoDeCliente[], subidoPorId: string,
  ) {
    return archivos.map((archivo) => ({
      clienteId,
      tipoContenido: archivo.tipoContenido,
      tipoArchivo: archivo.tipoArchivo || 'image/jpeg',
      formato:
        archivo.formato ||
        archivo.tipoArchivo?.split('/')[1] ||
        archivo.nombreOriginal?.split('.').pop() ||
        'jpg',
      nombreOriginal: archivo.nombreOriginal,
      nombreAlmacenamiento:
        archivo.nombreAlmacenamiento || archivo.nombreOriginal,
      ruta: archivo.ruta || archivo.path || '',
      url: archivo.url || archivo.ruta || archivo.path || '',
      tamanoBytes: archivo.tamanoBytes || 0,
      subidoPorId,
      estado: 'ACTIVO' as const,
    }));
  }

  private archivosDeEdicionParcial(
    id: string, archivos: ArchivoDeCliente[], subidoPorId: string,
  ) {
    return archivos.map((archivo) => {
      // Asegurar que la URL sea correcta
      const url = archivo.url || archivo.path || archivo.ruta;
      const urlFinal =
        typeof url === 'string' && url.startsWith('http') ? url : undefined;

      const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
      const rutaValue = String(
        archivo.ruta || archivo.path || archivo.nombreAlmacenamiento || '',
      ).trim();
      const tipoArchivoValue = String(
        archivo.tipoArchivo || '',
      ).toLowerCase();
      const isVideo = tipoArchivoValue.startsWith('video/');

      const urlDerivada =
        !urlFinal && cloudName && rutaValue
          ? `https://res.cloudinary.com/${cloudName}/${isVideo ? 'video' : 'image'}/upload/${rutaValue}`
          : undefined;

      return {
        clienteId: id,
        tipoContenido: archivo.tipoContenido,
        tipoArchivo: archivo.tipoArchivo,
        formato:
          archivo.formato || archivo.tipoArchivo?.split('/')[1] || 'jpg',
        nombreOriginal: archivo.nombreOriginal,
        nombreAlmacenamiento:
          archivo.nombreAlmacenamiento || archivo.nombreOriginal,
        // Prisma exige texto: si las dos fuentes venian vacias se mandaba
        // undefined y la insercion fallaba. Los otros dos sitios que crean
        // multimedia ya ponian '' por defecto.
        ruta: archivo.ruta || archivo.path || '',
        url: urlFinal || urlDerivada || '',
        tamanoBytes: archivo.tamanoBytes || 0,
        subidoPorId: subidoPorId,
        estado: 'ACTIVO' as const,
      };
    });
  }

  /**
   * La lista negra es una sanción que bloquea el crédito: un COORDINADOR solo
   * puede aplicarla (o levantarla) sobre clientes de SUS rutas — la misma
   * frontera que `ruta.coordinadorId` aplica en el resto del sistema. Sin
   * esta guarda cualquier coordinador podía vetar o liberar clientes de la
   * cartera de otro.
   */
  private async assertCoordinadorAlcanzaCliente(
    clienteId: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
    opciones?: { incluirArchivados?: boolean },
  ) {
    if (
      String(actor?.rol || '').toUpperCase() !== RolUsuario.COORDINADOR ||
      !actor?.id
    )
      return;

    const alcanzable = await this.prisma.cliente.findFirst({
      where: {
        id: clienteId,
        // Al restaurar el cliente ya está archivado: la misma frontera se
        // aplica, solo que sobre el registro tal cual está.
        ...(opciones?.incluirArchivados ? {} : { eliminadoEn: null }),
        OR: [
          {
            asignacionesRuta: {
              some: {
                activa: true,
                ruta: { coordinadorId: actor.id, eliminadoEn: null },
              },
            },
          },
          {
            prestamos: {
              some: {
                ruta: { coordinadorId: actor.id, eliminadoEn: null },
              },
            },
          },
        ],
      },
      select: { id: true },
    });

    if (!alcanzable) {
      throw new ForbiddenException(
        'No tienes permiso para modificar este cliente: no pertenece a una ruta que coordinas.',
      );
    }
  }

  async addToBlacklist(
    id: string,
    razon: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const agregadoPorId = actor?.id;
    if (!agregadoPorId) throw new UnauthorizedException();
    const razonLimpia = razon?.trim();
    if (!razonLimpia || razonLimpia.length < 10 || razonLimpia.length > 500) {
      throw new BadRequestException(
        'Indique el motivo de la restricción (entre 10 y 500 caracteres).',
      );
    }
    try {
      const cliente = await this.prisma.cliente.findFirst({
        where: {
          id,
          eliminadoEn: null,
        },
      });

      if (!cliente) {
        throw new NotFoundException('Cliente no encontrado');
      }

      await this.assertCoordinadorAlcanzaCliente(id, actor);

      const clienteActualizado = await this.prisma.$transaction(async (tx) => {
        const actualizado = await tx.cliente.update({
          where: { id, version: cliente.version },
          data: {
            enListaNegra: true,
            version: { increment: 1 },
            razonListaNegra: razonLimpia,
            fechaListaNegra: new Date(),
            agregadoListaNegraPorId: agregadoPorId,
            nivelRiesgo: 'LISTA_NEGRA',
            puntaje: 0,
          },
        });

        // Registrar en auditoría
        await this.auditService.create({
          usuarioId: agregadoPorId,
          accion: 'AGREGAR_LISTA_NEGRA',
          entidad: 'Cliente',
          entidadId: id,
          datosAnteriores: {
            nombres: cliente.nombres,
            apellidos: cliente.apellidos,
            dni: cliente.dni,
            enListaNegra: cliente.enListaNegra,
          },
          datosNuevos: {
            enListaNegra: true,
            razon: razonLimpia,
          },
        }, tx);
        return actualizado;
      });

      return clienteActualizado;
    } catch (error) {
      this.logger.error(`Error adding client ${id} to blacklist:`, error);
      throw error;
    }
  }

  async removeFromBlacklist(
    id: string,
    actor?: { id?: string; rol?: RolUsuario },
  ) {
    try {
      const cliente = await this.prisma.cliente.findFirst({
        where: {
          id,
          eliminadoEn: null,
        },
      });

      if (!cliente) {
        throw new NotFoundException('Cliente no encontrado');
      }

      await this.assertCoordinadorAlcanzaCliente(id, actor);

      const actualizado = await this.prisma.$transaction(async (tx) => {
        const resultado = await tx.cliente.update({
          where: { id },
          data: {
            enListaNegra: false,
            razonListaNegra: null,
            fechaListaNegra: null,
            agregadoListaNegraPorId: null,
            // VERDE es solo el piso: abajo se recalcula con las cuotas
            // vencidas reales, porque un cliente puede salir de la lista
            // negra debiendo plata y no puede quedar como si nada.
            nivelRiesgo: 'VERDE',
            puntaje: 80, // Puntaje base después de salir de lista negra
          },
        });

        // El nivel de riesgo real sale de las cuotas vencidas, no de un
        // valor fijo: quien tenía mora al salir de la lista negra debe
        // seguir viéndose AMARILLO/ROJO de inmediato, no en la próxima
        // corrida del proceso de las 6 a. m.
        await recalcularResumenMoraCliente(tx, id);

        if (actor?.id) {
          await tx.registroAuditoria.create({
            data: {
              usuarioId: actor.id,
              rolUsuario: actor.rol ?? null,
              accion: 'QUITAR_LISTA_NEGRA',
              entidad: 'Cliente',
              entidadId: id,
              valoresAnteriores: {
                nombres: cliente.nombres,
                apellidos: cliente.apellidos,
                dni: cliente.dni,
                enListaNegra: cliente.enListaNegra,
                razonListaNegra: cliente.razonListaNegra,
                nivelRiesgo: cliente.nivelRiesgo,
                puntaje: cliente.puntaje,
              },
              valoresNuevos: {
                enListaNegra: false,
                nivelRiesgo: 'VERDE',
                puntaje: 80,
              },
            },
          });
        }

        return resultado;
      });

      return actualizado;
    } catch (error) {
      this.logger.error(`Error removing client ${id} from blacklist:`, error);
      throw error;
    }
  }

  /**
   * Exportar listado de clientes en Excel o PDF.
   * Reutiliza la misma consulta de getAllClients pero sin transformaciones de score.
   */
  async exportarClientes(
    formato: 'excel' | 'pdf',
    filtros?: {
      nivelRiesgo?: string;
      ruta?: string;
      search?: string;
      frecuencia?: string;
    },
  ): Promise<{ data: Buffer; contentType: string; filename: string }> {
    const where = this.whereDeExportacionClientes(filtros);

    const clientes = await this.prisma.cliente.findMany({
      where,
      include: {
        asignacionesRuta: {
          where: { activa: true },
          include: {
            ruta: { select: { id: true, nombre: true, codigo: true } },
          },
          take: 1,
        },
        prestamos: {
          where: { eliminadoEn: null },
          select: { id: true, estado: true, saldoPendiente: true },
        },
      },
      orderBy: { creadoEn: 'desc' },
    });

    // El dia de Bogota, no el de UTC: un export hecho de noche se sellaba con
    // la fecha del dia siguiente.
    const fecha = getBogotaDayKey(new Date());

    if (formato === 'excel') {
      return generarExcelClientesCreditosImportable(
        clientes.map((c) => ({
          codigo: c.codigo,
          dni: c.dni,
          nombres: c.nombres,
          apellidos: c.apellidos,
          telefono: c.telefono,
          correo: c.correo,
          direccion: c.direccion,
          referencia: c.referencia,
          referencia1Nombre: c.referencia1Nombre,
          referencia1Telefono: c.referencia1Telefono,
          referencia2Nombre: c.referencia2Nombre,
          referencia2Telefono: c.referencia2Telefono,
          nivelRiesgo: c.nivelRiesgo,
          rutaCodigo: c.asignacionesRuta?.[0]?.ruta?.codigo ?? '',
          observaciones: '',
        })),
        [],
        fecha,
      );
    }

    const filas = clientes.map((c) => {
      const prestamosActivos = c.prestamos.filter(
        (p) => p.estado === 'ACTIVO',
      ).length;
      const montoTotal = c.prestamos.reduce(
        (s, p) => s + Number(p.saldoPendiente ?? 0),
        0,
      );
      const montoMora = c.prestamos
        .filter((p) => p.estado === 'EN_MORA')
        .reduce((s, p) => s + Number(p.saldoPendiente ?? 0), 0);
      const rutaNombre = c.asignacionesRuta?.[0]?.ruta?.nombre ?? '';

      return {
        codigo: c.codigo,
        nombres: c.nombres,
        apellidos: c.apellidos,
        dni: c.dni,
        telefono: c.telefono,
        correo: c.correo,
        direccion: c.direccion,
        nivelRiesgo: c.nivelRiesgo,
        estadoAprobacion: c.estadoAprobacion,
        prestamosActivos,
        montoTotal,
        montoMora,
        rutaNombre,
        creadoEn: c.creadoEn,
      };
    });

    return generarPDFClientes(filas, fecha);
  }

  private whereDeExportacionClientes(filtros?: {
    nivelRiesgo?: string;
    ruta?: string;
    search?: string;
    frecuencia?: string;
  }): Prisma.ClienteWhereInput {
    const where: Prisma.ClienteWhereInput = { eliminadoEn: null };

    this.agregarFiltroRiesgoExport(where, filtros?.nivelRiesgo);
    if (filtros?.ruta) {
      where.asignacionesRuta = { some: { rutaId: filtros.ruta, activa: true } };
    }
    this.agregarFiltroFrecuenciaExport(where, filtros?.frecuencia);
    if (filtros?.search?.trim()) {
      this.agregarBusquedaExport(where, filtros.search);
    }
    return where;
  }

  private agregarFiltroRiesgoExport(
    where: Prisma.ClienteWhereInput,
    nivelRiesgo?: string,
  ) {
    if (!nivelRiesgo || nivelRiesgo === 'all') return;
    // Aqui NO habia ninguna validacion: el texto del filtro entraba directo al `where`.
    // Un valor que no sea del enum hace que Prisma lance, o sea un 500 en vez de una
    // respuesta limpia. Ahora se comprueba, igual que en el otro listado.
    const nivel = unoDeLosPermitidos(nivelRiesgo, Object.values(NivelRiesgo));
    if (nivel) {
      where.nivelRiesgo = nivel;
    } else {
      this.logger.warn(`Nivel de riesgo invalido en el filtro: ${nivelRiesgo}`);
    }
  }

  // Mismo criterio que el listado: `some` para no duplicar clientes que
  // tengan varios créditos, y para que la exportación coincida con la
  // lista que el usuario acaba de filtrar en pantalla.
  private agregarFiltroFrecuenciaExport(
    where: Prisma.ClienteWhereInput,
    frecuencia?: string,
  ) {
    if (!frecuencia || frecuencia === '' || frecuencia === 'all') return;
    const frecuenciaValida = unoDeLosPermitidos(
      frecuencia,
      Object.values(FrecuenciaPago),
    );
    if (frecuenciaValida) {
      where.prestamos = {
        some: { eliminadoEn: null, frecuenciaPago: frecuenciaValida },
      };
    } else {
      this.logger.warn(
        `Frecuencia de pago invalida en el filtro: ${frecuencia}`,
      );
    }
  }

  private agregarBusquedaExport(
    where: Prisma.ClienteWhereInput,
    search: string,
  ) {
    // Mismo criterio que el listado: cada palabra en al menos un campo.
    for (const token of tokensNormalizadosDeBusqueda(search)) {
      agregarAndAlWhere(where, [
        { busquedaNorm: { contains: token } },
      ]);
    }
  }

  async getEstadoCuentaCliente(
    clienteId: string,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    const cliente = await this.prisma.cliente.findFirst({
      where: {
        id: clienteId,
        eliminadoEn: null,
        // Un cobrador solo ve el estado de cuenta de clientes de sus rutas.
        ...this.collectorClientScope(actor),
      },
      select: {
        id: true,
        codigo: true,
        dni: true,
        nombres: true,
        apellidos: true,
        telefono: true,
        correo: true,
        direccion: true,
      },
    });

    if (!cliente) {
      throw new NotFoundException('Cliente no encontrado');
    }

    const prestamosWhere: Prisma.PrestamoWhereInput = {
      clienteId,
      eliminadoEn: null,
      estadoAprobacion: {
        not: 'RECHAZADO',
      },
      estado: {
        notIn: ['BORRADOR', 'PENDIENTE_APROBACION', 'PERDIDA'],
      },
    };

    const [prestamos, pagos, ventasContado] = await Promise.all([
      this.prisma.prestamo.findMany({
        where: prestamosWhere,
        include: {
          producto: {
            select: {
              id: true,
              nombre: true,
              codigo: true,
            },
          },
          cuotas: {
            orderBy: {
              numeroCuota: 'asc',
            },
          },
        },
        orderBy: {
          creadoEn: 'desc',
        },
      }),

      this.prisma.pago.findMany({
        where: {
          reversion: null,
          clienteId,
        },
        include: {
          detalles: {
            include: {
              cuota: {
                select: {
                  id: true,
                  numeroCuota: true,
                  prestamoId: true,
                },
              },
            },
          },
          prestamo: {
            select: {
              id: true,
              numeroPrestamo: true,
              tipoPrestamo: true,
            },
          },
        },
        orderBy: {
          fechaPago: 'desc',
        },
      }),

      this.prisma.transaccion.findMany({
        where: {
          clienteId,
          tipoReferencia: 'VENTA_CONTADO',
        },
        include: {
          caja: {
            select: {
              id: true,
              nombre: true,
              codigo: true,
            },
          },
        },
        orderBy: {
          fechaTransaccion: 'desc',
        },
      }),
    ]);

    const cuotas = prestamos.flatMap((p) => p.cuotas || []);

    // Situación financiera con los conceptos SEPARADOS. El `totalMora` de abajo
    // suma los intereses moratorios y puede ser $0 con cuotas vencidas: por eso
    // el saldo vencido, los días de atraso y el riesgo se calculan aparte, con la
    // misma regla que usa el proceso de mora (fecha efectiva, prórroga incluida).
    const situacion = calcularSituacionFinanciera(prestamos);

    const resumen = {
      totalPrestado: prestamos.reduce(
        (sum: number, p) => sum + Number(p.monto || 0),
        0,
      ),
      saldoPendiente: prestamos.reduce(
        (sum: number, p) => sum + Number(p.saldoPendiente || 0),
        0,
      ),
      totalPagado: pagos.reduce(
        (sum: number, p) => sum + Number(p.montoTotal || 0),
        0,
      ),
      // Intereses moratorios (NO es la deuda vencida). Se conserva el nombre por
      // compatibilidad; el saldo exigible va en `saldoVencido`.
      totalMora: cuotas.reduce(
        (sum: number, c) => sum + Number(c.montoInteresMora || 0),
        0,
      ),
      saldoVencido: situacion.saldoVencido,
      saldoNoVencido: situacion.saldoNoVencido,
      interesesMora: situacion.interesesMora,
      cuotasVencidasPendientes: situacion.cuotasVencidasPendientes,
      cuotasPagadasConRetraso: situacion.cuotasPagadasConRetraso,
      diasAtraso: situacion.diasAtraso,
      vencimientoPendienteMasAntiguo: situacion.vencimientoPendienteMasAntiguo,
      // Riesgo DERIVADO de las cuotas, no del campo guardado: así no depende de
      // que el proceso diario de mora ya haya corrido.
      nivelRiesgoPorDias: situacion.nivelRiesgoPorDias,
      cuotasPendientes: cuotas.filter((c) =>
        ['PENDIENTE', 'PARCIAL', 'VENCIDA', 'PRORROGADA'].includes(
          String(c.estado),
        ),
      ).length,
      cuotasVencidas: cuotas.filter((c) => String(c.estado) === 'VENCIDA')
        .length,
      prestamosActivos: prestamos.filter((p) =>
        ['ACTIVO', 'EN_MORA', 'INCUMPLIDO'].includes(String(p.estado)),
      ).length,
      prestamosPagados: prestamos.filter((p) => String(p.estado) === 'PAGADO')
        .length,
      totalVentasContado: ventasContado.reduce(
        (sum: number, v) => sum + Number(v.monto || 0),
        0,
      ),
      totalCuotaInicial: prestamos.reduce(
        (sum: number, p) => sum + Number(p.cuotaInicial || 0),
        0,
      ),
    };

    const movimientosComerciales = [
      ...ventasContado.map((v) => ({
        id: v.id,
        tipo: 'VENTA_CONTADO',
        monto: Number(v.monto || 0),
        descripcion: v.descripcion,
        notas: v.notas,
        fecha: v.fechaTransaccion,
        caja: v.caja?.nombre || null,
        cajaCodigo: v.caja?.codigo || null,
        referenciaId: v.referenciaId,
      })),

      ...prestamos
        .filter((p) => Number(p.cuotaInicial || 0) > 0)
        .map((p) => ({
          id: `CUOTA_INICIAL:${p.id}`,
          tipo: 'CUOTA_INICIAL',
          monto: Number(p.cuotaInicial || 0),
          descripcion: `Cuota inicial ${p.numeroPrestamo}`,
          fecha: p.creadoEn,
          prestamoId: p.id,
          numeroPrestamo: p.numeroPrestamo,
        })),
    ].sort((a, b) => new Date(b.fecha).getTime() - new Date(a.fecha).getTime());

    return {
      cliente: {
        id: cliente.id,
        codigo: cliente.codigo,
        nombre: `${cliente.nombres} ${cliente.apellidos}`.trim(),
        dni: cliente.dni,
        telefono: cliente.telefono,
        correo: cliente.correo,
        direccion: cliente.direccion,
      },

      resumen,

      prestamos: prestamos.map((p) => ({
        id: p.id,
        numeroPrestamo: p.numeroPrestamo,
        tipoPrestamo: p.tipoPrestamo,
        estado: p.estado,
        estadoAprobacion: p.estadoAprobacion,
        producto: p.producto?.nombre || null,
        monto: Number(p.monto || 0),
        saldoPendiente: Number(p.saldoPendiente || 0),
        totalPagado: Number(p.totalPagado || 0),
        cuotaInicial: Number(p.cuotaInicial || 0),
        interesTotal: Number(p.interesTotal || 0),
        fechaInicio: p.fechaInicio,
        fechaFin: p.fechaFin,
        cuotas: (p.cuotas || []).map((c) => ({
          id: c.id,
          numeroCuota: c.numeroCuota,
          monto: Number(c.monto || 0),
          montoCapital: Number(c.montoCapital || 0),
          montoInteres: Number(c.montoInteres || 0),
          montoInteresMora: Number(c.montoInteresMora || 0),
          montoPagado: Number(c.montoPagado || 0),
          saldo: Math.max(
            0,
            Number(c.monto || 0) +
              Number(c.montoInteresMora || 0) -
              Number(c.montoPagado || 0),
          ),
          estado: c.estado,
          fechaVencimiento: c.fechaVencimiento,
          fechaVencimientoProrroga: c.fechaVencimientoProrroga,
          fechaPago: c.fechaPago,
        })),
      })),

      pagos: pagos.map((p) => ({
        id: p.id,
        numeroPago: p.numeroPago,
        prestamoId: p.prestamoId,
        numeroPrestamo: p.prestamo?.numeroPrestamo || null,
        montoTotal: Number(p.montoTotal || 0),
        metodoPago: p.metodoPago,
        fechaPago: p.fechaPago,
        notas: p.notas,
        detalles: (p.detalles || []).map((d) => ({
          id: d.id,
          cuotaId: d.cuotaId,
          numeroCuota: d.cuota?.numeroCuota || null,
          monto: Number(d.monto || 0),
          montoCapital: Number(d.montoCapital || 0),
          montoInteres: Number(d.montoInteres || 0),
          montoMora: Number(d.montoInteresMora || 0),
        })),
      })),

      movimientosComerciales,
    };
  }
}
