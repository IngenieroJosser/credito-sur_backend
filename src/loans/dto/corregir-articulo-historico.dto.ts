import { IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { Transform, Type, type TransformFnParams } from 'class-transformer';
import { CalendarioArticuloDto } from './editar-plan-administrativo.dto';

const MAX_PESOS = 9_999_999_999;

// El pipe global convierte '' y false en 0. Un cero histórico debe ser explícito.
const valorOriginal = ({ obj, key }: TransformFnParams): unknown => obj[key];

export class SimularCorreccionArticuloHistoricoDto {
  @Transform(valorOriginal)
  @IsInt()
  @Min(1)
  @Max(MAX_PESOS)
  precio!: number;

  @Transform(valorOriginal)
  @IsInt()
  @Min(0)
  @Max(MAX_PESOS)
  inicial!: number;

  @Transform(valorOriginal)
  @IsInt()
  @Min(0)
  @Max(MAX_PESOS)
  abonosPosterioresALaInicial!: number;

  @IsOptional()
  @IsString()
  @MaxLength(3000)
  notas?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CalendarioArticuloDto)
  calendario?: CalendarioArticuloDto;

  @IsOptional()
  @IsInt()
  @Min(1)
  version?: number;
}

export class ConfirmarCorreccionArticuloHistoricoDto extends SimularCorreccionArticuloHistoricoDto {
  @IsOptional()
  @IsIn(['CORRECCION'])
  tipoCambio?: 'CORRECCION';

  @Transform(valorOriginal)
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  huella!: string;

  @Transform(params => {
    const valor = valorOriginal(params);
    return typeof valor === 'string' ? valor.trim() : valor;
  })
  @IsString()
  @Length(10, 500)
  motivo!: string;
}
