import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
  Request,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import { RoutesService } from './routes.service';
import { CreateRouteDto } from './dto/create-route.dto';
import { UpdateRouteDto } from './dto/update-route.dto';
import { DailyVisitsBatchDto } from './dto/daily-visits-batch.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { SWAGGER_JWT_AUTH } from '../auth/constants/swagger-auth.constants';
import { RolUsuario } from '@prisma/client';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiQuery,
} from '@nestjs/swagger';
import { RequestConUsuario } from '../common/types';

@ApiTags('routes')
@ApiBearerAuth(SWAGGER_JWT_AUTH)
@Controller('routes')
@UseGuards(JwtAuthGuard, RolesGuard)
export class RoutesController {
  constructor(private readonly routesService: RoutesService) {}

  /*
   * Crear ruta es operación de estructura: define cobrador, supervisor y
   * coordinador, y crea la caja RUTA donde entra dinero. El supervisor no la
   * tiene en su vista (`RutasPageView` le llega en readOnly) y el servicio no
   * recibe actor, así que un SUPERVISOR podia crear rutas a nombre de otro
   * supervisor o colgar cobros en cajas ajenas. Queda para quien administra
   * la estructura: coordinador y oficina.
   */
  @Post()
  @Roles(
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Crear una nueva ruta' })
  @ApiResponse({ status: 201, description: 'Ruta creada exitosamente' })
  @ApiResponse({ status: 400, description: 'Datos inválidos' })
  @ApiResponse({ status: 409, description: 'El código de ruta ya existe' })
  create(
    @Body() createRouteDto: CreateRouteDto,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.create(createRouteDto, req.user);
  }

  @Get()
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COBRADOR,
    RolUsuario.PUNTO_DE_VENTA,
    RolUsuario.CONTADOR,
  )
  @ApiOperation({ summary: 'Obtener todas las rutas' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'activa', required: false, type: Boolean })
  @ApiQuery({ name: 'cobradorId', required: false, type: String })
  @ApiQuery({ name: 'supervisorId', required: false, type: String })
  @ApiResponse({
    status: 200,
    description: 'Lista de rutas obtenida exitosamente',
  })
  findAll(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('activa') activa?: string,
    @Query('cobradorId') cobradorId?: string,
    @Query('supervisorId') supervisorId?: string,
    @Request() req?: RequestConUsuario,
  ) {
    const skip =
      page && limit ? (parseInt(page) - 1) * parseInt(limit) : undefined;
    const take = limit ? parseInt(limit) : undefined;
    const activaBool = activa ? activa === 'true' : undefined;

    return this.routesService.findAll(
      {
        skip,
        take,
        search,
        activa: activaBool,
        cobradorId,
        supervisorId,
      },
      req?.user,
    );
  }

  @Get('statistics')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Obtener estadísticas de rutas' })
  @ApiResponse({
    status: 200,
    description: 'Estadísticas obtenidas exitosamente',
  })
  getStatistics() {
    return this.routesService.getStatistics();
  }

  @Get('cobradores')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Obtener lista de cobradores disponibles' })
  @ApiResponse({
    status: 200,
    description: 'Lista de cobradores obtenida exitosamente',
  })
  getCobradores() {
    return this.routesService.getCobradores();
  }

  @Get('supervisores')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Obtener lista de supervisores disponibles' })
  @ApiResponse({
    status: 200,
    description: 'Lista de supervisores obtenida exitosamente',
  })
  getSupervisores() {
    return this.routesService.getSupervisores();
  }

  @Get('coordinadores')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Obtener lista de coordinadores disponibles' })
  @ApiResponse({
    status: 200,
    description: 'Lista de coordinadores obtenida exitosamente',
  })
  getCoordinadores() {
    return this.routesService.getCoordinadores();
  }

