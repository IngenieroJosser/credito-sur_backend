-- A.15: quitar el estado muerto ANULADA de RutaJornadaEstado.
--
-- Ningun codigo escribia ANULADA: solo se leia (una comprobacion en
-- cerrarJornadaRegularizada y un filtro en payments). Se conservaba por si
-- acaso, pero un estado que nunca se alcanza es deuda: invita a escribir
-- logica para un caso que no existe.
--
-- Postgres no permite quitar un valor de un enum in situ: hay que recrear el
-- tipo. Se hace con el patron canonico (tipo nuevo -> migrar la columna ->
-- borrar el viejo -> renombrar), sin tocar datos.

-- 1. Defensivo: si quedara alguna fila historica con ANULADA (no deberia,
--    ningun camino la escribia), se lleva a REGULARIZADA, que es terminal y no
--    bloquea el cierre de la jornada siguiente. Asi el cast de mas abajo no
--    revienta y no se pierde la jornada.
UPDATE "rutas_jornadas" SET "estado" = 'REGULARIZADA' WHERE "estado"::text = 'ANULADA';

-- 2. Tipo nuevo sin ANULADA.
CREATE TYPE "RutaJornadaEstado_nuevo" AS ENUM ('ABIERTA', 'PENDIENTE_CIERRE', 'CERRADA', 'REGULARIZADA');

-- 3. Migrar la columna (se quita el DEFAULT porque apunta al tipo viejo).
ALTER TABLE "rutas_jornadas" ALTER COLUMN "estado" DROP DEFAULT;
ALTER TABLE "rutas_jornadas"
  ALTER COLUMN "estado" TYPE "RutaJornadaEstado_nuevo"
  USING "estado"::text::"RutaJornadaEstado_nuevo";

-- 4. Retirar el tipo viejo y quedarse con el nombre original.
DROP TYPE "RutaJornadaEstado";
ALTER TYPE "RutaJornadaEstado_nuevo" RENAME TO "RutaJornadaEstado";

-- 5. Restaurar el DEFAULT (ya con el tipo nuevo).
ALTER TABLE "rutas_jornadas" ALTER COLUMN "estado" SET DEFAULT 'ABIERTA';
