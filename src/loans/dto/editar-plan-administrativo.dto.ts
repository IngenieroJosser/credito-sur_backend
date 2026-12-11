import { PickType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';
import { UpdateLoanDto } from './update-loan.dto';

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
  @Matches(/^([1-9][0-9]{0,9})$/)
  precioPactado?: string;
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