  @Get('cobradores/:id/creditos-asignados')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
  )
  @ApiOperation({
    summary: 'Listar créditos asignados a un cobrador (Mis clientes)',
  })
  @ApiResponse({ status: 200, description: 'Listado de créditos asignados' })
  listarCreditosAsignadosACobrador(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.listarCreditosAsignadosACobrador(id, req.user);
  }

  @Get(':id')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COBRADOR,
  )
  @ApiOperation({ summary: 'Obtener una ruta por ID' })
  @ApiResponse({ status: 200, description: 'Ruta obtenida exitosamente' })
  @ApiResponse({ status: 404, description: 'Ruta no encontrada' })
  findOne(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.findOne(id, req.user);
  }

  @Patch(':id')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Actualizar una ruta' })
  @ApiResponse({ status: 200, description: 'Ruta actualizada exitosamente' })
  @ApiResponse({ status: 404, description: 'Ruta no encontrada' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateRouteDto: UpdateRouteDto,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.update(id, updateRouteDto, req.user);
  }

  @Delete(':id')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Eliminar una ruta (soft delete)' })
  @ApiResponse({ status: 204, description: 'Ruta eliminada exitosamente' })
  @ApiResponse({ status: 404, description: 'Ruta no encontrada' })
  @ApiResponse({
    status: 400,
    description: 'No se puede eliminar una ruta con clientes asignados',
  })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.remove(id, req.user);
  }

  @Patch(':id/toggle-active')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Activar/desactivar una ruta' })
  @ApiResponse({
    status: 200,
    description: 'Estado de ruta cambiado exitosamente',
  })
  @ApiResponse({ status: 404, description: 'Ruta no encontrada' })
  toggleActive(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.toggleActive(id, req.user);
  }

  @Get(':id/activacion-hoy')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COBRADOR,
  )
  @ApiOperation({ summary: 'Consultar si la ruta está activada hoy' })
  @ApiResponse({ status: 200, description: 'Estado de activación diaria' })
  getActivacionHoy(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.getRutaActivadaHoy(id, req.user);
  }

  @Post(':id/activar-hoy')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    // El cobrador tambien activa su jornada: sin senal no puede pedirle a la
    // oficina que lo haga, y el servicio lo limita a SU ruta
    // (`assertCollectorOwnRoute`). Los pagos que encole se validan al
    // sincronizar, igual que siempre.
    RolUsuario.COBRADOR,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Activar la ruta para el día de hoy (manual)' })
  @ApiResponse({ status: 200, description: 'Ruta activada hoy' })
  activarHoy(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.activarRutaHoy(id, req.user);
  }

  @Get(':id/cierre-pendiente')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COBRADOR,
  )
  @ApiOperation({
    summary:
      'Consultar si la ruta tiene una jornada anterior pendiente de cierre',
  })
  @ApiResponse({ status: 200, description: 'Estado de cierre pendiente' })
  getCierrePendiente(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.getCierrePendienteRutaPublic(id, req.user);
  }

  @Get(':id/cierre-pendiente/detalle')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COBRADOR,
  )
  @ApiOperation({
    summary: 'Obtener detalle operativo de la jornada pendiente de cierre',
  })
  @ApiResponse({ status: 200, description: 'Detalle de cierre pendiente' })
  getCierrePendienteDetalle(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.getCierrePendienteDetalle(id, req.user);
  }

  @Post(':id/assign-client')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Asignar cliente a una ruta' })
  @ApiResponse({ status: 201, description: 'Cliente asignado exitosamente' })
  @ApiResponse({ status: 404, description: 'Ruta o cliente no encontrado' })
  @ApiResponse({
    status: 409,
    description: 'El cliente ya está asignado a esta ruta',
  })
  assignClient(
    @Param('id', ParseUUIDPipe) id: string,
    @Body('clienteId', ParseUUIDPipe) clienteId: string,
    @Body('cobradorId', ParseUUIDPipe) cobradorId: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.assignClient(id, clienteId, cobradorId, req.user);
  }

  @Delete(':id/remove-client/:clienteId')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remover cliente de una ruta' })
  @ApiResponse({ status: 204, description: 'Cliente removido exitosamente' })
  @ApiResponse({ status: 404, description: 'Asignación no encontrada' })
  removeClient(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('clienteId', ParseUUIDPipe) clienteId: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.removeClient(id, clienteId, req.user);
  }

  @Post('move-client')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Mover cliente entre rutas' })
  @ApiResponse({ status: 200, description: 'Cliente movido exitosamente' })
  @ApiResponse({ status: 404, description: 'Ruta o cliente no encontrado' })
  @ApiResponse({
    status: 409,
    description: 'El cliente ya está asignado a la ruta destino',
  })
  moveClient(
    @Body('clienteId', ParseUUIDPipe) clienteId: string,
    @Body('fromRutaId', ParseUUIDPipe) fromRutaId: string,
    @Body('toRutaId', ParseUUIDPipe) toRutaId: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.moveClient(clienteId, fromRutaId, toRutaId, req.user);
  }

  @Post('move-loan')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Asignar un crédito específico a otra ruta' })
  @ApiResponse({ status: 200, description: 'Crédito asignado a la nueva ruta' })
  moveLoan(
    @Body('prestamoId', ParseUUIDPipe) prestamoId: string,
    @Body('toRutaId', ParseUUIDPipe) toRutaId: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.moveLoan(prestamoId, toRutaId, req.user);
  }

  @Post('daily-visits/batch')
  @HttpCode(HttpStatus.OK)
  @Roles(
    RolUsuario.COBRADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({
    summary: 'Obtener las visitas del día de varias rutas en una sola petición',
  })
  @ApiResponse({
    status: 200,
    description:
      'Mapa de rutaId a sus visitas del día. Una ruta que el actor no puede ver no aparece.',
  })
  getDailyVisitsBatch(
    @Body() dto: DailyVisitsBatchDto,
    @Request() req?: RequestConUsuario,
  ) {
    return this.routesService.getDailyVisitsBatch(
      dto.rutaIds,
      dto.fecha,
      req?.user,
    );
  }

  @Get(':id/daily-visits')
  @Roles(
    RolUsuario.COBRADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Obtener visitas del día para una ruta' })
  @ApiQuery({
    name: 'fecha',
    required: false,
    type: String,
    description: 'Fecha en formato YYYY-MM-DD',
  })
  @ApiResponse({
    status: 200,
    description: 'Visitas del día obtenidas exitosamente',
  })
  @ApiResponse({ status: 404, description: 'Ruta no encontrada' })
  getDailyVisits(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('fecha') fecha?: string,
    @Request() req?: RequestConUsuario,
  ) {
    return this.routesService.getDailyVisits(id, fecha, req?.user);
  }

  @Patch(':id/reorder')
  @Roles(
    RolUsuario.COBRADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({
    summary: 'Actualizar orden de clientes en una ruta (drag & drop)',
  })
  @ApiResponse({ status: 200, description: 'Orden actualizado exitosamente' })
  @ApiResponse({ status: 404, description: 'Ruta no encontrada' })
  updateClientOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @Body('orden') orden: Array<{ clienteId: string; orden: number }>,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.updateClientOrder(id, orden, req.user);
  }

  // ── Exportación de ruta ────────────────────────────────────────────────────

  @Get(':id/export/excel')
  @Roles(
    RolUsuario.COBRADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Exportar ruta completa como Excel (.xlsx)' })
  @ApiResponse({ status: 200, description: 'Archivo Excel de la ruta' })
  @ApiResponse({ status: 404, description: 'Ruta no encontrada' })
  async exportarRutaExcel(
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
    @Request() req: RequestConUsuario,
  ) {
    const buffer = await this.routesService.exportarRuta(id, 'excel', req.user);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="ruta_${id}.xlsx"`,
    );
    res.send(buffer);
  }

  @Get(':id/export/pdf')
  @Roles(
    RolUsuario.COBRADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({ summary: 'Exportar ruta completa como PDF' })
  @ApiResponse({ status: 200, description: 'Archivo PDF de la ruta' })
  @ApiResponse({ status: 404, description: 'Ruta no encontrada' })
  async exportarRutaPdf(
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
    @Request() req: RequestConUsuario,
  ) {
    const buffer = await this.routesService.exportarRuta(id, 'pdf', req.user);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="ruta_${id}.pdf"`,
    );
    res.send(buffer);
  }

  @Get('clientes/:clienteId/visitas')
  @Roles(
    RolUsuario.COBRADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
  )
  @ApiOperation({
    summary: 'Obtener historial de visitas de un cliente',
  })
  @ApiQuery({
    name: 'estadoVisita',
    required: false,
    type: String,
    description: 'Filtrar por estado de visita, por ejemplo ausente',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Cantidad maxima de registros a devolver',
  })
  @ApiResponse({
    status: 200,
    description: 'Historial de visitas obtenido exitosamente',
  })
  getHistorialVisitasCliente(
    @Param('clienteId', ParseUUIDPipe) clienteId: string,
    @Query('estadoVisita') estadoVisita: string | undefined,
    @Query('limit') limit: string | undefined,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.getHistorialVisitasCliente(
      clienteId,
      req.user,
      estadoVisita,
      limit,
    );
  }

  @Post(':id/clientes/:clienteId/visita')
  @Roles(
    RolUsuario.SUPERVISOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COBRADOR,
  )
  @ApiOperation({
    summary: 'Registrar visita (ej: ausente) para un cliente en la ruta',
  })
  @ApiResponse({ status: 201, description: 'Visita registrada exitosamente' })
  registrarVisita(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('clienteId', ParseUUIDPipe) clienteId: string,
    @Body('estadoVisita') estadoVisita: string,
    @Body('notas') notas: string,
    @Body('fechaOperativa') fechaOperativa: string | undefined,
    @Body('origenGestion') origenGestion: string | undefined,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.registrarVisita(
      id,
      clienteId,
      estadoVisita,
      notas,
      req.user,
      fechaOperativa,
      origenGestion,
    );
  }

  @Delete(':id/clientes/:clienteId/visita')
  @Roles(
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COORDINADOR,
  )
  @ApiOperation({
    summary: 'Anular una visita marcada como ausente en una jornada pasada',
  })
  @ApiQuery({
    name: 'fechaOperativa',
    required: true,
    type: String,
    description: 'Fecha operativa (YYYY-MM-DD) de la jornada donde se marcó la ausencia',
  })
  @ApiResponse({ status: 200, description: 'Ausencia anulada exitosamente' })
  @ApiResponse({ status: 404, description: 'No existe visita para esa fecha' })
  anularVisitaAusencia(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('clienteId', ParseUUIDPipe) clienteId: string,
    @Query('fechaOperativa') fechaOperativa: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.routesService.anularVisitaAusencia(
      id,
      clienteId,
      fechaOperativa,
      req.user,
    );
  }

  @Post(':id/cierre-pendiente/:fechaOperativa/cerrar')
  @Roles(
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COORDINADOR,
  )
  @ApiOperation({
    summary: 'Cerrar una jornada regularizada (cierre pendiente)',
  })
  @ApiResponse({ status: 200, description: 'Jornada cerrada exitosamente' })
  @ApiResponse({ status: 404, description: 'Ruta o jornada no encontrada' })
  @ApiResponse({
    status: 400,
    description: 'La jornada no está pendiente de cierre',
  })
  cerrarJornadaRegularizada(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('fechaOperativa') fechaOperativa: string,
    @Request() req: RequestConUsuario,
    @Body('observaciones') observaciones?: string,
  ) {
    return this.routesService.cerrarJornadaRegularizada(
      id,
      fechaOperativa,
      observaciones,
      req.user,
    );
  }
}
