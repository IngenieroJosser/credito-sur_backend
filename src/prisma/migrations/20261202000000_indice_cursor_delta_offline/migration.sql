-- Índice en la columna del cursor del delta offline.
--
-- La descarga incremental de la app del cobrador pide lotes ordenados por
-- "actualizadoEn" ascendente -el orden ES el cursor: si no es ascendente, el
-- delta no es un prefijo y el cursor salta filas-. Sin índice, cada lote hace
-- un Seq Scan de la tabla entera más un top-N heapsort.
--
-- Medido con EXPLAIN (ANALYZE, BUFFERS) en el entorno aislado contra el juego
-- de pruebas (5.000 clientes, 8.000 préstamos):
--
--   Prestamo, un lote de 100   sin índice 2,83 ms  →  con índice 0,38 ms
--     (Seq Scan 8.000 filas + sort)     (Index Scan, el sort desaparece)
--   Cliente, un lote de 500    sin índice 5,35 ms  →  con índice 2,47 ms
--
-- Y el delta PAGINA: los 8.000 préstamos son 80 lotes, así que sin índice son
-- 80 recorridos completos de la tabla. El coste sin índice crece con el total
-- de filas en cada lote; con índice, solo con el avance del cursor.
--
-- NOTA: CREATE INDEX CONCURRENTLY no puede correr dentro de una transacción, y
-- Prisma migrate corre así. Se usa CREATE INDEX normal, que bloquea escrituras
-- mientras construye: con los volúmenes actuales son milisegundos. Si alguna
-- tabla llegara a millones de filas, ejecutar a mano fuera de horario:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS ...
CREATE INDEX IF NOT EXISTS "Cliente_actualizadoEn_idx" ON "Cliente"("actualizadoEn");

CREATE INDEX IF NOT EXISTS "Prestamo_actualizadoEn_idx" ON "Prestamo"("actualizadoEn");
