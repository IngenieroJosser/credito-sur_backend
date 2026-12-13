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

-- ── Parámetros ───────────────────────────────────────────────────────────────
--
-- Se pueden fijar desde fuera, que es lo que hace falta para el juego grande:
--
--     psql -v NUM_CLIENTES=5000 -v NUM_CREDITOS=8000 -f scripts/generar-sinteticos.sql
--
-- Sin `-v` valen los de abajo, que reproducen el tamaño de la base de pruebas
-- tal como estaba. El `\if :{?VAR}` es lo que respeta lo que venga de fuera:
-- un `\set` a secas lo sobrescribiría y el `-v` no serviría para nada.
\if :{?NUM_CLIENTES}
\else
  \set NUM_CLIENTES 143
\endif
\if :{?NUM_CREDITOS}
\else
  \set NUM_CREDITOS 139
\endif
\if :{?CUOTAS_POR_CREDITO}
\else
  \set CUOTAS_POR_CREDITO 21
\endif

-- Cuántas cuotas de cada crédito están pagadas (el 40% de arriba). De aquí
-- sale el número de pagos: NUM_CREDITOS x CUOTAS_PAGADAS.
\set CUOTAS_PAGADAS 8

-- Limpiar datos de pruebas anteriores (preserva usuario y rutas semilla)
-- El orden importa: las lineas antes de los asientos, los detalles antes de
-- los pagos, y los pagos antes de las cuotas a las que apuntan.
DELETE FROM asientos_lineas    WHERE "journalEntryId" LIKE 'TEST-ASI-%';
DELETE FROM asientos_contables WHERE id LIKE 'TEST-ASI-%';
DELETE FROM detalles_pago      WHERE "pagoId" LIKE 'TEST-PAGO-%';
DELETE FROM "Pago"             WHERE id LIKE 'TEST-PAGO-%';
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
-- `cobradorId` es NOT NULL y este INSERT no lo ponía: el script fallaba aquí,
-- o sea que tal como estaba no se podía correr de principio a fin.
INSERT INTO asignaciones_rutas (id, "clienteId", "rutaId", "cobradorId", activa, "ordenVisita", "creadoEn", "actualizadoEn")
SELECT
  'TEST-AR-' || lpad(n::text, 6, '0'),
  'TEST-CLI-' || lpad(n::text, 6, '0'),
  '00000000-0000-4000-8000-00000000000' || ((n % 5) + 1),
  'cobrador-test-001',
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
  '00000000-0000-4000-8000-00000000000' || ((n % 5) + 1),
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

-- ── Pagos ─────────────────────────────────────────────────────────────────
--
-- Uno por cada cuota PAGADA, que es lo que hace que la cuota y el pago cuenten
-- la misma historia. Con 8.000 creditos y 8 cuotas pagadas salen 64.000 pagos.
--
-- `rutaId` se deja NULL salvo en los pagos de los ultimos 15 dias, A PROPOSITO:
-- es como esta en produccion. La columna se anadio sin relleno, asi que solo
-- la traen los pagos nuevos, y cualquier consulta que filtre por ella esconde
-- el dinero de los dias viejos. Rellenarla aqui al 100% escondería justamente
-- el defecto que hay que poder reproducir.
INSERT INTO "Pago" (
  id, "numeroPago", "idempotencyKey", "clienteId", "prestamoId", "cobradorId",
  "rutaId", "fechaPago", "montoTotal", "metodoPago", "tipoRegistro",
  "fechaOperativaRuta", "origenGestion", "creadoEn", "actualizadoEn",
  "estadoSincronizacion"
)
SELECT
  'TEST-PAGO-' || lpad(p::text, 6, '0') || '-' || lpad(c::text, 3, '0'),
  'TEST-PG-'   || lpad(p::text, 6, '0') || '-' || lpad(c::text, 3, '0'),
  'TEST-IDEM-' || lpad(p::text, 6, '0') || '-' || lpad(c::text, 3, '0'),
  'TEST-CLI-'  || lpad(((p % :NUM_CLIENTES) + 1)::text, 6, '0'),
  'TEST-PRES-' || lpad(p::text, 6, '0'),
  'cobrador-test-001',
  CASE WHEN fecha.f > NOW() - interval '15 days'
       THEN '00000000-0000-4000-8000-00000000000' || ((p % 5) + 1) ELSE NULL END,
  fecha.f,
  57143,
  CASE WHEN p % 7 = 0 THEN 'TRANSFERENCIA'::"MetodoPago" ELSE 'EFECTIVO'::"MetodoPago" END,
  'PAGO'::"TipoRegistroPago",
  to_char(fecha.f, 'YYYY-MM-DD'),
  'RUTA',
  fecha.f, fecha.f,
  'SINCRONIZADO'::"EstadoSincronizacion"
