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
## Actualizacion: si habia divergencia, y ya no la hay (09-12-2026)

El resumen de arriba se midio comparando **dos bases entre si** (una hecha con
`db push` y otra con `migrate deploy`). Eso responde "que crea cada camino",
pero no responde "lo que crean las migraciones es lo que dice
`schema.prisma`". La comprobacion que faltaba es otra:

    prisma migrate diff --from-config-datasource --to-schema src/prisma/schema.prisma

contra una base construida **solo** con las migraciones. Daba **7 operaciones**,
no cero. Las dos causas, medidas:

| causa | cuantas | de donde sale |
|---|---|---|
| claves ajenas con `NO ACTION` donde el esquema dice `Restrict` | 6 | `20261127150000_expediente_historico` se escribio a mano con `REFERENCES ... ON UPDATE CASCADE` dentro del `CREATE TABLE` y sin `ON DELETE`; PostgreSQL aplica `NO ACTION` por omision, y una relacion obligatoria de Prisma significa `Restrict` |
| un indice con otro nombre | 1 | `20261128000000_indice_mora_prestamo_cuota` escribio el nombre completo (77 caracteres) y PostgreSQL lo trunco a 63 dejando `..._soloPruebaHistoric`; Prisma trunca conservando el sufijo y espera `..._soloPruebaHist_idx` |

Con constraints no diferibles `NO ACTION` y `RESTRICT` rechazan igual el borrado
del padre, asi que **ninguna de las siete cambiaba un resultado**. Lo que si
rompian es la premisa del mandato: que el historial complete de migraciones
permita reconstruir el sistema. Se arreglan en
`20261209130000_alinear_migraciones_con_esquema`, que no crea ni borra filas y
no cambia tipos ni columnas.

### Las dos verificaciones que pedia el mandato

**1. Instalacion nueva.** Base `credisur_nueva2` creada vacia en el contenedor
aislado `credisur-aislada` (puerto 55483) y construida con `prisma migrate
deploy`:

| medida | resultado |
|---|---|
| migraciones aplicadas | 61 |
| tablas | 47 |
| cuentas contables | 32 |
| codigos criticos presentes | 8 de 8 |
| `migrate diff` contra el esquema | **vacio** |

**2. Actualizacion sobre una copia aislada de una base existente.** Esta es la
ruta que el limite de abajo decia que no se habia probado. `credisur_e2e_fase4`
se hizo con `db push` y por eso **no tiene `_prisma_migrations`**; se copio con
`pg_dump | psql` a `credisur_copia`, se marco como base de la version anterior
(las 59 migraciones previas) y se corrio `migrate deploy`, que aplico solo las
dos nuevas. Comparada con la original, que no se toco:

| medida | original | copia actualizada |
|---|---|---|
| clientes / prestamos / pagos | 146 / 121 / 185 | 146 / 121 / 185 |
| asientos contables / lineas | 329 / 786 | 329 / 786 |
| claves ajenas | 96 | 96 |
| CHECKs | 2 | 2 |
| cuentas contables | 26 | **32** |
| `migrate diff` contra el esquema | — | **vacio** |

Los datos quedan intactos, las restricciones SQL siguen todas en pie y las seis
cuentas que faltaban entran como catalogo: **ni un movimiento contable nuevo**
(asientos y lineas no se mueven).

### Lo que sigue sin medirse

La base desplegada no se toco ni se tocara. `db push` sigue sin ser la
estrategia de produccion: el camino es `migrate deploy`, y ahora esta probado en
las dos direcciones.
## Comprobaciones pedidas antes del cierre (09-12-2026)

### El upsert no pisa atributos que haya que conservar

Medido, no razonado. Primero: **ningun camino del codigo escribe `Account`**
salvo `sembrarCatalogoContable`. No hay endpoint, controlador ni pantalla que
renombre o desactive una cuenta (`grep` de `account.create|update|delete|upsert`
en todo `src`: una sola coincidencia, la de la siembra). Segundo: las **26**
cuentas que ya existian en la base de pruebas se compararon campo a campo
—`name`, `type`, `nature`, `description`, `isActive`— contra el catalogo
canonico, y **no hay ni una diferencia**; lo unico que cambia son las 6
ausentes.

