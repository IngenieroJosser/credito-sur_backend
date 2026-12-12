import { ApiProperty } from '@nestjs/swagger';

export class RoutePerformanceDetail {
  @ApiProperty()
  id: string;

  @ApiProperty()
  ruta: string;

  @ApiProperty()
  cobrador: string;

  @ApiProperty()
  cobradorId: string;

  @ApiProperty()
  meta: number;

  @ApiProperty()
  recaudado: number;

  /**
   * El porcentaje de cumplimiento, o `null` si no es aplicable porque la meta
   * del periodo era cero. No se manda `0`: un «0 %» se lee en pantalla como
   * «no recaudo nada», que es lo contrario de «no habia nada que cobrar».
   */
  @ApiProperty({ type: Number, nullable: true })
  eficiencia: number | null;

  @ApiProperty()
  nuevosPrestamos: number;

  @ApiProperty()
  nuevosClientes: number;

  @ApiProperty()
  montoNuevosPrestamos: number;
}

export class OperationalMetrics {
  @ApiProperty()
  totalRecaudo: number;

  @ApiProperty()
  totalMeta: number;

  /** Igual que `eficiencia`: `null` si la meta total del periodo era cero. */
  @ApiProperty({ type: Number, nullable: true })
  porcentajeGlobal: number | null;

  @ApiProperty()
  totalPrestamosNuevos: number;

  @ApiProperty()
  totalAfiliaciones: number;

  /**
   * El promedio de las eficiencias de las rutas donde es aplicable, o `null`
   * si en ninguna lo era.
   */
  @ApiProperty({ type: Number, nullable: true })
  efectividadPromedio: number | null;

  @ApiProperty()
  totalMontoPrestamosNuevos: number;
}

export class OperationalReportResponse extends OperationalMetrics {
  @ApiProperty({ type: [RoutePerformanceDetail] })
  rendimientoRutas: RoutePerformanceDetail[];

  @ApiProperty()
  periodo: string;

  @ApiProperty()
  fechaInicio: Date;

  @ApiProperty()
  fechaFin: Date;
}
