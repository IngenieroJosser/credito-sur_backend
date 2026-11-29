\timing on
\echo '=== CONTEO ==='
SELECT
  (SELECT count(*) FROM "Cliente"  WHERE codigo LIKE 'TEST-%') AS clientes,
  (SELECT count(*) FROM "Prestamo" WHERE "numeroPrestamo" LIKE 'TEST-%') AS prestamos,
  (SELECT count(*) FROM cuotas WHERE "prestamoId" LIKE 'TEST-%') AS cuotas,
  (SELECT count(*) FROM cuotas WHERE "prestamoId" LIKE 'TEST-%' AND estado='VENCIDA') AS vencidas,
  (SELECT count(*) FROM "Prestamo" WHERE "numeroPrestamo" LIKE 'TEST-%' AND "cargaHistoricaEn" IS NOT NULL) AS historicos;

\echo '=== PASO 1: cuotas a marcar vencidas (con índice compuesto) ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT count(*) FROM cuotas q
JOIN "Prestamo" p ON p.id = q."prestamoId"
WHERE q.estado IN ('PENDIENTE','PARCIAL')
  AND q."fechaVencimiento" < NOW()
  AND p.estado IN ('ACTIVO','EN_MORA')
  AND p."eliminadoEn" IS NULL
  AND p."estadoAprobacion" = 'APROBADO'
  AND p."soloPruebaHistorica" = false;

\echo '=== PASO 2: préstamos a EN_MORA (con índice compuesto) ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT count(*) FROM "Prestamo" p
WHERE p.estado = 'ACTIVO'
  AND p."eliminadoEn" IS NULL
  AND p."estadoAprobacion" = 'APROBADO'
  AND p."soloPruebaHistorica" = false
  AND EXISTS (SELECT 1 FROM cuotas c WHERE c."prestamoId"=p.id AND c.estado='VENCIDA');

\echo '=== PASO 4 CON cursor LIMIT 50 ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT c.id, c."nivelRiesgo", c."nivelMoraNotificado"
FROM "Cliente" c
WHERE c."enListaNegra" = false
  AND EXISTS (SELECT 1 FROM "Prestamo" p WHERE p."clienteId"=c.id AND p.estado IN ('ACTIVO','EN_MORA') AND p."eliminadoEn" IS NULL AND p."estadoAprobacion"='APROBADO' AND p."soloPruebaHistorica"=false)
ORDER BY c.id LIMIT 50;

\echo '=== PASO 4 SIN cursor (carga total en RAM) ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT c.id, c."nivelRiesgo", c."nivelMoraNotificado"
FROM "Cliente" c
WHERE c."enListaNegra" = false
  AND EXISTS (SELECT 1 FROM "Prestamo" p WHERE p."clienteId"=c.id AND p.estado IN ('ACTIVO','EN_MORA') AND p."eliminadoEn" IS NULL AND p."estadoAprobacion"='APROBADO' AND p."soloPruebaHistorica"=false)
ORDER BY c.id;

\echo '=== DASHBOARD mora SQL raw ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT count(*)::int, COALESCE(SUM(p."saldoPendiente"),0)::float8
FROM "Prestamo" p
WHERE p."eliminadoEn" IS NULL
  AND p.estado IN ('ACTIVO','EN_MORA')
  AND (p.estado='EN_MORA' OR EXISTS(SELECT 1 FROM cuotas q WHERE q."prestamoId"=p.id AND q.estado IN ('PENDIENTE','PARCIAL','VENCIDA') AND q."fechaVencimiento"<NOW()))
  AND EXISTS(SELECT 1 FROM cuotas q2 WHERE q2."prestamoId"=p.id AND q2.estado IN ('PENDIENTE','PARCIAL','VENCIDA') AND COALESCE(q2."fechaVencimientoProrroga",q2."fechaVencimiento")<NOW());

\timing off
