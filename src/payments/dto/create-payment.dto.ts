import {
  IsString,
  IsNumber,
  IsOptional,
  IsEnum,
  IsDateString,
  IsIn,
  IsInt,
  IsBoolean,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { MetodoPago } from '@prisma/client';

export class CreatePaymentDto {
  @IsString()
  @IsOptional()
  clienteId?: string;

  @IsString()
  @IsOptional()
  prestamoId?: string;

  @IsString()
  @IsOptional()
  @Transform(({ value }) => value?.toString().trim())
  cobradorId?: string;

  @IsNumber({}, { message: 'montoTotal debe ser un número válido' })
  @Min(1, { message: 'montoTotal debe ser mayor a 0' })
  @Type(() => Number)
  @Transform(({ value }) => {
    if (typeof value === 'string') return parseFloat(value);
    return value;
  })
  montoTotal: number;

  @IsOptional()
  @Transform(({ value }) => value?.toString().toUpperCase())
  @IsEnum(MetodoPago, {
    message: 'metodoPago debe ser EFECTIVO o TRANSFERENCIA',
  })
  metodoPago?: MetodoPago;

  @IsDateString()
  @IsOptional()
  fechaPago?: string;

  @IsString()
  @IsOptional()
  numeroReferencia?: string;

  @IsString()
  @IsOptional()
  notas?: string;

  @IsString()
  @IsOptional()
  @Transform(({ value }) => value?.toString().trim())
  idempotencyKey?: string;

  @IsOptional()
  @Transform(({ value }) => value?.toString().toUpperCase())
  @IsIn(['PAGO', 'ABONO'], { message: 'tipoRegistro debe ser PAGO o ABONO' })
  tipoRegistro?: 'PAGO' | 'ABONO';

  @IsOptional()
  @IsInt({ message: 'cuotaNumeroEsperada debe ser un número entero' })
  @Type(() => Number)
  cuotaNumeroEsperada?: number;

  @IsOptional()
  @IsNumber({}, { message: 'montoCuotaEsperado debe ser un número válido' })
  @Min(1, { message: 'montoCuotaEsperado debe ser mayor a 0' })
  @Type(() => Number)
  montoCuotaEsperado?: number;

  @IsDateString()
  @IsOptional()
  fechaOperativaRuta?: string;

  @IsString()
  @IsOptional()
  @Transform(({ value }) => value?.toString().toUpperCase())
  @IsIn(['CIERRE_PENDIENTE'])
  origenGestion?: 'CIERRE_PENDIENTE';

  @IsString()
  @IsOptional()
  @Transform(({ value }) => value?.toString().trim())
  cuotaId?: string;

  @IsString()
  @IsOptional()
  @Transform(({ value }) => value?.toString().trim())
  rutaId?: string;

  /**
   * El dinero corresponde a una cuota que el plan no tiene: la tarjeta
   * física llevaba una cuota más de las registradas (típico en artículos
   * importados o corregidos a mano). El pago crea la cuota N+1 por el valor
   * de la última del plan —o `valorCuotaAdicional` si difiere— y el dinero
   * se aplica desde esa cuota en adelante, sin tocar el saldo de las
   * anteriores. Solo oficina, solo efectivo y solo artículos.
   */
  @IsOptional()
  @Transform(({ value }) =>
    value === 'true' || value === '1' ? true : value === 'false' || value === '0' ? false : value,
  )
  @IsBoolean({ message: 'cuotaAdicional debe ser verdadero o falso' })
  cuotaAdicional?: boolean;

  @IsOptional()
  @IsNumber({}, { message: 'valorCuotaAdicional debe ser un número válido' })
  @Min(1, { message: 'valorCuotaAdicional debe ser mayor a 0' })
  @Type(() => Number)
  @Transform(({ value }) => {
    if (typeof value === 'string') return parseFloat(value);
    return value;
  })
  valorCuotaAdicional?: number;
}
