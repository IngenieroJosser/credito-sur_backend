# `migrate deploy` contra `db push`: que crea cada uno

## Resumen

**No hay divergencia entre las migraciones y `schema.prisma`.** `prisma migrate
deploy` reconstruye el esquema vigente completo desde una base vacia; se
comprobo haciendolo. Lo que la medicion si encontro es lo contrario de lo que se
reporto al principio: **`prisma db push` crea MENOS que las migraciones**. Se
deja fuera tres objetos de PostgreSQL que solo existen en SQL, dos de ellos ya
avisados en `schema.prisma` y uno que no lo estaba.

El reporte inicial ("59 migraciones aplicadas pero la tabla de usuarios se llama
`Usuario` y no `usuarios`") era un error de quien midio: los modelos `Usuario`,
`Cliente`, `Pago`, `Prestamo`, `Producto`, `Gasto`, `Transaccion` y
`EfectoProvisional` **no llevan `@@map`**, asi que sus tablas se llaman en
PascalCase a proposito. La consulta `select count(*) from usuarios` fallaba
porque esa tabla no existe ni debe existir. Queda anotado para que nadie repita
el diagnostico.

## Como se midio

Dos bases aisladas en el contenedor local `credisur-aislada` (puerto 55483),
nunca la desplegada:

| base | construida con |
|---|---|
| `credisur_migr_check` | `prisma migrate deploy` desde vacia |
| `credisur_e2e_fase4` | `prisma db push` desde vacia |

    pg_dump --schema-only --no-owner --no-privileges
    diff esquema-push.sql esquema-migraciones.sql

y despues, para no fiarse del diff, consultas directas a `pg_constraint` y
`pg_indexes` en las dos bases.

## Lo que `db push` NO crea

Medido con `select conname from pg_constraint where contype='c'` y
`select indexname from pg_indexes where indexdef like '%WHERE%'`. En la base
hecha con migraciones salen los tres; en la hecha con `db push`, ninguno.

1. **`prestamo_prueba_historica_sin_cobranza`** (CHECK sobre `Prestamo`),
   nacido en `20261127150000_expediente_historico`. Impide que un prestamo
   marcado como prueba historica salga a cobrarse: exige
   `estado = 'BORRADOR'`, `estadoAprobacion = 'PENDIENTE'` y
   `cargaHistoricaEn IS NOT NULL`. **No tenia aviso en `schema.prisma`**; se le
   agrego en esta intervencion, con el mismo formato que los otros dos.
2. **`asignaciones_rutas_one_active_client_route_idx`**
   `UNIQUE("rutaId","clienteId") WHERE activa = true`: el mismo cliente no se
   repite dentro de una ruta.
3. **`cajas_one_active_route_box_per_route_idx`**
   `UNIQUE("rutaId") WHERE activa AND tipo = 'RUTA' AND "rutaId" IS NOT NULL`:
   una sola caja de ruta activa por ruta.

Los dos indices ya estaban avisados en `schema.prisma` (encima de
`model AsignacionRuta` y de `model Caja`), con su historia escrita: los borro la
migracion `20260826003912` y los devolvio
`20260830010000_restore_route_and_box_guards`. Es decir, **el repositorio ya
sabia** que Prisma no los representa y que se pierden al regenerar.

Consecuencia practica: una base construida con `db push` -como la de E2E de esta
sesion- **no tiene esas tres protecciones**. Sirve para ejercitar pantallas, no
para comprobar que la base rechaza un duplicado.

## Diferencias que NO son diferencias

Las demas lineas del diff no cambian ningun comportamiento:

- **Orden de las columnas** dentro de las tablas, y **orden de los valores**
  dentro de tres enums (`VENTA_ARTICULO`, `PAGO_TRANSFERENCIA`,
  `COMPROBANTE_TRANSFERENCIA` van al final por un camino y antes por el otro).
  Los valores son los mismos en los dos; solo importaria si algo ordenara por el
  enum, y nada lo hace.
- **`_prisma_migrations`**: existe solo en la base hecha con migraciones, como
  debe ser.
- **`rutas_jornadas_rutaId_fechaOperativa`**: `db push` lo crea como UNIQUE
  INDEX y las migraciones como UNIQUE CONSTRAINT. Postgres respalda la
  restriccion con el mismo indice; la unicidad es identica.
- **Nombre truncado del indice**
  `Prestamo_eliminadoEn_estado_estadoAprobacion_soloPruebaHist_idx` (push) vs
  `..._soloPruebaHistoric` (migraciones): mismo indice, mismas columnas, nombre
  recortado en distinto punto.
- **`ON DELETE RESTRICT` vs nada** en seis claves ajenas de los expedientes
  historicos: sin clausula, Postgres aplica `NO ACTION`, que solo se diferencia
  de `RESTRICT` en que admite diferirse. Ninguna de las dos borra en cascada.

## Un hallazgo aparte, sobre la base construida con migraciones

Dos claves ajenas quedan **`NOT VALID`** al aplicar el historial:
`asientos_contables_createdBy_fkey` y `asientos_lineas_cajaId_fkey`. Eso
significa que Postgres las exige para las filas nuevas pero **no comprobo las
que ya existian**. En una instalacion nueva da igual -no hay filas previas-,
pero en la base desplegada puede haber asientos contables apuntando a un usuario
o a una caja que ya no estan. Validarlas es un `ALTER TABLE ... VALIDATE
CONSTRAINT` sobre la base desplegada y puede fallar si hay filas huerfanas, asi
que **no se toca**: queda reportado para decidirlo con el dato de cuantas filas
incumplen, que se saca leyendo, sin escribir.

## Que hacer y que no

- **La via de despliegue es `prisma migrate deploy`.** Esta comprobado que
  reconstruye el esquema completo desde vacia, y crea tres cosas que `db push`
  no crea. No hay estrategia correctiva que disenar porque no hay nada roto.
- **`prisma db push` solo para bases aisladas de prueba**, sabiendo que deja
  fuera esos tres objetos.
- **No hace falta tocar el historial ni los checksums.** Las 59 migraciones se
  aplican limpias y en orden.
- **Si `prisma migrate dev` genera un DROP** de cualquiera de los tres objetos
  avisados, hay que quitarlo de la migracion antes de aplicarla. Ya paso una vez
  con los dos indices (`20260826003912`) y costo una migracion de rescate.

## Que protege el CHECK que `db push` no crea (medido el 09-12-2026)

Sobre la base aislada `credisur_e2e_fase4`, hecha con `db push`:

```
select count(*) from pg_constraint
 where contype = 'c' and conrelid = '"Prestamo"'::regclass;   -->  0 filas
```

Es decir: la tabla no tiene NINGUN CHECK, y el de la migracion
`20261127150000_expediente_historico` falta del todo.

Que cambia que falte, medido con un UPDATE dentro de una transaccion que se
deshace al final:

| | sin el CHECK | con el CHECK |
|---|---|---|
| marcar un credito **ACTIVO** como `soloPruebaHistorica = true` | **aceptado** | rechazado: `violates check constraint` |

Y que significa eso: la bandera `soloPruebaHistorica` es justamente la que saca
al credito del calculo de mora y del planificador (`mora.service.ts` y
`loans.scheduler.ts` filtran por `soloPruebaHistorica: false` en nueve sitios).
Un credito con dinero de verdad marcado por error deja de generar mora y
desaparece de los informes de mora **sin que nada falle a la vista**. Eso es lo
que el CHECK impide.

Anadirlo a una base con informacion financiera es seguro: en la base de pruebas
**0 filas** violarian la condicion, y el `ALTER TABLE ... ADD CONSTRAINT` entra
sin `NOT VALID`. En la base desplegada no se comprobo —no se toca—, pero la
consulta para comprobarlo antes es la de arriba.

## Limite de esta medicion

Compara **esquemas vacios**: dice que objetos crea cada camino, no como se
comporta cada uno sobre una base con datos. La ruta de actualizacion de una base
existente con informacion financiera no se probo aqui, y no se probara sobre la
desplegada.
