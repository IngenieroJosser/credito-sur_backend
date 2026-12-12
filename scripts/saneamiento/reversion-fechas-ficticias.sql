-- ============ REVERSIÓN del saneamiento de fechas ficticias ============
-- Ejecutar SOLO si el saneamiento de fechas ficticias (saneamiento-fechas-ficticias.sql)
-- hay que deshacer. Reglas:
--   * SOLO restaura cuotas cuyo fechaPago sigue siendo NULL: si alguien
--     registro despues una fecha legitima, la reversión NO la pisa.
--   * Registra un evento de auditoria NUEVO; nunca borra la auditoria
--     del saneamiento (queda el par saneado/revertido en el libro).

BEGIN;

UPDATE cuotas c
SET "fechaPago" = r.fecha_pago_anterior, "actualizadoEn" = now()
FROM respaldo_fechas_pago_sanidad_20261212 r
WHERE r.cuota_id = c.id
  AND c."fechaPago" IS NULL;   -- no sobrescribe cambios posteriores

DO $$
DECLARE restauradas bigint;
BEGIN
  SELECT COUNT(*) INTO restauradas
  FROM cuotas c JOIN respaldo_fechas_pago_sanidad_20261212 r
    ON r.cuota_id = c.id AND c."fechaPago" IS NOT NULL
   AND c."fechaPago" = r.fecha_pago_anterior;
  IF restauradas > 0 THEN
    INSERT INTO registros_auditoria
      (id, "usuarioId", "rolUsuario", accion, entidad, "entidadId",
       "valoresAnteriores", "valoresNuevos", cambios, "creadoEn")
    VALUES (gen_random_uuid(), NULL, NULL,
           'REVERSA_SANEAMIENTO_FECHAS_PAGO', 'Cuota', 'Lote',
           jsonb_build_object('filas', restauradas),
           jsonb_build_object('fechaPago', 'restaurada desde respaldo'),
           jsonb_build_object('motivo', 'Reversion del saneamiento de fechas ficticias; ver reversion-fechas-ficticias.sql'),
           now());
  END IF;
END $$;

COMMIT;
