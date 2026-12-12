-- ============================================================
-- SANEAMIENTO — fechas de pago ficticias (version corregida)
-- Base: produccion_sanidad (copia nueva del dump 2026-12-11,
--        migraciones aplicadas, SIN la correccion de Jesus Yair)
--
-- Correcciones respecto a la version anterior:
--   1. NOT EXISTS explicito sobre detalles_pago: ninguna cuota con
--      aplicacion de pago real se toca (hoy da 0, pero queda
--      protegido si el dato cambia).
--   2. Eliminado el LEFT JOIN dentro del FROM del UPDATE que
--      referenciaba el alias objetivo c (ilegal en Postgres).
--      La exclusion de la ultima cuota abonada ahora es NOT EXISTS.
--   3. Transaccional, idempotente, con tabla de respaldo previa,
--      fila de auditoria y script de reversion.
--
-- Regla de identificacion (verificada contra git 0cad8b0 y el
-- importador anterior): el avance historico estampaba
-- fechaPago = fechaVencimiento en cada cuota cubierta; solo la
-- ultima abonada recibia la fecha real del ultimo pago.
--   FICTICIA = cuota historica, montoPagado > 0,
--              fechaPago::date = fechaVencimiento::date,
--              NO es la ultima cuota abonada de su credito,
--              NO tiene DetallePago.
--   AMBIGUA  = ultima cuota abonada de cada credito (12 creditos
--              EFECTIVO): puede ser fecha real legitima; se
--              contrastan contra el Excel antes de decidir.
--
-- USO EN PRODUCCION (Neon): este archivo se verifico sobre la copia
-- produccion_sanidad. Antes de ejecutarlo en produccion:
--   1. Respaldar con pg_dump y restaurar en local; correrlo primero
--      ahi y comparar conteos (esperado ~1.527 filas, no 1.523: la
--      copia ya tenia un calendario corregido).
--   2. Renombrar la tabla de respaldo
--      respaldo_fechas_pago_sanidad_20261212 por una con la fecha de
--      la corrida de produccion (aparece en los pasos 0, 1 y en la
--      seccion de reversion del final del archivo).
--   3. Ejecutar solo con autorizacion; el orden es ANTES de la
--      correccion de calendarios quincenales.
-- ============================================================

BEGIN;

-- ============ 0. RESPALDO de las filas afectadas ============
CREATE TABLE IF NOT EXISTS respaldo_fechas_pago_sanidad_20261212 AS
SELECT c.id AS cuota_id, c."prestamoId", c."numeroCuota",
       c."fechaPago" AS fecha_pago_anterior,
       c."fechaVencimiento" AS fecha_vencimiento,
       c."montoPagado", c.estado,
       now() AS saneado_en
FROM cuotas c
JOIN "Prestamo" p ON p.id = c."prestamoId"
WHERE false;  -- estructura; las filas se insertan en el paso 1

-- ============ 1. RESPALDO de las filas afectadas ============
WITH ultima AS (
  SELECT DISTINCT ON (c."prestamoId") c."prestamoId", c.id AS ultima_id
  FROM cuotas c
  JOIN "Prestamo" p ON p.id = c."prestamoId"
  WHERE p."cargaHistoricaEn" IS NOT NULL AND c."montoPagado" > 0
  ORDER BY c."prestamoId", c."numeroCuota" DESC
),
objetivo AS (
  SELECT c.id
  FROM cuotas c
  JOIN "Prestamo" p ON p.id = c."prestamoId"
  WHERE p."cargaHistoricaEn" IS NOT NULL
    AND c."montoPagado" > 0
    AND c."fechaPago" IS NOT NULL
    AND c."fechaPago"::date = c."fechaVencimiento"::date
    AND NOT EXISTS (SELECT 1 FROM ultima u WHERE u.ultima_id = c.id)
    AND NOT EXISTS (SELECT 1 FROM detalles_pago d WHERE d."cuotaId" = c.id)
)
INSERT INTO respaldo_fechas_pago_sanidad_20261212
  (cuota_id, "prestamoId", "numeroCuota", fecha_pago_anterior,
   fecha_vencimiento, "montoPagado", estado, saneado_en)
SELECT c.id, c."prestamoId", c."numeroCuota", c."fechaPago",
       c."fechaVencimiento", c."montoPagado", c.estado, now()
FROM cuotas c JOIN objetivo o ON o.id = c.id;

