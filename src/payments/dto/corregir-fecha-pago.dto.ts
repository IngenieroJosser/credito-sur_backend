import { IsString, Length, Matches } from 'class-validator';

export class CorregirFechaPagoDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  fechaPago!: string;

  @IsString()
  @Length(10, 500)
  motivo!: string;
}
