import {
  Res,
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  ParseUUIDPipe,
  UseGuards,
  Request,
  Query,
  ForbiddenException,
} from '@nestjs/common';
import {
  conSenalDelCliente,
  type RespuestaEscuchable,
} from '../common/senal-del-cliente';
import { UsersService } from './users.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolUsuario } from '@prisma/client';
import { ChangePasswordDto } from './dto/change-password.dto';
import { SWAGGER_JWT_AUTH } from '../auth/constants/swagger-auth.constants';

import { RequestConUsuario } from '../common/types';

@ApiTags('Usuarios')
@ApiBearerAuth(SWAGGER_JWT_AUTH)
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('usuarios')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Post()
  @Roles(RolUsuario.SUPER_ADMINISTRADOR)
  crear(@Body() usuarioDto: CreateUserDto, @Request() req: RequestConUsuario) {
    return this.usersService.crear(usuarioDto, req.user?.id);
  }

  @Get()
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
    RolUsuario.PUNTO_DE_VENTA,
    RolUsuario.CONTADOR,
  )
  obtenerTodos(
    @Query('includeArchived') includeArchived: string | undefined,
    @Request() req: RequestConUsuario,
  ) {
    return this.usersService.obtenerTodos(
      includeArchived === 'true',
      req?.user,
    );
  }

  @Get('actividad')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  actividad() {
    return this.usersService.obtenerActividad();
  }

  @Get(':id/operational-detail')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  obtenerDetalleOperativo(@Param('id', ParseUUIDPipe) id: string) {
    return this.usersService.obtenerDetalleOperativo(id);
  }

  @Get(':id')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
    RolUsuario.CONTADOR,
    RolUsuario.PUNTO_DE_VENTA,
  )
  obtenerPorId(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    // Cualquiera puede ver SU propio perfil; solo admin/superadmin, el de
    // otros. Antes era solo admin y rompia la pantalla de perfil del resto.
    const actor = req.user || {};
    const esAdmin =
      actor.rol === RolUsuario.SUPER_ADMINISTRADOR ||
      actor.rol === RolUsuario.ADMIN;
    if (!esAdmin && actor.id !== id) {
      throw new ForbiddenException('Solo puedes ver tu propio perfil.');
    }
    return this.usersService.obtenerPorId(id);
  }

  @Patch(':id')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  actualizar(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() usuarioDto: UpdateUserDto,
    @Request() req: RequestConUsuario,
  ) {
    return this.usersService.actualizar(id, usuarioDto, req.user?.id);
  }

  @Delete(':id')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR)
  eliminar(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.usersService.eliminar(id, req.user?.id);
  }

  @Patch(':id/archive')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR)
  archivar(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.usersService.archivar(id, req.user?.id);
  }

  @Patch(':id/restore')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR)
  restaurar(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.usersService.restaurar(id, req.user?.id);
  }

  @Patch(':id/password')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  cambiarContrasena(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangePasswordDto,
    @Request() req: RequestConUsuario,
    @Res({ passthrough: true }) res: RespuestaEscuchable,
  ) {
    /*
     * Con señal: esto pasa por el cupo de argon2 y el cliente por omisión se
     * rinde a los 30 s, antes del tope de espera de 45 s. Sin la señal, el
     * hash corría igual para una respuesta que nadie iba a leer.
     *
     * Se escucha la RESPUESTA: el `close` de la petición salta al acabar de
     * leer su cuerpo, antes de que exista el controlador.
     */
    return conSenalDelCliente(res, (senal) =>
      this.usersService.changePassword(id, dto, { senal }, {
        id: req.user?.id,
        rol: req.user?.rol,
      }),
    );
  }

  @Post(':id/reset-password')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  resetearContrasena(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
    @Res({ passthrough: true }) res: RespuestaEscuchable,
  ) {
    return conSenalDelCliente(res, (senal) =>
      this.usersService.resetearContrasena(id, req.user?.rol, req.user?.id, {
        senal,
      }),
    );
  }

  @Post(':id/permisos')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR)
  asignarPermisos(
    @Param('id', ParseUUIDPipe) id: string,
    @Body('permisos') permisos: string[],
    @Request() req: RequestConUsuario,
  ) {
    return this.usersService.asignarPermisos(id, permisos, req.user);
  }
}
