-- =============================================================
-- GENERADOR DE DATOS SINTÉTICOS — Credisur
-- Parámetros: ajustar NUM_CLIENTES y NUM_CREDITOS abajo.
-- Solo para credito_sur_test. Nunca ejecutar en producción.
-- =============================================================

-- Verificar que no es producción
DO $$
BEGIN
  IF current_database() NOT IN ('credito_sur_test', 'fase3_pruebas') THEN
    RAISE EXCEPTION 'NEGADO: base actual = %. Solo credito_sur_test o fase3_pruebas.', current_database();
  END IF;
END $$;

-- Parámetros
\set NUM_CLIENTES 143
\set NUM_CREDITOS 139
\set CUOTAS_POR_CREDITO 21

-- Limpiar datos de pruebas anteriores (preserva usuario y rutas semilla)
DELETE FROM cuotas         WHERE "prestamoId" IN (SELECT id FROM "Prestamo" WHERE "numeroPrestamo" LIKE 'TEST-%');
DELETE FROM "Prestamo"     WHERE "numeroPrestamo" LIKE 'TEST-%';
DELETE FROM asignaciones_rutas WHERE "clienteId" IN (SELECT id FROM "Cliente" WHERE codigo LIKE 'TEST-%');
DELETE FROM "Cliente"      WHERE codigo LIKE 'TEST-%';

-- ── Clientes ──────────────────────────────────────────────────────────────
INSERT INTO "Cliente" (
  id, codigo, dni, nombres, apellidos, telefono,
  "nivelRiesgo", "creadoPorId", "estadoAprobacion", "aprobadoPorId",
  "creadoEn", "actualizadoEn"
)
SELECT
  'TEST-CLI-' || lpad(n::text, 6, '0'),
  'TEST-' || lpad(n::text, 6, '0'),
  '900' || lpad(n::text, 7, '0'),
  'Cliente' || n,
  'Prueba' || (n % 50),
  '300' || lpad(n::text, 7, '0'),
  CASE WHEN n % 10 = 0 THEN 'ROJO'::"NivelRiesgo"
       WHEN n % 5  = 0 THEN 'AMARILLO'::"NivelRiesgo"
       ELSE 'VERDE'::"NivelRiesgo" END,
  'admin-test-001',
  'APROBADO'::"EstadoAprobacion",
  'admin-test-001',
  NOW() - (n || ' days')::interval,
  NOW() - (n || ' days')::interval
FROM generate_series(1, :NUM_CLIENTES) AS n;

-- ── Asignaciones de ruta (round-robin entre las 5 rutas) ──────────────────
INSERT INTO asignaciones_rutas (id, "clienteId", "rutaId", activa, "ordenVisita", "creadoEn", "actualizadoEn")
SELECT
  'TEST-AR-' || lpad(n::text, 6, '0'),
  'TEST-CLI-' || lpad(n::text, 6, '0'),
  'ruta-test-00' || ((n % 5) + 1),
  true,
  (n % 100) + 1,
  NOW(),
  NOW()
FROM generate_series(1, :NUM_CLIENTES) AS n;

