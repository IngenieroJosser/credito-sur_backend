-- A.20: validar las 2 FK del libro contable que quedaron en NOT VALID.
--
-- La migracion original (20260508063000_add_ledger_foreign_keys) las creo
-- NOT VALID para no romper el despliegue si el historico tenia ids huerfanos.
-- Postgres YA las aplica a filas nuevas y actualizadas, pero nunca comprobo el
-- historico. Validarlas cierra ese hueco.
--
-- Cuidado con produccion (ya tiene datos), asi que no se borra nada:
--
--   * `asientos_lineas.cajaId` es ON DELETE SET NULL. Una linea cuya caja ya
--     no existe se deja SIN caja (NULL) — es exactamente lo que haria la FK, y
--     el asiento se conserva.
--   * `asientos_contables.createdBy` es NOT NULL y ON DELETE RESTRICT: un
--     huerfano seria un asiento atribuido a un usuario inexistente, y no hay
--     valor de relleno honesto. Si los hubiera, se deja la FK sin validar y se
--     avisa por consola, en vez de tumbar el arranque del servicio.

-- 1. Reparar huerfanos de `cajaId` (quedan como "sin caja").
UPDATE "asientos_lineas" AS l
   SET "cajaId" = NULL
 WHERE l."cajaId" IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM "cajas" c WHERE c."id" = l."cajaId");

ALTER TABLE "asientos_lineas"
  VALIDATE CONSTRAINT "asientos_lineas_cajaId_fkey";

-- 2. Validar `createdBy` solo si el historico esta limpio.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM "asientos_contables" a
     WHERE NOT EXISTS (SELECT 1 FROM "Usuario" u WHERE u."id" = a."createdBy")
  ) THEN
    RAISE WARNING 'asientos_contables.createdBy tiene huerfanos: la FK se deja NOT VALID. Revisar a mano.';
  ELSE
    ALTER TABLE "asientos_contables"
      VALIDATE CONSTRAINT "asientos_contables_createdBy_fkey";
  END IF;
END $$;
