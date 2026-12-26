import { PickType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsDateString, IsIn, IsInt,
  IsOptional, IsString, IsUUID, Length, Matches, Max, Min, ValidateNested,
} from 'class-validator';
import { UpdateLoanDto } from './update-loan.dto';

/**
 * Corrección directa de la obligación de una cuota: nuevo capital,
 * interés y opcionalmente el cargo de mora/prórroga. Los pagos ya
 * recibidos se conservan; si el nuevo valor queda por debajo de lo
 * abonado, la diferencia se trata como excedente del cliente.
 */
export class CorreccionCuotaDto {
  @IsUUID()
  cuotaId!: string;

  @IsInt()
  @Min(0)
  @Max(999_999_999)
  montoCapital!: number;

  @IsInt()
  @Min(0)
  @Max(999_999_999)
  montoInteres!: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(999_999_999)
  montoInteresMora?: number;

  /**
   * Abonado registrado en la cuota, corregido. Solo aplica a cuotas de
   * cartera histórica importada (sin DetallePago detrás): los pagos reales
   * se corrigen por reversión, nunca reescribiendo el abonado.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(999_999_999)
  montoPagado?: number;
}

export class FechaCuotaDto {
  @IsUUID()
  cuotaId!: string;

  @IsOptional()
  @IsDateString({ strict: true }, { message: 'El vencimiento de la cuota no es una fecha válida.' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Indique el vencimiento con año, mes y día.' })
  nuevaFechaVencimiento?: string;

  @IsOptional()
  @IsDateString({ strict: true }, { message: 'La fecha del abono no es válida.' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Indique la fecha del abono con año, mes y día.' })
  nuevaFechaPago?: string;
}

export class EditarPlanAdministrativoDto extends PickType(UpdateLoanDto, [
  'monto', 'cuotaInicial', 'tasaInteres', 'plazoMeses', 'cantidadCuotas',
  'frecuenciaPago', 'tipoAmortizacion', 'version', 'notas',
] as const) {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  fechaInicio?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  fechaPrimerCobro?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  fechaSiguienteCuota?: string;

  @IsOptional()
  @IsString()
  @Matches(/^([1-9]\d{0,9})$/)
  precioPactado?: string;

  @IsOptional()
  @IsString()
  productoId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => CorreccionCuotaDto)
  correccionesCuotas?: CorreccionCuotaDto[];

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => FechaCuotaDto)
  fechasCuotas?: FechaCuotaDto[];

  /**
   * Corrección exclusivamente de calendario en créditos de carga
   * histórica: reescribe solo las fechas de vencimiento y el estado
   * derivado de cada cuota, conservando importes, abonos, pagos,
   * prórrogas y saldos. No admite cambios financieros.
   */
  @IsOptional()
  @IsBoolean()
  soloCalendario?: boolean;

  /**
   * Reconstrucción completa del plan en cartera histórica importada:
   * reemplaza todas las cuotas por el plan recién calculado y redistribuye
   * el abonado registrado en cascada, con la misma regla de la importación.
   * Solo aplica cuando ninguna cuota tiene pagos reales, prórrogas, cargos
   * de mora ni ajustes contables. No admite cambios de precio, inicial ni
   * método: esos se ajustan con la edición normal. La tasa de interés sí se
   * admite en EFECTIVO y el capital en EFECTIVO de carga histórica: el plan
   * se recalcula completo, el abonado se redistribuye en cascada y el saldo
   * se ajusta por el delta de capital e interés. El
   * plazo se admite y se persiste redondeado, derivado de cuotas y
   * frecuencia cuando no se envía.
   */
  @IsOptional()
  @IsBoolean()
  reconstruirPlan?: boolean;
}

export class ConfirmarPlanAdministrativoDto extends EditarPlanAdministrativoDto {
  @IsOptional()
  @IsBoolean()
  autorizaAjusteCartera?: boolean;

  @Matches(/^[a-f0-9]{64}$/)
  huella!: string;

  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Length(10, 500)
  motivo!: string;

  @IsIn(['CORRECCION', 'ACUERDO'])
  tipoCambio!: 'CORRECCION' | 'ACUERDO';
}

export class CalendarioArticuloDto extends PickType(EditarPlanAdministrativoDto, [
  'plazoMeses', 'cantidadCuotas', 'frecuenciaPago', 'fechaInicio', 'fechaPrimerCobro', 'fechaSiguienteCuota',
] as const) {}
