# El catalogo contable tiene una sola fuente

## Lo que estaba roto

`JournalLine.accountCode` es una **clave ajena** a `Account.code`
(`asientos_lineas` -> `cuentas_contables`). No es una etiqueta: si la cuenta no
existe en el catalogo, el asiento no se puede escribir y la operacion
financiera falla entera.

Habia **tres listas divergentes** de cuentas: la de `seed.ts`, la de
`seed-accounting.ts` y lo que el codigo de produccion realmente usa. Medido
recorriendo `src` y recogiendo cada `accountCode: '...'`, **cuatro cuentas que
el codigo usa no estaban en ninguna siembra ni en ninguna migracion**:

| cuenta | quien la usa |
|---|---|
| `1.5` | inventario de articulos |
| `1.6` / `1.6.1` | costo de la mercancia vendida |
| `3.4` | resultado del ejercicio |
| `5` / `5.1` | `accounting/ledger.service.ts`, `loans/loans.service.ts` |

Consecuencia concreta: en una instalacion nueva correctamente inicializada, un
credito de articulo con costo **no se podia contabilizar**.

## La fuente canonica

`src/prisma/catalogo-contable.ts`:

- `CUENTAS_CONTABLES` — las **32** cuentas, una sola vez.
- `sembrarCatalogoContable(prisma)` — `upsert` por `code`; devuelve cuantas
  sembro. Es idempotente: correrla sobre una base que ya las tiene deja 32.

`seed.ts` y `seed-accounting.ts` ya no llevan lista propia: las dos delegan en
esa funcion. La migracion
`20261209120000_catalogo_contable_completo` inserta las seis que faltaban con
`INSERT ... ON CONFLICT ("code") DO UPDATE`, asi que una base existente las
recibe sin tocar las que ya tenia.

**No se crea ningun movimiento contable y no se modifica ningun balance.** Solo
entran filas de catalogo: en la copia de la base existente los asientos (329) y
sus lineas (786) no se movieron, y las cuentas pasaron de 26 a 32.

## Lo que vigila que no vuelva a pasar

`src/prisma/catalogo-contable.spec.ts` (5 pruebas). La que importa recorre `src`
buscando `accountCode: '...'` y falla si alguno de esos codigos no esta en el
catalogo. Dos detalles para que la centinela no pase por no mirar:

- tiene un **piso medido** (`archivos.length > 100`): si el recorrido se queda
  sin archivos, la prueba falla en vez de dar verde con cero hallazgos;
- se **comprobo al reves**, comentando la cuenta `5.1` del catalogo: fallan 3
  pruebas y nombran `src\accounting\ledger.service.ts: 5.1` y
  `src\loans\loans.service.ts: 5.1`.

## Como se verifico una instalacion nueva

Base vacia en el contenedor aislado `credisur-aislada` (puerto 55483),
construida con `prisma migrate deploy` y **sin correr la siembra**: 32 cuentas y
los 8 codigos criticos presentes. Despues, la siembra sobre esa misma base:
`{antes: 32, sembradas: 32, despues: 32, criticas: 8}` — el camino de la
migracion y el de la siembra coinciden.

El detalle de las migraciones esta en `migraciones-vs-db-push.md`.
