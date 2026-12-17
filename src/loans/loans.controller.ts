import {
  Controller,
  Get,
  Post,
  Delete,
  Patch,
  Param,
  Query,
  Body,
  UseGuards,
  ParseIntPipe,
  DefaultValuePipe,
  ParseBoolPipe,
  HttpCode,
  HttpStatus,
  Request,
  Res,
  UsePipes,
  ValidationPipe,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Response } from 'express';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiQuery,
  ApiBearerAuth,
  ApiBody,
  ApiParam,
} from '@nestjs/swagger';
import { LoansService } from './loans.service';
import { mensajeDeError, pilaDeError } from '../common/error.util';
import { porQueNoEsDinero } from '../common/dinero.util';
import {
  accionDecision,
  etiquetaDecision,
} from '../common/decisiones-cuenta-vencida';
import { MoraService } from './mora.service';
import { PrismaService } from '../prisma/prisma.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { SWAGGER_JWT_AUTH } from '../auth/constants/swagger-auth.constants';
import { RolUsuario, TipoAprobacion } from '@prisma/client';
import { CreateLoanDto, TipoPrestamoDto } from './dto/create-loan.dto';
import { ReprogramarCuotaDto } from './dto/reprogramar-cuota.dto';
import { CorregirCuotaDto } from './dto/corregir-cuota.dto';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { NotificacionesGateway } from '../notificaciones/notificaciones.gateway';
import { AuditService } from '../audit/audit.service';

import { ApprovalsService } from '../approvals/approvals.service';
import { formatBogotaOffsetIso } from '../utils/date-utils';

import { RequestConUsuario } from '../common/types';
import { auditarSolicitudAprobacion } from '../common/auditoria-solicitud';
import { UpdateLoanDto } from './dto/update-loan.dto';
import { SimularCreditoDto } from './dto/simular-credito.dto';
import {
  ConfirmarCorreccionArticuloHistoricoDto,
  SimularCorreccionArticuloHistoricoDto,
} from './dto/corregir-articulo-historico.dto';
import { corregirArticuloHistorico } from './correccion-articulo-historico';
import {
  ConfirmarPlanAdministrativoDto,
  EditarPlanAdministrativoDto,
} from './dto/editar-plan-administrativo.dto';
import { ReversarCargoProrrogaDto } from './dto/reversar-cargo-prorroga.dto';
import { reversarCargoProrroga } from './reversar-cargo-prorroga';