-- ── Préstamos ─────────────────────────────────────────────────────────────
-- 40% históricos (cargaHistoricaEn NOT NULL), 60% operativos
INSERT INTO "Prestamo" (
  id, "numeroPrestamo", "clienteId", "rutaId",
  "tipoPrestamo", monto, "interesTotal", "tasaInteres", "tasaInteresMora",
  "plazoMeses", "frecuenciaPago", "cantidadCuotas",
  "fechaInicio", "fechaFin",
  estado, "estadoAprobacion",
  "saldoPendiente", "totalPagado", "capitalPagado", "interesPagado",
  "creadoPorId", "aprobadoPorId",
  "cargaHistoricaEn", "soloPruebaHistorica",
  "creadoEn", "actualizadoEn"
)
SELECT
  'TEST-PRES-' || lpad(n::text, 6, '0'),
  'TEST-' || lpad(n::text, 6, '0'),
  -- round-robin sobre clientes TEST
  'TEST-CLI-' || lpad(((n % :NUM_CLIENTES) + 1)::text, 6, '0'),
  'ruta-test-00' || ((n % 5) + 1),
  'EFECTIVO',
  1200000,          -- monto
  240000,           -- interesTotal 20%
  20,               -- tasaInteres
  2,                -- tasaInteresMora
  :CUOTAS_POR_CREDITO,
  'MENSUAL'::"FrecuenciaPago",
  :CUOTAS_POR_CREDITO,
  NOW() - (200 + (n % 100) || ' days')::interval,
  NOW() - (200 + (n % 100) || ' days')::interval + (:CUOTAS_POR_CREDITO * 30 || ' days')::interval,
  CASE WHEN n % 3 = 0 THEN 'EN_MORA'::"EstadoPrestamo" ELSE 'ACTIVO'::"EstadoPrestamo" END,
  'APROBADO'::"EstadoAprobacion",
  720000,   -- saldoPendiente (60%)
  480000,   -- totalPagado (40%)
  480000,   -- capitalPagado
  96000,    -- interesPagado
  'admin-test-001',
  'admin-test-001',
  CASE WHEN n <= (:NUM_CREDITOS * 0.4)::int THEN NOW() ELSE NULL END,  -- 40% históricos
  false,
  NOW() - (200 + (n % 100) || ' days')::interval,
  NOW() - (200 + (n % 100) || ' days')::interval
FROM generate_series(1, :NUM_CREDITOS) AS n;

-- ── Cuotas (CUOTAS_POR_CREDITO por préstamo) ──────────────────────────────
-- 40% PAGADA, resto: mitad VENCIDA si ya pasó la fecha, resto PENDIENTE
INSERT INTO cuotas (
  id, "prestamoId", "numeroCuota", "fechaVencimiento",
  monto, "montoCapital", "montoInteres",
  estado, "montoPagado", "fechaPago",
  "creadoEn", "actualizadoEn"
)
SELECT
  'TEST-CUO-' || lpad(p::text, 6, '0') || '-' || lpad(c::text, 3, '0'),
  'TEST-PRES-' || lpad(p::text, 6, '0'),
  c,
  (NOW() - (200 + (p % 100) || ' days')::interval) + (c * 30 || ' days')::interval AS venc,
  57143,    -- monto cuota (1200000 / 21 ≈ 57143)
  45714,    -- capital
  11429,    -- interes
  CASE
    WHEN c <= (:CUOTAS_POR_CREDITO * 0.4)::int THEN 'PAGADA'::"EstadoCuota"
    WHEN (NOW() - (200 + (p % 100) || ' days')::interval) + (c * 30 || ' days')::interval < NOW()
         AND c <= (:CUOTAS_POR_CREDITO * 0.6)::int THEN 'VENCIDA'::"EstadoCuota"
    ELSE 'PENDIENTE'::"EstadoCuota"
  END,
  CASE WHEN c <= (:CUOTAS_POR_CREDITO * 0.4)::int THEN 57143 ELSE 0 END,
  CASE WHEN c <= (:CUOTAS_POR_CREDITO * 0.4)::int
       THEN (NOW() - (200 + (p % 100) || ' days')::interval) + (c * 30 || ' days')::interval
       ELSE NULL END,
  NOW(), NOW()
FROM generate_series(1, :NUM_CREDITOS) AS p
CROSS JOIN generate_series(1, :CUOTAS_POR_CREDITO) AS c;

-- ── Resumen ───────────────────────────────────────────────────────────────
SELECT
  'clientes='    || (SELECT count(*) FROM "Cliente"  WHERE codigo LIKE 'TEST-%')   ||
  ' prestamos='  || (SELECT count(*) FROM "Prestamo" WHERE "numeroPrestamo" LIKE 'TEST-%') ||
  ' cuotas='     || (SELECT count(*) FROM cuotas     WHERE "prestamoId" LIKE 'TEST-%') ||
  ' vencidas='   || (SELECT count(*) FROM cuotas     WHERE "prestamoId" LIKE 'TEST-%' AND estado = 'VENCIDA') AS resumen;