FROM generate_series(1, :NUM_CREDITOS) AS p
CROSS JOIN generate_series(1, :CUOTAS_PAGADAS) AS c
CROSS JOIN LATERAL (
  SELECT (NOW() - (200 + (p % 100) || ' days')::interval)
         + (c * 30 || ' days')::interval AS f
) AS fecha;

-- Detalle de cada pago contra su cuota: capital e interes por separado.
INSERT INTO detalles_pago (
  id, "pagoId", "cuotaId", monto, "montoCapital", "montoInteres",
  "montoInteresMora", "creadoEn"
)
SELECT
  'TEST-DET-'  || lpad(p::text, 6, '0') || '-' || lpad(c::text, 3, '0'),
  'TEST-PAGO-' || lpad(p::text, 6, '0') || '-' || lpad(c::text, 3, '0'),
  'TEST-CUO-'  || lpad(p::text, 6, '0') || '-' || lpad(c::text, 3, '0'),
  57143, 45714, 11429, 0,
  NOW()
FROM generate_series(1, :NUM_CREDITOS) AS p
CROSS JOIN generate_series(1, :CUOTAS_PAGADAS) AS c;

-- ── Asientos contables de los pagos ───────────────────────────────────────
--
-- El patron real de un pago de cliente con interes, y el que necesita la
-- pantalla de «Historial de Ingresos» para tener algo que mostrar:
--
--     DEBE   1.2.1.E  caja de ruta ....... 57.143   (entra el efectivo)
--     HABER  1.3.1    cartera vigente .... 45.714   (baja la deuda)
--     HABER  3.1      ingresos interes ... 11.429   (el ingreso)
--
-- Las tres lineas cuadran: 57.143 al debe y 57.143 al haber.
INSERT INTO asientos_contables (id, "referenceType", "referenceId", description, "createdAt", "createdBy")
SELECT
  'TEST-ASI-'  || lpad(p::text, 6, '0') || '-' || lpad(c::text, 3, '0'),
  'PAGO'::"ReferenceTypeContable",
  'TEST-PAGO-' || lpad(p::text, 6, '0') || '-' || lpad(c::text, 3, '0'),
  'Pago de cuota ' || c || ' del credito TEST-' || lpad(p::text, 6, '0'),
  (NOW() - (200 + (p % 100) || ' days')::interval) + (c * 30 || ' days')::interval,
  'admin-test-001'
FROM generate_series(1, :NUM_CREDITOS) AS p
CROSS JOIN generate_series(1, :CUOTAS_PAGADAS) AS c;

INSERT INTO asientos_lineas (id, "journalEntryId", "accountCode", "debitAmount", "creditAmount", "cajaId", "cajaDelta")
SELECT
  'TEST-LIN-' || lpad(p::text, 6, '0') || '-' || lpad(c::text, 3, '0') || '-' || l.n,
  'TEST-ASI-' || lpad(p::text, 6, '0') || '-' || lpad(c::text, 3, '0'),
  l.cuenta, l.debe, l.haber, l.caja, l.delta
FROM generate_series(1, :NUM_CREDITOS) AS p
CROSS JOIN generate_series(1, :CUOTAS_PAGADAS) AS c
CROSS JOIN (VALUES
  (1, '1.2.1.E', 57143::numeric, NULL::numeric, 'bb35e2ff-19d2-4c0b-8f13-0ee7c75b35bc'::text, 57143::numeric),
  (2, '1.3.1',   NULL::numeric, 45714::numeric, NULL::text, NULL::numeric),
  (3, '3.1',     NULL::numeric, 11429::numeric, NULL::text, NULL::numeric)
) AS l(n, cuenta, debe, haber, caja, delta);

