import { Injectable, BadRequestException } from '@nestjs/common';
import {
  generarExcelAuditoria,
  generarPDFAuditoria,
  AuditoriaRow,
} from '../templates/exports/auditoria.template';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import {
  getBogotaDayKey,
  getBogotaStartEndOfDay,
} from '../utils/date-utils';
import { Prisma, RolUsuario } from '@prisma/client';
import { frasePorAccion, tipoPorAccion } from '../users/actividad-legible';
import { filtrosAuditoria, FiltrosAuditoria } from './filtros-auditoria';

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async create(data: {
    // Nullable: los procesos automaticos (mora, sincronizacion) no tienen un
    // usuario detras. Sin usuarioId el evento se lee como operacion del sistema.
    usuarioId?: string | null;
    // Rol del actor al momento de actuar. Queda congelado en el registro:
    // si el usuario cambia de rol despues, la auditoria sigue diciendo con
    // cual lo hizo.
    rolUsuario?: RolUsuario | null;
    accion: string;
    entidad: string;
    entidadId?: string | null;
    // Las tres son columnas `Json` de `registroAuditoria`: el tipo que Prisma acepta
    // para escribirlas es `InputJsonValue`, no `any`.
    // Las dos son columnas `Json`. `Record<string, unknown>` en la union porque varios
    // llamadores pasan objetos armados a mano, no un `InputJsonValue` estricto.
    datosAnteriores?: Prisma.InputJsonValue | Record<string, unknown>;
    datosNuevos?: Prisma.InputJsonValue | Record<string, unknown>;
    // `ip`, `userAgent` y `endpoint` van a sus columnas propias. Cualquier otra
    // clave se guarda dentro de `cambios.metadata`: antes se descartaba en
    // silencio y `motivo`/`notas` de varios llamadores nunca llegaban al registro.
    metadata?: {
      ip?: string;
      userAgent?: string;
      endpoint?: string;
    } & Record<string, unknown>;
  }, db: Pick<TransaccionPrisma, 'registroAuditoria'> = this.prisma) {
    const { ip, userAgent, endpoint, ...metadataExtra } = data.metadata ?? {};

    // Si no hay datos, intentar inferir cambios
    // Declarado, no inferido: `let cambios = null` sin anotacion es un `any` EVOLUTIVO
    // para TypeScript, y `noImplicitAny` no lo marca. O sea que quitar el `: any` de
    // aqui no quitaba nada, solo lo escondia.
    const cambios: Record<string, Prisma.InputJsonValue> = {};
    if (data.datosAnteriores && data.datosNuevos) {
      // Aquí podrías implementar una lógica para calcular diferencias
      cambios.diff = 'calculated';
    }
    if (Object.keys(metadataExtra).length > 0) {
      cambios.metadata = metadataExtra as Prisma.InputJsonValue;
    }

    return db.registroAuditoria.create({
      data: {
        usuarioId: data.usuarioId ?? null,
        rolUsuario: data.rolUsuario ?? null,
        accion: data.accion,
        entidad: data.entidad,
        entidadId: data.entidadId ?? null,
        valoresAnteriores: data.datosAnteriores || {},
        valoresNuevos: data.datosNuevos || {},
        cambios,
        direccionIP: ip,
        agenteUsuario: userAgent,
        endpoint,
      },
    });
  }

  async findAll() {
    const registros = await this.prisma.registroAuditoria.findMany({
      orderBy: { creadoEn: 'desc' },
      take: 100,
      include: {
        usuario: {
          select: { nombres: true, apellidos: true, correo: true, rol: true },
        },
      },
    });
    const conNombres = await this.conNombresDeEntidad(registros);
    return conNombres.map((r) => this.conFrase(r));
  }

  /**
   * El enum de la accion ya tiene su frase en español
   * (`actividad-legible`); se adjunta aqui para que el modulo de Auditorias
   * no tenga que duplicar la tabla de traducciones.
   */
  private conFrase<T extends { accion: string }>(registro: T) {
    return {
      ...registro,
      frase: frasePorAccion(registro.accion),
      tipo: tipoPorAccion(registro.accion),
    };
  }

  /**
   * Resuelve el nombre visible de cada entidad afectada para que el modulo
   * de Auditorias no muestre solo el UUID. Los `entidad` se escriben con
   * distinta capitalizacion segun el modulo ('Prestamo', 'PRESTAMO',
   * 'TRANSACCION'...), asi que se normalizan a mayusculas antes de agrupar.
   *
   * Una consulta por tipo de entidad con `id IN (...)`: con 50 registros por
   * pagina el costo es una fraccion de las consultas que ya hace la pantalla.
   * Lo que no tiene nombre resoluble (Sistema, CONTABILIDAD, ids borrados)
   * queda en `entidadNombre: null` y el frontend sigue mostrando el id.
   */
  private async conNombresDeEntidad<
    T extends { entidad: string; entidadId: string | null },
  >(registros: T[]): Promise<Array<T & { entidadNombre: string | null }>> {
    const claveDe = (entidad: string) => entidad.trim().toUpperCase();

    const idsPorEntidad = new Map<string, Set<string>>();
    for (const r of registros) {
      if (!r.entidadId) continue;
      const clave = claveDe(r.entidad);
      const set = idsPorEntidad.get(clave) ?? new Set<string>();
      set.add(r.entidadId);
      idsPorEntidad.set(clave, set);
    }
    if (idsPorEntidad.size === 0) {
      return registros.map((r) => ({ ...r, entidadNombre: null }));
    }

    // clave normalizada -> (id -> nombre visible)
    const nombres = new Map<string, Map<string, string>>();
    const guardar = (clave: string, pares: Array<[string, string]>) => {
      const mapa = nombres.get(clave) ?? new Map<string, string>();
      for (const [id, nombre] of pares) mapa.set(id, nombre);
      nombres.set(clave, mapa);
    };
    const idsDe = (clave: string) => [...(idsPorEntidad.get(clave) ?? [])];

    const nombreCompleto = (n?: string | null, a?: string | null) =>
      [n, a].filter(Boolean).join(' ').trim() || null;

    const tareas: Array<Promise<void>> = [];

    // Una entrada por tipo de entidad: la consulta es la misma forma
    // (findMany por ids + guardar nombre visible) y solo cambian el
    // modelo, los campos y el formato del nombre.
    const cargadores: Array<{ clave: string; cargar: () => Promise<void> }> = [
      {
        clave: 'CLIENTE',
        cargar: () =>
          this.prisma.cliente
            .findMany({
              where: { id: { in: idsDe('CLIENTE') } },
              select: { id: true, nombres: true, apellidos: true, dni: true },
            })
            .then((filas) =>
              guardar(
                'CLIENTE',
                filas.map((f) => {
                  const nombre = nombreCompleto(f.nombres, f.apellidos) ?? '';
                  const sufijoDni = f.dni ? ` (C.C. ${f.dni})` : '';
                  return [f.id, `${nombre}${sufijoDni}`.trim()];
                }),
              ),
            ),
      },
      {
        clave: 'USUARIO',
        cargar: () =>
          this.prisma.usuario
            .findMany({
              where: { id: { in: idsDe('USUARIO') } },
              select: { id: true, nombres: true, apellidos: true, correo: true },
            })
            .then((filas) =>
              guardar(
                'USUARIO',
                filas.map((f) => [
                  f.id,
                  nombreCompleto(f.nombres, f.apellidos) ?? f.correo,
                ]),
              ),
            ),
      },
      {
        clave: 'PRESTAMO',
        cargar: () =>
          this.prisma.prestamo
            .findMany({
              where: { id: { in: idsDe('PRESTAMO') } },
              select: { id: true, numeroPrestamo: true },
            })
            .then((filas) =>
              guardar(
                'PRESTAMO',
                filas.map((f) => [f.id, `Crédito ${f.numeroPrestamo}`]),
              ),
            ),
      },
      {
        clave: 'PAGO',
        cargar: () =>
          this.prisma.pago
            .findMany({
              where: { id: { in: idsDe('PAGO') } },
              select: { id: true, numeroPago: true },
            })
            .then((filas) =>
              guardar(
                'PAGO',
                filas.map((f) => [f.id, `Pago ${f.numeroPago}`]),
              ),
            ),
      },
      {
        clave: 'PRODUCTO',
        cargar: () =>
          this.prisma.producto
            .findMany({
              where: { id: { in: idsDe('PRODUCTO') } },
              select: { id: true, nombre: true },
            })
            .then((filas) =>
              guardar(
                'PRODUCTO',
                filas.map((f) => [f.id, f.nombre]),
              ),
            ),
      },
      {
        clave: 'RUTA',
        cargar: () =>
          this.prisma.ruta
            .findMany({
              where: { id: { in: idsDe('RUTA') } },
              select: { id: true, nombre: true },
            })
            .then((filas) =>
              guardar(
                'RUTA',
                filas.map((f) => [f.id, `Ruta ${f.nombre}`]),
              ),
            ),
      },
      {
        clave: 'CAJA',
        cargar: () =>
          this.prisma.caja
            .findMany({
              where: { id: { in: idsDe('CAJA') } },
              select: { id: true, nombre: true },
            })
            .then((filas) =>
              guardar(
                'CAJA',
                filas.map((f) => [f.id, `Caja ${f.nombre}`]),
              ),
            ),
      },
      {
        clave: 'GASTO',
        cargar: () =>
          this.prisma.gasto
            .findMany({
              where: { id: { in: idsDe('GASTO') } },
              select: { id: true, numeroGasto: true, descripcion: true },
            })
            .then((filas) =>
              guardar(
                'GASTO',
                filas.map((f) => [
                  f.id,
                  `Gasto ${f.numeroGasto} — ${f.descripcion}`,
                ]),
              ),
            ),
      },
      {
        clave: 'TRANSACCION',
        cargar: () =>
          this.prisma.transaccion
            .findMany({
              where: { id: { in: idsDe('TRANSACCION') } },
              select: { id: true, numeroTransaccion: true, descripcion: true },
            })
            .then((filas) =>
              guardar(
                'TRANSACCION',
                filas.map((f) => [
                  f.id,
                  `${f.numeroTransaccion} — ${f.descripcion}`,
                ]),
              ),
            ),
      },
      {
        clave: 'APROBACION',
        cargar: () =>
          this.prisma.aprobacion
            .findMany({
              where: { id: { in: idsDe('APROBACION') } },
              select: { id: true, tipoAprobacion: true },
            })
            .then((filas) =>
              guardar(
                'APROBACION',
                filas.map((f) => [f.id, `Solicitud ${f.tipoAprobacion}`]),
              ),
            ),
      },
      {
        clave: 'CUOTA',
        cargar: () =>
          this.prisma.cuota
            .findMany({
              where: { id: { in: idsDe('CUOTA') } },
              select: { id: true, numeroCuota: true, prestamoId: true },
            })
            .then(async (filas) => {
              const prestamoIds = [...new Set(filas.map((f) => f.prestamoId))];
              const prestamos = await this.prisma.prestamo.findMany({
                where: { id: { in: prestamoIds } },
                select: { id: true, numeroPrestamo: true },
              });
              const numeroPorPrestamo = new Map<string, string>(
                prestamos.map((p) => [p.id, p.numeroPrestamo]),
              );
              guardar(
                'CUOTA',
                filas.map((f) => {
                  const numero = numeroPorPrestamo.get(f.prestamoId) ?? '';
                  return [f.id, `Cuota ${f.numeroCuota} del crédito ${numero}`.trim()];
                }),
              );
            }),
      },
      {
        clave: 'REGISTROVISITA',
        cargar: () =>
          this.prisma.registroVisita
            .findMany({
              where: { id: { in: idsDe('REGISTROVISITA') } },
              select: {
                id: true,
                fechaVisita: true,
                cliente: { select: { nombres: true, apellidos: true } },
              },
            })
            .then((filas) =>
              guardar(
                'REGISTROVISITA',
                filas.map((f) => [
                  f.id,
                  `Visita ${f.fechaVisita} — ${nombreCompleto(f.cliente?.nombres, f.cliente?.apellidos) ?? ''}`.trim(),
                ]),
              ),
            ),
      },
      {
        clave: 'RUTAJORNADA',
        cargar: () =>
          this.prisma.rutaJornada
            .findMany({
              where: { id: { in: idsDe('RUTAJORNADA') } },
              select: {
                id: true,
                fechaOperativa: true,
                ruta: { select: { nombre: true } },
              },
            })
            .then((filas) =>
              guardar(
                'RUTAJORNADA',
                filas.map((f) => [
                  f.id,
                  `Jornada ${f.fechaOperativa} — ${f.ruta?.nombre ?? ''}`.trim(),
                ]),
              ),
            ),
      },
      {
        clave: 'ALERTACLIENTE',
        cargar: () =>
          this.prisma.alertaCliente
            .findMany({
              where: { id: { in: idsDe('ALERTACLIENTE') } },
              select: { id: true, descripcion: true },
            })
            .then((filas) =>
              guardar(
                'ALERTACLIENTE',
                filas.map((f) => [
                  f.id,
                  f.descripcion.length > 80
                    ? `${f.descripcion.slice(0, 80)}…`
                    : f.descripcion,
                ]),
              ),
            ),
      },
      {
        clave: 'IMPORTACIONLOTE',
        cargar: () =>
          this.prisma.importacionLote
            .findMany({
              where: { id: { in: idsDe('IMPORTACIONLOTE') } },
              select: { id: true, nombreArchivo: true },
            })
            .then((filas) =>
              guardar(
                'IMPORTACIONLOTE',
                filas.map((f) => [f.id, `Importación ${f.nombreArchivo}`]),
              ),
            ),
      },
      {
        clave: 'SYNCCONFLICT',
        cargar: () =>
          this.prisma.syncConflict
            .findMany({
              where: { id: { in: idsDe('SYNCCONFLICT') } },
              select: { id: true, entidad: true, operacion: true },
            })
            .then((filas) =>
              guardar(
                'SYNCCONFLICT',
                filas.map((f) => [
                  f.id,
                  `Conflicto ${f.operacion ?? ''} de ${f.entidad ?? ''}`.trim(),
                ]),
              ),
            ),
      },
    ];

    for (const { clave, cargar } of cargadores) {
      if (idsPorEntidad.has(clave)) tareas.push(cargar());
    }

    // Las consultas son independientes entre si; si una falla no se ocultan
    // las demas: el nombre es informativo, nunca bloquea la lista.
    await Promise.allSettled(tareas);

    return registros.map((r) => ({
      ...r,
      entidadNombre: r.entidadId
        ? (nombres.get(claveDe(r.entidad))?.get(r.entidadId) ?? null)
        : null,
    }));
  }

  /** Versión paginada con total para el frontend */
  async findAllPaginated(pagina: number = 1, limite: number = 50, filtros: FiltrosAuditoria = {}) {
    const where = await filtrosAuditoria(this.prisma, filtros);
    const skip = (pagina - 1) * limite;
    /*
     * "Eventos hoy" no puede salir del listado paginado: la página visible
     * es una ventana arbitraria y la fecha UTC del registro no es el día
     * Bogotá. El conteo lo hace el servidor sobre el historial completo con los
     * límites del día operativo (America/Bogota).
     */
    const { startDate: hoyInicio, endDate: hoyFin } =
      getBogotaStartEndOfDay();
    const [registros, total, totalHoy] = await Promise.all([
      this.prisma.registroAuditoria.findMany({
        where,
        orderBy: [{ creadoEn: 'desc' }, { id: 'desc' }],
        take: limite,
        skip,
        include: {
          usuario: {
            select: { nombres: true, apellidos: true, correo: true, rol: true },
          },
        },
      }),
      this.prisma.registroAuditoria.count({ where }),
      this.prisma.registroAuditoria.count({
        where: { creadoEn: { gte: hoyInicio, lte: hoyFin } },
      }),
    ]);
    const conNombres = await this.conNombresDeEntidad(registros);
    return {
      registros: conNombres.map((r) => this.conFrase(r)),
      total,
      totalHoy,
      pagina,
      limite,
      totalPaginas: Math.ceil(total / limite),
    };
  }

  async findByUserId(
    usuarioId: string,
    take: number = 20,
    page: number = 1,
    startDate?: Date,
    endDate?: Date,
  ) {
    const skip = page > 1 ? (page - 1) * take : 0;
    const where: Prisma.RegistroAuditoriaWhereInput = { usuarioId };
    if (startDate || endDate) {
      where.creadoEn = {};
      if (startDate) where.creadoEn.gte = startDate;
      if (endDate) where.creadoEn.lte = endDate;
    }
    return this.prisma.registroAuditoria.findMany({
      where,
      orderBy: { creadoEn: 'desc' },
      take,
      skip,
      select: {
        id: true,
        accion: true,
        entidad: true,
        entidadId: true,
        valoresAnteriores: true,
        valoresNuevos: true,
        cambios: true,
        creadoEn: true,
        endpoint: true,
      },
    });
  }

  findOne(id: string) {
    return this.prisma.registroAuditoria.findUnique({
      where: { id },
    });
  }

  async exportAuditLog(
    format: 'excel' | 'pdf',
    filters: { startDate?: string; endDate?: string },
  ): Promise<{ data: Buffer; contentType: string; filename: string }> {
    // 1. Solo consulta de BD
    const where: Prisma.RegistroAuditoriaWhereInput = {};
    if (filters.startDate || filters.endDate) {
      where.creadoEn = {};
      if (filters.startDate) where.creadoEn.gte = new Date(filters.startDate);
      if (filters.endDate) where.creadoEn.lte = new Date(filters.endDate);
    }

    const logs = await this.prisma.registroAuditoria.findMany({
      where,
      orderBy: { creadoEn: 'desc' },
      take: 5000,
      include: {
        usuario: { select: { nombres: true, apellidos: true } },
      },
    });

    const conNombres = await this.conNombresDeEntidad(logs);
    const fecha = getBogotaDayKey(new Date());

    // 2. Mapeo de datos al tipo del template
    const filas: AuditoriaRow[] = conNombres.map((l) => ({
      fecha: l.creadoEn,
      usuario: l.usuario ? `${l.usuario.nombres} ${l.usuario.apellidos}` : '',
      accion: l.accion || '',
      entidad: l.entidad || '',
      entidadId: l.entidadId || '',
      entidadNombre: l.entidadNombre || '',
      datosAnteriores: l.valoresAnteriores,
      datosNuevos: l.valoresNuevos,
    }));

    // 3. Delegamos la generación al template
    if (format === 'excel') return generarExcelAuditoria(filas, fecha);
    if (format === 'pdf') return generarPDFAuditoria(filas, fecha);

    throw new BadRequestException(
      `Formato de exportacion no valido: ${format ?? 'ninguno'}. Use "excel" o "pdf".`,
    );
  }

  async hideArchivedItem(data: { entidad: string; entidadId: string }) {
    return this.prisma.archivadoOculto.upsert({
      where: {
        entidad_entidadId: { entidad: data.entidad, entidadId: data.entidadId },
      },
      update: { ocultoEn: new Date() },
      create: { entidad: data.entidad, entidadId: data.entidadId },
    });
  }

  async listHiddenArchivedItems() {
    return this.prisma.archivadoOculto.findMany({
      select: { entidad: true, entidadId: true },
      orderBy: { ocultoEn: 'desc' },
      take: 5000,
    });
  }
}
