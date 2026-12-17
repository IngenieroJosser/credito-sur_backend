import {
  calcularHash,
  esPeticionAbandonada,
  verificarHash,
  type OpcionesDeCupo,
} from './argon2-con-cupo';
import {
  accionesDePermisos,
  permisosEfectivosDeUsuario,
} from './permisos-efectivos';
import {
  InternalServerErrorException,
  ServiceUnavailableException,
  Injectable,
  UnauthorizedException,
  BadRequestException,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { RolUsuario } from '@prisma/client';
import { UsersService } from '../users/users.service';
import { JwtService } from '@nestjs/jwt';
import { randomInt } from 'node:crypto';
import { LoginAuthDto } from './dto/login-auth.dto';
import { CreateAuthDto } from './dto/create-auth.dto';
import { PrismaService } from '../prisma/prisma.service';
import * as nodemailer from 'nodemailer';
import {
  ForgotPasswordDto,
  VerifyResetCodeDto,
} from './dto/forgot-password.dto';
import * as fs from 'fs';
import * as path from 'path';
import { textoRecortado } from '../common/texto.util';
import { AuditService } from '../audit/audit.service';

@Injectable()
export class AuthService {
  // Hash argon2 fijo para verificar contra el en logins de usuarios que no
  // existen, y que el coste sea igual exista o no la cuenta (anti-enumeracion
  // por tiempo). No corresponde a ninguna contrasena real.
  private static readonly HASH_SENUELO =
    '$argon2id$v=19$m=65536,t=3,p=4$4/faloz0q2/ifMTAdbiqSg$60z5homPUjlkhfirjsIZQ9y4OGqSEj/8TYvRSwM2BiQ';

  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  private normalizarTextoLogin(valor: string) {
    return valor
      .trim()
      .replace(/\s+/g, ' ')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  }

  /**
   * Normaliza el identificador con el que alguien intenta entrar.
   *
   * Solo se aceptan cadenas y numeros. Antes era `String(valor ?? '')` sobre un
   * `unknown`: si llegaba un objeto en el cuerpo de la peticion —el DTO tipa
   * `string`, pero el cuerpo lo manda el cliente— se convertia en el literal
   * "[object Object]" y eso era lo que se buscaba en la base. No abria ninguna
   * puerta (nunca coincide con un identificador real), pero tampoco es lo que el
   * codigo dice que hace: lo correcto es tratarlo como identificador vacio, que ya
   * corta el login en la linea siguiente.
   */
  private normalizarIdentificadorLogin(valor: unknown) {
    return textoRecortado(valor).toLowerCase();
  }

  private nombreCompletoCoincide(
    usuario: { nombres: string; apellidos?: string | null },
    nombreNormalizado: string,
  ) {
    const nombres = this.normalizarTextoLogin(usuario.nombres);
    const nombreCompleto = this.normalizarTextoLogin(
      `${usuario.nombres} ${usuario.apellidos ?? ''}`,
    );

    return (
      nombres === nombreNormalizado || nombreCompleto === nombreNormalizado
    );
  }

  private async buildSessionForUser(usuario: {
    id: string;
    nombres: string;
    apellidos?: string | null;
    correo?: string | null;
    nombreUsuario?: string | null;
    rol: RolUsuario;
  }) {
    /*
     * Los permisos salen de `permisosEfectivosDeUsuario`, el mismo sitio del
     * que los lee `PermisosGuard`.
     *
     * El cálculo estaba escrito aquí y el guardia autorizaba con lo que este
     * token llevara dentro. Teniéndolo en un solo sitio, lo que se firma y lo
     * que se comprueba no pueden divergir.
     */
    const [permisosEfectivos, asignaciones] = await Promise.all([
      permisosEfectivosDeUsuario(this.prisma, usuario.id),
      this.prisma.asignacionRolUsuario.findMany({
        where: { usuarioId: usuario.id, rol: { eliminadoEn: null } },
        include: { rol: true },
      }),
    ]);

    const rolDinamico = asignaciones[0]?.rol;
    const rutaDefault = rolDinamico?.rutaDefault || '/admin';

    // Aplanar permisos (solo acciones para JWT)
    const uniquePermisos = accionesDePermisos(permisosEfectivos);

    // Construir sidebar agrupado por módulo
    const permisosUnicos = permisosEfectivos.filter(
      (p, i, arr) => arr.findIndex((x) => x.id === p.id) === i,
    );

    // El tipo de los permisos se DERIVA del arreglo que los llena, con
    // `(typeof permisosUnicos)[number]`, en vez de `any[]`: el `sidebar` de mas abajo lee
    // `esNavegable`, `modulo` y `orden` de estos objetos.
    const modulosMap = new Map<
      string,
      { nombre: string; permisos: (typeof permisosUnicos)[number][] }
    >();
    for (const p of permisosUnicos) {
      if (!p.esNavegable) continue;
      const grupo = modulosMap.get(p.modulo) || {
        nombre: p.modulo,
        permisos: [],
      };
      grupo.permisos.push(p);
      modulosMap.set(p.modulo, grupo);
    }

    const sidebar = Array.from(modulosMap.entries()).map(([modulo, grupo]) => ({
      modulo,
      items: grupo.permisos
        .sort((a, b) => a.orden - b.orden)
        .map((p) => ({
          id: p.accion,
          nombre: p.nombre,
          icono: p.icono,
          ruta: p.ruta,
          orden: p.orden,
        })),
    }));

    const payload = {
      sub: usuario.id,
      nombres: usuario.nombres,
      rol: usuario.rol,
      permisos: uniquePermisos,
    };

    return {
      access_token: this.jwtService.sign(payload),
      usuario: {
        id: usuario.id,
        nombres: usuario.nombres,
        apellidos: usuario.apellidos ?? undefined,
        correo: usuario.correo ?? undefined,
        nombreUsuario: usuario.nombreUsuario ?? undefined,
        rol: usuario.rol,
        permisos: uniquePermisos,
        rutaDefault,
        sidebar,
      },
    };
  }

  async validarUsuario(
    identificadorEntrada: string,
    contrasena: string,
    /*
     * Se pasa tal cual al cupo de argon2. Lleva la señal que se aborta cuando
     * el cliente deja de esperar la respuesta, para que su turno salga de la
     * fila en vez de ocuparle el sitio a alguien que sí espera.
     */
    opciones?: OpcionesDeCupo,
  ) {
    const identificador =
      this.normalizarIdentificadorLogin(identificadorEntrada);

    if (!identificador) return null;

    const usuarioPorIdentificador = await this.prisma.usuario.findFirst({
      where: {
        OR: [
          { correo: { equals: identificador, mode: 'insensitive' } },
          { nombreUsuario: identificador },
        ],
      },
    });

    const candidatos = usuarioPorIdentificador ? [usuarioPorIdentificador] : [];

    // Enumeracion por tiempo: si no se encontro el usuario y se devuelve al
    // instante, la respuesta tarda ~0,3 s; con usuario, argon2.verify la lleva
    // a ~1,7 s. Esa diferencia delata que cuentas existen aunque el mensaje de
    // error sea el mismo. Se verifica siempre contra un hash señuelo para que
    // el coste de argon2 sea igual exista o no la cuenta.
    if (!candidatos.length) {
      await verificarHash(AuthService.HASH_SENUELO, contrasena, opciones).catch(
        AuthService.salvoSiNoSePudoProcesar,
      );
      return null;
    }

    for (const usuario of candidatos) {
      let matches: boolean;
      try {
        matches = await verificarHash(
          usuario.hashContrasena,
          contrasena,
          opciones,
        );
      } catch (error) {
        /*
         * Lo que no se pudo procesar NO se contesta como contraseña mala.
         * `salvoSiNoSePudoProcesar` sube el 503 de saturación, el aborto del
         * cliente y cualquier otro fallo del hash.
         */
        AuthService.salvoSiNoSePudoProcesar(error);
        return null;
      }

      if (matches) {
        const { hashContrasena: _hashContrasena, ...resultado } = usuario;
        return resultado;
      }
    }

    return null;
  }

  /**
   * Nunca decir «contraseña incorrecta» cuando no se pudo comprobar.
   *
   * ── Lo que pasaba, medido ─────────────────────────────────────────────
   *
   * El cupo de argon2 responde 503 cuando la fila está llena o se agota la
   * espera. Pero aquí había un `.catch(() => false)` y un `catch {}` vacíos,
   * así que ese 503 se convertía en `null` y el login contestaba 401
   * «Credenciales invalidas».
   *
   * Medido en el contenedor de 0,1 vCPU con 16 inicios de sesión a la vez:
   * siete fueron rechazados por saturación y los dieciséis respondieron 401.
   * O sea que a siete personas con la contraseña correcta se les decía que la
   * tenían mal.
   *
   * Y hacía daño doble: el guardia de `rate-limit` devuelve el cupo cuando la
   * respuesta sale bien, pero un 401 cuenta como intento fallido. Así que la
   * saturación del servidor gastaba el cupo de autenticación de la oficina
   * —diez por minuto y por IP— y podía dejarla bloqueada de verdad.
   *
   * ── Que esto no delata cuentas ────────────────────────────────────────
   *
   * El cupo rechaza antes de mirar si el usuario existe, y el señuelo pasa
   * por el mismo cupo que el hash real. Así que el 503 sale igual exista o no
   * la cuenta: no se filtra nada que el 401 no filtrara ya.
   */
  private static salvoSiNoSePudoProcesar(error: unknown): false {
    // El servidor está saturado: 503, no 401.
    if (error instanceof ServiceUnavailableException) throw error;

    // El cliente ya se fue: no hay nada que contestar y no es culpa de nadie.
    if (esPeticionAbandonada(error)) throw error;

    /*
     * Cualquier otro fallo del hash es un problema interno: un hash guardado
     * ilegible, la biblioteca nativa que no carga. Antes esto se tragaba y
     * salía 401, o sea que a esa persona se le decía que su contraseña está
     * mal cuando lo que está mal es su registro. Ahora sube como 500 y queda
     * en el log con el id del usuario.
     *
     * Sube igual exista o no la cuenta, porque el hash señuelo pasa por el
     * mismo camino: si la biblioteca falla, falla para los dos. No se filtra
     * nada que el 401 no filtrara ya.
     */
    throw new InternalServerErrorException(
      'No se pudo verificar la credencial. Intenta de nuevo en un momento.',
    );
  }

  async login(loginAuthDto: LoginAuthDto, opciones?: OpcionesDeCupo) {
    const identificador = String(
      loginAuthDto.identificador ||
        loginAuthDto.nombreUsuario ||
        loginAuthDto.correo ||
        loginAuthDto.email ||
        '',
    )
      .trim()
      .toLowerCase();

    if (!identificador) {
      throw new UnauthorizedException('Credenciales invalidas');
    }

    const usuario = await this.validarUsuario(
      identificador,
      loginAuthDto.contrasena,
      opciones,
    );

    if (!usuario) {
      // Evento de seguridad: nunca se guarda la contrasena, solo el
      // identificador con el que se intento (correo o nombre de usuario).
      await this.auditService
        .create({
          usuarioId: null,
          accion: 'LOGIN_FALLIDO',
          entidad: 'Usuario',
          entidadId: null,
          datosNuevos: { identificadorIntentado: identificador },
        })
        .catch(() => undefined);
      throw new UnauthorizedException('Credenciales invalidas');
    }

    if (usuario.estado !== 'ACTIVO') {
      await this.auditService
        .create({
          usuarioId: usuario.id,
          rolUsuario: usuario.rol,
          accion: 'LOGIN_USUARIO_INACTIVO',
          entidad: 'Usuario',
          entidadId: usuario.id,
          datosNuevos: { estado: usuario.estado, rol: usuario.rol },
        })
        .catch(() => undefined);
      throw new UnauthorizedException('Usuario inactivo o suspendido');
    }

    await this.prisma.usuario.update({
      where: { id: usuario.id },
      data: { ultimoIngreso: new Date() },
    });

    await this.auditService
      .create({
        usuarioId: usuario.id,
        rolUsuario: usuario.rol,
        accion: 'LOGIN',
        entidad: 'Usuario',
        entidadId: usuario.id,
        datosNuevos: { rol: usuario.rol, estado: usuario.estado },
      })
      .catch(() => undefined);

    return this.buildSessionForUser(usuario);
  }

  async refreshSession(userId: string) {
    const usuario = await this.prisma.usuario.findUnique({
      where: { id: userId },
      select: {
        id: true,
        nombres: true,
        apellidos: true,
        correo: true,
        nombreUsuario: true,
        rol: true,
        estado: true,
      },
    });

    if (!usuario || usuario.estado !== 'ACTIVO') {
      throw new NotFoundException('Usuario no encontrado');
    }

    return this.buildSessionForUser(usuario);
  }

  async registrarPrimerSuperAdmin(dto: CreateAuthDto) {
    // Verificar que no exista ningún superadmin todavía
    const superAdminExistente = await this.prisma.usuario.findFirst({
      where: { rol: 'SUPER_ADMINISTRADOR' },
    });

    if (superAdminExistente) {
      // ConflictException y no Error a secas: con un Error el filtro global
      // responde 500 y "Ocurrió un error inesperado, reporte el código...",
      // que no dice nada. Este mensaje esta escrito para que alguien lo lea.
      throw new ConflictException(
        'Ya existe un superadministrador. Use el endpoint /auth/register con un token válido.',
      );
    }

    return this.registrarUsuario(dto);
  }

  async registrarUsuario(dto: CreateAuthDto) {
    const usuario = await this.usersService.crear({
      nombres: dto.nombres,
      apellidos: dto.apellidos,
      correo: dto.correo,
      nombreUsuario: dto.nombreUsuario,
      password: dto.password,
      rol: dto.rol,
    });

    const payload = {
      sub: usuario.id,
      nombres: usuario.nombres,
      rol: usuario.rol,
    };

    return {
      access_token: this.jwtService.sign(payload),
      usuario,
    };
  }

  async obtenerTodosLosUsuarios() {
    const mostrarUsuarios = await this.prisma.usuario.findMany({
      select: {
        id: true,
        nombres: true,
        apellidos: true,
        correo: true,
        nombreUsuario: true,
        rol: true,
        estado: true,
        ultimoIngreso: true,
        creadoEn: true,
        actualizadoEn: true,
      },
    });
    return mostrarUsuarios;
  }

  // ============================================================
  // RECUPERACION DE CONTRASENA — Flujo por correo electronico
  // ============================================================

  /**
   * Primer paso de la recuperacion por uno mismo: pedir un codigo al correo.
   *
   * LA POLITICA: este flujo es SOLO para el superadmin. Los demas usuarios recuperan su
   * contrasena pidiendosela a un superadmin o a un administrador, que la resetea con
   * `UsersService.resetearContrasena` (`POST /usuarios/:id/reset-password`). Ahi la regla
   * complementaria es que un ADMIN puede resetear a un usuario normal, pero solo un
   * SUPER_ADMINISTRADOR puede resetear a otro superadmin o al usuario principal.
   *
   * Las respuestas negativas son todas IGUALES a proposito —correo inexistente, cuenta
   * inactiva, usuario que no es superadmin— para que este endpoint no sirva de paso para
   * averiguar quien esta registrado. Hay pruebas que lo fijan.
   */
  async solicitarRecuperacion(dto: ForgotPasswordDto) {
    // Buscar el usuario por correo
    const usuario = await this.prisma.usuario.findFirst({
      where: { correo: { equals: dto.correo, mode: 'insensitive' } },
    });

    // Por seguridad, no revelamos si el correo existe o no
    if (!usuario || usuario.estado !== 'ACTIVO') {
      return {
        mensaje:
          'Si el correo existe y la cuenta está activa, recibirás un código en breve.',
      };
    }

    // Solo superadmin puede usar este flujo (otros roles lo gestionan a traves del admin)
    if (usuario.rol !== 'SUPER_ADMINISTRADOR') {
      return {
        mensaje:
          'Si el correo existe y la cuenta está activa, recibirás un código en breve.',
      };
    }

    // Generar código OTP de 6 dígitos
    // randomInt (CSPRNG), no Math.random: un OTP de recuperacion es un
    // secreto y Math.random es predecible.
    const codigo = randomInt(100000, 1000000).toString();
    const expiracion = new Date(Date.now() + 15 * 60 * 1000); // 15 minutos
    const codigoHash = await calcularHash(codigo);

    // Guardar el código hasheado en la base de datos
    await this.prisma.usuario.update({
      where: { id: usuario.id },
      data: {
        resetPasswordToken: codigoHash,
        resetPasswordExpires: expiracion,
      },
    });

    // Enviar el correo con el código
    await this.enviarCorreoRecuperacion(
      usuario.correo,
      usuario.nombres,
      codigo,
    );

    await this.auditService
      .create({
        usuarioId: usuario.id,
        accion: 'RECUPERACION_SOLICITADA',
        entidad: 'Usuario',
        entidadId: usuario.id,
        datosNuevos: { rol: usuario.rol },
      })
      .catch(() => undefined);

    return {
      mensaje:
        'Si el correo existe y la cuenta está activa, recibirás un código en breve.',
    };
  }

  async verificarCodigoRecuperacion(dto: VerifyResetCodeDto) {
    const usuario = await this.prisma.usuario.findFirst({
      where: { correo: { equals: dto.correo, mode: 'insensitive' } },
    });

    if (!usuario) {
      throw new BadRequestException('Código inválido o expirado');
    }

    // Verificar expiración
    const expires = usuario.resetPasswordExpires;
    if (!expires || new Date() > new Date(expires)) {
      throw new BadRequestException(
        'El código ha expirado. Solicita uno nuevo.',
      );
    }

    // Verificar el código
    const token = usuario.resetPasswordToken;
    if (!token) {
      throw new BadRequestException('Código inválido o expirado');
    }

    let codigoValido = false;
    try {
      codigoValido = await verificarHash(token, dto.codigo);
    } catch {
      throw new BadRequestException('Código inválido o expirado');
    }

    if (!codigoValido) {
      // Cuenta los intentos y, tras varios fallos, invalida el codigo para
      // que no se pueda forzar por fuerza bruta sobre los 6 digitos.
      const MAX_INTENTOS = 5;
      const intentos = (usuario.resetPasswordIntentos ?? 0) + 1;
      const agotados = intentos >= MAX_INTENTOS;
      await this.prisma.usuario.update({
        where: { id: usuario.id },
        data: agotados
          ? {
              resetPasswordIntentos: 0,
              resetPasswordToken: null,
              resetPasswordExpires: null,
            }
          : { resetPasswordIntentos: intentos },
      });
      await this.auditService
        .create({
          usuarioId: usuario.id,
          accion: 'RECUPERACION_CODIGO_FALLIDO',
          entidad: 'Usuario',
          entidadId: usuario.id,
          datosNuevos: { intentos, codigoAgotado: agotados },
        })
        .catch(() => undefined);
      throw new BadRequestException(
        agotados
          ? 'Demasiados intentos fallidos. Solicita un código nuevo.'
          : 'El código ingresado no es correcto',
      );
    }

    // Cambiar la contraseña
    const nuevoHash = await calcularHash(dto.nuevaContrasena);
    await this.prisma.usuario.update({
      where: { id: usuario.id },
      data: {
        hashContrasena: nuevoHash,
        resetPasswordToken: null,
        resetPasswordExpires: null,
        resetPasswordIntentos: 0,
      },
    });

    // Nunca se guarda la contrasena ni el hash: solo el hecho del restablecimiento.
    await this.auditService
      .create({
        usuarioId: usuario.id,
        accion: 'CONTRASENA_RESTABLECIDA',
        entidad: 'Usuario',
        entidadId: usuario.id,
      })
      .catch(() => undefined);

    return {
      mensaje:
        'Contraseña actualizada correctamente. Ya puedes iniciar sesión.',
    };
  }

  private async enviarCorreoRecuperacion(
    correo: string,
    nombre: string,
    codigo: string,
  ) {
    const smtpHost = process.env.SMTP_HOST;
    const smtpPort = parseInt(process.env.SMTP_PORT || '587');
    const smtpUser = process.env.SMTP_USER;
    const smtpPass = process.env.SMTP_PASS;

    const smtpFrom = process.env.SMTP_FROM || smtpUser;

    if (!smtpHost || !smtpUser || !smtpPass) {
      // En desarrollo o sin SMTP configurado, solo loguear el código
      console.warn(
        `[RECOVERY] Codigo de recuperacion para ${correo}: ${codigo} (SMTP no configurado)`,
      );
      return;
    }

    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpPort === 465,
      auth: { user: smtpUser, pass: smtpPass },
    });

    const brandBlue = '#08557f';
    const brandOrange = '#fb851b';

    const getLogoDataUri = (): string => {
      try {
        const prod = path.join(process.cwd(), 'dist/assets/logo.png');
        const dev = path.join(process.cwd(), 'src/assets/logo.png');
        const p = fs.existsSync(prod) ? prod : fs.existsSync(dev) ? dev : '';
        if (!p) return '';
        const buf = fs.readFileSync(p);
        return `data:image/png;base64,${buf.toString('base64')}`;
      } catch {
        return '';
      }
    };

    const baseUrl = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
    const logoUrlFallback = baseUrl ? `${baseUrl}/logo.png` : '';
    const logoSrc = getLogoDataUri() || logoUrlFallback;

    await transporter.sendMail({
      from: `"Créditos del Sur" <${smtpFrom}>`,
      to: correo,
      subject: 'Código de recuperación de contraseña',

      html: `
        <div style="background:#f6f8fb; padding:24px 12px;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:560px; margin:0 auto; border-collapse:collapse;">
            <tr>
              <td style="padding:0;">
                <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse; overflow:hidden; border-radius:18px;">
                  <tr>
                    <td style="padding:18px 20px; background:${brandBlue};">
                      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;">
                        <tr>
                          <td style="vertical-align:middle;">
                            ${logoSrc ? `<img src="${logoSrc}" alt="Créditos del Sur" width="56" height="56" style="display:block; border-radius:12px; background:#ffffff; padding:8px;" />` : ''}
                          </td>
                          <td style="vertical-align:middle; padding-left:12px;">
                            <div style="font-family:Arial, sans-serif; font-size:16px; font-weight:800; color:#ffffff; line-height:1.2;">Créditos del Sur</div>
                            <div style="font-family:Arial, sans-serif; font-size:12px; font-weight:700; color:rgba(255,255,255,0.85); letter-spacing:0.3px;">Recuperación de contraseña</div>
                          </td>

                          <td style="vertical-align:middle; text-align:right;">
                            <span style="display:inline-block; background:${brandOrange}; color:#111827; font-family:Arial, sans-serif; font-size:11px; font-weight:900; padding:8px 10px; border-radius:999px;">CÓDIGO OTP</span>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>

                  <tr>
                    <td style="background:#ffffff; padding:22px 20px 12px 20px;">
                      <div style="font-family:Arial, sans-serif; font-size:14px; color:#0f172a; line-height:1.6;">
                        Hola <strong>${nombre}</strong>,
                        <br />
                        recibimos una solicitud para restablecer tu contraseña.
                      </div>
                    </td>
                  </tr>

                  <tr>
                    <td style="background:#ffffff; padding:0 20px 18px 20px;">
                      <div style="border:1px solid #e5e7eb; border-radius:16px; padding:18px; background:#f8fafc; text-align:center;">
                        <div style="font-family:Arial, sans-serif; font-size:12px; font-weight:800; color:#475569; letter-spacing:0.6px; text-transform:uppercase; margin-bottom:10px;">Tu código de verificación</div>
                        <div style="font-family:ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace; font-size:44px; font-weight:900; letter-spacing:10px; color:#0f172a;">${codigo}</div>
                        <div style="font-family:Arial, sans-serif; font-size:12px; color:#64748b; margin-top:12px;">Este código expira en <strong>15 minutos</strong>.</div>
                      </div>
                    </td>
                  </tr>

                  <tr>
                    <td style="background:#ffffff; padding:0 20px 18px 20px;">
                      <div style="font-family:Arial, sans-serif; font-size:12px; color:#64748b; line-height:1.6;">
                        Si no solicitaste este cambio, puedes ignorar este correo.
                      </div>
                    </td>
                  </tr>

                  <tr>
                    <td style="background:#ffffff; padding:16px 20px; border-top:1px solid #eef2f7;">
                      <div style="font-family:Arial, sans-serif; font-size:11px; color:#94a3b8; line-height:1.4; text-align:center;">
                        Créditos del Sur — Sistema de Gestión
                        <br />
                        <span style="color:#cbd5e1;">No respondas a este correo.</span>
                      </div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </div>
      `,
    });
  }
}
