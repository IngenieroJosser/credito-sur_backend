-- Alinea el historial de migraciones con el esquema vigente.
--
-- `prisma migrate diff` sobre una base construida solo con las migraciones
-- pedia 7 operaciones. Las dos causas, medidas:
--
-- 1. La migracion 20261127150000_expediente_historico se escribio a mano con
--    `REFERENCES ... ON UPDATE CASCADE` dentro del CREATE TABLE y sin
--    `ON DELETE`. Postgres aplica NO ACTION por omision, mientras que una
--    relacion obligatoria de Prisma significa Restrict. Son 6 claves ajenas.
--    Con constraints no diferibles, NO ACTION y RESTRICT se comportan igual
--    (ambas rechazan el borrado del padre); la diferencia es que RESTRICT no
--    admite aplazar la comprobacion. Se alinean para que el diff quede vacio.
--
-- 2. La migracion 20261128000000_indice_mora_prestamo_cuota escribio el nombre
--    completo del indice (77 caracteres) y Postgres lo trunco a 63 dejando
--    "..._soloPruebaHistoric". Prisma trunca conservando el sufijo "_idx", asi
--    que espera "..._soloPruebaHist_idx". Solo cambia el nombre: ni las
--    columnas ni los datos se tocan.
--
-- No crea ni borra filas. No cambia tipos ni columnas.

-- 1. Claves ajenas de los expedientes historicos: NO ACTION -> RESTRICT.

ALTER TABLE "expedientes_historicos"
  DROP CONSTRAINT IF EXISTS "expedientes_historicos_creadoPorId_fkey";
ALTER TABLE "expedientes_historicos"
  ADD CONSTRAINT "expedientes_historicos_creadoPorId_fkey"
  FOREIGN KEY ("creadoPorId") REFERENCES "Usuario"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "revisiones_expedientes_historicos"
  DROP CONSTRAINT IF EXISTS "revisiones_expedientes_historicos_expedienteId_fkey";
ALTER TABLE "revisiones_expedientes_historicos"
  ADD CONSTRAINT "revisiones_expedientes_historicos_expedienteId_fkey"
  FOREIGN KEY ("expedienteId") REFERENCES "expedientes_historicos"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "revisiones_expedientes_historicos"
  DROP CONSTRAINT IF EXISTS "revisiones_expedientes_historicos_usuarioId_fkey";
ALTER TABLE "revisiones_expedientes_historicos"
  ADD CONSTRAINT "revisiones_expedientes_historicos_usuarioId_fkey"
  FOREIGN KEY ("usuarioId") REFERENCES "Usuario"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "articulos_historicos"
  DROP CONSTRAINT IF EXISTS "articulos_historicos_expedienteId_fkey";
ALTER TABLE "articulos_historicos"
  ADD CONSTRAINT "articulos_historicos_expedienteId_fkey"
  FOREIGN KEY ("expedienteId") REFERENCES "expedientes_historicos"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "referencias_expedientes_historicos"
  DROP CONSTRAINT IF EXISTS "referencias_expedientes_historicos_expedienteId_fkey";
ALTER TABLE "referencias_expedientes_historicos"
  ADD CONSTRAINT "referencias_expedientes_historicos_expedienteId_fkey"
  FOREIGN KEY ("expedienteId") REFERENCES "expedientes_historicos"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "cargas_expedientes_historicos"
  DROP CONSTRAINT IF EXISTS "cargas_expedientes_historicos_expedienteId_fkey";
ALTER TABLE "cargas_expedientes_historicos"
  ADD CONSTRAINT "cargas_expedientes_historicos_expedienteId_fkey"
  FOREIGN KEY ("expedienteId") REFERENCES "expedientes_historicos"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2. Nombre del indice de mora: el truncado de Postgres -> el de Prisma.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE indexname = 'Prestamo_eliminadoEn_estado_estadoAprobacion_soloPruebaHistoric'
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE indexname = 'Prestamo_eliminadoEn_estado_estadoAprobacion_soloPruebaHist_idx'
  ) THEN
    ALTER INDEX "Prestamo_eliminadoEn_estado_estadoAprobacion_soloPruebaHistoric"
      RENAME TO "Prestamo_eliminadoEn_estado_estadoAprobacion_soloPruebaHist_idx";
  END IF;
END $$;
