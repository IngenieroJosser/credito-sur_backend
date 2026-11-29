-- =============================================================
-- MEDICIÓN DE RENDIMIENTO — Credisur
-- Ejecutar con \timing on para ver latencias reales
-- =============================================================
\timing on

\echo '=== CONTEO BASE ==='
SELECT
  (SELECT count(*) FROM "Prestamo" WHERE "eliminadoEn" IS NULL)       AS total_prestamos,
  (SELECT count(*) FROM "Cliente"  WHERE "eliminadoEn" IS NULL)       AS total_clientes,
  (SELECT count(*) FROM cuotas)                                        AS total_cuotas,
  (SELECT count(*) FROM "Prestamo" WHERE estado = 'ACTIVO'  AND "eliminadoEn" IS NULL) AS activos,
  (SELECT count(*) FROM "Prestamo" WHERE estado = 'EN_MORA' AND "eliminadoEn" IS NULL) AS en_mora,
  (SELECT count(*) FROM cuotas     WHERE estado = 'VENCIDA')           AS cuotas_vencidas,
  (SELECT count(*) FROM "Prestamo" WHERE "cargaHistoricaEn" IS NOT NULL AND "eliminadoEn" IS NULL) AS historicos,
  (SELECT count(*) FROM "Prestamo" WHERE "estadoAprobacion" = 'APROBADO' AND "soloPruebaHistorica" = false AND "eliminadoEn" IS NULL) AS aprobados_operativos;

\echo ''
\echo '=== PLAN PASO 1 (cuotas a marcar VENCIDA) ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT count(*) FROM cuotas q
JOIN "Prestamo" p ON p.id = q."prestamoId"
WHERE q.estado IN ('PENDIENTE','PARCIAL')
  AND q."fechaVencimiento" < NOW()
  AND p.estado IN ('ACTIVO','EN_MORA')
  AND p."eliminadoEn" IS NULL
  AND p."estadoAprobacion" = 'APROBADO'
  AND p."soloPruebaHistorica" = false;

\echo ''
\echo '=== PLAN PASO 2 (préstamos a EN_MORA) ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT count(*) FROM "Prestamo" p
WHERE p.estado = 'ACTIVO'
  AND p."eliminadoEn" IS NULL
  AND p."estadoAprobacion" = 'APROBADO'
  AND p."soloPruebaHistorica" = false
  AND EXISTS (SELECT 1 FROM cuotas c WHERE c."prestamoId" = p.id AND c.estado = 'VENCIDA');

\echo ''
\echo '=== PLAN PASO 4 primer lote (50 clientes con cursor) ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT c.id, c."nivelRiesgo", c."nivelMoraNotificado"
FROM "Cliente" c
WHERE c."enListaNegra" = false
  AND EXISTS (
    SELECT 1 FROM "Prestamo" p
    WHERE p."clienteId" = c.id
      AND p.estado IN ('ACTIVO','EN_MORA')
      AND p."eliminadoEn" IS NULL
      AND p."estadoAprobacion" = 'APROBADO'
      AND p."soloPruebaHistorica" = false
  )
ORDER BY c.id
LIMIT 50;

\echo ''
\echo '=== SIN cursor (carga total, patrón anterior) ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT c.id, c."nivelRiesgo", c."nivelMoraNotificado"
FROM "Cliente" c
WHERE c."enListaNegra" = false
  AND EXISTS (
    SELECT 1 FROM "Prestamo" p
    WHERE p."clienteId" = c.id
      AND p.estado IN ('ACTIVO','EN_MORA')
      AND p."eliminadoEn" IS NULL
      AND p."estadoAprobacion" = 'APROBADO'
      AND p."soloPruebaHistorica" = false
  )
ORDER BY c.id;

\echo ''
\echo '=== DASHBOARD: conteo mora SQL raw ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT count(*)::int AS total,
       COALESCE(SUM(p."saldoPendiente"), 0)::float8 AS monto
FROM "Prestamo" p
WHERE p."eliminadoEn" IS NULL
  AND p.estado IN ('ACTIVO', 'EN_MORA')
  AND (
    p.estado = 'EN_MORA'
    OR EXISTS (
      SELECT 1 FROM cuotas q
      WHERE q."prestamoId" = p.id
        AND q.estado IN ('PENDIENTE', 'PARCIAL', 'VENCIDA')
        AND q."fechaVencimiento" < NOW()
    )
  )
  AND EXISTS (
    SELECT 1 FROM cuotas q2
    WHERE q2."prestamoId" = p.id
      AND q2.estado IN ('PENDIENTE', 'PARCIAL', 'VENCIDA')
      AND COALESCE(q2."fechaVencimientoProrroga", q2."fechaVencimiento") < NOW()
  );

\echo ''
\echo '=== ÍNDICES EN Prestamo ==='
SELECT indexname, indexdef
FROM pg_indexes
WHERE tablename = 'Prestamo'
  AND indexname LIKE '%eliminadoEn%' OR indexname LIKE '%estado%'
ORDER BY indexname;

\echo ''
\echo '=== ÍNDICES EN cuotas ==='
SELECT indexname, indexdef
FROM pg_indexes
WHERE tablename = 'cuotas'
ORDER BY indexname;

\timing off
