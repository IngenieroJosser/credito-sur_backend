-- Escalar al volumen indicado. Ajustar \set antes de ejecutar.
-- Uso: psql ... -v NUM_CLIENTES=1000 -v NUM_CREDITOS=2000 -v CUOTAS_POR_CREDITO=24 -f escalar.sql

\timing on
\echo '=== LIMPIEZA ==='
DELETE FROM cuotas WHERE "prestamoId" IN (SELECT id FROM "Prestamo" WHERE "numeroPrestamo" LIKE 'TEST-%');
DELETE FROM "Prestamo" WHERE "numeroPrestamo" LIKE 'TEST-%';
DELETE FROM asignaciones_rutas WHERE "clienteId" IN (SELECT id FROM "Cliente" WHERE codigo LIKE 'TEST-%');
DELETE FROM "Cliente" WHERE codigo LIKE 'TEST-%';

\echo '=== INSERCIÓN CLIENTES ==='
INSERT INTO "Cliente" (id, codigo, dni, nombres, apellidos, telefono, "nivelRiesgo", "creadoPorId", "estadoAprobacion", "aprobadoPorId", "creadoEn", "actualizadoEn")
SELECT
  'TEST-CLI-' || lpad(n::text, 7, '0'),
  'TEST-' || lpad(n::text, 7, '0'),
  '900' || lpad(n::text, 7, '0'),
  'Cliente' || n, 'Prueba' || (n % 100), '300' || lpad(n::text, 7, '0'),
  CASE WHEN n%10=0 THEN 'ROJO'::"NivelRiesgo" WHEN n%5=0 THEN 'AMARILLO'::"NivelRiesgo" ELSE 'VERDE'::"NivelRiesgo" END,
  'admin-test-001', 'APROBADO'::"EstadoAprobacion", 'admin-test-001',
  NOW() - (n%365 || ' days')::interval, NOW() - (n%365 || ' days')::interval
FROM generate_series(1, :NUM_CLIENTES) n;

\echo '=== INSERCIÓN PRÉSTAMOS ==='
INSERT INTO "Prestamo" (id, "numeroPrestamo", "clienteId", "rutaId", "tipoPrestamo", monto, "interesTotal", "tasaInteres", "tasaInteresMora", "plazoMeses", "frecuenciaPago", "cantidadCuotas", "fechaInicio", "fechaFin", estado, "estadoAprobacion", "saldoPendiente", "totalPagado", "capitalPagado", "interesPagado", "creadoPorId", "aprobadoPorId", "cargaHistoricaEn", "soloPruebaHistorica", "creadoEn", "actualizadoEn")
SELECT
  'TEST-PRES-' || lpad(n::text, 7, '0'),
  'TEST-' || lpad(n::text, 7, '0'),
  'TEST-CLI-' || lpad(((n % :NUM_CLIENTES)+1)::text, 7, '0'),
  '00000000-0000-4000-8000-00000000000' || ((n%5)+1),
  'EFECTIVO', 1200000, 240000, 20, 2,
  :CUOTAS_POR_CREDITO, 'MENSUAL'::"FrecuenciaPago", :CUOTAS_POR_CREDITO,
  NOW() - ((200+(n%200)) || ' days')::interval,
  NOW() - ((200+(n%200)) || ' days')::interval + (:CUOTAS_POR_CREDITO*30 || ' days')::interval,
  CASE WHEN n%3=0 THEN 'EN_MORA'::"EstadoPrestamo" ELSE 'ACTIVO'::"EstadoPrestamo" END,
  'APROBADO'::"EstadoAprobacion",
  720000, 480000, 480000, 96000,
  'admin-test-001', 'admin-test-001',
  CASE WHEN n <= (:NUM_CREDITOS*0.4)::int THEN NOW() ELSE NULL END,
  false,
  NOW() - ((200+(n%200)) || ' days')::interval,
  NOW() - ((200+(n%200)) || ' days')::interval
FROM generate_series(1, :NUM_CREDITOS) n;

\echo '=== INSERCIÓN CUOTAS ==='
INSERT INTO cuotas (id, "prestamoId", "numeroCuota", "fechaVencimiento", monto, "montoCapital", "montoInteres", estado, "montoPagado", "fechaPago", "creadoEn", "actualizadoEn")
SELECT
  'TEST-CUO-' || lpad(p::text,7,'0') || '-' || lpad(c::text,3,'0'),
  'TEST-PRES-' || lpad(p::text,7,'0'),
  c,
  NOW() - ((200+(p%200)) || ' days')::interval + (c*30 || ' days')::interval,
  50000, 40000, 10000,
  CASE
    WHEN c <= (:CUOTAS_POR_CREDITO*0.4)::int THEN 'PAGADA'::"EstadoCuota"
    WHEN NOW() - ((200+(p%200)) || ' days')::interval + (c*30 || ' days')::interval < NOW()
         AND c <= (:CUOTAS_POR_CREDITO*0.6)::int THEN 'VENCIDA'::"EstadoCuota"
    ELSE 'PENDIENTE'::"EstadoCuota"
  END,
  CASE WHEN c <= (:CUOTAS_POR_CREDITO*0.4)::int THEN 50000 ELSE 0 END,
  CASE WHEN c <= (:CUOTAS_POR_CREDITO*0.4)::int
       THEN NOW() - ((200+(p%200)) || ' days')::interval + (c*30 || ' days')::interval
       ELSE NULL END,
  NOW(), NOW()
FROM generate_series(1, :NUM_CREDITOS) p
CROSS JOIN generate_series(1, :CUOTAS_POR_CREDITO) c;

\echo '=== RESUMEN ==='
SELECT
  (SELECT count(*) FROM "Cliente"  WHERE codigo LIKE 'TEST-%') AS clientes,
  (SELECT count(*) FROM "Prestamo" WHERE "numeroPrestamo" LIKE 'TEST-%') AS prestamos,
  (SELECT count(*) FROM cuotas     WHERE "prestamoId" LIKE 'TEST-%') AS cuotas,
  (SELECT count(*) FROM cuotas     WHERE "prestamoId" LIKE 'TEST-%' AND estado='VENCIDA') AS vencidas;

\echo '=== PLAN PASO 1 con índice (estado,fechaVencimiento) ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT count(*) FROM cuotas q JOIN "Prestamo" p ON p.id = q."prestamoId"
WHERE q.estado IN ('PENDIENTE','PARCIAL') AND q."fechaVencimiento" < NOW()
  AND p.estado IN ('ACTIVO','EN_MORA') AND p."eliminadoEn" IS NULL
  AND p."estadoAprobacion"='APROBADO' AND p."soloPruebaHistorica"=false;

\echo '=== PLAN PASO 4 con cursor (LIMIT 50) ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT c.id FROM "Cliente" c
WHERE c."enListaNegra"=false
  AND EXISTS (SELECT 1 FROM "Prestamo" p WHERE p."clienteId"=c.id AND p.estado IN ('ACTIVO','EN_MORA') AND p."eliminadoEn" IS NULL AND p."estadoAprobacion"='APROBADO' AND p."soloPruebaHistorica"=false)
ORDER BY c.id LIMIT 50;

\echo '=== PLAN PASO 4 sin cursor (carga total) ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT c.id FROM "Cliente" c
WHERE c."enListaNegra"=false
  AND EXISTS (SELECT 1 FROM "Prestamo" p WHERE p."clienteId"=c.id AND p.estado IN ('ACTIVO','EN_MORA') AND p."eliminadoEn" IS NULL AND p."estadoAprobacion"='APROBADO' AND p."soloPruebaHistorica"=false)
ORDER BY c.id;

\timing off
