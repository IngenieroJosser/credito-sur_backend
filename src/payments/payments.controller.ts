import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  Request,
  UseGuards,
  UseInterceptors,
  DefaultValuePipe,
  HttpCode,
  HttpStatus,
  Res,
  UploadedFile,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiOperation, ApiConsumes } from '@nestjs/swagger';
import { PaymentsService } from './payments.service';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { MetodoPago, RolUsuario } from '@prisma/client';
import { Response } from 'express';

import { RequestConUsuario } from '../common/types';
import { memoryStorage } from 'multer';
import { unoDeLosPermitidos } from '../common/texto.util';
import { CorregirFechaPagoDto } from './dto/corregir-fecha-pago.dto';
import { corregirFechaPago } from './corregir-fecha-pago';
import { PrismaService } from '../prisma/prisma.service';
import {
  codigoDeError,
  mensajeDeError,
  metaDeError,
  pilaDeError,
} from '../common/error.util';

@Controller('payments')
@UseGuards(JwtAuthGuard, RolesGuard)
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name);

  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly prisma: PrismaService,
  ) {}

  @Post()
  /*
   * Quien puede registrar un pago.
   *
   * No lo decia NADIE: este metodo no tenia `@Roles` y la clase tampoco, y
   * `RolesGuard` sin metadatos deja pasar —`if (!rolesRequeridos) return
   * true`—. O sea que cualquier usuario con sesion podia registrar un pago
   * sobre cualquier credito: tambien el CONTADOR y el PUNTO_DE_VENTA, que no
   * cobran (`AGENTS.md` raíz: costos y reportes el uno, ventas el otro).
   *
   * Y registrar un pago no es leer: baja la deuda de un cliente y mete
   * efectivo en una caja.
   *
   * La lista sale de medir quien lo usa de verdad en las pantallas:
   * `VistaCobrador` (cobrador), `SupervisorCobroView` y el detalle de cliente
   * del supervisor, y las dos pantallas de pagos del admin mas su vista de
   * ruta.
   *
   * El COORDINADOR si lo llama, y es un caso del negocio, no una gemela del
   * admin: muchos clientes no esperan al cobrador y van a pagar a la sede,
   * donde los recibe el coordinador. Su efectivo entra a CAJA-OFICINA
   * (`resolveCajaIngresoPago`) y el pago nace marcado con
   * `origenGestion: 'OFICINA'` (`origen-de-gestion.ts`), para que en la ruta se
   * vea que ese dinero lo tiene la oficina y el cobrador no lo pida ni lo
   * entregue al cierre.
   */
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.COBRADOR,
  )
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Registrar un pago',
    description:
      'Si metodoPago=TRANSFERENCIA, se debe adjuntar el campo "comprobante" (imagen) obligatoriamente.',
  })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('comprobante', {
      storage: memoryStorage(),
      fileFilter: (_req, file: Express.Multer.File, cb) => {
        // Soporte para más formatos de imagen comunes en móviles (webp, heic, heif)
        if (!file.originalname.match(/\.(jpg|jpeg|png|gif|webp|heic|heif)$/i)) {
          return cb(
            new BadRequestException(
              'El comprobante debe ser una imagen (JPG, PNG, WEBP, HEIC)',
            ),
            false,
          );
        }
        cb(null, true);
      },
      limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB máx para comprobantes
    }),
  )
  async create(
    @Body() createPaymentDto: CreatePaymentDto,
    @Request() req: RequestConUsuario,
    @UploadedFile() comprobante?: Express.Multer.File,
  ) {
    const dto = {
      ...createPaymentDto,
      prestamoId: createPaymentDto.prestamoId?.toString().trim(),
      clienteId: createPaymentDto.clienteId?.toString().trim(),
      cobradorId:
        createPaymentDto.cobradorId?.toString().trim() ||
        (req.user?.rol === RolUsuario.COBRADOR ? req.user?.id : undefined),
      montoTotal: Number(createPaymentDto.montoTotal),
      // Estos tres se normalizan con `unoDeLosPermitidos`, que ademas de subir a
      // mayusculas COMPRUEBA contra la lista y devuelve el tipo bueno. Antes era
      // `?.toString().toUpperCase()`, y ese cast tapaba que el resultado es
      // `string`, no el enum.
      //
      // El DTO ya hace la misma normalizacion con `@Transform` y luego valida
      // (`create-payment.dto.ts:38-42`, `61-64`, `81-84`), asi que en produccion llega
      // limpio; esto se conserva porque el controlador tambien se llama directo en las
      // pruebas, sin pipe.
      metodoPago: unoDeLosPermitidos(
        createPaymentDto.metodoPago,
        Object.values(MetodoPago),
      ),
      numeroReferencia: createPaymentDto.numeroReferencia?.toString().trim(),
      notas: createPaymentDto.notas?.toString(),
      fechaPago: createPaymentDto.fechaPago?.toString().trim(),
      idempotencyKey: createPaymentDto.idempotencyKey?.toString().trim(),
      tipoRegistro: unoDeLosPermitidos(createPaymentDto.tipoRegistro, [
        'PAGO',
        'ABONO',
      ] as const),
      cuotaNumeroEsperada:
        createPaymentDto.cuotaNumeroEsperada != null
          ? Number(createPaymentDto.cuotaNumeroEsperada)
          : undefined,
      montoCuotaEsperado:
        createPaymentDto.montoCuotaEsperado != null
          ? Number(createPaymentDto.montoCuotaEsperado)
          : undefined,
      cuotaId: createPaymentDto.cuotaId?.toString().trim(),
      rutaId: createPaymentDto.rutaId?.toString().trim(),
      fechaOperativaRuta: createPaymentDto.fechaOperativaRuta
        ?.toString()
        .trim(),
      origenGestion: unoDeLosPermitidos(createPaymentDto.origenGestion, [
        'CIERRE_PENDIENTE',
      ] as const),
    };

    if (
      !dto.cobradorId &&
      req.user?.rol === RolUsuario.COBRADOR &&
      req.user?.id
    ) {
      dto.cobradorId = req.user.id;
    }

    try {
      return await this.paymentsService.create(dto, comprobante, req.user);
    } catch (error) {
      this.logger.error(
        `[PaymentsController.create] Error registrando pago: ${mensajeDeError(error)}`,
        JSON.stringify({
          code: codigoDeError(error),
          meta: metaDeError(error),
          stack: pilaDeError(error),
          dto: {
            clienteId: dto?.clienteId,
            prestamoId: dto?.prestamoId,
            cuotaId: dto?.cuotaId,
            montoTotal: dto?.montoTotal,
            fechaOperativaRuta: dto?.fechaOperativaRuta,
            origenGestion: dto?.origenGestion,
            cuotaNumeroEsperada: dto?.cuotaNumeroEsperada,
            montoCuotaEsperado: dto?.montoCuotaEsperado,
            idempotencyKey: dto?.idempotencyKey,
          },
        }),
      );

      throw error;
    }
  }

  @Get()
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.CONTADOR,
    RolUsuario.COBRADOR,
  )
  findAll(
    @Query('prestamoId') prestamoId: string | undefined,
    @Query('clienteId') clienteId: string | undefined,
    @Query('rutaId') rutaId: string | undefined,
    @Query('cobradorId') cobradorId: string | undefined,
    @Query('fechaOperativa') fechaOperativa: string | undefined,
    @Query('fechaInicio') fechaInicio: string | undefined,
    @Query('fechaFin') fechaFin: string | undefined,
    @Query('metodoPago') metodoPago: string | undefined,
    @Query('search') search: string | undefined,
    @Query('page') page: string | undefined,
    @Query('limit') limit: string | undefined,
    @Request() req: RequestConUsuario,
    @Query('soloRevertidos') soloRevertidos?: string,
  ) {
    return this.paymentsService.findAll(
      {
        prestamoId,
        clienteId,
        rutaId,
        cobradorId,
        ...(soloRevertidos === 'true' ? { soloRevertidos: true } : {}),
        search: search?.trim() || undefined,
        fechaOperativa: /^\d{4}-\d{2}-\d{2}$/.test(String(fechaOperativa || ''))
          ? fechaOperativa
          : undefined,
        fechaInicio: /^\d{4}-\d{2}-\d{2}$/.test(String(fechaInicio || ''))
          ? fechaInicio
          : undefined,
        fechaFin: /^\d{4}-\d{2}-\d{2}$/.test(String(fechaFin || ''))
          ? fechaFin
          : undefined,
        metodoPago: metodoPago?.trim() || undefined,
        page: page ? parseInt(page, 10) : undefined,
        limit: limit ? parseInt(limit, 10) : undefined,
      },
      req?.user,
    );
  }

  @Get('export')
  @Roles(
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.ADMIN,
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.CONTADOR,
  )
  @HttpCode(HttpStatus.OK)
  async exportPayments(
    @Query('format') format: 'excel' | 'pdf',
    @Query('startDate', new DefaultValuePipe('')) startDate: string,
    @Query('endDate', new DefaultValuePipe('')) endDate: string,
    @Query('rutaId', new DefaultValuePipe('')) rutaId: string,
    @Query('prestamoId', new DefaultValuePipe('')) prestamoId: string,
    @Query('search', new DefaultValuePipe('')) search: string,
    @Query('metodoPago', new DefaultValuePipe('')) metodoPago: string,
    @Res() res: Response,
    @Request() req: RequestConUsuario,
  ) {
    const result = await this.paymentsService.exportPayments(
      {
        startDate: startDate || undefined,
        endDate: endDate || undefined,
        rutaId: rutaId || undefined,
        prestamoId: prestamoId || undefined,
        search: search || undefined,
        metodoPago: metodoPago || undefined,
      },
      format,
      req?.user,
    );
    res.setHeader('Content-Type', result.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.filename}"`,
    );
    res.send(result.data);
  }

  @Get('repair/candidates')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  findRepairCandidates(
    @Query('amount') amount?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('cliente') cliente?: string,
  ) {
    return this.paymentsService.findRepairCandidates({
      amount: amount ? Number(amount) : undefined,
      from,
      to,
      cliente,
    });
  }

  @Post('repair/revert/:pagoId')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  async revertPayment(
    @Param('pagoId') pagoId: string,
    @Body() body: { confirmPagoId?: string; motivo?: string },
    @Request() req: RequestConUsuario,
  ) {
    return this.paymentsService.revertPaymentForRepair({
      pagoId,
      confirmPagoId: body?.confirmPagoId,
      motivo: body?.motivo,
      actor: req?.user,
    });
  }

  @Patch(':id/fecha')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  @ApiOperation({
    summary: 'Corregir la fecha efectiva de un pago registrado',
    description:
      'Corrige Pago.fechaPago y el fechaPago de las cuotas que ese pago terminó de pagar. No mueve montos, caja ni asientos.',
  })
  corregirFechaPago(
    @Param('id') id: string,
    @Body() datos: CorregirFechaPagoDto,
    @Request() req: RequestConUsuario,
  ) {
    return corregirFechaPago(
      this.prisma,
      id,
      req.user,
      datos.fechaPago,
      datos.motivo,
    );
  }

  @Get(':id')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
    RolUsuario.COORDINADOR,
    RolUsuario.SUPERVISOR,
    RolUsuario.CONTADOR,
    RolUsuario.COBRADOR,
  )
  findOne(@Param('id') id: string, @Request() req: RequestConUsuario) {
    return this.paymentsService.findOne(id, req?.user);
  }

  @Post('reconcile/:pagoId')
  @Roles(RolUsuario.SUPER_ADMINISTRADOR, RolUsuario.ADMIN)
  async reconcilePayment(@Param('pagoId') pagoId: string) {
    return this.paymentsService.reconcilePayment(pagoId);
  }
}
