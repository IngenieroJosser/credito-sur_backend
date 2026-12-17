import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Body,
  Query,
  UseGuards,
  HttpStatus,
  DefaultValuePipe,
  ParseIntPipe,
  Req,
  Param,
  HttpCode,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ReportsService } from './reports.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolUsuario } from '@prisma/client';
import { PrestamosMoraFiltrosDto } from './dto/prestamo-mora.dto';
import {
  ExportRequestDto,
  PrestamosMoraResponseDto,
} from './dto/responses.dto';
import {
  CuentasVencidasFiltrosDto,
  DecisionCastigoDto,
} from './dto/cuentas-vencidas.dto';
import { CuentasVencidasResponseDto } from './dto/responses-cuentas-vencidas.dto';
import { GetOperationalReportDto } from './dto/get-operational-report.dto';
import { Response } from 'express';

import { RequestConUsuario } from '../common/types';
import {
  calculateDateRange,
  getBogotaDayKey,
  getBogotaStartEndOfDayFromKey,
} from '../utils/date-utils';

function rangoFinanciero(desde?: string, hasta?: string) {
  const limite = (valor: string, fin: boolean) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(valor)) {
      const rango = getBogotaStartEndOfDayFromKey(valor);
      if (getBogotaDayKey(rango.startDate) !== valor)
        throw new BadRequestException('Fecha inválida');
      return fin ? rango.endDate : rango.startDate;
    }
    const instante = new Date(valor);
    if (!Number.isFinite(instante.getTime()))
      throw new BadRequestException('Fecha inválida');
    return instante;
  };
  return {
    start: desde ? limite(desde, false) : calculateDateRange('month').startDate,
    end: hasta ? limite(hasta, true) : new Date(),
  };
}

