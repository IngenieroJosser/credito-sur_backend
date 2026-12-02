import {
  Controller,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  Get,
  UseGuards,
  Request,
  Headers,
  ForbiddenException,
  Res,
} from '@nestjs/common';

import type { Request as PeticionExpress, Response } from 'express';
import { conSenalDelCliente } from '../common/senal-del-cliente';
import { AuthService } from './auth.service';
import { LoginAuthDto } from './dto/login-auth.dto';
import { CreateAuthDto } from './dto/create-auth.dto';
import {
  ForgotPasswordDto,
  VerifyResetCodeDto,
} from './dto/forgot-password.dto';

import {
  ApiTags,
  ApiOperation,
  ApiOkResponse,
  ApiBody,
  ApiBearerAuth,
} from '@nestjs/swagger';

import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { RolesGuard } from './guards/roles.guard';
import { Publico } from './decorators/public.decorator';
import { Roles } from './decorators/roles.decorator';
import { RolUsuario } from '@prisma/client';
import { SWAGGER_JWT_AUTH } from './constants/swagger-auth.constants';

@ApiTags('Gestión de autenticación')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
  )
  @Get()
  @ApiOperation({ summary: 'Listar usuarios registrados' })
  obtenerTodosLosUsuarios() {
    return this.authService.obtenerTodosLosUsuarios();
  }

  @Publico()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Iniciar sesión' })
  @ApiBody({ type: LoginAuthDto })
  @ApiOkResponse({
    description: 'Login exitoso',
    schema: {
      example: {
        access_token: 'jwt.token.aqui',
        usuario: {
          id: 'uuid',
          nombres: 'Coordinador',
          apellidos: 'General',
          rol: 'COORDINADOR',
        },
      },
    },
  })
  async login(
    @Body() dto: LoginAuthDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    /*
     * Con una señal atada a que el cliente abandone: si deja de esperar, su
     * turno sale de la fila del cupo de argon2 en vez de ocuparle el sitio a
     * alguien que sí espera.
     *
     * Se escucha la RESPUESTA, no la petición. El `close` de la petición
     * salta al terminar de leer su cuerpo —medido: 1 ms—, antes de que el
     * controlador exista, así que un oyente puesto aquí no volvía a saltar y
     * el aborto no ocurría nunca. Ver `common/senal-del-cliente.ts`.
     */
    return conSenalDelCliente(res, async (senal) => {
      const result = await this.authService.login(dto, { senal });
      this.setAuthCookie(res, result.access_token);
      return result;
    });
  }

  @Publico()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cerrar sesión (borra la cookie httpOnly)' })
  logout(@Res({ passthrough: true }) res: Response) {
    res.clearCookie('token', { path: '/' });
    return { message: 'Sesión cerrada' };
  }

  private setAuthCookie(res: Response, token: string) {
    const esProd = process.env.NODE_ENV === 'production';
    // Front y back estan en dominios distintos (vercel / render), por eso en
    // produccion la cookie va con sameSite 'none' + secure. httpOnly: no la
    // puede leer JavaScript, asi que un XSS no la roba.
    res.cookie('token', token, {
      httpOnly: true,
      secure: esProd,
      sameSite: esProd ? 'none' : 'lax',
      maxAge: 8 * 60 * 60 * 1000,
      path: '/',
    });
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RolUsuario.SUPER_ADMINISTRADOR)
  @Post('register')
  @ApiOperation({ summary: 'Registrar usuario' })
  @ApiBody({ type: CreateAuthDto })
  registrar(@Body() dto: CreateAuthDto) {
    return this.authService.registrarUsuario(dto);
  }

  /**
   * Endpoint de configuración inicial.
   * Permite crear el primer SUPER_ADMINISTRADOR sin JWT,
   * usando el header x-setup-key con el valor de SETUP_SECRET.
   * Solo funciona si aún no existe ningún superadmin en la base de datos.
   */
  @Publico()
  @Post('setup')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Crear primer superadmin (requiere header x-setup-key con SETUP_SECRET)',
  })
  @ApiBody({ type: CreateAuthDto })
  async setup(
    @Headers('x-setup-key') setupKey: string,
    @Body() dto: CreateAuthDto,
  ) {
    const secret = process.env.SETUP_SECRET;

    if (!secret) {
      throw new ForbiddenException(
        'La variable SETUP_SECRET no está configurada en el servidor.',
      );
    }

    if (!setupKey || setupKey !== secret) {
      throw new ForbiddenException('Clave de configuración inválida.');
    }

    return this.authService.registrarPrimerSuperAdmin(dto);
  }

  // 👤 Perfil
  @UseGuards(JwtAuthGuard)
  @Get('perfil')
  @ApiBearerAuth(SWAGGER_JWT_AUTH)
  @ApiOperation({ summary: 'Perfil del usuario autenticado' })
  obtenerPerfil(@Request() req: { user: unknown }) {
    return req.user;
  }

  @UseGuards(JwtAuthGuard)
  @Get('refresh')
  @ApiBearerAuth(SWAGGER_JWT_AUTH)
  @ApiOperation({
    summary:
      'Refrescar sesión del usuario autenticado (permisos + sidebar + token)',
  })
  refresh(@Request() req: { user: { id?: string } }) {
    return this.authService.refreshSession(String(req.user?.id || ''));
  }

  // Recuperacion de contrasena — acceso publico
  @Publico()
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Solicitar codigo de recuperacion de contrasena (solo Superadmin)',
  })
  async olvidarContrasena(@Body() dto: ForgotPasswordDto) {
    return this.authService.solicitarRecuperacion(dto);
  }

  @Publico()
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verificar codigo y cambiar contrasena' })
  async resetearContrasena(@Body() dto: VerifyResetCodeDto) {
    return this.authService.verificarCodigoRecuperacion(dto);
  }
}