@ApiTags('loans')
@ApiBearerAuth(SWAGGER_JWT_AUTH)
@Controller('loans')
@UseGuards(JwtAuthGuard, RolesGuard)
export class LoansController {
  constructor(
    private readonly loansService: LoansService,
    private readonly moraService: MoraService,
    private readonly prisma: PrismaService,
    private readonly notificacionesService: NotificacionesService,
    private readonly notificacionesGateway: NotificacionesGateway,
    private readonly auditService: AuditService,
    private readonly approvalsService: ApprovalsService,
  ) {}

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
  @ApiOperation({
    summary: 'Obtener todos los préstamos',
    description:
      'Obtiene una lista paginada de préstamos con filtros opcionales',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Lista de préstamos obtenida exitosamente',
    schema: {
      example: {
        prestamos: [],
        estadisticas: {},
        paginacion: {},
      },
    },
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'No autorizado',
  })
  @ApiQuery({
    name: 'estado',
    required: false,
    description: 'Filtro por estado (ACTIVO, EN_MORA, PAGADO, etc.)',
    example: 'ACTIVO',
  })
  @ApiQuery({
    name: 'ruta',
    required: false,
    description: 'Filtro por ID de ruta',
    example: 'cl67qg5e80001c8ibw3d2q7p8',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    description:
      'Búsqueda por texto (nombre, apellido, DNI, número de préstamo)',
    example: 'Juan',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    description: 'Número de página',
    example: 1,
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Límite por página (máximo 100)',
    example: 8,
  })
  /**
   * `clienteId` filtra por el cliente DE VERDAD, no por texto.
   *
   * La pantalla de cobrar en la oficina pedia los creditos de alguien
   * mandando su UUID en `search`, y `search` compara contra el numero de
   * prestamo, el nombre, el apellido, la cedula y el producto: nunca contra
   * el id. Asi que no encontraba nada NUNCA y la oficina leia «No hay un
   * credito al que abonar» delante de un cliente con cuatro creditos en mora.
   */
  @ApiQuery({
    name: 'clienteId',
    required: false,
    type: String,
    description: 'Solo los creditos de ese cliente',
  })
  @ApiQuery({
    name: 'desde',
    required: false,
    type: String,
    description:
      'Solo lo que cambio despues de esta fecha ISO. Incluye los borrados, para que la copia sin conexion los quite.',
  })
  async getAllLoans(
    @Query('estado', new DefaultValuePipe('todos')) estado: string,
    @Query('ruta', new DefaultValuePipe('todas')) ruta: string,
    @Query('search', new DefaultValuePipe('')) search: string,
    @Query('tipo', new DefaultValuePipe('todos')) tipo: string,
    /**
     * Frecuencia de pago del crédito (`DIARIO`, `SEMANAL`, `QUINCENAL`,
     * `MENSUAL`). `todos` no filtra.
     */
    @Query('frecuencia', new DefaultValuePipe('todos')) frecuencia: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(8), ParseIntPipe) limit: number,
    @Request() req: RequestConUsuario,
    @Query('clienteId') clienteId?: string,
    @Query('desde') desde?: string,
    @Query('cursorId') cursorId?: string,
    @Query('hasta') hasta?: string,
    @Query('ids') ids?: string,
    @Query('excluirEstado') excluirEstado?: string | string[],
  ) {
    // Validar límite máximo
    const safeLimit = Math.min(limit, 100); // Máximo 100 por página

    return this.loansService.getAllLoans(
      {
        estado,
        ruta,
        search,
        tipo,
        page,
        limit: safeLimit,
        clienteId,
        desde,
        cursorId,
        hasta,
        ids,
        frecuencia,
        excluirEstado,
      },
      req.user,
    );
  }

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
  getIdsAutorizados(@Request() req: RequestConUsuario) {
    return this.loansService.idsAutorizadosParaCopia(req.user);
  }

  @Get('export')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.CONTADOR,
  )
  @ApiOperation({
    summary: 'Exportar listado de préstamos y cartera en Excel o PDF',
  })
  @ApiQuery({ name: 'format', enum: ['excel', 'pdf'], required: true })
  @ApiQuery({ name: 'estado', required: false })
  @ApiQuery({ name: 'ruta', required: false })
  @ApiQuery({ name: 'search', required: false })
  @HttpCode(HttpStatus.OK)
  async exportLoans(
    @Res() res: Response,
    @Query('format', new DefaultValuePipe('excel')) format: 'excel' | 'pdf',
    @Query('estado') estado?: string,
    @Query('ruta') ruta?: string,
    @Query('search') search?: string,
    @Query('frecuencia') frecuencia?: string,
  ) {
    const result = await this.loansService.exportLoans(format, {
      estado,
      ruta,
      search,
      frecuencia,
    });
    res.setHeader('Content-Type', result.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.filename}"`,
    );
    res.send(result.data);
  }

  // Esta ruta tiene que declararse ANTES que @Get(':id'): Nest empareja por
  // orden de declaracion, asi que estando despues era `:id` quien se quedaba
  // con "reprogramaciones-pendientes" y el endpoint respondia "Prestamo no
  // encontrado". Estuvo inalcanzable desde que se escribio.
  /**
   * Las cuotas de VARIOS prestamos en una peticion.
   *
   * Va declarada ANTES de `@Get(':id')` por lo mismo que avisa el comentario de abajo: Nest
   * empareja por orden, y puesta despues seria `:id` quien se quedaria con "cuotas".
   *
   * El motivo de que exista esta medido: el tablero pedia 104 veces `GET /loans/:id/cuotas`,
   * una por prestamo, y eso solo agotaba el limite de peticiones del servidor.
   */
  @Get('cuotas')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
    RolUsuario.CONTADOR,
    RolUsuario.PUNTO_DE_VENTA,
  )
  @ApiOperation({
    summary: 'Cuotas de varios prestamos en una sola peticion',
    description:
      'Recibe los ids separados por coma (?ids=a,b,c) y devuelve { [prestamoId]: Cuota[] }.',
  })
  @ApiQuery({
    name: 'ids',
    required: true,
    description: 'Ids separados por coma',
  })
  async getCuotasDeVarios(
    @Query('ids') ids: string,
    @Request() req: RequestConUsuario,
  ) {
    const lista = String(ids || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);

    // Un tope explicito: sin el, una URL larga podria pedir las cuotas de miles de creditos
    // en una sola consulta. 300 cubre de sobra el caso real (la descarga offline baja 200).
    if (lista.length > 300) {
      throw new BadRequestException(
        'Demasiados creditos en una sola peticion: maximo 300.',
      );
    }

    return this.loansService.getCuotasDeVariosPrestamos(lista, req.user);
  }

  @Get('reprogramaciones-pendientes')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
  )
  @ApiOperation({ summary: 'Listar solicitudes de reprogramación pendientes' })
  @ApiQuery({
    name: 'estado',
    required: false,
    enum: ['PENDIENTE', 'APROBADO', 'RECHAZADO', 'TODOS'],
  })
  async listarReprogramacionesPendientes(
    @Query('estado') estado: string | undefined,
    @Request() req: RequestConUsuario,
  ) {
    return this.loansService.listarReprogramacionesPendientes(
      estado,
      req?.user,
    );
  }
  @Get(':id/contrato')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.PUNTO_DE_VENTA,
    RolUsuario.COBRADOR,
    RolUsuario.CONTADOR,
  )
  @ApiOperation({ summary: 'Exportar contrato de crédito de artículo en PDF' })
  @ApiQuery({ name: 'format', enum: ['pdf'], required: false })
  @HttpCode(HttpStatus.OK)
  async exportContrato(
    @Res() res: Response,
    @Param('id') id: string,
    @Query('format', new DefaultValuePipe('pdf')) format: 'pdf',
    @Request() req: RequestConUsuario,
  ) {
    if (format !== 'pdf') {
      throw new BadRequestException('Formato no soportado');
    }

    try {
      const result = await this.loansService.generarContrato(id, req.user);
      res.setHeader('Content-Type', result.contentType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${result.filename}"`,
      );
      res.send(result.data);
    } catch (e) {
      console.error(
        'PDF GENERATION ERROR: ' + mensajeDeError(e),
        pilaDeError(e),
      );
      throw e;
    }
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
  @ApiOperation({
    summary: 'Obtener un préstamo por ID',
    description: 'Obtiene los detalles completos de un préstamo específico',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Préstamo encontrado',
    schema: {
      example: {
        id: 'cl67qg5e80001c8ibw3d2q7p8',
        numeroPrestamo: 'PRES-000001',
        clienteId: 'cl67qg5e80001c8ibw3d2q7p8',
        // ... más campos
      },
    },
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Préstamo no encontrado',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'No autorizado',
  })
  @ApiParam({
    name: 'id',
    description: 'ID del préstamo',
    example: 'cl67qg5e80001c8ibw3d2q7p8',
  })
  async getLoanById(
    @Param('id') id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.loansService.getLoanById(id, req.user);
  }

  @Get(':id/archived')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.CONTADOR,
  )
  @ApiOperation({
    summary: 'Obtener un préstamo archivado por ID',
    description:
      'Obtiene los detalles de un préstamo incluso si está eliminado (soft delete).',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Préstamo encontrado',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Préstamo no encontrado',
  })
  @ApiParam({
    name: 'id',
    description: 'ID del préstamo',
  })
  async getArchivedLoanById(@Param('id') id: string) {
    return this.loansService.getLoanByIdIncludingArchived(id);
  }

  @Get(':id/cuotas')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
    RolUsuario.CONTADOR,
    RolUsuario.PUNTO_DE_VENTA,
  )
  @ApiOperation({
    summary: 'Obtener cuotas de un préstamo',
    description: 'Obtiene todas las cuotas asociadas a un préstamo específico',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Lista de cuotas obtenida exitosamente',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Préstamo no encontrado',
  })
  @ApiParam({
    name: 'id',
    description: 'ID del préstamo',
    example: 'cl67qg5e80001c8ibw3d2q7p8',
  })
  async getLoanCuotas(
    @Param('id') id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.loansService.getLoanCuotas(id, req.user);
  }

  @Post('simular')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.COBRADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.PUNTO_DE_VENTA,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Simular el plan de cuotas sin guardar',
    description:
      'Proyecta interés, total y cuotas con la misma fórmula que la creación real. Solo lectura: no persiste nada.',
  })
  async simularPlan(@Body() body: SimularCreditoDto) {
    return this.loansService.simularCredito({
      tipoAmortizacion: body?.tipoAmortizacion,
      monto: Number(body?.monto) || 0,
      tasaInteres: Number(body?.tasaInteres) || 0,
      cantidadCuotas: Number(body?.cantidadCuotas) || 0,
      plazoMeses: Number(body?.plazoMeses) || 0,
      frecuenciaPago: body?.frecuenciaPago,
      fechaInicio: body?.fechaInicio,
      tipoPrestamo: body?.tipoPrestamo,
      cuotaInicial: Number(body?.cuotaInicial) || 0,
    });
  }

  @Post()
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.COBRADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.PUNTO_DE_VENTA,
  )
  @UsePipes(new ValidationPipe({ transform: true }))
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Crear un nuevo préstamo',
    description:
      'Crea un nuevo préstamo (en efectivo o por artículo) con cuotas automáticas',
  })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Préstamo creado exitosamente',
    schema: {
      example: {
        id: 'cl67qg5e80001c8ibw3d2q7p8',
        numeroPrestamo: 'PRES-000001',
        mensaje: 'Préstamo creado exitosamente. Pendiente de aprobación.',
        requiereAprobacion: true,
        // ... más campos
      },
    },
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Datos inválidos o validación fallida',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'No autorizado',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Cliente o producto no encontrado',
  })
  @ApiBody({
    type: CreateLoanDto,
    description: 'Datos para crear el préstamo',
    examples: {
      'Préstamo en efectivo': {
        value: {
          clienteId: 'cl67qg5e80001c8ibw3d2q7p8',
          tipoPrestamo: 'EFECTIVO',
          monto: 1000000,
          tasaInteres: 10,
          tasaInteresMora: 2,
          plazoMeses: 12,
          frecuenciaPago: 'QUINCENAL',
          fechaInicio: '2024-01-01',
          notas: 'Préstamo para negocios',
        },
      },
      'Crédito por artículo': {
        value: {
          clienteId: 'cl67qg5e80001c8ibw3d2q7p8',
          productoId: 'cl67qg5e80001c8ibw3d2q7p8',
          precioProductoId: 'cl67qg5e80001c8ibw3d2q7p8',
          tipoPrestamo: 'ARTICULO',
          monto: 1500000,
          tasaInteres: 0,
          tasaInteresMora: 2,
          plazoMeses: 6,
          frecuenciaPago: 'MENSUAL',
          fechaInicio: '2024-01-01',
          cuotaInicial: 300000,
          notas: 'Televisor Samsung 55"',
        },
      },
    },
  })
  async createLoan(
    @Body() createLoanDto: CreateLoanDto,
    @Request() req: RequestConUsuario,
  ) {
    // Obtener usuario del request (JWT)
    const usuarioId = req.user.id;

    // Validar que el usuario existe y está activo
    if (!usuarioId) {
      throw new UnauthorizedException('Usuario no autenticado');
    }

    if (
      req.user.rol === RolUsuario.PUNTO_DE_VENTA &&
      createLoanDto.tipoPrestamo !== TipoPrestamoDto.ARTICULO
    ) {
      throw new ForbiddenException(
        'Punto de Venta solo puede crear créditos de artículo.',
      );
    }

    // Asignar creador automáticamente desde el JWT
    const datosConCreador = {
      ...createLoanDto,
      creadoPorId: usuarioId,
    };

    return this.loansService.createLoan(datosConCreador);
  }

  @Post(':id/approve')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Aprobar un préstamo',
    description:
      'Aprueba un préstamo pendiente de aprobación, cambiando su estado a ACTIVO',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Préstamo aprobado exitosamente',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Préstamo no encontrado',
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'El préstamo no está pendiente de aprobación',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'No autorizado',
  })
  @ApiParam({
    name: 'id',
    description: 'ID del préstamo a aprobar',
    example: 'cl67qg5e80001c8ibw3d2q7p8',
  })
  @ApiBody({
    description: 'Datos para aprobar el préstamo',
    schema: {
      type: 'object',
      properties: {
        aprobadoPorId: {
          type: 'string',
          description:
            'ID del usuario que aprueba (se obtiene automáticamente del JWT)',
          example: 'cl67qg5e80001c8ibw3d2q7p8',
        },
      },
    },
  })
  async approveLoan(
    @Param('id') id: string,
    @Request() req: RequestConUsuario,
  ) {
    // Obtener usuario del request (JWT)
    const aprobadoPorId = req.user.id;

    return this.loansService.approveLoan(id, aprobadoPorId, req.user.rol);
  }

  @Post(':id/reject')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Rechazar un préstamo',
    description: 'Rechaza un préstamo pendiente de aprobación',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Préstamo rechazado exitosamente',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Préstamo no encontrado',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'No autorizado',
  })
  @ApiParam({
    name: 'id',
    description: 'ID del préstamo a rechazar',
    example: 'cl67qg5e80001c8ibw3d2q7p8',
  })
  @ApiBody({
    description: 'Datos para rechazar el préstamo',
    schema: {
      type: 'object',
      properties: {
        rechazadoPorId: {
          type: 'string',
          description:
            'ID del usuario que rechaza (se obtiene automáticamente del JWT)',
          example: 'cl67qg5e80001c8ibw3d2q7p8',
        },
        motivo: {
          type: 'string',
          description: 'Motivo del rechazo',
          example: 'Cliente con historial crediticio deficiente',
          // required: false
        },
      },
    },
  })
  async rejectLoan(
    @Param('id') id: string,
    @Body() body: { motivo?: string },
    @Request() req: RequestConUsuario,
  ) {
    // Obtener usuario del request (JWT)
    const rechazadoPorId = req.user.id;

    return this.loansService.rejectLoan(
      id,
      rechazadoPorId,
      body.motivo,
      req.user.rol,
    );
  }

  @Delete(':id')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Eliminar un préstamo (marcar como eliminado)',
    description:
      'Marca un préstamo como eliminado (soft delete) cambiando su estado a PERDIDA',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Préstamo eliminado exitosamente',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Préstamo no encontrado',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'No autorizado',
  })
  @ApiParam({
    name: 'id',
    description: 'ID del préstamo a eliminar',
    example: 'cl67qg5e80001c8ibw3d2q7p8',
  })
  async deleteLoan(@Param('id') id: string, @Request() req: RequestConUsuario) {
    // Obtener usuario del request (JWT)
    const userId = req.user.id;

    return this.loansService.deleteLoan(id, userId, req.user.rol);
  }

  @Post(':id/simular-edicion')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Previsualizar cambios en las cuotas de un crédito existente',
  })
  async simularEdicion(
    @Param('id') id: string,
    @Body() cambios: UpdateLoanDto,
  ) {
    return this.loansService.simularEdicion(id, cambios);
  }

  @Post(':id/correccion-articulo-historico/simular')
  @Roles(RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Comparar importes de un crédito de artículo histórico sin modificarlo',
  })
  simularCorreccionArticulo(
    @Param('id') id: string,
    @Body() datos: SimularCorreccionArticuloHistoricoDto,
    @Request() req: RequestConUsuario,
  ) {
    return corregirArticuloHistorico(this.prisma, id, req.user, datos);
  }

  @Patch(':id/correccion-articulo-historico')
  @Roles(RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR)
  @ApiOperation({
    summary:
      'Confirmar una corrección histórica simulada y registrar su motivo',
  })
  confirmarCorreccionArticulo(
    @Param('id') id: string,
    @Body() datos: ConfirmarCorreccionArticuloHistoricoDto,
    @Request() req: RequestConUsuario,
  ) {
    return corregirArticuloHistorico(this.prisma, id, req.user, datos, datos);
  }

  @Post(':id/plan-administrativo/simular')
  @Roles(RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR)
  @HttpCode(HttpStatus.OK)
  simularPlanAdministrativo(
    @Param('id') id: string,
    @Body() datos: EditarPlanAdministrativoDto,
    @Request() req: RequestConUsuario,
  ) {
    return this.loansService.editarPlanAdministrativo(id, datos, req.user);
  }

  @Patch(':id/plan-administrativo')
  @Roles(RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR)
  confirmarPlanAdministrativo(
    @Param('id') id: string,
    @Body() datos: ConfirmarPlanAdministrativoDto,
    @Request() req: RequestConUsuario,
  ) {
    return this.loansService.editarPlanAdministrativo(
      id,
      datos,
      req.user,
      datos,
    );
  }

  @Post(':id/prorrogas/:extensionId/reversar-cargo')
  @Roles(RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR)
  @HttpCode(HttpStatus.OK)
  reversarCargoDeProrroga(
    @Param('id') id: string,
    @Param('extensionId') extensionId: string,
    @Body() datos: ReversarCargoProrrogaDto,
    @Request() req: RequestConUsuario,
  ) {
    return reversarCargoProrroga(
      this.prisma,
      id,
      extensionId,
      req.user,
      datos.motivo,
    );
  }

  @Patch(':id/cuotas/:cuotaId')
  @Roles(RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR)
  @HttpCode(HttpStatus.OK)
  @UsePipes(new ValidationPipe({ transform: true }))
  @ApiOperation({
    summary: 'Corregir la fecha de vencimiento de una cuota',
    description:
      'Corrección administrativa de la fecha de vencimiento de una cuota, con o sin historial: conserva la identidad de la cuota, sus pagos, prórrogas y cargos de mora. Recalcula el estado de la cuota y del crédito.',
  })
  corregirFechaCuota(
    @Param('id') id: string,
    @Param('cuotaId') cuotaId: string,
    @Body() datos: CorregirCuotaDto,
    @Request() req: RequestConUsuario,
  ) {
    return this.loansService.corregirFechaCuota(
      id,
      cuotaId,
      req.user.id,
      datos,
    );
  }

  @Patch(':id')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
  )
  @HttpCode(HttpStatus.OK)
  @UsePipes(new ValidationPipe({ transform: true }))
  @ApiOperation({
    summary: 'Actualizar un préstamo',
    description: 'Actualiza los datos editables de un préstamo existente',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Préstamo actualizado exitosamente',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Préstamo no encontrado',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'No autorizado',
  })
  @ApiParam({
    name: 'id',
    description: 'ID del préstamo a actualizar',
    example: 'cl67qg5e80001c8ibw3d2q7p8',
  })
  async updateLoan(
    @Param('id') id: string,
    // Antes esto era `updateData: any`, y sin un DTO el ValidationPipe global no tiene
    // contra que validar: este endpoint aceptaba cualquier cuerpo y lo pasaba al servicio
    // tal cual. `UpdateLoanDto` existia desde antes y NO tenia un solo consumidor.
    @Body() updateData: UpdateLoanDto,
    @Request() req: RequestConUsuario,
  ) {
    return this.loansService.updateLoan(
      id,
      updateData,
      req.user.id,
      req.user.rol,
    );
  }

  @Patch(':id/restore')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.COORDINADOR,
    RolUsuario.ADMIN,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Restaurar un préstamo eliminado',
    description: 'Restaura un préstamo previamente eliminado (soft delete)',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Préstamo restaurado exitosamente',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Préstamo no encontrado',
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'El préstamo no está eliminado',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'No autorizado',
  })
  @ApiParam({
    name: 'id',
    description: 'ID del préstamo a restaurar',
    example: 'cl67qg5e80001c8ibw3d2q7p8',
  })
  async restoreLoan(
    @Param('id') id: string,
    @Body() body: { motivo?: string },
    @Request() req: RequestConUsuario,
  ) {
    // Obtener usuario del request (JWT)
    const userId = req.user.id;

    return this.loansService.restoreLoan(
      id,
      { id: userId, rol: req.user.rol },
      body?.motivo,
    );
  }

  @Patch(':id/reabrir-cerrado')
  @Roles(RolUsuario.ADMIN, RolUsuario.SUPER_ADMINISTRADOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reabrir un crédito cerrado (pagado o incumplido)',
    description:
      'Reapertura administrativa autorizada con motivo: devuelve el crédito a ACTIVO/EN_MORA sin tocar pagos, cuotas ni asientos, para poder corregirlo con la edición del plan. Los créditos PERDIDA usan la restauración de archivados.',
  })
  async reabrirCreditoCerrado(
    @Param('id') id: string,
    @Body() body: { motivo?: string },
    @Request() req: RequestConUsuario,
  ) {
    return this.loansService.reabrirCreditoCerrado(
      id,
      req.user.id,
      body?.motivo,
      req.user.rol,
    );
  }

  @Post(':id/archive')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
  )
  @ApiOperation({
    summary: 'Archivar préstamo como pérdida y agregar cliente a blacklist',
  })
  @ApiParam({ name: 'id', description: 'ID del préstamo a archivar' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        motivo: { type: 'string', example: 'Impago reiterado' },
        notas: { type: 'string', example: 'Cliente no responde llamadas' },
      },
      required: ['motivo'],
    },
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Préstamo archivado exitosamente',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Préstamo no encontrado',
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'El préstamo ya está archivado',
  })
  async archiveLoan(
    @Param('id') id: string,
    @Body() body: { motivo: string; notas?: string },
    @Request() req: RequestConUsuario,
  ) {
    return this.loansService.archiveLoan(id, {
      motivo: body.motivo,
      notas: body.notas,
      archivarPorId: req.user.id,
      actorRol: req.user.rol,
    });
  }

  @Post('fix-interest-calculations')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR)
  @ApiOperation({
    summary: 'Corregir cálculos de intereses en préstamos existentes',
    description:
      'Ejecuta script de corrección masiva para préstamos con interés simple mal calculado',
  })
  async fixInterestCalculations() {
    return this.loansService.fixInterestCalculations();
  }

  // ─── ENDPOINTS DE MORA ────────────────────────────────────────────────────

  @Post('procesar-mora')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Procesar mora automática',
    description:
      'Marca cuotas vencidas, actualiza préstamos a EN_MORA y actualiza nivel de riesgo de clientes. ' +
      'Este proceso también se ejecuta automáticamente al arrancar el servidor.',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Proceso de mora ejecutado exitosamente',
    schema: {
      example: {
        cuotasVencidas: 5,
        prestamosEnMoraActualizados: 3,
        prestamosActivosRecuperados: 1,
        clientesRiesgoActualizado: 4,
        errores: [],
        procesadoEn: '2026-02-27T17:00:00.000Z',
      },
    },
  })
  async procesarMora() {
    return this.moraService.procesarMoraAutomatica();
  }

  @Get('mora/cliente/:clienteId')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
  )
  @ApiOperation({
    summary: 'Resumen de mora de un cliente',
    description:
      'Retorna días en mora, nivel de riesgo, etiqueta (Mínimo/Leve/Precaución/Moderado/Crítico) y montos vencidos del cliente.',
  })
  @ApiParam({ name: 'clienteId', description: 'ID del cliente' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Resumen de mora del cliente',
    schema: {
      example: {
        clienteId: 'abc123',
        diasEnMora: 12,
        nivelRiesgo: 'AMARILLO',
        etiqueta: 'Precaución',
        cuotasVencidas: 2,
        montoVencido: 150000,
      },
    },
  })
  async getResumenMoraCliente(
    @Param('clienteId') clienteId: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.moraService.getResumenMoraCliente(clienteId, req.user);
  }

  @Post('mora/repair-falsos-vencidos-hoy')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reparar falsos vencidos del día (Bogotá)',
    description:
      'Revierte cuotas marcadas como VENCIDA en el día actual (Bogotá) con montoPagado=0 a PENDIENTE ' +
      'y reactiva préstamos EN_MORA que queden sin cuotas VENCIDA. Útil para corregir falsos positivos por corte de fecha.',
  })
  @ApiQuery({ name: 'prestamoId', required: false, type: String })
  @ApiQuery({ name: 'dryRun', required: false, type: Boolean })
  async repararFalsosVencidosHoy(
    @Query('prestamoId') prestamoId?: string,
    @Query('dryRun', new DefaultValuePipe(false), ParseBoolPipe)
    dryRun?: boolean,
  ) {
    return this.moraService.repararFalsosVencidosHoy({ prestamoId, dryRun });
  }

  // ─────────────────────────────────────────────────────────────────────
  // GESTIÓN MORA — Asignar interés de mora manual
  // Crea Aprobacion + Auditoria + Notificación
  // ─────────────────────────────────────────────────────────────────────
  @Post(':id/asignar-mora')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
  )
  @ApiOperation({
    summary: 'Asignar interés de mora a un préstamo (requiere aprobación)',
  })
  async asignarMora(
    @Param('id') prestamoId: string,
    @Body()
    body: {
      montoInteres: number;
      diasGracia: number;
      comentarios?: string;
    },
    @Request() req: RequestConUsuario,
  ) {
    const usuarioId: string = req.user?.id;
    if (!usuarioId) throw new UnauthorizedException('Usuario no autenticado');

    // El cuerpo se comprueba aquí porque este `@Body()` no tiene DTO: el tipo
    // de arriba no valida nada en tiempo de ejecución. Sin esto, una mora sin
    // monto reventaba en `body.montoInteres.toLocaleString()` con un
    // `TypeError` y salía como 500 «Ocurrió un error inesperado» —medido en la
    // matriz de rutas, para los cuatro roles que pueden asignar mora—. El
    // importe pasa por la misma regla que el resto del dinero del sistema.
    const motivoDelMonto = porQueNoEsDinero(body?.montoInteres);
    if (motivoDelMonto) {
      throw new BadRequestException(
        `El monto del interés de mora ${motivoDelMonto}.`,
      );
    }
    if (!Number.isInteger(body?.diasGracia) || body.diasGracia < 0) {
      throw new BadRequestException(
        `Los días de gracia deben ser un número entero de cero o más (llegó ${String(body?.diasGracia)}).`,
      );
    }

    // Cargar el préstamo con datos del cliente
    const prestamo = await this.prisma.prestamo.findUnique({
      where: { id: prestamoId },
      include: {
        cliente: { select: { nombres: true, apellidos: true, dni: true } },
        ruta: { select: { supervisorId: true, coordinadorId: true } },
      },
    });
    if (!prestamo) throw new NotFoundException('Préstamo no encontrado');

    // Un supervisor solo asigna mora a créditos de las rutas que supervisa, y
    // el coordinador solo a las que coordina: el endpoint admite ambos roles
    // y sin estas comprobaciones podían cargar mora a préstamos ajenos.
    const rolActorMora = String(req.user?.rol || '').toUpperCase();
    if (
      rolActorMora === 'SUPERVISOR' &&
      prestamo.ruta?.supervisorId !== usuarioId
    ) {
      throw new ForbiddenException(
        'No tienes permiso para asignar mora a créditos de esta ruta.',
      );
    }
    if (
      rolActorMora === 'COORDINADOR' &&
      prestamo.ruta?.coordinadorId !== usuarioId
    ) {
      throw new ForbiddenException(
        'No tienes permiso para asignar mora a créditos de esta ruta.',
      );
    }

    const usuario = await this.prisma.usuario.findUnique({
      where: { id: usuarioId },
      select: { nombres: true, apellidos: true, rol: true },
    });
    const nombreUsuario = usuario
      ? `${usuario.nombres} ${usuario.apellidos}`
      : 'Usuario';
    const nombreCliente = prestamo.cliente
      ? `${prestamo.cliente.nombres} ${prestamo.cliente.apellidos}`
      : 'Cliente';

    // Calcular fecha límite de gracia
    const fechaLimite = new Date();
    fechaLimite.setDate(fechaLimite.getDate() + body.diasGracia);

    // 1. Crear solicitud de aprobación
    const aprobacion = await this.prisma.$transaction(async (tx) => {
      const creada = await tx.aprobacion.create({
        data: {
          tipoAprobacion: 'PRORROGA_PAGO' as TipoAprobacion, // reutilizamos tipo existente
          solicitadoPorId: usuarioId,
          referenciaId: prestamoId,
          tablaReferencia: 'Prestamo',
          montoSolicitud: body.montoInteres,
          datosSolicitud: {
            tipo: 'ASIGNAR_MORA',
            prestamoId,
            numeroPrestamo: prestamo.numeroPrestamo,
            cliente: nombreCliente,
            montoInteres: body.montoInteres,
            diasGracia: body.diasGracia,
            fechaLimite: formatBogotaOffsetIso(fechaLimite),
            comentarios: body.comentarios,
            saldoPendiente: Number(prestamo.saldoPendiente),
            asignadoPor: nombreUsuario,
            rolAsignador: usuario?.rol,
          },
        },
      });
      await auditarSolicitudAprobacion(tx, creada);
      return creada;
    });

    // 2. Registrar en auditoría
    await this.auditService.create({
      usuarioId,
      accion: 'ASIGNAR_MORA',
      entidad: 'Prestamo',
      entidadId: prestamoId,
      datosNuevos: {
        aprobacionId: aprobacion.id,
        montoInteres: body.montoInteres,
        diasGracia: body.diasGracia,
        cliente: nombreCliente,
        prestamo: prestamo.numeroPrestamo,
        comentarios: body.comentarios,
      },
      metadata: { endpoint: `POST /loans/${prestamoId}/asignar-mora` },
    });

    // 3. Notificar a aprobadores (interna + push)
    await this.notificacionesService.notifyApprovers({
      titulo: 'Mora asignada — Requiere aprobacion',
      mensaje: `${nombreUsuario} asignó $${body.montoInteres.toLocaleString('es-CO')} de mora al préstamo ${prestamo.numeroPrestamo} (${nombreCliente}). Plazo: ${body.diasGracia} días. Requiere aprobación.`,
      tipo: 'ALERTA',
      entidad: 'Aprobacion',
      entidadId: aprobacion.id,
      metadata: {
        tipoAprobacion: 'PRORROGA_PAGO',
        tipo: 'ASIGNAR_MORA',
        prestamoId,
        montoInteres: body.montoInteres,
        diasGracia: body.diasGracia,
        cliente: nombreCliente,
        asignadoPor: nombreUsuario,
      },
    });

    try {
      await this.notificacionesService.create({
        usuarioId,
        titulo: 'Solicitud enviada',
        mensaje:
          'Tu solicitud fue enviada con éxito y quedó pendiente de aprobación.',
        tipo: 'INFORMATIVO',
        entidad: 'Aprobacion',
        entidadId: aprobacion.id,
        metadata: {
          tipoAprobacion: 'PRORROGA_PAGO',
          tipo: 'ASIGNAR_MORA',
          prestamoId,
        },
      });
    } catch {
      // Es accesorio: si falla, la operacion principal ya quedo hecha
      // y se sigue con el valor por defecto.
    }

    // ⚡ Tiempo real: badge revisiones actualiza al instante
    this.notificacionesGateway.broadcastAprobacionesActualizadas({
      tipo: 'ASIGNAR_MORA',
      prestamoId,
      aprobacionId: aprobacion.id,
    });

    return {
      mensaje: 'Mora pendiente de aprobación creada exitosamente',
      aprobacionId: aprobacion.id,
      fechaLimite: formatBogotaOffsetIso(fechaLimite),
    };
  }

  // GESTIÓN VENCIDA — Prorrogar / Castigar / Dejar Quieto
  // Crea Aprobacion + Auditoria + Notificación
  // ─────────────────────────────────────────────────────────────────────
  @Post(':id/gestion-vencida')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.CONTADOR,
  )
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Procesar gestión sobre cuenta vencida' })
  async gestionarVencida(
    @Param('id') prestamoId: string,
    @Body()
    body: {
      decision: 'CASTIGAR' | 'PRORROGAR' | 'DEJAR_QUIETO';
      montoInteres?: number;
      diasGracia?: number;
      comentarios?: string;
    },
    @Request() req: RequestConUsuario,
  ) {
    const usuarioId: string = req.user?.id;
    if (!usuarioId) throw new UnauthorizedException('Usuario no autenticado');

    const prestamo = await this.prisma.prestamo.findUnique({
      where: { id: prestamoId },
      include: {
        cliente: true,
        ruta: { select: { supervisorId: true, coordinadorId: true } },
      },
    });
    if (!prestamo) throw new NotFoundException('Préstamo no encontrado');

    // Un supervisor solo gestiona cuentas vencidas de las rutas que
    // supervisa, y el coordinador solo las que coordina; el contador y la
    // oficina tienen alcance total.
    const rolActorVencida = String(req.user?.rol || '').toUpperCase();
    if (
      rolActorVencida === 'SUPERVISOR' &&
      prestamo.ruta?.supervisorId !== usuarioId
    ) {
      throw new ForbiddenException(
        'No tienes permiso para gestionar cuentas vencidas de esta ruta.',
      );
    }
    if (
      rolActorVencida === 'COORDINADOR' &&
      prestamo.ruta?.coordinadorId !== usuarioId
    ) {
      throw new ForbiddenException(
        'No tienes permiso para gestionar cuentas vencidas de esta ruta.',
      );
    }

    const usuario = await this.prisma.usuario.findUnique({
      where: { id: usuarioId },
      select: { nombres: true, apellidos: true, rol: true },
    });
    const nombreUsuario = usuario
      ? `${usuario.nombres} ${usuario.apellidos}`.trim()
      : 'Usuario';
    const nombreCliente = prestamo.cliente
      ? `${prestamo.cliente.nombres} ${prestamo.cliente.apellidos}`.trim()
      : 'Cliente';

    // Los nombres salen de `common/decisiones-cuenta-vencida`: este mapa local
    // decía «Prórroga», «Dejar quieto» y «Baja por pérdida», y las tres
    // pantallas que muestran la misma gestión usaban otros nombres. Además no
    // tenía `JURIDICO`, que sí existe en el DTO de reportes, así que el título
    // del aviso salía como «undefined — Juan Pérez (PRES-000012)».

    let cuotaId: string | null = null;
    if (body.decision === 'PRORROGAR') {
      const cuotaVencida = await this.prisma.cuota.findFirst({
        where: {
          prestamoId,
          estado: { in: ['VENCIDA', 'PENDIENTE'] },
        },
        orderBy: { numeroCuota: 'asc' },
      });
      cuotaId = cuotaVencida?.id || null;
    }

    const tipoAprobacion: TipoAprobacion =
      body.decision === 'CASTIGAR' ? 'BAJA_POR_PERDIDA' : 'PRORROGA_PAGO';

    const dias =
      Number(body.diasGracia || 0) > 0 ? Number(body.diasGracia) : 30;
    const nuevaFecha = new Date();
    nuevaFecha.setDate(nuevaFecha.getDate() + dias);

    const aprobacion = await this.prisma.$transaction(async (tx) => {
      const creada = await tx.aprobacion.create({
        data: {
          tipoAprobacion,
          solicitadoPorId: usuarioId,
          referenciaId: prestamoId,
          tablaReferencia: 'Prestamo',
          montoSolicitud: Number(prestamo.saldoPendiente),
          datosSolicitud: {
            tipo: 'GESTION_VENCIDA',
            decision: body.decision,
            prestamoId,
            cuotaId,
            numeroPrestamo: prestamo.numeroPrestamo,
            cliente: nombreCliente,
            clienteNombre: nombreCliente,
            saldoPendiente: Number(prestamo.saldoPendiente),
            montoInteres: Number(body.montoInteres || 0),
            diasGracia: body.decision === 'CASTIGAR' ? 0 : dias,
            fechaVencimientoOriginal: prestamo.fechaFin
              ? formatBogotaOffsetIso(new Date(prestamo.fechaFin))
              : undefined,
            nuevaFechaVencimiento:
              body.decision === 'PRORROGAR'
                ? formatBogotaOffsetIso(nuevaFecha)
                : undefined,
            comentarios: body.comentarios,
            gestionadoPor: nombreUsuario,
            rolGestor: usuario?.rol,
          },
        },
      });
      await auditarSolicitudAprobacion(tx, creada);
      return creada;
    });

    await this.auditService.create({
      usuarioId,
      accion: `GESTION_VENCIDA_${body.decision}`,
      entidad: 'Prestamo',
      entidadId: prestamoId,
      datosNuevos: {
        aprobacionId: aprobacion.id,
        decision: body.decision,
        cliente: nombreCliente,
        prestamo: prestamo.numeroPrestamo,
        montoInteres: Number(body.montoInteres || 0),
        diasGracia: body.decision === 'CASTIGAR' ? 0 : dias,
        comentarios: body.comentarios,
      },
      metadata: { endpoint: `POST /loans/${prestamoId}/gestion-vencida` },
    });

    // Salir de Cuentas Vencidas inmediatamente solo para PRORROGAR
    if (body.decision === 'PRORROGAR') {
      try {
        await this.prisma.prestamo.update({
          where: { id: prestamoId },
          data: { fechaFin: nuevaFecha },
        });
      } catch {
        // no interrumpir
      }
    }

    const rolesAutoAprobacion: string[] = [
      RolUsuario.ADMIN,
      RolUsuario.SUPER_ADMINISTRADOR,
      RolUsuario.COORDINADOR,
    ];
    if (usuario && rolesAutoAprobacion.includes(usuario.rol)) {
      try {
        if (tipoAprobacion === 'BAJA_POR_PERDIDA') {
          await this.prisma.aprobacion.update({
            where: { id: aprobacion.id },
            data: {
              estado: 'APROBADO',
              aprobadoPorId: usuarioId,
              revisadoEn: new Date(),
            },
          });
          await this.loansService.archiveLoan(prestamoId, {
            motivo: body.comentarios || 'Baja por pérdida (auto-aprobado)',
            archivarPorId: usuarioId,
          });
        } else {
          await this.approvalsService.approveItem(
            aprobacion.id,
            tipoAprobacion,
            usuarioId,
          );
        }

        return {
          mensaje: `Decisión de ${etiquetaDecision(body.decision)} aprobada y ejecutada automáticamente`,
          aprobacionId: aprobacion.id,
          decision: body.decision,
        };
      } catch (error) {
        console.error('Error auto-aprobando gestión vencida:', error);
      }
    }

    try {
      const msgPorDecision: Record<string, string> = {
        PRORROGAR: `${nombreUsuario} solicitó prorrogar el plan ${dias} días para el préstamo ${prestamo.numeroPrestamo} del cliente ${nombreCliente}.`,
        DEJAR_QUIETO: `${nombreUsuario} solicitó dejar en seguimiento el préstamo ${prestamo.numeroPrestamo} del cliente ${nombreCliente}.`,
        CASTIGAR: `${nombreUsuario} solicitó dar de baja por pérdida el préstamo ${prestamo.numeroPrestamo} del cliente ${nombreCliente}.`,
      };
      await this.notificacionesService.notifyApprovers({
        titulo: `${etiquetaDecision(body.decision)} — ${nombreCliente} (${prestamo.numeroPrestamo})`,
        mensaje:
          msgPorDecision[body.decision] ||
          `${nombreUsuario} solicitó ${accionDecision(body.decision)} para el préstamo ${prestamo.numeroPrestamo}.`,
        tipo: body.decision === 'CASTIGAR' ? 'WARNING' : 'INFO',
        entidad: 'Aprobacion',
        entidadId: aprobacion.id,
        metadata: {
          tipoAprobacion,
          tipo: 'GESTION_VENCIDA',
          decision: body.decision,
          prestamoId,
          cliente: nombreCliente,
          numeroPrestamo: prestamo.numeroPrestamo,
          saldoPendiente: Number(prestamo.saldoPendiente),
          diasGracia: body.decision === 'CASTIGAR' ? 0 : dias,
          montoInteres: Number(body.montoInteres || 0),
          gestionadoPor: nombreUsuario,
        },
      });
    } catch {
      // Es accesorio: si falla, la operacion principal ya quedo hecha
      // y se sigue con el valor por defecto.
    }

    try {
      await this.notificacionesService.create({
        usuarioId,
        titulo: `Solicitud de ${etiquetaDecision(body.decision)} enviada`,
        mensaje:
          'Tu solicitud fue enviada con éxito y quedó pendiente de aprobación.',
        tipo: 'INFORMATIVO',
        entidad: 'Aprobacion',
        entidadId: aprobacion.id,
        metadata: {
          tipoAprobacion,
          tipo: 'GESTION_VENCIDA',
          decision: body.decision,
          prestamoId,
        },
      });
    } catch {
      // Es accesorio: si falla, la operacion principal ya quedo hecha
      // y se sigue con el valor por defecto.
    }

    // ⚡ Tiempo real: notificar a todos los clientes conectados que hay una nueva revisión pendiente
    this.notificacionesGateway.broadcastAprobacionesActualizadas({
      tipo: 'GESTION_VENCIDA',
      decision: body.decision,
      prestamoId,
      aprobacionId: aprobacion.id,
    });

    return {
      mensaje: `Solicitud de ${etiquetaDecision(body.decision)} enviada a revisión`,
      aprobacionId: aprobacion.id,
      decision: body.decision,
    };
  }

  @Post(':id/reprogramacion')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
  )
  @ApiOperation({ summary: 'Solicitar reprogramación de cuota' })
  async solicitarReprogramacion(
    @Param('id') prestamoId: string,
    @Body() body: ReprogramarCuotaDto,
    @Request() req: RequestConUsuario,
  ) {
    const usuarioId: string = req.user?.id;
    if (!usuarioId) throw new UnauthorizedException('Usuario no autenticado');

    return this.loansService.solicitarReprogramacion({
      prestamoId,
      cuotaId: body.cuotaId,
      nuevaFecha: body.nuevaFecha,
      motivo: body.motivo,
      fechaOperativaRuta: body.fechaOperativaRuta,
      origenGestion: body.origenGestion,
      idempotencyKey: body.idempotencyKey,
      solicitadoPorId: usuarioId,
      actorRol: req.user.rol,
    });
  }

  @Patch('reprogramaciones/:id/aprobar')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Aprobar solicitud de reprogramación' })
  async aprobarReprogramacion(
    @Param('id') id: string,
    @Request() req: RequestConUsuario,
  ) {
    return this.loansService.aprobarReprogramacion(id, req.user.id, req.user);
  }

  @Patch('reprogramaciones/:id/rechazar')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rechazar solicitud de reprogramación' })
  async rechazarReprogramacion(
    @Param('id') id: string,
    @Body() body: { comentarios?: string },
    @Request() req: RequestConUsuario,
  ) {
    return this.loansService.rechazarReprogramacion(
      id,
      req.user.id,
      body.comentarios,
      req.user,
    );
  }
}