@ApiTags('reports')
@Controller('reports')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ReportsController {
  constructor(private readonly reportsService: ReportsService) {}

  @Get('financial/summary')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN, RolUsuario.CONTADOR)
  getFinancialSummary(
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const { start, end } = rangoFinanciero(startDate, endDate);
    return this.reportsService.getFinancialSummary(start, end);
  }

  @Get('financial/monthly')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN, RolUsuario.CONTADOR)
  getMonthlyEvolution(@Query('year') year?: string) {
    if (year !== undefined && !/^[1-9]\d{3}$/.test(year)) {
      throw new BadRequestException('El año debe tener cuatro dígitos');
    }
    const y = Number(year ?? getBogotaDayKey().slice(0, 4));
    return this.reportsService.getMonthlyEvolution(y);
  }

  @Get('financial/expenses')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN, RolUsuario.CONTADOR)
  getExpenseDistribution(
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const { start, end } = rangoFinanciero(startDate, endDate);
    return this.reportsService.getExpenseDistribution(start, end);
  }

  @Get('financial/targets')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN, RolUsuario.CONTADOR)
  getFinancialTargets() {
    return this.reportsService.getFinancialTargets();
  }

  @Get('prestamos-mora')
  @Roles(
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.CONTADOR,
  )
  @ApiOperation({ summary: 'Obtener préstamos en mora' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Lista de préstamos en mora',
    type: PrestamosMoraResponseDto,
  })
  @ApiQuery({ name: 'pagina', required: false, type: Number })
  @ApiQuery({ name: 'limite', required: false, type: Number })
  async obtenerPrestamosMora(
    @Query() filtros: PrestamosMoraFiltrosDto,
    @Query('pagina', new DefaultValuePipe(1), ParseIntPipe) pagina: number,
    @Query('limite', new DefaultValuePipe(50), ParseIntPipe) limite: number,
    @Req() req: RequestConUsuario,
  ) {
    return this.reportsService.obtenerPrestamosEnMora(
      filtros,
      pagina,
      limite,
      req?.user,
    );
  }

  @Post('exportar-mora')
  @Roles(
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.CONTADOR,
  )
  @ApiOperation({ summary: 'Exportar reporte de mora' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Reporte exportado exitosamente',
  })
  async exportarReporteMora(
    @Body() exportRequest: ExportRequestDto,
    @Res() res: Response,
    @Req() req: RequestConUsuario,
  ) {
    const result = await this.reportsService.generarReporteMora(
      exportRequest.filtros,
      exportRequest.formato,
      req?.user,
    );
    res.setHeader('Content-Type', result.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.filename}"`,
    );
    res.send(result.data);
  }

  @Get('estadisticas-mora')
  @Roles(
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.CONTADOR,
  )
  @ApiOperation({ summary: 'Obtener estadísticas de mora' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Estadísticas de préstamos en mora',
  })
  async obtenerEstadisticasMora(@Req() req: RequestConUsuario) {
    return this.reportsService.obtenerEstadisticasMora(req?.user);
  }

  @Get('cuentas-vencidas')
  @Roles(
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.CONTADOR,
  )
  @ApiOperation({ summary: 'Obtener cuentas vencidas' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Lista de cuentas vencidas',
    type: CuentasVencidasResponseDto,
  })
  async obtenerCuentasVencidas(
    @Query() filtros: CuentasVencidasFiltrosDto,
    @Req() req: RequestConUsuario,
  ) {
    const pagina = filtros.pagina || 1;
    const limite = filtros.limite || 50;

    return this.reportsService.obtenerCuentasVencidas(
      filtros,
      pagina,
      limite,
      req?.user,
    );
  }

  @Post('cuentas-vencidas/decision')
  @Roles(
    RolUsuario.COORDINADOR,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.CONTADOR,
  )
  @ApiOperation({ summary: 'Procesar decisión sobre cuenta vencida' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Decisión procesada exitosamente',
  })
  async procesarDecisionCastigo(
    @Body() decisionDto: DecisionCastigoDto,
    @Req() req: { user: { id: string } },
  ) {
    return this.reportsService.procesarDecisionCastigo(
      decisionDto,
      req.user.id,
    );
  }

  @Post('cuentas-vencidas/exportar')
  @Roles(
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.CONTADOR,
  )
  @ApiOperation({ summary: 'Exportar reporte de cuentas vencidas' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Reporte exportado exitosamente',
  })
  async exportarCuentasVencidas(
    @Body() exportRequest: ExportRequestDto,
    @Res() res: Response,
    @Req() req: RequestConUsuario,
  ) {
    const result = await this.reportsService.exportarCuentasVencidas(
      exportRequest.formato,
      exportRequest.filtros,
      req?.user,
    );
    res.setHeader('Content-Type', result.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.filename}"`,
    );
    res.send(result.data);
  }

  @Get('operational/coordinator')
  /*
   * El SUPERVISOR entra aqui, y faltaba.
   *
   * `AGENTS.md` (raíz) le da «reportes operativos» entre sus responsabilidades,
   * existe `app/supervisor/reportes/operativos` que llama a este endpoint, y
   * el detalle por ruta de mas abajo SI lo admite. O sea que podia abrir el
   * detalle de una ruta pero no el resumen que las lista: la pantalla recibia
   * 403 y se quedaba en ceros.
   *
   * Es seguro: el servicio ya acota por actor —`filtroRutaDirectoPorActor`
   * devuelve `{ supervisorId: actor.id }`— asi que solo ve sus rutas.
   */
  @Roles(
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.SUPERVISOR,
  )
  @ApiOperation({
    summary: 'Obtener reporte operativo para coordinador',
    description:
      'Retorna métricas de rendimiento por ruta, recaudo, préstamos nuevos y eficiencia',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Reporte operativo obtenido exitosamente',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'No autorizado',
  })
  @ApiResponse({
    status: HttpStatus.FORBIDDEN,
    description: 'Permisos insuficientes',
  })
  @HttpCode(HttpStatus.OK)
  async getOperationalReport(
    @Query() query: GetOperationalReportDto,
    @Req() req: RequestConUsuario,
  ) {
    return this.reportsService.getOperationalReport(query, req?.user);
  }

  @Get('operational/export')
  // Mismo motivo, y por eso la exportacion pasa ahora el actor: sin el, el
  // archivo salia con todas las rutas.
  @Roles(
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.SUPERVISOR,
  )
  @ApiOperation({
    summary: 'Exportar reporte operativo',
    description: 'Exporta el reporte operativo en formato Excel o PDF',
  })
  @HttpCode(HttpStatus.OK)
  async exportOperationalReport(
    @Query() filters: GetOperationalReportDto,
    @Query('format') format: 'excel' | 'pdf',
    @Res() res: Response,
    @Req() req?: RequestConUsuario,
  ) {
    const result = await this.reportsService.exportOperationalReport(
      filters,
      format,
      req?.user,
    );

    // Configurar headers para la descarga
    res.setHeader('Content-Type', result.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.filename}"`,
    );

    // Enviar el buffer como respuesta
    res.send(result.data);
  }

  @Get('operational/route-detail/:routeId')
  @Roles(
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.SUPERVISOR,
  )
  @ApiOperation({
    summary: 'Obtener detalle de reporte por ruta',
    description: 'Retorna el detalle completo de una ruta específica',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Detalle de ruta obtenido exitosamente',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Ruta no encontrada',
  })
  @HttpCode(HttpStatus.OK)
  async getRouteDetail(
    @Param('routeId') routeId: string,
    @Query('period') period: string,
    @Req() req: RequestConUsuario,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    return this.reportsService.getRouteDetail(
      routeId,
      {
        period,
        startDate,
        endDate,
      },
      req?.user,
    );
  }

  @Get('financial/export')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN, RolUsuario.CONTADOR)
  @ApiOperation({ summary: 'Exportar reporte financiero' })
  @HttpCode(HttpStatus.OK)
  async exportFinancialReport(
    @Query('format') format: 'excel' | 'pdf',
    @Query('startDate', new DefaultValuePipe('')) startDate: string,
    @Query('endDate', new DefaultValuePipe('')) endDate: string,
    @Res() res: Response,
  ) {
    const { start, end } = rangoFinanciero(startDate, endDate);
    const result = await this.reportsService.exportFinancialReport(
      start,
      end,
      format,
    );
    res.setHeader('Content-Type', result.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.filename}"`,
    );
    res.send(result.data);
  }
}
