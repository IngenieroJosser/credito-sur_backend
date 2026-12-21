-- A.19: calificar `unaccent` dentro de norm_busqueda para que el respaldo se
-- pueda restaurar.
--
-- El respaldo se generaba bien (`pg_dump --format=c`) y su catálogo se validaba
-- con `pg_restore --list`, pero nunca se restauró de verdad. Al hacerlo, la
-- restauración moría en la primera tabla con columna generada:
--
--   ERROR:  function unaccent(text) does not exist
--   CONTEXT:  SQL function "norm_busqueda" during inlining
--
-- La causa: `pg_restore` restaura con `search_path` vacío (por eso el volcado
-- califica cada objeto con su esquema). Al crear una tabla con columna
-- generada, Postgres *inlinea* el cuerpo de la función SQL `norm_busqueda`, y
-- ese cuerpo llamaba a `unaccent(...)` sin calificar. Con `search_path` vacío
-- no hay forma de resolver `unaccent`, la tabla no se crea y la restauración
-- queda incompleta (39 de 49 tablas). Un respaldo que no se restaura completo
-- no es un respaldo.
--
-- Arreglo: calificar la extensión en el cuerpo. La función no cambia de
-- comportamiento —solo deja de depender del `search_path` de quien la llama—.
-- Se cualifica `public` porque la migración que la creó (`busqueda_normalizada`)
-- instaló la extensión sin `WITH SCHEMA`, así que quedó en el primer esquema
-- del `search_path` por omisión, que es `public`.
CREATE OR REPLACE FUNCTION "public"."norm_busqueda"(texto text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
STRICT
AS $$ SELECT "public"."unaccent"(lower(texto)) $$;
