# Propuesta de relleno de `Pago.rutaId` — PENDIENTE DE AUTORIZACIÓN

**Estado: NO EJECUTADA.** Este documento es la propuesta verificable que se
pidió antes de tocar un solo registro. Ninguna de las sentencias de abajo se ha
corrido contra producción. La fase 1 es de solo lectura y se puede correr sin
autorización; la fase 2 escribe y **requiere autorización explícita**.

## El problema

`Pago.rutaId` es opcional y la migración que añadió la columna no rellenó nada.
Los pagos anteriores a esa migración la tienen en `NULL`. Los nuevos sí la
traen: el DTO la manda, y si no viene se toma de la asignación activa del
cliente.

La consecuencia práctica ya está documentada: **filtrar pagos por `rutaId`
esconde el dinero de los días viejos**, porque un `WHERE rutaId = …` descarta
todas las filas en `NULL`. Para acotar por día o por persona hay que usar
`fechaOperativaRuta` o `cobradorId`, que sí están poblados.

## Por qué no se puede rellenar "de la ruta del cliente" y punto

Porque eso sería una suposición, que es exactamente lo que se prohibió.

`asignaciones_rutas` **no guarda historial**: la fila lleva un `activa`
booleano y un `actualizadoEn` que se sobrescribe. Si un cliente cambió de ruta
alguna vez, la base ya no sabe en qué ruta estaba el día del pago: solo sabe en
cuál está hoy. Rellenar con la asignación de hoy un pago de hace dos años le
atribuiría a una ruta un dinero que entró en otra.

Lo mismo vale para `Prestamo.rutaId`: es la ruta **actual** del crédito, no la
del día del pago.

## Lo único que sí es verificable

Hay un subconjunto donde la ruta se deduce **sin suponer nada**: los clientes
que solo han tenido una asignación en toda su vida y que nunca se tocó. Para
esos, la ruta de hoy y la ruta del día del pago son necesariamente la misma,
porque no hubo ninguna otra.

Los tres requisitos, todos comprobables en la propia base:

1. El cliente tiene **exactamente una** fila en `asignaciones_rutas`.
2. Esa fila **nunca se modificó**: `actualizadoEn = creadoEn`.
3. La fila **ya existía** cuando se registró el pago: `creadoEn <= fechaPago`.

Y como contraste independiente, se exige que `Prestamo.rutaId` del crédito del
pago **coincida** con esa ruta. Si las dos fuentes no dicen lo mismo, la fila
queda fuera.

Todo lo que no cumpla los cuatro se queda en `NULL`. Un `NULL` no miente: dice
«no se sabe». Un valor inventado sí.

## Fase 1 — Medición (solo lectura, no requiere autorización)

Da el reparto exacto antes de decidir si la fase 2 merece la pena. Si el
subconjunto deducible resulta ser una minoría, **la recomendación es no hacer
nada** y seguir acotando por `fechaOperativaRuta` y `cobradorId`.

```sql
WITH unica AS (
  SELECT a."clienteId", MIN(a."rutaId") AS "rutaId", MIN(a."creadoEn") AS desde
  FROM asignaciones_rutas a
  GROUP BY a."clienteId"
  HAVING COUNT(*) = 1
     AND BOOL_AND(a."actualizadoEn" = a."creadoEn")
)
SELECT
  COUNT(*)                                                      AS pagos_sin_ruta,
  COUNT(u."rutaId")                                             AS con_cliente_de_asignacion_unica,
  COUNT(*) FILTER (WHERE u.desde <= p."fechaPago")              AS y_la_asignacion_ya_existia,
  COUNT(*) FILTER (WHERE u.desde <= p."fechaPago"
                     AND pr."rutaId" = u."rutaId")              AS y_el_prestamo_coincide,
  COUNT(*) FILTER (WHERE u.desde <= p."fechaPago"
                     AND pr."rutaId" IS DISTINCT FROM u."rutaId") AS descartados_por_discrepancia
FROM "Pago" p
JOIN "Prestamo" pr ON pr.id = p."prestamoId"
LEFT JOIN unica u   ON u."clienteId" = pr."clienteId"
WHERE p."rutaId" IS NULL;
```

