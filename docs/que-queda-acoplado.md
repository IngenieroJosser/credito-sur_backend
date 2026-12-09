# Qué queda acoplado, medido

Respuesta a «analizar si el acoplamiento restante viene de estado duplicado,
responsabilidades mezcladas, efectos interdependientes, transiciones de estado
mal organizadas o dependencias funcionales legítimas», para los dos archivos
que el encargo nombra.

El encargo pide expresamente **no forzar extracciones que exijan trasladar
numerosos parámetros ni introducir arquitecturas nuevas**. Lo que sigue dice qué
se midió, qué se hizo y qué se recomienda **no** hacer.

---

## 1. `routes.service.ts` (backend)

### Lo medido

| | |
|---|---|
| Líneas | 4.706 → **4.530** |
| Métodos | 50 |
| Imports de helpers ya extraídos | 10 |

Los cinco métodos más largos, antes de esta tanda:

| líneas | método |
|---|---|
| **804** | `findOne` |
| 391 | `cerrarJornadaRegularizada` |
| 266 | `findAll` |
| 236 | `listarCreditosAsignadosACobrador` |
| 234 | `activarRutaHoy` |

`findOne` era, con diferencia, el mayor. Y su tamaño **no venía de la lógica**:
de sus 804 líneas, 120 estaban en blanco, 64 eran comentario, y había solo 8
`await` de Prisma y 22 `map`/`filter`/`reduce`. Lo que ocupaba el archivo era la
**forma de los datos**: un árbol de `include` de **173 líneas** con 16 bloques
`select`/`include` anidados.

### Lo hecho

El árbol se mudó a `src/routes/detalle-de-ruta-consulta.ts` como
`includeDelDetalleDeRuta(rutaId, hoyInicioUTC)`. `findOne` pasa de 804 a 632
líneas.

**Dos parámetros, y los dos hacen falta**: el id de la ruta, para el filtro
anidado que acota los créditos a esa ruta, y el inicio del día en Bogotá, para
no traerse las cuotas futuras. No es trasladar estado: es la consulta y sus dos
cotas.

**Un hallazgo del camino, medido.** Anotar el retorno como
`Prisma.RutaInclude` ensancha el árbol y `findFirst` deja de saber que trae
`asignacion.cliente`: dos errores de tipo aparecieron en el propio `findOne`.
Es el mismo patrón de «el tipo declarado tapa lo que el tipo inferido sabía».
Se resolvió con `satisfies Prisma.RutaInclude`, que valida la forma y conserva
los literales.

**La centinela se mudó con él.** `mora-de-la-ruta.spec.ts` leía el texto de
`findOne` y buscaba el filtro `rutaId: id` dentro del include; ahora lee el
archivo nuevo y busca el atajo `rutaId,`. Se le añadió una prueba que faltaba:
que `findOne` **llame** a ese include —sin ella, las dos de antes seguirían
pasando sobre un archivo que ya nadie usa—. Y se rebajó su piso de 3.000 a
2.000 caracteres, porque el cuerpo que mira es más corto. Comprobada al revés:
quitando el filtro a mano, falla.

### Lo que se recomienda NO hacer

`cerrarJornadaRegularizada` (391 líneas) y `actualizarDeudasJornadaPendiente`
(181) son **dependencias funcionales legítimas**: una transacción de dinero con
sus validaciones, su auditoría y su notificación. Partirlas obliga a pasar la
transacción de Prisma, el actor, la fecha operativa y el acumulado de cada paso
—exactamente «trasladar numerosos parámetros para reducir líneas»—. El tamaño
aquí no es el problema: nadie tiene que tocar dos copias para un solo arreglo.

---

## 2. `VistaCobrador.tsx` (frontend)

### Lo medido

| | |
|---|---|
| Líneas | 4.253 |
| `useState` | **49** |
| `useEffect` | 13 |
| `useCallback` | 22 |
| Líneas del `return` principal | **1.309** |
| Estados que el JSX lee | **41 de 49** |
| Estados que **solo** usa el JSX | **24** |
| Bloques de modal condicionados por un `show*` | 11 |

### El acoplamiento está en el render, no en la lógica

Esto es la respuesta a la pregunta del encargo. Las extracciones de lógica ya
están hechas: 22 `useCallback` y los hooks que salieron antes
(`use-mis-creditos-asignados`, `usePeriodoKpiRuta`, `useCierrePendienteRuta`,
`use-hoy-bogota`…). Lo que queda es **un árbol de 1.309 líneas que lee 41 de
los 49 estados**, y 24 estados que no los usa nadie más que ese árbol.

De las cinco causas que el encargo lista, la que aplica es **responsabilidades
mezcladas en el render**, no estado duplicado ni efectos interdependientes:

- **Estado duplicado: lo hay, y es inofensivo.** 14 de los 49 estados son
  parejas `showXModal` + `visitaXSeleccionada`, donde el booleano es derivable
  del dato. Rastreadas una por una: el par de pago se escribe en 8 sitios de
  apertura y 3 de cierre, y **en los 11 se escriben los dos juntos**; el único
  sitio que los lee es `showPaymentModal && visitaPagoSeleccionada`. O sea que
  el estado imposible —«abierto sin visita»— no se puede dar hoy. Colapsar las
  parejas quitaría 22 escrituras y **no cambiaría ningún resultado**, así que se
  recomienda **no hacerlo** dentro de este encargo.
- **Efectos interdependientes: no es el cuello.** 13 efectos, y el que más
  encadena es el de la activación de la jornada, que se reescribió en §3 y tiene
  sus 23 pruebas.
- **Transiciones mal organizadas: tampoco.** El estado de una visita lo decide
  desde §2 un único sitio compartido (`shouldMarkVisitaAsPagado`).

### Por qué no se extrae más

Extraer el grupo de modales (líneas ~3.600 a 4.253) obligaría a pasarle el
`rutaActual`, la sesión, las 11 parejas de estado y una docena de callbacks de
recarga. Es literalmente lo que el encargo prohíbe. Hacerlo «bien» pide primero
decidir otra cosa, que no está en este alcance:

> **Las pantallas bifurcadas por rol.** `VistaCobrador.tsx` (4.253 líneas) y
> `SupervisorCobroView.tsx` son copias reales que divergen: el mismo par
> `showPaymentModal`/`visitaPagoSeleccionada`, con la variante
> `visitaPagoSeleccionadaId`, está escrito dos veces. En §2 un solo arreglo hubo
> que hacerlo en **cuatro** archivos. Eso sí está medido, y es el único troceo
> que cambiaría algo real: deja de haber dos sitios donde arreglar lo mismo.

Esa unificación es una decisión de alcance, no una refactorización mecánica, y
no se emprende sin autorización expresa: toca las dos pantallas donde entra el
dinero.

---

## Límite de la medición

Las cifras de líneas, estados y efectos son conteos sobre el código actual. La
afirmación de que las 11 parejas de estado se escriben siempre juntas se
comprobó rastreando **todos** sus sitios en `VistaCobrador.tsx`; no cubre lo que
pudiera hacer un componente hijo que recibiera los `set*` por props, y no hay
ninguno que los reciba.
