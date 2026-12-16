import { ArchivoDeCliente } from './clients.service';
import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  Put,
  Logger,
  Request,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { Response } from 'express';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ClientsService } from './clients.service';
import { CreateClientDto } from './dto/create-client.dto';
import { UpdateClientDto } from './dto/update-client.dto';
import { NivelRiesgo, RolUsuario } from '@prisma/client';
import { Roles } from '../auth/decorators/roles.decorator';

import { RequestConUsuario } from '../common/types';

@ApiTags('clients')
@Controller('clients')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ClientsController {
  constructor(private readonly clientsService: ClientsService) {}

  @Patch(':id')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
  )
  update(
    @Param('id') id: string,
    @Body() updateClientDto: UpdateClientDto,
    @Request() req: RequestConUsuario,
  ) {
    // Se pasa el actor para que un cobrador solo pueda modificar clientes de
    // sus rutas. Antes este endpoint no tenia ni @Roles ni scope: cualquier
    // usuario autenticado modificaba cualquier cliente (IDOR de escritura).
    return this.clientsService.update(id, updateClientDto, req.user);
  }

  @Delete(':id')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
  )
  remove(@Param('id') id: string, @Request() req: RequestConUsuario) {
    const userId = req.user.id;
    return this.clientsService.remove(id, userId);
  }

  @Patch(':id/restore')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
  )
  restore(@Param('id') id: string, @Request() req: RequestConUsuario) {
    const userId = req.user.id;
    return this.clientsService.restore(id, userId);
  }

  @Get()
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
    RolUsuario.CONTADOR,
    RolUsuario.PUNTO_DE_VENTA,
  )
  async getAllClients(
    @Query('nivelRiesgo') nivelRiesgo: string,
    @Query('ruta') ruta: string,
    @Query('search') search: string,
    @Query('forCredit') forCredit: string,
    @Query('desde') desde: string,
    @Query('page') page: string,
    @Query('limit') limit: string,
    /**
     * Banda de mora operativa. Se evalúa en SQL sobre el scope completo y
     * ANTES de paginar: el navegador lo hacía sobre la página cargada y un
     * cliente crítico en la posición 101 no aparecía nunca.
     */
    @Query('bandaMora') bandaMora: string,
    /**
     * Frecuencia de pago de sus créditos (`DIARIO`, `SEMANAL`, `QUINCENAL`,
     * `MENSUAL`). Se resuelve en SQL sobre el scope completo y antes de
     * paginar, para que coincida con los conteos.
     */
    @Query('frecuencia') frecuencia: string,
    @Request() req: RequestConUsuario,
    @Query('cursorId') cursorId?: string,
    @Query('hasta') hasta?: string,
    @Query('ids') ids?: string,
  ) {
    return this.clientsService.getAllClients(
      {
        nivelRiesgo: nivelRiesgo || 'all',
        ruta: ruta || '',
        search: search || '',
        forCredit: forCredit === 'true',
        desde: desde || undefined,
        page: page ? Number(page) : 1,
        limit: limit ? Number(limit) : 100,
        bandaMora: bandaMora || undefined,
        frecuencia: frecuencia || undefined,
        cursorId,
        hasta,
        ids,
      },
      req.user,
    );
  }

  /**
   * GET /clients/ids-autorizados
   *
   * Los ids que este actor puede tener en su copia local. La copia offline lo
   * usa para BORRAR lo que dejo de estar autorizado sin haber sido borrado
   * —un cliente reasignado a otra ruta—, que el delta no sabe comunicar.
   *
   * Va ANTES de `@Get(':id')`, o Nest lo tomaria como un id de cliente.
   */
  @Get('ids-autorizados')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
    RolUsuario.CONTADOR,
    RolUsuario.PUNTO_DE_VENTA,
  )
  async getIdsAutorizados(@Request() req: RequestConUsuario) {
    return this.clientsService.idsAutorizados(req.user);
  }

  /**
   * GET /clients/export?format=excel|pdf
   * Exporta el listado completo de clientes con filtros opcionales.
   * IMPORTANTE: Esta ruta debe estar ANTES de @Get(':id') para evitar conflictos.
   */
  @Get('export')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.CONTADOR,
  )
  @ApiOperation({ summary: 'Exportar listado de clientes en Excel o PDF' })
  @ApiQuery({ name: 'format', enum: ['excel', 'pdf'], required: true })
  @ApiQuery({ name: 'nivelRiesgo', required: false })
  @ApiQuery({ name: 'ruta', required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'frecuencia', required: false })
  @HttpCode(HttpStatus.OK)
  async exportarClientes(
    @Res() res: Response,
    @Query('format') format: 'excel' | 'pdf',
    @Query('nivelRiesgo') nivelRiesgo?: string,
    @Query('ruta') ruta?: string,
    @Query('search') search?: string,
    @Query('frecuencia') frecuencia?: string,
  ) {
    const result = await this.clientsService.exportarClientes(
      format === 'pdf' ? 'pdf' : 'excel',
      { nivelRiesgo, ruta, search, frecuencia },
    );
    res.setHeader('Content-Type', result.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.filename}"`,
    );
    res.send(result.data);
  }

  @Get(':id/estado-cuenta')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
    RolUsuario.CONTADOR,
    RolUsuario.PUNTO_DE_VENTA,
  )
  async getEstadoCuenta(
    @Param('id') id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.clientsService.getEstadoCuentaCliente(id, req.user);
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
  async getClientById(
    @Param('id') id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.clientsService.getClientById(id, req.user);
  }

  private readonly logger = new Logger(ClientsController.name);

  @Post()
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.PUNTO_DE_VENTA,
    RolUsuario.COBRADOR,
    RolUsuario.SUPERVISOR,
  )
  async createClient(
    @Body() body: CreateClientDto,
    @Request() req: RequestConUsuario,
  ) {
    if (!req.user?.id)
      throw new UnauthorizedException('Usuario autenticado requerido');
    return this.clientsService.createClient({
      ...body,
      creadoPorId: req.user.id,
    });
  }

  @Post('approve/:id')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
  )
  async approveClient(
    @Param('id') id: string,
    @Body()
    body: {
      aprobadoPorId: string;
      datosAprobados?: {
        dni?: string;
        nombres?: string;
        apellidos?: string;
        telefono?: string;
        correo?: string;
        direccion?: string;
        referencia?: string;
      };
    },
    @Request() req: RequestConUsuario,
  ) {
    return this.clientsService.approveClient(
      id,
      req.user?.id,
      body.datosAprobados,
    );
  }

  @Post('reject/:id')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
  )
  async rejectClient(
    @Param('id') id: string,
    @Body() body: { rechazadoPorId: string; razon?: string },
    @Request() req: RequestConUsuario,
  ) {
    return this.clientsService.rejectClient(id, req.user?.id, body.razon);
  }

  @Put(':id')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
  )
  async updateClient(
    @Param('id') id: string,
    @Body()
    body: {
      nombres?: string;
      apellidos?: string;
      dni?: string;
      telefono?: string;
      correo?: string;
      direccion?: string;
      referencia?: string;
      referencia1Nombre?: string;
      referencia1Telefono?: string;
      referencia2Nombre?: string;
      referencia2Telefono?: string;
      nivelRiesgo?: string;
      puntaje?: number;
      archivos?: ArchivoDeCliente[];
      creadoPorId?: string;
      version?: number;
    },
    @Request() req: RequestConUsuario,
  ) {
    return this.clientsService.updateClient(
      id,
      {
        nombres: body.nombres,
        apellidos: body.apellidos,
        dni: body.dni,
        telefono: body.telefono,
        correo: body.correo,
        direccion: body.direccion,
        referencia: body.referencia,
        referencia1Nombre: body.referencia1Nombre,
        referencia1Telefono: body.referencia1Telefono,
        referencia2Nombre: body.referencia2Nombre,
        referencia2Telefono: body.referencia2Telefono,
        nivelRiesgo: body.nivelRiesgo as NivelRiesgo,
        puntaje: body.puntaje,
        archivos: body.archivos,
        version: body.version,
      },
      req.user,
    );
  }

  @Post(':id/blacklist')
  // Los mismos roles que pueden editar al cliente: la restricción se
  // cambia desde el formulario de edición, no solo desde coordinador.
  @Roles(RolUsuario.COORDINADOR, RolUsuario.ADMIN)
  async addToBlacklist(
    @Param('id') id: string,
    @Request() req: RequestConUsuario,
    @Body() body: { razon: string },
  ) {
    // El actor sale del JWT, no del cuerpo: un `agregadoPorId` en el body
    // permitía registrar la incorporación a nombre de otro usuario.
    return this.clientsService.addToBlacklist(id, body.razon, req.user.id);
  }

  @Delete(':id/blacklist')
  @Roles(RolUsuario.COORDINADOR, RolUsuario.ADMIN)
  async removeFromBlacklist(
    @Param('id') id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.clientsService.removeFromBlacklist(id, req.user);
  }
}