La cifra que decide es `y_el_prestamo_coincide`. `descartados_por_discrepancia`
es la que avisa de que las dos fuentes no están de acuerdo: si sale alta, la
propuesta entera queda en duda y hay que investigar antes de escribir.

## Fase 2 — Relleno (REQUIERE AUTORIZACIÓN)

No se ejecuta sin un «sí» explícito, y solo después de ver los números de la
fase 1.

```sql
BEGIN;

-- 1. Respaldo de lo que se va a tocar. Sin esto no hay vuelta atrás.
CREATE TABLE respaldo_relleno_ruta_pagos AS
SELECT id, "rutaId", now() AS respaldado_en
FROM "Pago"
WHERE "rutaId" IS NULL;

-- 2. El relleno, con los cuatro requisitos dentro del propio UPDATE.
WITH unica AS (
  SELECT a."clienteId", MIN(a."rutaId") AS "rutaId", MIN(a."creadoEn") AS desde
  FROM asignaciones_rutas a
  GROUP BY a."clienteId"
  HAVING COUNT(*) = 1
     AND BOOL_AND(a."actualizadoEn" = a."creadoEn")
)
UPDATE "Pago" p
SET "rutaId" = u."rutaId"
FROM "Prestamo" pr, unica u
WHERE pr.id = p."prestamoId"
  AND u."clienteId" = pr."clienteId"
  AND p."rutaId" IS NULL
  AND u.desde <= p."fechaPago"
  AND pr."rutaId" = u."rutaId";

-- 3. Comprobar el recuento ANTES de confirmar. Tiene que coincidir con
--    `y_el_prestamo_coincide` de la fase 1. Si no coincide, ROLLBACK.
COMMIT;
```

### Vuelta atrás

```sql
UPDATE "Pago" p
SET "rutaId" = r."rutaId"
FROM respaldo_relleno_ruta_pagos r
WHERE r.id = p.id;
```

El respaldo guarda el valor anterior de **todas** las filas que estaban en
`NULL`, no solo de las que se rellenaron, así que la reversión devuelve el
estado exacto aunque el `UPDATE` haya tocado más o menos de lo previsto.

## Lo que esto NO arregla

Rellenar la columna **no** convierte `rutaId` en un filtro seguro para informes
históricos. Los pagos de clientes que cambiaron de ruta seguirán en `NULL`, y
seguirán desapareciendo de cualquier consulta que filtre por ella. Mientras
quede una sola fila en `NULL`, la regla sigue siendo la misma: para acotar por
día o por persona, `fechaOperativaRuta` y `cobradorId`.

El beneficio real es más estrecho: que las consultas por ruta vean los pagos de
los clientes estables, que son la mayoría del negocio. Si la fase 1 dice que esa
mayoría no existe, no hay beneficio y no hay que escribir nada.

## Lo que no se pudo medir desde aquí

Los números reales de producción.

Lo que sí se comprobó: **las sentencias corren**. Las tres —el respaldo, el
relleno y la reversión— se ejecutaron contra la base **local** de pruebas
dentro de una transacción terminada en `ROLLBACK`, y las tres parsean y se
aplican (`SELECT 0`, `UPDATE 0`, `UPDATE 0`, con 0 filas porque esa base no
tiene pagos). Tras el `ROLLBACK` no quedó ni la tabla de respaldo. O sea que lo
que se entrega no va a fallar por un error de escritura en el SQL; lo que no se
puede saber desde aquí es a cuántas filas afectaría.

La base de pruebas local tiene 0 pagos, y la
cuenta de Render conectada no expone la instancia de PostgreSQL del sistema, así
que la fase 1 tiene que correrla alguien con acceso a producción. Las dos
consultas son de solo lectura y no bloquean escrituras.
