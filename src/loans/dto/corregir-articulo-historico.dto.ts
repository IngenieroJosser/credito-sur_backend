import { IsInt, IsString, Length, Matches, Max, Min } from 'class-validator';
import { Transform, type TransformFnParams } from 'class-transformer';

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
}

export class ConfirmarCorreccionArticuloHistoricoDto extends SimularCorreccionArticuloHistoricoDto {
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
