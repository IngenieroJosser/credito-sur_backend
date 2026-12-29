import {
  calcularHash,
  verificarHash,
  type OpcionesDeCupo,
} from '../auth/argon2-con-cupo';
import {
  Injectable,
  ConflictException,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { PrismaService, TransaccionPrisma } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { registrarPermisos, ActorPermisos } from '../audit/permisos';
import { randomBytes } from 'node:crypto';
import {
  EstadoAprobacion,
  EstadoUsuario,
  RolUsuario,
  Prisma,
} from '@prisma/client';
import { UnauthorizedException } from '@nestjs/common';
import { ChangePasswordDto } from './dto/change-password.dto';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { getBogotaStartEndOfDay } from '../utils/date-utils';
import { rangoFechaLibro } from '../accounting/fecha-contable';
import { textoRecortado } from '../common/texto.util';
import {
  frasePorAccion,
  normalizarEntidad,
  resolverNombres,
  tipoPorAccion,
  type ClienteDeConsulta,
} from './actividad-legible';
import {
  cifrasQueImportan,
  type ClienteDeConteo,
  loQueHizoLaPersona,
  loQueTieneACargo,
} from './lo-que-hizo-la-persona';

type UsuarioDetalleMetricas = {
  puntoVenta?: { creditosCreados: number; clientesCreados: number };
  dineroCaja: number;
  recaudoDia: number;
  metaDiaria: number;
  porcentajeMeta: number;
  rutaNombre: string;
  zona: string;
  progreso: number;
  enMora: number;
  gastosHoy: number;
  actividadReciente: Array<{
    pagoRegistradoId?: string;
    time: string;
    action: string;
    detail: string;
    amount?: string;
    type: 'in' | 'out' | 'neutral';
  }>;
  ingresosDia: number;
  egresosDia: number;
  balanceDia: number;
  gastosCategorias: Array<{ categoria: string; monto: number }>;
  rutasActivas: number;
  rutasTotal: number;
  rutasInactivas: number;
  usuariosActivos: number;
};

const USUARIO_PUBLIC_SELECT = {
  id: true,
  nombres: true,
  apellidos: true,
  correo: true,
  nombreUsuario: true,
  rol: true,
  esPrincipal: true,
  estado: true,
  telefono: true,
  creadoEn: true,
  ultimoIngreso: true,
  eliminadoEn: true,
} as const;

/**
 * Cuantos dias mira hacia atras la ficha de un usuario.
 *
 * Treinta: suficiente para ver el ritmo de alguien sin que un cobrador que
 * libro ayer aparezca como que no hace nada, y corto para que la cifra siga
 * siendo «lo que esta haciendo» y no «lo que hizo en su vida».
 */
const DIAS_DE_LA_VENTANA = 30;

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly notificacionesGateway: NotificacionesGateway,
  ) {}

  /**
   * Normaliza el nombre de usuario.
   *
   * Solo se aceptan cadenas y numeros. Antes era `String(valor ?? '')` sobre un
   * `unknown`: si llegaba un objeto en el cuerpo de la peticion se convertia en el
   * literal "[object Object]" y eso era lo que se guardaba o se buscaba. Mismo
   * arreglo que en `AuthService.normalizarIdentificadorLogin`.
   */
  private normalizarNombreUsuario(valor: unknown) {
    return textoRecortado(valor).toLowerCase();
  }

  private validarYNormalizarNombreUsuario(valor: unknown) {
    const nombreUsuario = this.normalizarNombreUsuario(valor);

    if (!nombreUsuario) {
      throw new BadRequestException('El nombre de usuario es obligatorio');
    }

    if (nombreUsuario.length < 3 || nombreUsuario.length > 50) {
      throw new BadRequestException(
        'El nombre de usuario debe tener entre 3 y 50 caracteres',
      );
    }

    if (!/^[a-zA-Z0-9._-]+$/.test(nombreUsuario)) {
      throw new BadRequestException(
        'El nombre de usuario solo puede contener letras, números, punto, guion y guion bajo.',
      );
    }

    return nombreUsuario;
  }

  async crear(usuarioDto: CreateUserDto, usuarioCreadorId?: string) {
    const correo = usuarioDto.correo.trim().toLowerCase();
    const nombreUsuario = this.validarYNormalizarNombreUsuario(
      usuarioDto.nombreUsuario,
    );

    const usuarioExistente = await this.prisma.usuario.findUnique({
      where: { correo },
    });

    if (usuarioExistente) {
      throw new ConflictException('El correo ya está registrado');
    }

    const usuarioConNombre = await this.prisma.usuario.findFirst({
      where: { nombreUsuario },
    });

    if (usuarioConNombre) {
      throw new ConflictException('El nombre de usuario ya está registrado');
    }

    // VALIDACIÓN: Solo SUPER_ADMINISTRADOR puede crear otro SUPER_ADMINISTRADOR
    // EXCEPCIÓN: Permitir crear el primer superadministrador desde endpoints públicos (Swagger) si no existe ninguno.
    if (usuarioDto.rol === RolUsuario.SUPER_ADMINISTRADOR) {
      const superadminsExistentes = await this.prisma.usuario.count({
        where: {
          rol: RolUsuario.SUPER_ADMINISTRADOR,
          estado: EstadoUsuario.ACTIVO,
        },
      });

      if (superadminsExistentes > 0) {
        if (!usuarioCreadorId) {
          throw new ForbiddenException(
            'Se requiere autenticación para crear un Superadministrador adicional. Usa el token de un Superadmin.',
          );
        }

        const usuarioCreador = await this.prisma.usuario.findUnique({
          where: { id: usuarioCreadorId },
        });

        if (
          !usuarioCreador ||
          usuarioCreador.rol !== RolUsuario.SUPER_ADMINISTRADOR
        ) {
          throw new ForbiddenException(
            'Solo un Superadministrador puede crear otro Superadministrador',
          );
        }
      }
    }

    const {
      password,
      correo: _correo,
      nombreUsuario: _nombreUsuario,
      ...datosUsuario
    } = usuarioDto;

    const hashContrasena = await calcularHash(password);

    // Buscar el rol dinámico correspondiente
    const rolDinamico = await this.prisma.rol.findUnique({
      where: { nombre: usuarioDto.rol },
    });

    const nuevoUsuario = await this.prisma.$transaction(async (tx) => {
      // Si es el primer usuario del sistema, marcarlo como principal
      const totalUsuarios = await tx.usuario.count();
      const esPrimerUsuario = totalUsuarios === 0;

      const nuevoUsuario = await tx.usuario.create({
        data: {
          nombres: datosUsuario.nombres,
          apellidos: datosUsuario.apellidos,
          correo,
          nombreUsuario,
          rol: datosUsuario.rol,
          telefono: datosUsuario.telefono,
          estado: datosUsuario.estado,
          hashContrasena,
          esPrincipal:
            esPrimerUsuario &&
            usuarioDto.rol === RolUsuario.SUPER_ADMINISTRADOR,
          ...(usuarioCreadorId
            ? { creadoPor: { connect: { id: usuarioCreadorId } } }
            : {}),
        },
        select: {
          id: true,
          nombres: true,
          apellidos: true,
          correo: true,
          nombreUsuario: true,
          rol: true,
          esPrincipal: true,
          estado: true,
          telefono: true,
          creadoEn: true,
        },
      });

      if (rolDinamico) {
        await tx.asignacionRolUsuario.create({
          data: {
            usuarioId: nuevoUsuario.id,
            rolId: rolDinamico.id,
          },
        });
      }

      // Registrar en auditoría
      if (usuarioCreadorId) {
        await this.auditService.create({
          usuarioId: usuarioCreadorId,
          accion: 'CREAR_USUARIO',
          entidad: 'Usuario',
          entidadId: nuevoUsuario.id,
          datosNuevos: {
            nombres: nuevoUsuario.nombres,
            apellidos: nuevoUsuario.apellidos,
            correo: nuevoUsuario.correo,
            nombreUsuario: nuevoUsuario.nombreUsuario,
            rol: nuevoUsuario.rol,
            estado: nuevoUsuario.estado,
          },
        });
      }

      return nuevoUsuario;
    });

    this.notificacionesGateway.broadcastUsuariosActualizados({
      accion: 'CREAR',
      usuarioId: nuevoUsuario.id,
    });

    return nuevoUsuario;
  }

  obtenerActividad() {
    return this.prisma.usuario.findMany({
      where: { eliminadoEn: null },
      select: { id: true, ultimaActividad: true },
    });
  }

  async obtenerTodos(
    includeArchived = false,
    actor?: { rol?: RolUsuario } | null,
  ) {
    // Roles que pueden ver el directorio completo (correo, telefono, ultimo
    // ingreso, permisos). El resto recibe solo lo minimo para mostrar nombres
    // en la app y en la sincronizacion offline: antes cualquier rol veia el
    // directorio entero, incluidos correos de superadmins.
    const rolActor = String(actor?.rol || '').toUpperCase();
    const puedeVerDirectorioCompleto = [
      'SUPER_ADMINISTRADOR',
      'ADMIN',
      'COORDINADOR',
      'SUPERVISOR',
    ].includes(rolActor);
    const usuarios = await this.prisma.usuario.findMany({
      where: {
        eliminadoEn: null,
        ...(includeArchived
          ? {}
          : { estado: { not: EstadoUsuario.ARCHIVADO } }),
      },
      select: {
        id: true,
        nombres: true,
        apellidos: true,
        correo: true,
        nombreUsuario: true,
        rol: true,
        esPrincipal: true,
        estado: true,
        telefono: true,
        creadoEn: true,
        ultimoIngreso: true,
        ultimaActividad: rolActor === 'SUPER_ADMINISTRADOR' || rolActor === 'ADMIN',
        asignacionesRoles: {
          where: { rol: { eliminadoEn: null } },
          include: {
            rol: {
              include: {
                permisos: {
                  include: {
                    permiso: true,
                  },
                },
              },
            },
          },
        },
        permisosPersonalizados: {
          include: {
            permiso: true,
          },
        },
      },
    });

    return usuarios.map((usuario) => {
      // 1. Permisos del Rol (default)
      const permisosRol = usuario.asignacionesRoles.flatMap(
        (asignacion: {
          rol: { permisos: { permiso: { accion: string } }[] };
        }) =>
          asignacion.rol.permisos.map(
            (rp: { permiso: { accion: string } }) => rp.permiso.accion,
          ),
      );

      // 2. Permisos Personalizados (overrides)
      const permisosCustom = usuario.permisosPersonalizados.map(
        (p: { permiso: { accion: string } }) => p.permiso.accion,
      );

      // Permisos efectivos = los del rol + los personalizados (FUSIÓN), igual
      // que en el login (auth.service). Antes se reemplazaban: si un usuario
      // tenía un solo permiso personalizado, "perdía" todos los de su rol en la
      // matriz, mostrando un estado inconsistente con lo que realmente puede
      // hacer. La matriz debe reflejar lo mismo que gobierna el acceso.
      const permisosFinales = [...permisosRol, ...permisosCustom];

      // Los dos nombres llevaban guion bajo (`_asignacionesRoles`,
      // `_permisosPersonalizados`) y asi NO coinciden con los campos del select: la
      // desestructuracion no quitaba nada y `userData` seguia llevandose las dos
      // relaciones completas de permisos, que se esparcen en la respuesta de abajo. O sea
      // que el directorio de usuarios devolvia, por cada usuario, todos los permisos de su
      // rol y todos sus personalizados como objetos. No es una fuga de credenciales (el
      // `select` no incluye `hashContrasena`), pero si un monton de datos que nadie pidio.
      //
      // Se renombran con `:` para que sigan marcados como no usados sin dejar de coincidir.
      const {
        asignacionesRoles: _asignacionesRoles,
        permisosPersonalizados: _permisosPersonalizados,
        ...userData
      } = usuario;

      if (!puedeVerDirectorioCompleto) {
        // Solo lo necesario para pintar nombres/estado.
        return {
          id: userData.id,
          nombres: userData.nombres,
          apellidos: userData.apellidos,
          rol: userData.rol,
          estado: userData.estado,
        };
      }

      if (rolActor !== 'SUPER_ADMINISTRADOR' && rolActor !== 'ADMIN') {
        const { ultimaActividad: _actividad, ...sinActividad } = userData;
        return { ...sinActividad, permisos: [...new Set(permisosFinales)] };
      }
      return {
        ...userData,
        permisos: [...new Set(permisosFinales)],
      };
    });
  }

  async asignarPermisos(usuarioId: string, permisos: string[], actor: ActorPermisos) {
    // Que falte la lista NO es lo mismo que mandarla vacía.
    //
    // Una lista vacía significa «quítale todos los permisos personalizados», y
    // es una orden legítima: abajo se borran y no se crea ninguno. Que el campo
    // no venga significa que no se sabe qué se quería, y eso no puede
    // interpretarse como la orden de borrarlos todos.
    //
    // Hacía falta decirlo porque el endpoint recibe `@Body('permisos')` sin
    // DTO, así que un cuerpo vacío llegaba como `undefined`: la consulta de
    // abajo se defendía con `(permisos || [])`, pero el registro del final
    // leía `permisos.length` a pelo y reventaba con `Cannot read properties of
    // undefined`. Salía como 500 «Ocurrió un error inesperado», DESPUÉS del
    // `deleteMany` —dentro de la transacción, así que se deshacía, pero el
    // mensaje no decía nada—. Medido llamando a las 218 rutas con los 7 roles.
    if (!Array.isArray(permisos)) {
      throw new BadRequestException(
        'Falta la lista de permisos. Para quitarle todos los permisos personalizados, envíe la lista vacía.',
      );
    }

    // 1. Validar usuario
    const usuario = await this.prisma.usuario.findUnique({
      where: { id: usuarioId },
    });
    if (!usuario) {
      throw new NotFoundException(`Usuario con ID ${usuarioId} no encontrado`);
    }

    // 2. Buscar permisos por 'accion' o por 'id'.
    // En instalaciones reales puede venir una mezcla, y si no se encuentran todos
    // no debemos "simular" éxito asignando 0.
    const requested = (permisos || [])
      .map((p) => String(p || '').trim())
      .filter(Boolean);
    const permisosDb = await this.prisma.permiso.findMany({
      where: {
        OR: [{ accion: { in: requested } }, { id: { in: requested } }],
      },
      select: { id: true, accion: true },
    });

    const encontrados = new Set<string>();
    permisosDb.forEach((p) => {
      encontrados.add(p.id);
      encontrados.add(p.accion);
    });
    const faltantes = requested.filter((p) => !encontrados.has(p));
    if (faltantes.length > 0) {
      throw new BadRequestException(
        `Uno o más permisos no existen en base de datos: ${faltantes.join(', ')}`,
      );
    }

    return this.prisma
      .$transaction(async (tx: TransaccionPrisma) => {
        // 3. Limpiar permisos personalizados existentes
        const anteriores = await tx.asignacionPermisoUsuario.findMany({
          where: { usuarioId }, select: { permiso: { select: { accion: true } } },
        });
        await tx.asignacionPermisoUsuario.deleteMany({
          where: { usuarioId },
        });

        // 4. Crear nuevas asignaciones
        if (permisosDb.length > 0) {
          await tx.asignacionPermisoUsuario.createMany({
            data: permisosDb.map((p) => ({
              usuarioId,
              permisoId: p.id,
            })),
          });
        }

        await registrarPermisos(tx, actor, 'Usuario', usuarioId,
          anteriores.map(a => a.permiso.accion), permisosDb.map(p => p.accion));
        this.logger.log(
          // `requested.length` y no `permisos.length`: es la cifra honesta
          // —lo pedido después de limpiar blancos— y además la que no revienta
          // si algún día vuelve a entrar algo que no sea una lista.
          `Permisos actualizados para usuario ${usuarioId}: ${permisosDb.length} asignados de ${requested.length} solicitados.`,
        );

        return {
          mensaje: 'Permisos actualizados correctamente',
          asignados: permisosDb.length,
        };
      })
      .then((result) => {
        // Notificar en tiempo real que el usuario fue actualizado (para refresh de sesión)
        this.notificacionesGateway.broadcastUsuariosActualizados({
          accion: 'PERMISOS_ACTUALIZADOS',
          usuarioId,
        });
        return result;
      });
  }

  async obtenerPorId(id: string) {
    const usuario = await this.prisma.usuario.findUnique({
      where: { id },
      select: {
        id: true,
        nombres: true,
        apellidos: true,
        correo: true,
        nombreUsuario: true,
        rol: true,
        esPrincipal: true,
        estado: true,
        telefono: true,
        creadoEn: true,
        ultimoIngreso: true,
      },
    });

    if (!usuario) {
      throw new NotFoundException(`Usuario con ID ${id} no encontrado`);
    }

    return usuario;
  }

  async obtenerPorNombres(nombres: string) {
    return this.prisma.usuario.findFirst({
      where: {
        nombres: {
          equals: nombres,
        },
        eliminadoEn: null,
      },
    });
  }

  async obtenerPorCorreo(correo: string) {
    return this.prisma.usuario.findFirst({
      where: {
        correo,
        eliminadoEn: null,
      },
    });
  }

  async actualizar(
    id: string,
    updateUserDto: UpdateUserDto,
    usuarioModificadorId?: string,
  ) {
    const usuario = await this.prisma.usuario.findUnique({
      where: { id },
    });

    if (!usuario) {
      throw new NotFoundException(`Usuario con ID ${id} no encontrado`);
    }

    // PROTECCIÓN: solo un SUPER_ADMINISTRADOR puede ELEVAR a alguien a
    // SUPER_ADMINISTRADOR. create() ya lo impedía, pero actualizar() no: un
    // ADMIN podía convertir a cualquier usuario en superadmin (escalada
    // vertical). Se comprueba el rol de quien hace el cambio.
    if (
      updateUserDto.rol === RolUsuario.SUPER_ADMINISTRADOR &&
      usuario.rol !== RolUsuario.SUPER_ADMINISTRADOR
    ) {
      const modificador = usuarioModificadorId
        ? await this.prisma.usuario.findUnique({
            where: { id: usuarioModificadorId },
            select: { rol: true },
          })
        : null;
      if (modificador?.rol !== RolUsuario.SUPER_ADMINISTRADOR) {
        throw new ForbiddenException(
          'Solo un Superadministrador puede asignar el rol de Superadministrador.',
        );
      }
    }

    // PROTECCIÓN: Un SUPER_ADMINISTRADOR solo puede ser modificado por:
    //   1. Sí mismo (auto-modificación)
    //   2. El SUPER_ADMINISTRADOR principal (tiene esPrincipal = true)
    if (usuario.rol === RolUsuario.SUPER_ADMINISTRADOR) {
      // Auto-modificación siempre permitida
      const esSelfEdit = usuarioModificadorId === id;

      // Verificar si el modificador es el superadmin principal
      let esPrincipalModificando = false;
      if (usuarioModificadorId && !esSelfEdit) {
        const modificador = await this.prisma.usuario.findUnique({
          where: { id: usuarioModificadorId },
          select: { rol: true, esPrincipal: true },
        });
        esPrincipalModificando =
          modificador?.rol === RolUsuario.SUPER_ADMINISTRADOR &&
          (modificador?.esPrincipal ?? false);
      }

      if (!esSelfEdit && !esPrincipalModificando) {
        throw new ForbiddenException(
          'Un Superadministrador solo puede ser modificado por sí mismo o por el Superadministrador principal',
        );
      }
    }

    // PROTECCIÓN: No se puede cambiar el rol del Superadmin principal
    if (
      usuario.esPrincipal &&
      updateUserDto.rol &&
      updateUserDto.rol !== RolUsuario.SUPER_ADMINISTRADOR
    ) {
      throw new ForbiddenException(
        'No se puede cambiar el rol del Superadministrador principal',
      );
    }

    // Dejar de ser superadministrador, o dejar de estar activo, también vacía
    // la silla. La autoedición está permitida siempre unas líneas más arriba,
    // así que sin esto el único superadministrador podía bajarse a cobrador o
    // desactivarse él mismo —`rol` y `estado` llegan los dos en este cuerpo,
    // porque `UpdateUserDto` extiende `PartialType(CreateUserDto)`— y quedarse
    // fuera igual que borrándose.
    const dejaDeSerSuper =
      usuario.rol === RolUsuario.SUPER_ADMINISTRADOR &&
      ((updateUserDto.rol &&
        updateUserDto.rol !== RolUsuario.SUPER_ADMINISTRADOR) ||
        (updateUserDto.estado &&
          updateUserDto.estado !== EstadoUsuario.ACTIVO));

    if (dejaDeSerSuper) {
      await this.asegurarQueQuedaUnSuperadministrador(usuario);
    }

    // Hashear contraseña si se proporciona
    let hashContrasena: string | undefined;
    if (updateUserDto.password) {
      hashContrasena = await calcularHash(updateUserDto.password);
    }

    // Si cambia el rol, actualizar también la tabla relacional.
    // La asignación vieja se borra SIEMPRE que el rol cambia: antes solo se
    // tocaba cuando existía un rol dinámico con el nombre del enum nuevo, así
    // que un rol sin equivalente dinámico (renombrado o eliminado) dejaba al
    // usuario con los permisos del rol anterior.
    if (updateUserDto.rol && updateUserDto.rol !== usuario.rol) {
      const nuevoRol = await this.prisma.rol.findUnique({
        where: { nombre: updateUserDto.rol },
      });

      await this.prisma.$transaction(async (tx: TransaccionPrisma) => {
        await tx.asignacionRolUsuario.deleteMany({
          where: { usuarioId: id },
        });
        if (nuevoRol) {
          await tx.asignacionRolUsuario.create({
            data: {
              usuarioId: id,
              rolId: nuevoRol.id,
            },
          });
        }
      });
    }

    let nombreUsuario: string | undefined;
    if (updateUserDto.nombreUsuario !== undefined) {
      nombreUsuario = this.validarYNormalizarNombreUsuario(
        updateUserDto.nombreUsuario,
      );
      const usuarioConNombre = await this.prisma.usuario.findFirst({
        where: {
          nombreUsuario,
          NOT: { id },
        },
      });

      if (usuarioConNombre) {
        throw new ConflictException('El nombre de usuario ya está registrado');
      }
    }

    const {
      password: _password,
      nombreUsuario: _nombreUsuario,
      correo: correoDto,
      ...datos
    } = updateUserDto;

    const usuarioActualizado = await this.prisma.usuario.update({
      where: { id },
      data: {
        ...datos,
        ...(correoDto !== undefined && {
          correo: correoDto.trim().toLowerCase(),
        }),
        ...(nombreUsuario !== undefined && { nombreUsuario }),
        ...(hashContrasena && { hashContrasena }),
      },
      select: {
        id: true,
        nombres: true,
        apellidos: true,
        correo: true,
        nombreUsuario: true,
        rol: true,
        esPrincipal: true,
        estado: true,
        telefono: true,
        creadoEn: true,
        ultimoIngreso: true,
      },
    });

    // Registrar en auditoría
    if (usuarioModificadorId) {
      await this.auditService.create({
        usuarioId: usuarioModificadorId,
        accion: 'ACTUALIZAR_USUARIO',
        entidad: 'Usuario',
        entidadId: id,
        datosAnteriores: {
          nombres: usuario.nombres,
          apellidos: usuario.apellidos,
          correo: usuario.correo,
          nombreUsuario: usuario.nombreUsuario,
          rol: usuario.rol,
          estado: usuario.estado,
          telefono: usuario.telefono,
        },
        datosNuevos: {
          nombres: usuarioActualizado.nombres,
          apellidos: usuarioActualizado.apellidos,
          correo: usuarioActualizado.correo,
          nombreUsuario: usuarioActualizado.nombreUsuario,
          rol: usuarioActualizado.rol,
          estado: usuarioActualizado.estado,
          telefono: usuarioActualizado.telefono,
        },
      });
    }

    this.notificacionesGateway.broadcastUsuariosActualizados({
      accion: 'ACTUALIZAR',
      usuarioId: usuarioActualizado.id,
    });

    return usuarioActualizado;
  }

  /**
   * Que el sistema no se quede sin ningún superadministrador con el que entrar.
   *
   * Esto no es una protección hipotética: pasó. Llamando a las rutas de
   * usuarios con la sesión del propio superadministrador, `DELETE
   * /usuarios/:id` sobre su propio id respondió 200, le puso
   * `estado = ARCHIVADO` y `eliminadoEn`, y a partir de ahí NADIE podía entrar
   * como superadministrador. La salida fue editar la base de datos a mano.
   *
   * Ya existían tres protecciones escritas para esto —en `eliminar`, en
   * `archivar` y en el cambio de rol de `actualizar`—, y las tres preguntan por
   * `usuario.esPrincipal`. El problema es que esa columna vale `false` por
   * defecto (schema.prisma:18) y NINGÚN sitio del código la pone en `true`: no
   * la semilla, no `auth/setup`, que crea el primer administrador, no el
   * endpoint de crear usuarios. Comprobado buscando toda escritura de ese campo
   * en `src/` y en `prisma/`: solo aparece dentro de `select`. Así que las tres
   * protecciones no se disparan nunca y el concepto de «principal» está
   * inerte.
   *
   * Esta guarda no pregunta por `esPrincipal`: cuenta. Mientras quede al menos
   * un superadministrador activo y sin archivar, la operación pasa; si sería el
   * último, se rechaza explicando qué hacer. Da igual quién la pida y da igual
   * si es sobre sí mismo o sobre otro, que es lo que la hace difícil de
   * esquivar sin darse cuenta.
   *
   * `elQueSeVa` es el usuario que dejaría de contar. Si no es un
   * superadministrador activo, la cuenta no cambia y no hay nada que impedir:
   * se sale sin consultar nada. Esa salida temprana no es un detalle de
   * eficiencia —sin ella, archivar a un cobrador cualquiera se rechazaba
   * cuando por lo que fuera no había superadministradores activos, que es una
   * situación que esta guarda no tiene por qué resolver—. Lo cazó la prueba
   * «no estorba a los demás roles».
   */
  private async asegurarQueQuedaUnSuperadministrador(elQueSeVa: {
    id: string;
    rol: RolUsuario;
    estado: EstadoUsuario;
    eliminadoEn: Date | null;
  }) {
    const cuentaHoy =
      elQueSeVa.rol === RolUsuario.SUPER_ADMINISTRADOR &&
      elQueSeVa.estado === EstadoUsuario.ACTIVO &&
      elQueSeVa.eliminadoEn === null;

    if (!cuentaHoy) return;

    const superadministradoresActivos = await this.prisma.usuario.count({
      where: {
        rol: RolUsuario.SUPER_ADMINISTRADOR,
        estado: EstadoUsuario.ACTIVO,
        eliminadoEn: null,
        // Todos MENOS el que se va: lo que se mide es lo que quedaría después.
        id: { not: elQueSeVa.id },
      },
    });

    if (superadministradoresActivos === 0) {
      throw new ForbiddenException(
        'Es el único Superadministrador activo que queda. Si se archiva, se elimina o se le cambia el rol, nadie podrá volver a entrar a administrar el sistema. Crea otro Superadministrador primero.',
      );
    }
  }

  async eliminar(id: string, usuarioEliminadorId?: string) {
    const usuario = await this.prisma.usuario.findUnique({
      where: { id },
    });

    if (!usuario) {
      throw new NotFoundException(`Usuario con ID ${id} no encontrado`);
    }

    // Eliminar aquí no borra físicamente: oculta el usuario archivado para conservar trazabilidad.
    if (usuario.esPrincipal) {
      throw new ForbiddenException(
        'El Superadministrador principal no puede eliminarse ni ocultarse',
      );
    }

    await this.asegurarQueQuedaUnSuperadministrador(usuario);

    const eliminado = await this.prisma.usuario.update({
      where: { id },
      data: {
        eliminadoEn: new Date(),
        estado: EstadoUsuario.ARCHIVADO,
      },
      select: USUARIO_PUBLIC_SELECT,
    });

    if (usuarioEliminadorId) {
      await this.auditService.create({
        usuarioId: usuarioEliminadorId,
        accion: 'OCULTAR_USUARIO_ARCHIVADO',
        entidad: 'Usuario',
        entidadId: id,
        datosAnteriores: {
          estado: usuario.estado,
          eliminadoEn: usuario.eliminadoEn,
        },
        datosNuevos: {
          estado: EstadoUsuario.ARCHIVADO,
          eliminadoEn: eliminado.eliminadoEn,
        },
      });
    }

    this.notificacionesGateway.broadcastUsuariosActualizados({
      accion: 'ELIMINAR',
      usuarioId: id,
    });

    return eliminado;
  }

  async archivar(id: string, usuarioArchivadorId?: string) {
    const usuario = await this.prisma.usuario.findUnique({
      where: { id },
    });

    if (!usuario || usuario.eliminadoEn) {
      throw new NotFoundException(`Usuario con ID ${id} no encontrado`);
    }

    if (usuario.esPrincipal) {
      throw new ForbiddenException(
        'El Superadministrador principal no puede ser archivado',
      );
    }

    await this.asegurarQueQuedaUnSuperadministrador(usuario);

    const archivado = await this.prisma.usuario.update({
      where: { id },
      data: {
        estado: EstadoUsuario.ARCHIVADO,
        eliminadoEn: null,
      },
      select: USUARIO_PUBLIC_SELECT,
    });

    if (usuarioArchivadorId) {
      await this.auditService.create({
        usuarioId: usuarioArchivadorId,
        accion: 'ARCHIVAR_USUARIO',
        entidad: 'Usuario',
        entidadId: id,
        datosAnteriores: {
          estado: usuario.estado,
          eliminadoEn: usuario.eliminadoEn,
        },
        datosNuevos: {
          estado: archivado.estado,
          eliminadoEn: archivado.eliminadoEn,
        },
      });
    }

    this.notificacionesGateway.broadcastUsuariosActualizados({
      accion: 'ARCHIVAR',
      usuarioId: id,
    });

    return archivado;
  }

  async restaurar(id: string, usuarioRestauradorId?: string) {
    const usuario = await this.prisma.usuario.findUnique({
      where: { id },
    });

    if (!usuario) {
      throw new NotFoundException(`Usuario con ID ${id} no encontrado`);
    }

    const restaurado = await this.prisma.usuario.update({
      where: { id },
      data: {
        eliminadoEn: null,
        estado: EstadoUsuario.ACTIVO,
      },
      select: USUARIO_PUBLIC_SELECT,
    });

    if (usuarioRestauradorId) {
      await this.auditService.create({
        usuarioId: usuarioRestauradorId,
        accion: 'RESTAURAR_USUARIO',
        entidad: 'Usuario',
        entidadId: id,
        datosAnteriores: {
          estado: usuario.estado,
          eliminadoEn: usuario.eliminadoEn,
        },
        datosNuevos: {
          estado: EstadoUsuario.ACTIVO,
          eliminadoEn: null,
        },
      });
    }

    this.notificacionesGateway.broadcastUsuariosActualizados({
      accion: 'RESTAURAR',
      usuarioId: id,
    });

    return restaurado;
  }

  async obtenerDetalleOperativo(id: string) {
    const usuario = await this.prisma.usuario.findUnique({
      where: { id },
      select: {
        id: true,
        nombres: true,
        apellidos: true,
        rol: true,
      },
    });

    if (!usuario) {
      throw new NotFoundException(`Usuario con ID ${id} no encontrado`);
    }

    /*
     * La ficha habla de ESTA persona, no del sistema.
     *
     * Aqui habia un reparto por rol en el que admin, superadmin y contador
     * acababan llamando a `buildMetricasContables()` y `buildMetricasRutas({})`
     * SIN filtro de usuario: el dinero en caja de toda la empresa, las rutas
     * activas del sistema y el balance del dia. La pantalla lo tapaba con un
     * letrero —«Cifras de todo el sistema, no de esta persona»—, que es
     * admitir que la ficha no servia para lo que se abre.
     *
     * Ahora se cuenta lo que esa persona hizo, usando los campos que el
     * esquema ya guarda para saber quien hizo cada cosa.
     */
    const desde = new Date(
      Date.now() - DIAS_DE_LA_VENTANA * 24 * 60 * 60 * 1000,
    );

    const [hizo, aCargo, actividadReciente] = await Promise.all([
      loQueHizoLaPersona(
        this.prisma as unknown as ClienteDeConteo,
        usuario.id,
        desde,
        DIAS_DE_LA_VENTANA,
      ),
      loQueTieneACargo(this.prisma as unknown as ClienteDeConteo, usuario.id),
      this.getActividadReciente(usuario.id),
    ]);

    return {
      usuarioId: usuario.id,
      rol: usuario.rol,
      hizo,
      aCargo,
      /** Cuales de esas cifras merecen salir, para no llenar la ficha de ceros. */
      cifras: cifrasQueImportan(hizo, usuario.rol),
      actividadReciente: actividadReciente.map(
        ({ pagoRegistradoId: _idInterno, ...actividad }) => actividad,
      ),
    };
  }

  private buildMetricasBase(): UsuarioDetalleMetricas {
    return {
      dineroCaja: 0,
      recaudoDia: 0,
      metaDiaria: 0,
      porcentajeMeta: 0,
      rutaNombre: '',
      zona: '',
      progreso: 0,
      enMora: 0,
      gastosHoy: 0,
      actividadReciente: [],
      ingresosDia: 0,
      egresosDia: 0,
      balanceDia: 0,
      gastosCategorias: [],
      rutasActivas: 0,
      rutasTotal: 0,
      rutasInactivas: 0,
      usuariosActivos: 0,
    };
  }

  private toNumber(value: unknown): number {
    const parsed = Number(value || 0);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private getPorcentaje(recaudo: number, meta: number) {
    return meta > 0 ? Math.round((recaudo / meta) * 100) : 0;
  }

  private getHoyRange() {
    return getBogotaStartEndOfDay(new Date());
  }

  private async buildMetricasCobrador(
    usuarioId: string,
  ): Promise<Partial<UsuarioDetalleMetricas>> {
    const { startDate, endDate } = this.getHoyRange();
    const rutas = await this.prisma.ruta.findMany({
      where: {
        cobradorId: usuarioId,
        activa: true,
        eliminadoEn: null,
      },
      select: { id: true, nombre: true, zona: true },
    });
    const rutaIds = rutas.map((ruta) => ruta.id);

    if (rutaIds.length === 0) {
      return this.buildMetricasBase();
    }

    const [recaudoAgg, metaAgg, gastosAgg, cajaAgg, enMora, pagosRecientes] =
      await Promise.all([
        this.prisma.pago.aggregate({
          where: {
            reversion: null,
            cobradorId: usuarioId,
            rutaId: { in: rutaIds },
            fechaPago: { gte: startDate, lte: endDate },
            OR: [
              { origenGestion: null },
              { origenGestion: { not: 'CIERRE_PENDIENTE' } },
            ],
          },
          _sum: { montoTotal: true },
        }),
        this.prisma.cuota.aggregate({
          where: this.buildCuotasRutaWhere(rutaIds, endDate),
          _sum: { monto: true, montoInteresMora: true },
        }),
        this.prisma.gasto.aggregate({
          where: {
            cobradorId: usuarioId,
            rutaId: { in: rutaIds },
            fechaGasto: { gte: startDate, lte: endDate },
            estadoAprobacion: EstadoAprobacion.APROBADO,
          },
          _sum: { monto: true },
        }),
        this.prisma.caja.aggregate({
          where: { responsableId: usuarioId, activa: true },
          _sum: { saldoActual: true },
        }),
        this.prisma.prestamo.count({
          where: {
            estado: 'EN_MORA',
            eliminadoEn: null,
            cliente: {
              asignacionesRuta: {
                some: { rutaId: { in: rutaIds }, activa: true },
              },
            },
          },
        }),
        this.prisma.pago.findMany({
          where: {
            reversion: null,
            cobradorId: usuarioId,
            rutaId: { in: rutaIds },
            fechaPago: { gte: startDate, lte: endDate },
          },
          take: 20,
          orderBy: [{ fechaPago: 'desc' }, { id: 'desc' }],
          select: {
            id: true,
            fechaPago: true,
            montoTotal: true,
            cliente: { select: { nombres: true, apellidos: true } },
          },
        }),
      ]);

    const recaudoDia = this.toNumber(recaudoAgg._sum.montoTotal);
    const metaDiaria =
      this.toNumber(metaAgg._sum.monto) +
      this.toNumber(metaAgg._sum.montoInteresMora);
    const porcentajeMeta = this.getPorcentaje(recaudoDia, metaDiaria);
    const primeraRuta = rutas[0];

    return {
      dineroCaja: this.toNumber(cajaAgg._sum.saldoActual),
      recaudoDia,
      metaDiaria,
      porcentajeMeta,
      rutaNombre:
        rutas.length === 1
          ? primeraRuta.nombre
          : `${rutas.length} rutas asignadas`,
      zona: rutas.length === 1 ? primeraRuta.zona : '',
      progreso: porcentajeMeta,
      enMora,
      gastosHoy: this.toNumber(gastosAgg._sum.monto),
      rutasActivas: rutas.length,
      rutasTotal: rutas.length,
      rutasInactivas: 0,
      actividadReciente: pagosRecientes.map((p) => ({
        pagoRegistradoId: p.id,
        time: p.fechaPago.toISOString(),
        action: 'Pago registrado',
        detail: `Cliente: ${`${p.cliente.nombres} ${p.cliente.apellidos}`.trim()}`,
        amount: `+$${this.toNumber(p.montoTotal).toLocaleString('es-CO')}`,
        type: 'in' as const,
      })),
    };
  }

  private async buildMetricasRutas(filters: {
    supervisorId?: string;
    coordinadorId?: string;
  }): Promise<Partial<UsuarioDetalleMetricas>> {
    const { startDate, endDate } = this.getHoyRange();
    const routeWhere: Prisma.RutaWhereInput = {
      eliminadoEn: null,
      ...filters,
    };
    const [rutas, rutasActivas, rutasInactivas] = await Promise.all([
      this.prisma.ruta.findMany({
        where: routeWhere,
        select: { id: true, nombre: true, zona: true, activa: true },
      }),
      this.prisma.ruta.count({ where: { ...routeWhere, activa: true } }),
      this.prisma.ruta.count({ where: { ...routeWhere, activa: false } }),
    ]);
    const rutaIds = rutas.map((ruta) => ruta.id);

    if (rutaIds.length === 0) {
      return {
        rutasActivas: 0,
        rutasTotal: 0,
        rutasInactivas: 0,
      };
    }

    const [recaudoAgg, metaAgg, gastosAgg, enMora] = await Promise.all([
      this.prisma.pago.aggregate({
        where: {
          reversion: null,
          rutaId: { in: rutaIds },
          fechaPago: { gte: startDate, lte: endDate },
          OR: [
            { origenGestion: null },
            { origenGestion: { not: 'CIERRE_PENDIENTE' } },
          ],
        },
        _sum: { montoTotal: true },
      }),
      this.prisma.cuota.aggregate({
        where: this.buildCuotasRutaWhere(rutaIds, endDate),
        _sum: { monto: true, montoInteresMora: true },
      }),
      this.prisma.gasto.aggregate({
        where: {
          rutaId: { in: rutaIds },
          fechaGasto: { gte: startDate, lte: endDate },
          estadoAprobacion: EstadoAprobacion.APROBADO,
        },
        _sum: { monto: true },
      }),
      this.prisma.prestamo.count({
        where: {
          estado: 'EN_MORA',
          eliminadoEn: null,
          cliente: {
            asignacionesRuta: {
              some: { rutaId: { in: rutaIds }, activa: true },
            },
          },
        },
      }),
    ]);

    const recaudoDia = this.toNumber(recaudoAgg._sum.montoTotal);
    const metaDiaria =
      this.toNumber(metaAgg._sum.monto) +
      this.toNumber(metaAgg._sum.montoInteresMora);
    const porcentajeMeta = this.getPorcentaje(recaudoDia, metaDiaria);

    return {
      recaudoDia,
      metaDiaria,
      porcentajeMeta,
      rutaNombre:
        rutas.length === 1 ? rutas[0].nombre : `${rutas.length} rutas`,
      zona: rutas.length === 1 ? rutas[0].zona : '',
      progreso: porcentajeMeta,
      enMora,
      gastosHoy: this.toNumber(gastosAgg._sum.monto),
      rutasActivas,
      rutasTotal: rutas.length,
      rutasInactivas,
    };
  }

  private buildCuotasRutaWhere(
    rutaIds: string[],
    endDate: Date,
  ): Prisma.CuotaWhereInput {
    return {
      estado: { in: ['PENDIENTE', 'PARCIAL', 'VENCIDA'] },
      fechaVencimiento: { lte: endDate },
      prestamo: {
        estado: { in: ['ACTIVO', 'EN_MORA'] },
        eliminadoEn: null,
        cliente: {
          asignacionesRuta: {
            some: { rutaId: { in: rutaIds }, activa: true },
          },
        },
      },
    };
  }

  private async buildMetricasContables(): Promise<
    Partial<UsuarioDetalleMetricas>
  > {
    const { startDate, endDate } = this.getHoyRange();
    const [ingresosAgg, egresosAgg, cajaAgg, gastosCategorias] =
      await Promise.all([
        this.prisma.journalLine.aggregate({
          where: {
            accountCode: { startsWith: '3.' },
            NOT: { accountCode: { startsWith: '3.4' } },
            // Fecha contable efectiva (fechaContable ?? createdAt), igual que
            // el libro y el dashboard; antes solo miraba createdAt y un pago
            // con fecha efectiva distinta caia en el dia equivocado.
            journalEntry: {
              is: { OR: rangoFechaLibro(startDate, endDate) },
            },
          },
          _sum: { creditAmount: true, debitAmount: true },
        }),
        this.prisma.journalLine.aggregate({
          where: {
            accountCode: { startsWith: '4.' },
            journalEntry: {
              is: { OR: rangoFechaLibro(startDate, endDate) },
            },
          },
          _sum: { debitAmount: true, creditAmount: true },
        }),
        this.prisma.caja.aggregate({
          where: { activa: true },
          _sum: { saldoActual: true },
        }),
        this.prisma.gasto.groupBy({
          by: ['tipoGasto'],
          where: {
            fechaGasto: { gte: startDate, lte: endDate },
            estadoAprobacion: EstadoAprobacion.APROBADO,
          },
          _sum: { monto: true },
        }),
      ]);

    const ingresosDia =
      this.toNumber(ingresosAgg._sum.creditAmount) -
      this.toNumber(ingresosAgg._sum.debitAmount);
    const egresosDia =
      this.toNumber(egresosAgg._sum.debitAmount) -
      this.toNumber(egresosAgg._sum.creditAmount);

    return {
      dineroCaja: this.toNumber(cajaAgg._sum.saldoActual),
      ingresosDia,
      egresosDia,
      balanceDia: ingresosDia - egresosDia,
      gastosHoy: egresosDia,
      gastosCategorias: gastosCategorias
        .map((g) => ({
          categoria: String(g.tipoGasto || 'OTRO'),
          monto: this.toNumber(g._sum.monto),
        }))
        .sort((a, b) => b.monto - a.monto)
        .slice(0, 5),
    };
  }

  private async buildMetricasPuntoVenta(
    usuarioId: string,
  ): Promise<Partial<UsuarioDetalleMetricas>> {
    const { startDate, endDate } = this.getHoyRange();
    const [creditosAgg, clientesCreados] = await Promise.all([
      this.prisma.prestamo.aggregate({
        where: {
          creadoPorId: usuarioId,
          creadoEn: { gte: startDate, lte: endDate },
          eliminadoEn: null,
          OR: [{ productoId: { not: null } }, { tipoPrestamo: 'ARTICULO' }],
        },
        _count: { id: true },
        _sum: { monto: true, cuotaInicial: true },
      }),
      this.prisma.cliente.count({
        where: {
          creadoPorId: usuarioId,
          creadoEn: { gte: startDate, lte: endDate },
        },
      }),
    ]);

    const ingresosDia = this.toNumber(creditosAgg._sum.monto);

    return {
      ingresosDia,
      puntoVenta: { creditosCreados: creditosAgg._count.id, clientesCreados },
      recaudoDia: this.toNumber(creditosAgg._sum.cuotaInicial),
      metaDiaria: ingresosDia,
      porcentajeMeta: ingresosDia > 0 ? 100 : 0,
      progreso: ingresosDia > 0 ? 100 : 0,
      rutasActivas: this.toNumber(creditosAgg._count.id),
      rutasTotal: clientesCreados,
      rutaNombre: 'Punto de venta',
    };
  }

  private async getActividadReciente(
    usuarioId: string,
  ): Promise<UsuarioDetalleMetricas['actividadReciente']> {
    const audit = await this.prisma.registroAuditoria.findMany({
      where: { usuarioId },
      take: 20,
      orderBy: [{ creadoEn: 'desc' }, { id: 'desc' }],
      select: {
        creadoEn: true,
        accion: true,
        entidad: true,
        entidadId: true,
      },
    });

    /*
     * Los identificadores se resuelven a nombres ANTES de devolver nada.
     *
     * Lo que salia en pantalla era esto, tal cual esta en la tabla:
     *
     *     ACTUALIZAR_USUARIO   Usuario fe3e3d3f-00ff-44f9-9f68-fdc40305cffc
     *     CREAR_PRESTAMO       Prestamo b86ee359-c87c-4b7f-8c50-44c620bb5e2e
     *
     * El nombre del enum en mayusculas y un UUID: ni que paso, ni sobre quien.
     * Ahora la accion se traduce a una frase y el id al nombre de lo que sea
     * -el numero del credito y su cliente, el del pago y su importe-. Lo que
     * no se puede resolver se queda SIN detalle: un UUID no es informacion.
     *
     * La resolucion va en bloque, una consulta por tipo de entidad y no una
     * por fila.
     */
    const nombres = await resolverNombres(
      this.prisma as unknown as ClienteDeConsulta,
      audit,
    );

    return audit.map((item) => {
      const entidad = normalizarEntidad(item.entidad);
      const resuelto = item.entidadId
        ? nombres.get(`${entidad}:${item.entidadId}`)
        : undefined;
      return {
        pagoRegistradoId:
          entidad === 'PAGO' && ['PAGO', 'REGISTRAR_PAGO'].includes(item.accion)
            ? (item.entidadId ?? undefined)
            : undefined,
        time: item.creadoEn.toISOString(),
        action: frasePorAccion(item.accion),
        detail: resuelto?.texto ?? '',
        amount: resuelto?.importe,
        type: tipoPorAccion(item.accion),
      };
    });
  }

  async toggleEstado(
    id: string,
    nuevoEstado: EstadoUsuario,
    usuarioModificadorId?: string,
  ) {
    const usuario = await this.prisma.usuario.findUnique({
      where: { id },
    });

    if (!usuario) {
      throw new NotFoundException(`Usuario con ID ${id} no encontrado`);
    }

    if (nuevoEstado === EstadoUsuario.ARCHIVADO) {
      throw new BadRequestException(
        'Use el flujo de archivar usuario para cambiar a estado ARCHIVADO',
      );
    }

    // PROTECCIÓN: El Superadmin principal no puede ser desactivado por otros
    if (usuario.esPrincipal && nuevoEstado !== EstadoUsuario.ACTIVO) {
      if (!usuarioModificadorId || usuarioModificadorId !== id) {
        throw new ForbiddenException(
          'El Superadministrador principal no puede ser desactivado por otros usuarios',
        );
      }
    }

    const usuarioActualizado = await this.prisma.usuario.update({
      where: { id },
      data: {
        estado: nuevoEstado,
      },
      select: {
        id: true,
        nombres: true,
        estado: true,
      },
    });

    this.notificacionesGateway.broadcastUsuariosActualizados({
      accion: 'TOGGLE_ESTADO',
      usuarioId: usuarioActualizado.id,
    });

    return usuarioActualizado;
  }

  /**
   * Resetea la contrasena de un usuario y devuelve una temporal.
   *
   * ESTE METODO NO EXISTIA. El controlador ya exponia
   * `POST /usuarios/:id/reset-password` y llamaba a `(this.usersService).resetearContrasena(...)`
   * con un cast; sin el cast tsc lo habria dicho. El frontend tiene el boton y espera
   * `{ contrasenaTemporal }` (`usuarios-service.ts:261`), asi que ese boton lanzaba un
   * TypeError en el servidor.
   *
   * LA POLITICA, confirmada: este es el camino de TODOS los usuarios menos el superadmin.
   * La recuperacion por uno mismo (`/auth/forgot-password`) esta reservada al superadmin;
   * el resto se la pide a un superadmin o a un administrador, y ese la resetea aqui.
   *
   * Las guardas son las mismas que ya usa el resto del servicio:
   *
   *  - 404 si el usuario no existe o esta borrado.
   *  - Solo un SUPER_ADMINISTRADOR puede resetearle la contrasena a otro
   *    SUPER_ADMINISTRADOR o al usuario principal. Sin esto un ADMIN podria resetear la
   *    clave del superadmin y entrar con ella: la misma escalada vertical que
   *    `actualizar()` ya bloquea para el cambio de rol.
   *
   * La temporal se devuelve UNA vez, en la respuesta, y no se guarda en claro. Queda
   * `debeCambiarContrasena: true`, que es la columna que ya existe para obligar el cambio
   * en el siguiente ingreso.
   */
  async resetearContrasena(
    id: string,
    rolActor?: RolUsuario,
    idActor?: string,
    opciones?: OpcionesDeCupo,
  ) {
    const usuario = await this.prisma.usuario.findFirst({
      where: { id, eliminadoEn: null },
      select: {
        id: true,
        rol: true,
        nombres: true,
        apellidos: true,
        nombreUsuario: true,
        esPrincipal: true,
      },
    });

    if (!usuario) {
      throw new NotFoundException(`Usuario con ID ${id} no encontrado`);
    }

    const esObjetivoProtegido =
      usuario.rol === RolUsuario.SUPER_ADMINISTRADOR || usuario.esPrincipal;
    if (esObjetivoProtegido && rolActor !== RolUsuario.SUPER_ADMINISTRADOR) {
      throw new ForbiddenException(
        'Solo un Superadministrador puede resetear la contrasena de un Superadministrador o del usuario principal.',
      );
    }

    // Legible al dictarla y suficientemente larga. Sin caracteres que se confunden
    // (0/O, 1/l/I), porque esto se le lee al usuario por telefono.
    const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const contrasenaTemporal = Array.from(
      randomBytes(12),
      (byte) => ALFABETO[byte % ALFABETO.length],
    ).join('');

    // El hash va ANTES de la escritura, no dentro de su argumento: asi la
    // espera del cupo de argon2 no coincide con una conexion de PostgreSQL
    // abierta. Lo vigila `argon2-no-retiene-conexiones.spec.ts`.
    const hashTemporal = await calcularHash(contrasenaTemporal, opciones);

    await this.prisma.usuario.update({
      where: { id },
      data: {
        hashContrasena: hashTemporal,
        debeCambiarContrasena: true,
      },
    });

    // Envuelto en el `if` como los demas registros de este servicio: el DTO de
    // auditoria pide el id de quien hizo la accion.
    if (idActor) {
      await this.auditService.create({
        usuarioId: idActor,
        accion: 'RESETEAR_CONTRASENA',
        entidad: 'Usuario',
        entidadId: usuario.id,
        // La contrasena NO va en la auditoria.
        datosNuevos: {
          nombreUsuario: usuario.nombreUsuario,
          debeCambiarContrasena: true,
        },
      });
    }

    return { contrasenaTemporal };
  }

  async changePassword(
    id: string,
    changePasswordDto: ChangePasswordDto,
    /*
     * Lleva la señal que se aborta cuando el cliente deja de esperar. Importa
     * aquí más que en el login: el cliente por omisión se rinde a los 30 s y
     * el tope de espera del cupo es de 45 s, así que sin la señal el hash
     * corría para una respuesta que nadie iba a leer.
     */
    opciones?: OpcionesDeCupo,
    actor?: { id?: string; rol?: RolUsuario } | null,
  ) {
    // Validar que se tenga la nueva contraseña
    if (
      !changePasswordDto.contrasenaNueva ||
      changePasswordDto.contrasenaNueva.trim().length < 6
    ) {
      throw new BadRequestException(
        'La nueva contraseña debe tener al menos 6 caracteres',
      );
    }

    const usuario = await this.prisma.usuario.findUnique({
      where: { id },
    });

    if (!usuario) {
      throw new NotFoundException('Usuario no encontrado');
    }

    /*
     * La misma guarda que `resetearContrasena`: sin ella un ADMIN podia fijar
     * la clave de un SUPER_ADMINISTRADOR (o del usuario principal) sin conocer
     * la anterior — `contrasenaActual` es opcional— y quedarse con la cuenta.
     * La recuperacion de contraseña de un superadmin es exclusiva de otro
     * superadmin.
     */
    const esObjetivoProtegido =
      usuario.rol === RolUsuario.SUPER_ADMINISTRADOR || usuario.esPrincipal;
    if (esObjetivoProtegido && actor?.rol !== RolUsuario.SUPER_ADMINISTRADOR) {
      throw new ForbiddenException(
        'Solo un Superadministrador puede cambiar la contraseña de un Superadministrador o del usuario principal.',
      );
    }

    // Si se proporciona contraseña actual, validarla
    if (
      changePasswordDto.contrasenaActual &&
      changePasswordDto.contrasenaActual.trim() !== ''
    ) {
      try {
        const passwordValid = await verificarHash(
          usuario.hashContrasena,
          changePasswordDto.contrasenaActual,
          opciones,
        );

        if (!passwordValid) {
          throw new UnauthorizedException('La contraseña actual es incorrecta');
        }
      } catch (error) {
        if (error instanceof UnauthorizedException) throw error;
        this.logger.error(
          `Error al verificar contraseña actual para usuario ${id}`,
          error instanceof Error ? error.stack : error,
        );
        throw new BadRequestException('Error al validar la contraseña actual');
      }
    } else {
      this.logger.log(`Cambio de contraseña administrativo para usuario ${id}`);
    }

    try {
      const hashContrasena = await calcularHash(
        changePasswordDto.contrasenaNueva,
        opciones,
      );

      await this.prisma.usuario.update({
        where: { id },
        data: { hashContrasena },
      });

      /*
       * Un admin fijando la clave de otro usuario es un cambio de seguridad:
       * queda auditado con el actor y el usuario afectado. La contraseña —
       * ni la actual ni la nueva— NUNCA va en la auditoría.
       */
      if (actor?.id) {
        await this.auditService.create({
          usuarioId: actor.id,
          rolUsuario: actor.rol ?? null,
          accion: 'CAMBIAR_CONTRASENA',
          entidad: 'Usuario',
          entidadId: usuario.id,
          datosNuevos: { nombreUsuario: usuario.nombreUsuario },
        });
      }

      this.logger.log(`Contraseña actualizada para usuario ${id}`);
      return { message: 'Contraseña actualizada correctamente' };
    } catch (error) {
      this.logger.error(
        `Error al actualizar contraseña para usuario ${id}`,
        error instanceof Error ? error.stack : error,
      );
      throw new BadRequestException('Error al actualizar la contraseña');
    }
  }
}
