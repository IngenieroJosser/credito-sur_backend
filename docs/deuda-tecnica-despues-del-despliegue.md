# Deuda técnica: qué hacer DESPUÉS de desplegar

Escrito para quien planifique la siguiente tanda. Nada de esto entra en el
despliegue de estabilización: son trabajos que necesitan su propia medición y
su propia red de pruebas.

El criterio para ordenarlo no es «este archivo es largo». Es este:

> ¿Obliga a hacer el mismo arreglo dos o tres veces?

Un archivo de 4.000 líneas que solo se toca entero no cuesta nada. Una pantalla
copiada tres veces cuesta cada arreglo multiplicado por tres, y además las
copias divergen en silencio. Esa diferencia sí está medida.

Todas las cifras de este documento se midieron el **2026-12-03**.

---

## 1. Lo que ya se ha pagado varias veces: las pantallas copiadas por rol

| pantalla                      | copias |
| ----------------------------- | ------ |
| `cuentas-vencidas`            | 5      |
| `cuentas-mora`                | 5      |
| `rutas/[id]`                  | 3      |
| `clientes/[id]`               | 3      |
| `pagos/registrar/[clienteId]` | 2      |
| `reportes/operativos`         | 2      |

No son re-exportaciones: son copias reales que ya divergieron. En esta misma
tanda hubo que arreglar lo mismo en dos sitios más de una vez, y la copia del
supervisor de `pagos/registrar` resultó ser **una simulación con datos
inventados** que seguía siendo navegable por URL.

**Qué hacer:** unificar por pantalla, no por rol, empezando por las dos de
cinco copias. Lo que cambia entre roles es el alcance de los datos y qué
botones se ven; eso es un parámetro, no una copia del archivo.

**Lo que hay que medir antes:** qué diferencias de comportamiento tiene hoy
cada copia. Unificar dos copias que divergieron sin saber en qué divergieron es
cambiar el comportamiento de un rol sin decirlo.

---

## 2. Los archivos largos, en su sitio

Los cinco más grandes de cada repositorio, medidos:

    backend                                frontend
    6.763  routes/routes.service.ts        4.489  dashboards/VistaCobrador.tsx
    6.046  loans/loans.service.ts          3.613  dashboards/SupervisorCobroView.tsx
    5.561  accounting/accounting.service.ts 3.129 app/admin/contable/page.tsx
    4.198  approvals/approvals.service.ts  2.639  app/admin/rutas/[id]/ruta-client.tsx
    3.232  importaciones/importaciones...  2.585  components/rutas/RutasPageView.tsx

`VistaCobrador.tsx` y `SupervisorCobroView.tsx` son el mismo trabajo dos veces:
caen en el punto 1, no aquí.

**Lo que NO se recomienda:** trocear por tamaño. En esta tanda, el defecto que
mataba `GET /routes` estaba en `ruta-operational-rules.ts`, que tiene 400
líneas, y se encontró midiendo, no leyendo. Partir `routes.service.ts` en diez
archivos no habría ayudado y habría movido 6.763 líneas en un repositorio donde
hay otra persona trabajando.

**Lo que sí:** sacar de esos archivos lo que ya está duplicado y tiene dueño
claro. La matemática del crédito ya se centralizó así, y funcionó.

---

## 3. Las 3.618 marcas de lint, que son 30

Medido hoy con `eslint "src/**/*.ts"` en el backend:

    3.618 errores + 11 avisos
      3.599 son `prettier/prettier`  (formato puro, ~65 archivos)
         19 errores de verdad
         11 avisos

Los 30 que no son formato:

    10  no-unnecessary-type-assertion
    10  no-unused-vars
     7  no-base-to-string
     1  no-loss-of-precision
     2  otros

**Qué hacer:** los 30 primero, uno por uno, porque `no-base-to-string` y
`no-loss-of-precision` pueden estar escondiendo un defecto real —el segundo es
literalmente «este número no se puede representar»—. El formateo masivo,
después y solo: un `prettier --write` sobre 65 archivos en un repositorio
compartido convierte cualquier revisión posterior en imposible, y además esta
máquina usa CRLF, así que un formateo hecho con la herramienta equivocada
reescribe los finales de línea de medio repositorio.

