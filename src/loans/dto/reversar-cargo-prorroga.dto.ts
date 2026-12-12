import { IsString, MaxLength, MinLength } from 'class-validator';

export class ReversarCargoProrrogaDto {
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  motivo: string;
}
