-- Índice compuesto en Prestamo para el proceso de mora y los schedulers.
-- Cubre (eliminadoEn, estado, estadoAprobacion, soloPruebaHistorica) en una
-- sola pasada, evitando full scans al filtrar préstamos activos/en mora aprobados.
--
-- NOTA: CREATE INDEX CONCURRENTLY no puede ejecutarse dentro de una transacción
-- (que es como corre Prisma migrate). Se usa CREATE INDEX normal, que bloquea
-- escrituras brevemente. Con el volumen actual (<500 préstamos) el impacto es
-- de milisegundos. En producción con volúmenes grandes, ejecutar manualmente:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS ... (fuera del horario de operación).
CREATE INDEX IF NOT EXISTS "Prestamo_eliminadoEn_estado_estadoAprobacion_soloPruebaHistorica_idx"
  ON "Prestamo"("eliminadoEn", "estado", "estadoAprobacion", "soloPruebaHistorica");

-- Índice compuesto en Cuota para el Paso 1 del proceso de mora.
-- El updateMany de cuotas filtra por (estado, fechaVencimiento) juntos.
CREATE INDEX IF NOT EXISTS "cuotas_estado_fechaVencimiento_idx"
  ON "cuotas"("estado", "fechaVencimiento");