-- ── Gastos (4.x) y costos (5.x), para poder distinguirlos ─────────────────
--
-- Hacen falta los DOS. El calculo de utilidad suma 4.x y 5.x, mientras que la
-- lista de egresos se pide con prefijo '4.': sin un solo movimiento 5.x en la
-- base, ese desajuste no se puede ver ni medir. Uno de cada por cada 50
-- creditos, con importes distintos para que se note cual es cual.
INSERT INTO asientos_contables (id, "referenceType", "referenceId", description, "createdAt", "createdBy")
SELECT
  'TEST-ASI-EG-' || lpad(g::text, 6, '0'),
  CASE WHEN g % 2 = 0 THEN 'GASTO'::"ReferenceTypeContable"
       ELSE 'VENTA_ARTICULO'::"ReferenceTypeContable" END,
  'TEST-EG-' || lpad(g::text, 6, '0'),
  CASE WHEN g % 2 = 0 THEN 'Gasto operativo de ruta' ELSE 'Costo del articulo vendido' END,
  NOW() - (g || ' days')::interval,
  'admin-test-001'
FROM generate_series(1, GREATEST(1, (:NUM_CREDITOS / 50)::int)) AS g;

INSERT INTO asientos_lineas (id, "journalEntryId", "accountCode", "debitAmount", "creditAmount", "cajaId", "cajaDelta")
SELECT
  'TEST-LIN-EG-' || lpad(g::text, 6, '0') || '-' || l.n,
  'TEST-ASI-EG-' || lpad(g::text, 6, '0'),
  CASE WHEN l.n = 1 THEN (CASE WHEN g % 2 = 0 THEN '4.1' ELSE '5.1' END)
       ELSE '1.2.1.E' END,
  CASE WHEN l.n = 1 THEN (CASE WHEN g % 2 = 0 THEN 80000 ELSE 350000 END)::numeric ELSE NULL END,
  CASE WHEN l.n = 2 THEN (CASE WHEN g % 2 = 0 THEN 80000 ELSE 350000 END)::numeric ELSE NULL END,
  CASE WHEN l.n = 2 THEN 'bb35e2ff-19d2-4c0b-8f13-0ee7c75b35bc' ELSE NULL END,
  CASE WHEN l.n = 2 THEN -(CASE WHEN g % 2 = 0 THEN 80000 ELSE 350000 END)::numeric ELSE NULL END
FROM generate_series(1, GREATEST(1, (:NUM_CREDITOS / 50)::int)) AS g
CROSS JOIN (VALUES (1), (2)) AS l(n);

-- ── Resumen ───────────────────────────────────────────────────────────────
SELECT
  'clientes='    || (SELECT count(*) FROM "Cliente"  WHERE codigo LIKE 'TEST-%')   ||
  ' prestamos='  || (SELECT count(*) FROM "Prestamo" WHERE "numeroPrestamo" LIKE 'TEST-%') ||
  ' cuotas='     || (SELECT count(*) FROM cuotas     WHERE "prestamoId" LIKE 'TEST-%') ||
  ' vencidas='   || (SELECT count(*) FROM cuotas     WHERE "prestamoId" LIKE 'TEST-%' AND estado = 'VENCIDA') ||
  ' pagos='      || (SELECT count(*) FROM "Pago"    WHERE id LIKE 'TEST-PAGO-%') ||
  ' pagos_con_ruta=' || (SELECT count(*) FROM "Pago" WHERE id LIKE 'TEST-PAGO-%' AND "rutaId" IS NOT NULL) ||
  ' asientos='   || (SELECT count(*) FROM asientos_contables WHERE id LIKE 'TEST-ASI%') ||
  ' lineas='     || (SELECT count(*) FROM asientos_lineas    WHERE id LIKE 'TEST-LIN%') ||
  ' lineas_5x='  || (SELECT count(*) FROM asientos_lineas    WHERE id LIKE 'TEST-LIN%' AND "accountCode" LIKE '5.%') AS resumen;
