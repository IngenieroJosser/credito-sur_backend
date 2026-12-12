import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class CorregirCuotaDto {
  @ApiPropertyOptional({
    description:
      'Nueva fecha de vencimiento de la cuota. Obligatoria si no se envía nuevaFechaPago.',
    example: '2026-03-15',
  })
  @IsDateString()
  @IsOptional()
  nuevaFechaVencimiento?: string;

  @ApiPropertyOptional({
    description:
      'Nueva fecha del abono registrado en la cuota. Solo aplica a cartera histórica importada (cuotas sin Pago real detrás); la fecha de un pago real se corrige en /payments/:id/fecha.',
    example: '2026-03-10',
  })
  @IsDateString()
  @IsOptional()
  nuevaFechaPago?: string;

  @ApiProperty({
    description: 'Motivo de la corrección administrativa',
    example: 'La cuota quedó registrada con la fecha del plan anterior.',
  })
  @IsString()
  @IsNotEmpty()
  motivo: string;
}
