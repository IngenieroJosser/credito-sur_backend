-- Búsqueda tolerante a tildes sin inflar las consultas.
--
-- Antes cada token del buscador se expandía en todas sus variantes con/sin
-- tilde (hasta 64 por token) y cada variante se cruzaba con cada campo:
-- una búsqueda de dos palabras sobre ocho campos generaba ~700 condiciones
-- OR y medía ~2,2 s sobre 20.000 filas en PostgreSQL 16. Además el cupo de
-- posiciones acentuables hacía imposibles aciertos reales ("Encarnación",
-- "Constitución") porque las letras `n` competían por el mismo cupo.
--
-- La estrategia nueva: una columna generada por tabla con el texto ya
-- normalizado (minúsculas, sin acentos, espacios colapsados). La búsqueda
-- compara el token normalizado con `contains` sobre esa columna: una
-- condición por token por entidad, sin variantes.
--
-- `unaccent()` es STABLE en PostgreSQL, así que no puede usarse directamente
-- en una columna generada. `norm_busqueda()` la envuelve declarada
-- IMMUTABLE: es la práctica habitual y correcta aquí porque el diccionario
-- de `unaccent` es fijo para la base de datos.
--
-- La columna es STORED: Postgres la recalcula sola en cada INSERT/UPDATE,
-- no hay triggers ni backfill que mantener. `dbgenerated()` en el schema
-- le dice a Prisma que el valor lo pone la base.

CREATE EXTENSION IF NOT EXISTS unaccent;

CREATE OR REPLACE FUNCTION norm_busqueda(texto text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
STRICT
AS $$ SELECT unaccent(lower(texto)) $$;

-- Cliente: lo que el buscador de clientes y el de créditos busca.
ALTER TABLE "Cliente" ADD COLUMN "busquedaNorm" text
GENERATED ALWAYS AS (
  norm_busqueda(
    coalesce("codigo",'') || ' ' ||
    coalesce("dni",'') || ' ' ||
    coalesce("nombres",'') || ' ' ||
    coalesce("apellidos",'') || ' ' ||
    coalesce("telefono",'') || ' ' ||
    coalesce("correo",'')
  )
) STORED;

-- Usuario: cobradores, supervisores y aprobadores se buscan por nombre.
ALTER TABLE "Usuario" ADD COLUMN "busquedaNorm" text
GENERATED ALWAYS AS (
  norm_busqueda(
    coalesce("nombreUsuario",'') || ' ' ||
    coalesce("nombres",'') || ' ' ||
    coalesce("apellidos",'') || ' ' ||
    coalesce("correo",'') || ' ' ||
    coalesce("telefono",'')
  )
) STORED;

-- Producto: artículos por nombre, código, marca, modelo, categoría y ficha.
ALTER TABLE "Producto" ADD COLUMN "busquedaNorm" text
GENERATED ALWAYS AS (
  norm_busqueda(
    coalesce("codigo",'') || ' ' ||
    coalesce("nombre",'') || ' ' ||
    coalesce("descripcion",'') || ' ' ||
    coalesce("categoria",'') || ' ' ||
    coalesce("marca",'') || ' ' ||
    coalesce("modelo",'')
  )
) STORED;

-- Préstamo: número de crédito. El artículo se busca por su propia tabla
-- (Producto.busquedaNorm y ArticuloHistorico.busquedaNorm).
ALTER TABLE "Prestamo" ADD COLUMN "busquedaNorm" text
GENERATED ALWAYS AS (norm_busqueda(coalesce("numeroPrestamo",''))) STORED;

-- Pago: recibo, referencia, notas, día operativo y origen de gestión.
ALTER TABLE "Pago" ADD COLUMN "busquedaNorm" text
GENERATED ALWAYS AS (
  norm_busqueda(
    coalesce("numeroPago",'') || ' ' ||
    coalesce("numeroReferencia",'') || ' ' ||
    coalesce("notas",'') || ' ' ||
    coalesce("fechaOperativaRuta",'') || ' ' ||
    coalesce("origenGestion",'')
  )
) STORED;

-- Ruta: nombre, código, zona y descripción.
ALTER TABLE "rutas" ADD COLUMN "busquedaNorm" text
GENERATED ALWAYS AS (
  norm_busqueda(
    coalesce("codigo",'') || ' ' ||
    coalesce("nombre",'') || ' ' ||
    coalesce("zona",'') || ' ' ||
    coalesce("descripcion",'')
  )
) STORED;

-- Gasto: número, concepto y descripción.
ALTER TABLE "Gasto" ADD COLUMN "busquedaNorm" text
GENERATED ALWAYS AS (
  norm_busqueda(
    coalesce("numeroGasto",'') || ' ' ||
    coalesce("descripcion",'')
  )
) STORED;

-- Alerta de cliente: motivo, descripción y observación del reportante.
ALTER TABLE "alertas_clientes" ADD COLUMN "busquedaNorm" text
GENERATED ALWAYS AS (
  norm_busqueda(
    coalesce("motivo",'') || ' ' ||
    coalesce("descripcion",'') || ' ' ||
    coalesce("observacionesReportante",'')
  )
) STORED;

-- Categoría: el nombre con que se rotula el gasto o el artículo.
ALTER TABLE "categorias" ADD COLUMN "busquedaNorm" text
GENERATED ALWAYS AS (
  norm_busqueda(coalesce("nombre",''))
) STORED;

-- Artículo histórico: la descripción con que se cargó el crédito antiguo,
-- porque esos préstamos no tienen Producto.
ALTER TABLE "articulos_historicos" ADD COLUMN "busquedaNorm" text
GENERATED ALWAYS AS (
  norm_busqueda(
    coalesce("referencia",'') || ' ' ||
    coalesce("codigoOrigen",'') || ' ' ||
    coalesce("descripcion",'')
  )
) STORED;