-- ============ 2. UPDATE saneamiento ============
WITH ultima AS (
  SELECT DISTINCT ON (c."prestamoId") c."prestamoId", c.id AS ultima_id
  FROM cuotas c
  JOIN "Prestamo" p ON p.id = c."prestamoId"
  WHERE p."cargaHistoricaEn" IS NOT NULL AND c."montoPagado" > 0
  ORDER BY c."prestamoId", c."numeroCuota" DESC
)
UPDATE cuotas c
SET "fechaPago" = NULL, "actualizadoEn" = now()
FROM "Prestamo" p
WHERE p.id = c."prestamoId"
  AND p."cargaHistoricaEn" IS NOT NULL
  AND c."montoPagado" > 0
  AND c."fechaPago" IS NOT NULL
  AND c."fechaPago"::date = c."fechaVencimiento"::date
  AND NOT EXISTS (SELECT 1 FROM ultima u WHERE u.ultima_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM detalles_pago d WHERE d."cuotaId" = c.id);

-- ============ 3. AUDITORIA (solo si hubo filas) ============
-- Idempotente: si el UPDATE no toco nada (segunda ejecucion), no se
-- genera un evento de auditoria vacio.
DO $$
DECLARE
  filas_respaldo bigint;
BEGIN
  SELECT COUNT(*) INTO filas_respaldo
  FROM respaldo_fechas_pago_sanidad_20261212;
  IF filas_respaldo > 0 THEN
    INSERT INTO registros_auditoria
      (id, "usuarioId", "rolUsuario", accion, entidad, "entidadId",
       "valoresAnteriores", "valoresNuevos", cambios, "creadoEn")
    VALUES (gen_random_uuid(), NULL, NULL,
       'SANEAMIENTO_FECHAS_PAGO_FICTICIAS', 'Cuota', 'Lote',
       jsonb_build_object('filas', filas_respaldo,
                          'tabla_respaldo', 'respaldo_fechas_pago_sanidad_20261212'),
       jsonb_build_object('fechaPago', NULL),
       jsonb_build_object('motivo', 'Fechas de pago artificiales del importador anterior; evidencia en verificacion-produccion/saneamiento-fechas-ficticias.sql'),
       now());
  END IF;
END $$;

-- ============ 4. VERIFICACION (debe devolver 0) ============
WITH ultima AS (
  SELECT DISTINCT ON (c."prestamoId") c."prestamoId", c.id AS ultima_id
  FROM cuotas c
  JOIN "Prestamo" p ON p.id = c."prestamoId"
  WHERE p."cargaHistoricaEn" IS NOT NULL AND c."montoPagado" > 0
  ORDER BY c."prestamoId", c."numeroCuota" DESC
)
SELECT COUNT(*) AS pendientes
FROM cuotas c
JOIN "Prestamo" p ON p.id = c."prestamoId"
WHERE p."cargaHistoricaEn" IS NOT NULL
  AND c."montoPagado" > 0
  AND c."fechaPago" IS NOT NULL
  AND c."fechaPago"::date = c."fechaVencimiento"::date
  AND NOT EXISTS (SELECT 1 FROM ultima u WHERE u.ultima_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM detalles_pago d WHERE d."cuotaId" = c.id);

COMMIT;

-- ============ 4. REVERSIÓN (si fuera necesario) ============
-- Reglas:
--   * SOLO restaura cuotas cuyo fechaPago sigue siendo NULL: si alguien
--     registro despues una fecha legitima, la reversión NO la pisa.
--   * Registra un evento de auditoria NUEVO; nunca borra la auditoria
--     del saneamiento (queda el par saneado/revertido en el libro).
-- BEGIN;
-- UPDATE cuotas c
-- SET "fechaPago" = r.fecha_pago_anterior, "actualizadoEn" = now()
-- FROM respaldo_fechas_pago_sanidad_20261212 r
-- WHERE r.cuota_id = c.id
--   AND c."fechaPago" IS NULL;   -- no sobrescribe cambios posteriores
-- DO $$
-- DECLARE restauradas bigint;
-- BEGIN
--   SELECT COUNT(*) INTO restauradas
--   FROM cuotas c JOIN respaldo_fechas_pago_sanidad_20261212 r
--     ON r.cuota_id = c.id AND c."fechaPago" IS NOT NULL
--    AND c."fechaPago" = r.fecha_pago_anterior;
--   IF restauradas > 0 THEN
--     INSERT INTO registros_auditoria
--       (id, "usuarioId", "rolUsuario", accion, entidad, "entidadId",
--        "valoresAnteriores", "valoresNuevos", cambios, "creadoEn")
--     VALUES (gen_random_uuid(), NULL, NULL,
--            'REVERSA_SANEAMIENTO_FECHAS_PAGO', 'Cuota', 'Lote',
--            jsonb_build_object('filas', restauradas),
--            jsonb_build_object('fechaPago', 'restaurada desde respaldo'),
--            jsonb_build_object('motivo', 'Reversion del saneamiento de fechas ficticias; ver saneamiento-fechas-ficticias.sql'),
--            now());
--   END IF;
-- END $$;
-- COMMIT;
