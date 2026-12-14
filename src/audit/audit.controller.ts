import { Prisma } from '@prisma/client';
import {
  Controller,
  Get,
  Post,
  Request,
  Body,
  Param,
  UseGuards,
  Query,
  DefaultValuePipe,
  HttpCode,
  HttpStatus,
  Res,
} from '@nestjs/common';
import { AuditService } from './audit.service';
import { RequestConUsuario } from '../common/types';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolUsuario } from '@prisma/client';
import { Response } from 'express';

/**
 * Controlador de Auditoría
 * Los registros de auditoría NO deben ser editables ni eliminables por diseño
 * Solo se pueden crear y consultar
 */
@Controller('audit')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  /**
   * Crear un registro de auditoría manualmente (poco común)
   * Normalmente se crean automáticamente desde otros servicios
   */
  @Post()
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  create(
    @Request() req: RequestConUsuario,
    @Body()
    data: {
      usuarioId: string;
      accion: string;
      entidad: string;
      entidadId: string;
      datosAnteriores?: Prisma.InputJsonValue | Record<string, unknown>;
      datosNuevos?: Prisma.InputJsonValue | Record<string, unknown>;
      metadata?: {
        ip?: string;
        userAgent?: string;
        endpoint?: string;
      } & Record<string, unknown>;
    },
  ) {
    return this.auditService.create({
      ...data,
      usuarioId: req.user.id,
      rolUsuario: req.user.rol,
    });
  }

  /**
   * Listar todos los registros de auditoría (con paginación opcional)
   */
  @Get()
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPERVISOR,
  )
  findAll(
    @Query('pagina') pagina?: string,
    @Query('limite') limite?: string,
    @Query('search') search?: string,
    @Query('nivel') nivel?: string,
    @Query('rutaId') rutaId?: string,
  ) {
    if (pagina || limite || search || nivel || rutaId) {
      const p = pagina ? parseInt(pagina) : 1;
      const l = limite ? parseInt(limite) : 50;
      return this.auditService.findAllPaginated(p, l, { search, nivel, rutaId });
    }
    return this.auditService.findAll();
  }

  /**
   * Obtener historial de auditoría por usuario
   */
  @Get('user/:id')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPERVISOR,
  )
  findByUser(
    @Param('id') id: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const p = page ? parseInt(page) : 1;
    const l = limit ? parseInt(limit) : 20;
    const start = startDate ? new Date(startDate) : undefined;
    const end = endDate ? new Date(endDate) : undefined;
    return this.auditService.findByUserId(id, l, p, start, end);
  }

  /**
   * Obtener un registro de auditoría por ID
   */
  @Get('export')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPERVISOR,
  )
  @HttpCode(HttpStatus.OK)
  async exportAuditLog(
    @Query('format') format: 'excel' | 'pdf',
    @Query('startDate', new DefaultValuePipe('')) startDate: string,
    @Query('endDate', new DefaultValuePipe('')) endDate: string,
    @Res() res: Response,
  ) {
    const result = await this.auditService.exportAuditLog(format, {
      startDate: startDate || undefined,
      endDate: endDate || undefined,
    });
    res.setHeader('Content-Type', result.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.filename}"`,
    );
    res.send(result.data);
  }

  @Get('hidden-archived')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  @HttpCode(HttpStatus.OK)
  listHiddenArchived() {
    return this.auditService.listHiddenArchivedItems();
  }

  @Post('hide-archived')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  @HttpCode(HttpStatus.OK)
  hideArchived(@Body() body: { entidad: string; entidadId: string }) {
    return this.auditService.hideArchivedItem(body);
  }

  @Get(':id')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPERVISOR,
  )
  findOne(@Param('id') id: string) {
    return this.auditService.findOne(id);
  }
}