Limite dicho: la sonda ve una base. Como ningun codigo escribe `Account`, una
divergencia solo podria venir de SQL a mano. Si eso pasara, el `update` del
upsert pondria `isActive = true` y devolveria el nombre canonico. **No se añade
una guarda** porque hoy no cambia ningun resultado; queda anotado aqui para que
la decision sea visible si algun dia se abre una pantalla de edicion de cuentas.

### Importes, saldos y movimientos, no solo conteos

La primera verificacion comparaba filas. Esta compara dinero, entre la base
original intacta y la copia actualizada:

| suma | original | copia actualizada |
|---|---|---|
| pagos | 19.496.000 | 19.496.000 |
| saldo pendiente de prestamos | 46.264.000 | 46.264.000 |
| monto de prestamos | 54.800.000 | 54.800.000 |
| total pagado | 19.496.000 | 19.496.000 |
| interes total | 10.760.000 | 10.760.000 |
| debitos / creditos del libro | 109.052.000 / 109.232.000 | 109.052.000 / 109.232.000 |
| cajaDelta | 1.422.000 | 1.422.000 |
| transacciones | 109.202.000 | 109.202.000 |

Identicas al centavo.

### Lo que la comprobacion de integridad encontro de paso

Debitos y creditos globales no coinciden: **180.000 de diferencia, 6 asientos de
PAGO descuadrados**. Tres cosas, por orden:

1. **No lo causo esta intervencion**: los mismos 6 estan en la base original y
   en la copia.
2. **La primera consulta no los veia.** `sum("debitAmount") <> sum("creditAmount")`
   agrupando por asiento daba **cero**, porque cada linea tiene uno de los dos
   campos en `NULL` (463 y 323 de 786) y `NULL <> x` no es verdadero. Con
   `coalesce(...,0)` salen los 6. La reconciliacion del producto
   (`ledger.service.ts`, `verificarIntegridad`) **ya usa `coalesce`**, asi que
   los detecta ella sola: no hace falta añadir nada.
3. **El codigo actual no los reproduce.** Les falta la linea de debito de caja,
   y `registrarPago` la añade sin condicion mientras `registrarAsiento` rechaza
   cualquier asiento que no cuadre. Se comprobo registrando un pago real por la
   API: el asiento sale cuadrado (debito `1.2.1.E` 5.000 / credito `3.1` 5.000)
   y el recuento de descuadrados sigue en 6 con un asiento mas.

Limite: **no se determino que los produjo**. Se crearon entre las 13:29 y las
13:31 del 09-12-2026 en la base de pruebas, dentro del mismo proceso que
despues escribio asientos sanos, y son indistinguibles de los sanos en ruta,
metodo de pago, transaccion de caja y clave de idempotencia. Queda como
anomalia de la base de fixtures, no como defecto reproducible del producto.

### El historial de la copia es reconstruido, no certificado

Importante para leer bien la segunda verificacion: `credisur_e2e_fase4` se creo
con `db push` y **no tiene `_prisma_migrations`**. El historial de la copia se
**reconstruyo** insertando las 59 migraciones previas como aplicadas, tomando
los checksums de la base recien construida con `migrate deploy`. Eso prueba que
las dos migraciones nuevas entran sobre un esquema con datos reales sin
perderlos, pero **no es una copia certificada del historial real de Neon**: la
base desplegada no se toco ni se copio, y su historial no se ha verificado
aqui.

### Los nombres fisicos de tablas: era un error de medicion

El reporte inicial decia que las migraciones dejaban la tabla de usuarios como
`Usuario` y no `usuarios`. No habia nada que arreglar: los modelos `Usuario`,
`Cliente`, `Pago`, `Prestamo`, `Producto`, `Gasto`, `Transaccion` y
`EfectoProvisional` **no llevan `@@map`**, asi que sus tablas estan en
PascalCase a proposito y la consulta `select ... from usuarios` fallaba porque
esa tabla no existe ni debe existir. Lo que si habia era otra cosa, y es lo que
se arreglo: las **7** operaciones de `migrate diff` (6 claves ajenas con
`NO ACTION` y un nombre de indice truncado por PostgreSQL en vez de por Prisma).
Las dos cosas son independientes.