---

## 4. Lo que la medición de esta tanda dejó identificado y sin hacer

### 4.1 `GET /routes` tarda ~10 s a 0,5 CPU

Ya no mata el proceso, pero el reparto está medido y 6 de esos 10 segundos son
materializar columnas que el listado no usa. Está escrito con las cifras en
`docs/despliegue-de-estabilizacion.md`, sección 7.3, incluido **por qué no se
hizo**: un `select` deja en `undefined` las columnas no declaradas y la
proyección calcula meta, recaudo y mora. Antes hay que rastrear cada campo de
`prestamo` que leen los cinco sitios que lo consumen, y hacer que la prueba de
paridad ejercite los campos recortados.

### 4.2 Los objetos `Decimal` de Prisma cuestan 25 µs cada uno

Medido dentro del contenedor: la consulta de cuotas pasa de 1.021 ms a 403 ms
quitando sus dos columnas `Decimal` (12.480 filas, 24.960 objetos). Es un
patrón que afecta a cualquier consulta de dinero con muchas filas, no solo a
`/routes`.

**Lo que no se puede hacer:** convertir a `number` donde el dinero se calcula.
El sitio donde sí se puede es donde ya se hace `Number(...)` justo después, y
eso hay que comprobarlo caso por caso.

### 4.3 No hay registro de lecturas ni de inicios de sesión

`registros_auditoria` guarda **acciones de escritura**. `Usuario.ultimoIngreso`
es una sola marca de tiempo que se sobrescribe en cada entrada.

Consecuencia directa, y es la respuesta a la pregunta de si hubo uso indebido
de las versiones anteriores: el defecto de aislamiento del delta era una
**lectura**, así que no pudo dejar rastro. No hay evidencia de uso indebido, y
tampoco la hay de lo contrario. Afirmar cualquiera de las dos cosas sería
inventar.

**Qué hacer:** registrar los inicios de sesión (quién, cuándo, desde qué IP) y
los accesos a los endpoints que devuelven cartera. Sin eso, la próxima pregunta
de este tipo tampoco se podrá contestar.

### 4.4 `Pago.rutaId` está vacío en 64.000 de 64.091 filas

La columna se añadió sin relleno. Filtrar pagos por ella esconde el dinero de
los días viejos. El procedimiento de relleno está escrito y **sin autorizar**
en `docs/relleno-ruta-id-de-pagos.md`, con su ensayo en seco: 0 filas
rellenables con la información que existe hoy.

### 4.5 Los costos contables `5.x` no cuadran con el listado de egresos

Medido en las dos bases de prueba: la cuenta `5.1` (Costo de Artículos
Vendidos) tiene 80 líneas y 28.000.000 en `credito_sur_test`. El cálculo de
utilidad del backend suma `4.x` **y** `5.x`; el listado de egresos del panel
exige `4.`, así que esos 28 millones cuentan en la utilidad y no se ven en la
lista. Por dos caminos distintos según el asiento: si tiene línea de ingreso,
el costo queda dentro del movimiento de la venta; si no la tiene, el movimiento
llega con `accountCode` `5.1` y el clasificador lo descarta.

**Esto es una decisión del negocio, no un arreglo:** cómo se presenta un costo
de mercancía vendida. No se toca sin que alguien lo decida, y la regla de no
convertir un costo contable en una salida de efectivo sigue valiendo.

---

## 5. Lo que esta tanda enseñó sobre las pruebas

Dos lecciones que valen más que cualquier arreglo de la lista:

1. **Una centinela que mira un archivo vigila un archivo, no una regla.** La
   que prohíbe construir un formateador de fecha por llamada existía desde
   antes y leía solo `src/utils/date-utils.ts`. El defecto que mató `/routes`
   estaba en `src/routes/`. Ahora recorre los 252 archivos del backend, con un
   piso medido para que no pueda pasar por no mirar nada.

2. **Comprobar la centinela al revés, metiendo el defecto a mano.** Se hizo con
   todas las de esta tanda, y en dos casos reveló que el indicio ya no
   distinguía el defecto del comportamiento correcto.
