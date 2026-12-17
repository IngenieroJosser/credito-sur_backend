import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { CreateSyncConflictDto } from './dto/create-sync-conflict.dto';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { mensajeDeError } from '../common/error.util';
import { AuditService } from '../audit/audit.service';
import { RolUsuario } from '@prisma/client';

@Injectable()
export class SyncConflictsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly jwtService: JwtService,
    private readonly auditService: AuditService,
  ) {}

  async create(createSyncConflictDto: CreateSyncConflictDto, userId?: string) {
    const conflicto = await this.prisma.syncConflict.create({
      data: {
        ...createSyncConflictDto,
        creadoPorId: userId,
      },
    });

    // El conflicto es la evidencia de que una operacion offline fallo: queda
    // auditado con el origen (quien la intento) y sin copiar el payload `datos`,
    // que puede traer datos de pago o cliente.
    await this.auditService.create({
      usuarioId: userId ?? null,
      accion: 'SYNC_CONFLICT_REPORTADO',
      entidad: 'SyncConflict',
      entidadId: conflicto.id,
      datosNuevos: {
        conflictoId: conflicto.id,
        entidad: conflicto.entidad,
        operacion: conflicto.operacion,
        endpoint: conflicto.endpoint,
        errorMotivo: conflicto.errorMotivo,
        statusCode: conflicto.statusCode,
        estadoResolucion: conflicto.estadoResolucion,
      },
    });

    return conflicto;
  }

  // Solo se le leen el rol y el id, que es lo que decide el alcance de la consulta.
  // Con `any` un `user.rool` mal escrito habria dejado el `whereClause` vacio, o sea
  // habria mostrado los conflictos de todos.
  async findAll(user: { id?: string; rol?: string }) {
    let whereClause = {};

    if (user.rol === 'COORDINADOR') {
      // Las rutas que responde este coordinador. Antes buscaba por
      // `supervisorId`, que en una ruta la lleva el SUPERVISOR, no el
      // coordinador: la consulta nunca encontraba nada y el coordinador
      // solo veía sus propios conflictos.
      const rutas = await this.prisma.ruta.findMany({
        where: { coordinadorId: user.id },
        select: { cobradorId: true },
      });
      const cobradorIds = rutas.map((r) => r.cobradorId);

      // Sin rutas asignadas solo puede ver lo que él mismo creó
      if (cobradorIds.length === 0) {
        whereClause = { creadoPorId: user.id };
      } else {
        whereClause = {
          creadoPorId: { in: [...cobradorIds, user.id] },
        };
      }
    }

    return this.prisma.syncConflict.findMany({
      where: whereClause,
      orderBy: { creadoEn: 'desc' },
      include: {
        creadoPor: {
          select: { id: true, nombres: true, apellidos: true, correo: true },
        },
      },
    });
  }

  /**
   * El coordinador solo ve (y resuelve) los conflictos de los cobradores de
   * sus rutas, más los suyos. `findOne` ya lo comprobaba; `resolveConflict`
   * no, así que por el PATCH se podía DESCARTAR la operación offline fallida
   * de un cobrador ajeno — una pérdida de datos que el listado nunca muestra.
   */
  private async assertCoordinadorAlcanzaConflicto(
    conflict: { creadoPorId: string | null },
    user: { id?: string; rol?: string },
  ) {
    if (user.rol !== 'COORDINADOR') return;
    const rutas = await this.prisma.ruta.findMany({
      where: { coordinadorId: user.id },
      select: { cobradorId: true },
    });
    const cobradorIds = rutas.map((r) => r.cobradorId);
    if (
      conflict.creadoPorId !== user.id &&
      (!conflict.creadoPorId || !cobradorIds.includes(conflict.creadoPorId))
    ) {
      throw new UnauthorizedException(
        'No tienes permisos para ver este conflicto',
      );
    }
  }

  async findOne(id: string, user: { id?: string; rol?: string }) {
    const conflict = await this.prisma.syncConflict.findUnique({
      where: { id },
      include: {
        creadoPor: {
          select: { id: true, nombres: true, apellidos: true },
        },
        resueltoPor: {
          select: { id: true, nombres: true, apellidos: true },
        },
      },
    });

    if (!conflict) throw new BadRequestException('Conflicto no encontrado');

    await this.assertCoordinadorAlcanzaConflicto(conflict, user);

    return conflict;
  }

  async resolveConflict(
    id: string,
    accion: string,
    actor: { id: string; rol?: RolUsuario },
  ) {
    const conflict = await this.prisma.syncConflict.findUnique({
      where: { id },
    });
    if (!conflict) throw new BadRequestException('Conflicto no encontrado');

    /*
     * Un RESOLVIENDO viejo es un intento que murio a mitad del replay: el
     * reclamo de abajo lo retoma pasado 1 minuto. Si aqui se rechazara todo
     * lo que no sea PENDIENTE, ese conflicto quedaria atascado para siempre
     * — «ya fue resuelto» sin haberse resuelto—. Por eso el chequeo temprano
     * deja pasar al RESOLVIENDO rancio y decide el updateMany.
     */
    const haceUnMinuto = new Date(Date.now() - 60_000);
    const esResolviendoRancio =
      conflict.estadoResolucion === 'RESOLVIENDO' &&
      conflict.actualizadoEn < haceUnMinuto;
    if (
      conflict.estadoResolucion !== 'PENDIENTE' &&
      !esResolviendoRancio
    ) {
      throw new BadRequestException('El conflicto ya fue resuelto');
    }

    await this.assertCoordinadorAlcanzaConflicto(conflict, actor);

    if (accion !== 'RESOLVER' && accion !== 'DESCARTAR') {
      throw new BadRequestException(
        `Acción de resolución inválida: "${String(accion)}". Use RESOLVER o DESCARTAR.`,
      );
    }

    // Reclamo atomico ANTES de reprocesar: el chequeo de arriba es solo la vía
    // rápida; dos resoluciones simultaneas del mismo PENDIENTE pasarían ambas
    // y el replay aplicaría la operación offline dos veces (pago duplicado).
    // RESOLVIENDO es un estado transitorio: si el proceso muere a mitad del
    // replay queda marcado, y pasado 1 minuto otro intento puede retomarlo.
    const reclamo = await this.prisma.syncConflict.updateMany({
      where: {
        id,
        OR: [
          { estadoResolucion: 'PENDIENTE' },
          {
            estadoResolucion: 'RESOLVIENDO',
            actualizadoEn: { lt: haceUnMinuto },
          },
        ],
      },
      data: { estadoResolucion: 'RESOLVIENDO' },
    });
    if (reclamo.count !== 1) {
      throw new BadRequestException('El conflicto ya fue resuelto');
    }

    let success = false;
    // Tipado a mano: `= null` solo lo infiere como `null`, y hasta ahora se le
    // asignaba el mensaje del error porque venia de un `any`. Solo se rellena
    // en el catch de mas abajo, y la unica salida anticipada antes de ese try
    // es un throw, asi que cuando `success` es falso esto ya es texto.
    let extraError: string | null = null;

    if (accion === 'RESOLVER') {
      try {
        const resultado = await this.reprocesarComoCreador(conflict);
        success = resultado.success;
        extraError = resultado.extraError;
      } catch (err) {
        // El replay ni siquiera arranco (p. ej. creador inactivo): se devuelve
        // el conflicto a PENDIENTE para que se pueda reintentar o descartar.
        await this.prisma.syncConflict.updateMany({
          where: { id, estadoResolucion: 'RESOLVIENDO' },
          data: { estadoResolucion: 'PENDIENTE' },
        });
        throw err;
      }
      if (!success) {
        await this.prisma.syncConflict.updateMany({
          where: { id, estadoResolucion: 'RESOLVIENDO' },
          data: { estadoResolucion: 'PENDIENTE' },
        });
        throw new BadRequestException(
          `No se pudo reprocesar automáticamente: ${extraError}`,
        );
      }
    }

    const resuelto = await this.prisma.syncConflict.update({
      where: { id },
      data: {
        estadoResolucion: accion === 'RESOLVER' ? 'RESUELTO' : 'DESCARTADO',
        resueltoPorId: actor.id,
      },
    });

    // Quien resuelve NO es quien origino la operacion offline: el replay corre
    // con la identidad del creador, asi que la auditoria distingue ambos.
    await this.auditService.create({
      usuarioId: actor.id,
      accion:
        accion === 'RESOLVER'
          ? 'SYNC_CONFLICT_RESUELTO'
          : 'SYNC_CONFLICT_DESCARTADO',
      entidad: 'SyncConflict',
      entidadId: id,
      datosAnteriores: {
        estadoResolucion: conflict.estadoResolucion,
        creadoPorId: conflict.creadoPorId,
      },
      datosNuevos: {
        conflictoId: id,
        estadoResolucion: resuelto.estadoResolucion,
        entidad: conflict.entidad,
        operacion: conflict.operacion,
        endpoint: conflict.endpoint,
        errorMotivo: conflict.errorMotivo,
        creadoPorId: conflict.creadoPorId,
        reprocesadoComoCreador: accion === 'RESOLVER',
      },
    });

    return resuelto;
  }

  // Intentar reprocesar CON LA IDENTIDAD DEL CREADOR del conflicto, no la
  // de quien resuelve. Antes se reenviaba con el token del que hacía clic:
  // un rol bajo podía guardar (report-failed) una operación privilegiada y,
  // al resolverla un admin, se ejecutaba con privilegios de admin (deputy
  // confundido / falsificación de petición almacenada). Al correr como el
  // creador, la operación queda limitada a lo que ese usuario podía hacer.
  private async reprocesarComoCreador(conflict: {
    creadoPorId: string | null;
    endpoint: string;
    operacion: string;
    datos: unknown;
  }): Promise<{ success: boolean; extraError: string | null }> {
    const creador = conflict.creadoPorId
      ? await this.prisma.usuario.findUnique({
          where: { id: conflict.creadoPorId },
          select: { id: true, nombres: true, rol: true, estado: true },
        })
      : null;

    if (!creador || creador.estado !== 'ACTIVO') {
      throw new BadRequestException(
        'No se puede reprocesar: el usuario que originó el conflicto no existe o está inactivo.',
      );
    }

    // Token efímero del creador. permisos vacío: los endpoints por rol
    // (@Roles) se cubren; si alguno exige un permiso fino, el replay se
    // deniega (a prueba de fallos), nunca se eleva.
    const tokenCreador =
      'Bearer ' +
      this.jwtService.sign({
        sub: creador.id,
        nombres: creador.nombres,
        rol: creador.rol,
        permisos: [],
      });

    try {
      await this.ejecutarReplay(conflict, tokenCreador);
      return { success: true, extraError: null };
    } catch (err) {
      return { success: false, extraError: mensajeDeError(err, 'Fallo automatizado') };
    }
  }

  private async ejecutarReplay(
    conflict: { endpoint: string; operacion: string; datos: unknown },
    tokenCreador: string,
  ): Promise<void> {
    let endpoint = conflict.endpoint;
    // Asegurar que empiece con barra
    if (!endpoint.startsWith('/')) endpoint = '/' + endpoint;

    // Se quita /api/v1 del endpoint si viene incluido y se arma una petición HTTP
    // contra el propio backend
    const baseUrl =
      this.configService.get<string>('API_URL') ||
      'http://localhost:3000/api/v1';

    const fullUrl = `${baseUrl}${endpoint.replace('/api/v1', '')}`;

    const res = await fetch(fullUrl, {
      method: conflict.operacion,
      headers: {
        'Content-Type': 'application/json',
        Authorization: tokenCreador, // Se reprocesa como el CREADOR del conflicto, no como quien resuelve.
      },
      body: JSON.stringify(conflict.datos),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Error ${res.status}: ${body}`);
    }
  }

  async remove(id: string, actor?: { id: string; rol?: RolUsuario }) {
    const conflicto = await this.prisma.syncConflict.findUnique({
      where: { id },
    });
    const eliminado = await this.prisma.syncConflict.delete({
      where: { id },
    });

    if (actor?.id) {
      await this.auditService.create({
        usuarioId: actor.id,
        accion: 'SYNC_CONFLICT_ELIMINADO',
        entidad: 'SyncConflict',
        entidadId: id,
        datosAnteriores: conflicto
          ? {
              estadoResolucion: conflicto.estadoResolucion,
              entidad: conflicto.entidad,
              operacion: conflicto.operacion,
              endpoint: conflicto.endpoint,
              creadoPorId: conflicto.creadoPorId,
              resueltoPorId: conflicto.resueltoPorId,
            }
          : undefined,
      });
    }

    return eliminado;
  }
}
