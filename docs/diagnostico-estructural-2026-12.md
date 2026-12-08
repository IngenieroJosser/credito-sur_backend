# Diagnóstico estructural y plan de refactorización

Fecha de la medición: 8 de diciembre de 2026.
Ramas de trabajo: `refactor/estructura-2026-12` en los dos repositorios.

Este documento registra la línea base **medida** y el orden de intervención, antes
de tocar código. La misma medición se repite al cerrar para poder comparar.

Cómo reproducir las cifras: los scripts de medición están descritos en el
apartado «Metodología». No dependen de instalar nada nuevo.

---

## 1. Estado de los repositorios, verificado

Las versiones desplegadas que se reportaron coinciden con `origin/main` en los
dos repositorios:

| Repositorio            | SHA reportado como desplegado              | `origin/main` | Coincide |
| ---------------------- | ------------------------------------------ | ------------- | -------- |
| `credito-sur_backend`  | `6150c625bf305c3724706c64242b7680eb0bc57e` | `6150c62`     | sí       |
| `credito-sur_frontend` | `b05e2a1ef9c5c4fb6b074934743e052767492ca3` | `b05e2a1e`    | sí       |

Dos observaciones del estado local, que no son de refactorización pero afectan a
cualquiera que trabaje en esta máquina:

- La rama local `main` del backend estaba **6 commits por detrás** de
  `origin/main`. Se adelantó a `origin/main` sin reescribir nada, porque era
  estrictamente un ancestro.
- La rama de trabajo del backend llevaba **dos commits sin publicar** que no
  estaban en ninguna otra parte: la documentación de aceptación y el arreglo de
  respaldos (`pg_dump` ausente de la imagen, criterio de éxito invertido y
  punto de control de memoria en la exportación a Excel). La rama de
  refactorización se creó **por encima de ellos** para no dejarlos huérfanos,
  así que contiene `origin/main` + esos dos commits.

Nada se ha publicado. No hay push ni despliegue.

---

## 2. Línea base

### Tamaño del código

|                                       | Backend | Frontend |
| ------------------------------------- | ------: | -------: |
| Archivos de producción                |     273 |      490 |
| Líneas de producción                  |  85.575 |  120.879 |
| Archivos de pruebas                   |     136 |      183 |
| Líneas de pruebas                     |  40.670 |   28.607 |
| Líneas de migraciones                 |     103 |        — |
| Líneas generadas                      |       — |      328 |
| Archivos de producción > 800 líneas   |      20 |       35 |
| Archivos de producción > 1.500 líneas |      12 |       13 |

### Calidad

| Indicador                                         | Backend | Frontend |
| ------------------------------------------------- | ------: | -------: |
| Errores de TypeScript                             |       0 |        0 |
| Errores de ESLint                                 |   3.940 |        2 |
| — de los cuales son formato (`prettier/prettier`) |   3.921 |        0 |
| — hallazgos reales de código                      |      19 |        2 |
| Avisos de ESLint                                  |       9 |        3 |
| Dependencias circulares                           |   **0** |    **0** |
| Duplicación de producción (ventana de 14 líneas)  | 14,87 % |   7,93 % |
| `any` en producción                               |       2 |        1 |
| `any` en pruebas                                  |      51 |        1 |
| Suites de pruebas                                 |     134 |      143 |
| Pruebas                                           |   1.324 |    8.933 |
| Pruebas que pasan                                 |   1.320 |    8.933 |
| Pruebas que fallan                                |       0 |        0 |
| Pruebas que no se pudieron ejecutar               |       2 |        0 |
| Pruebas omitidas                                  |       2 |        0 |
| Archivos que `prettier --check` reformatearía     |      76 |      488 |

Las dos pruebas que no se pudieron ejecutar son
`importaciones/preparacion/importacion-historica.aislada.spec.ts` y
`expediente-historico.aislada.spec.ts`. Las dos piden el PostgreSQL aislado de
`127.0.0.1:55483` y fallan con «Can't reach database server». Docker no estaba
arrancado en el momento de la medición. **No son una regresión**: el código no
participa en el fallo. Quedan pendientes de ejecutar con el contenedor en pie.

---

## 3. Lo que NO hay que arreglar

Esto es la mitad del valor de medir. Cuatro partidas del encargo no tienen
trabajo detrás porque ya están bien:

**Dependencias circulares: cero.** Grafo completo de imports relativos y de
alias `@/`, 390 archivos en el backend y 674 en el frontend, componentes
fuertemente conexos por Tarjan. Ni un ciclo, tampoco entre pruebas. No hay nada
que romper.

**Tipado débil y `any` injustificado: prácticamente inexistente.** 2
ocurrencias de `any` en 85.575 líneas de producción del backend y 1 en 120.879
del frontend. Las 51 del backend están en pruebas y son los dobles tipados, que
es su sitio. Buscar `any` aquí sería gastar atención en un problema que no
existe.

**TypeScript: cero errores** en los dos repositorios, en modo completo.

**Formato masivo: no se toca, y además no cambiaría nada.** 3.921 de los 3.940
errores de ESLint del backend son `prettier/prettier`, repartidos en 79
archivos, y 2.400 de ellos son un único síntoma —un retorno de carro de más o
de menos— porque el repositorio mezcla finales de línea (`core.autocrlf=true`
sin `.gitattributes`: 514 archivos CRLF, 145 LF y 24 mixtos en el frontend). El
frontend está peor en apariencia —`prettier --check` reformatearía 488 de sus
archivos— y mejor en la práctica, porque su configuración de ESLint no incluye
la regla de prettier y su lint sale limpio.

Reformatear no cambia ningún resultado y rompería la lectura del historial para
el otro desarrollador, así que **no se hace**. Lo que sí tiene coste real es que
en el backend el lint quedó inservible como control: 19 hallazgos de verdad
están enterrados bajo 3.921 avisos de formato. La recomendación es filtrar la
regla al leer el informe, no reformatear.

---

## 4. Hallazgos con evidencia

### 4.1 La duplicación del backend está concentrada en las plantillas de exportación

14,87 % de duplicación, y los pares que más repiten son todos del mismo
directorio:

| bloques repetidos | archivos                                              |
| ----------------: | ----------------------------------------------------- |
|                74 | `templates/exports/gastos-export` ↔ `historial-pagos` |
|                40 | `cartera-creditos` ↔ `reporte-operativo`              |
|                28 | `reporte-contable` ↔ `reporte-operativo`              |
|                27 | `clientes` ↔ `cuentas-mora`                           |
|                24 | `cartera-creditos` ↔ `reporte-contable`               |

Son 14 plantillas y 9.625 líneas, con un único archivo compartido entre ellas
(`riesgo-labels.ts`, 71 líneas). Lo que se copia no es el diseño de cada
reporte: es la **maquinaria**.

- **183 declaraciones de color** repartidas en 13 plantillas, en cuatro formas
  distintas: un objeto `const C` a nivel de módulo con valores ARGB para
  ExcelJS, constantes sueltas en hexadecimal dentro de cada función de PDF, y
  en `inventario.template.ts` dos objetos separados `XL` y `PDF`.
- `fmtFecha` y `fmtCOP` escritos a mano en 3 plantillas cada uno, idénticos.
- `solidFill` y `cellBorder` (envoltorios de ExcelJS) repetidos.
- La marca de agua del logo al 8 % de opacidad y 300 px centrados
  (`drawWatermark`), el encabezado de página, el encabezado de tabla y el pie
  con número de página: **copiados en cada plantilla**, con el mismo cuerpo.

Hay un detalle que impide unificar a ciegas, y es el motivo de que esto se mida
antes de tocarlo: **el mismo nombre de color tiene valores distintos en
plantillas distintas.** No es solo la notación ARGB frente a hexadecimal, que
describe el mismo color; hay divergencias reales:

| token      | valor A                  | valor B                      |
| ---------- | ------------------------ | ---------------------------- |
| `GRIS_MED` | `#94A3B8` (9 plantillas) | `#718096` (4)                |
| `AZUL_MED` | `#2676AC` (7)            | `#2B7BB5` (4)                |
| `GRIS_TXT` | `#475569` (9)            | `#2D3748` (4)                |
| `NAR_DARK` | `#D95C0F` (5)            | `#D4600A` (2), `#C05A18` (1) |

Unificarlos cambiaría el aspecto impreso de algunos reportes, y el encargo
prohíbe el rediseño visual. Así que la extracción saca **la maquinaria y los
valores que ya coinciden**, y deja los divergentes como anulación local
explícita. Cuál de los dos grises es el correcto es una decisión de negocio:
queda registrada, no resuelta.

### 4.2 La duplicación del frontend es la bifurcación por rol

7,93 %, y los pares que más repiten son pantallas que existen dos veces porque
dos roles las usan:

| bloques | pantalla duplicada                                                     |
| ------: | ---------------------------------------------------------------------- |
|      83 | `VistaCobrador.tsx` ↔ `SupervisorCobroView.tsx`                        |
|      58 | `admin/reportes/operativos` ↔ `supervisor/reportes/operativos`         |
|      50 | `admin/rutas/[id]/ruta-client.tsx` ↔ `coordinador/rutas/[id]/page.tsx` |
|      40 | `ruta-client.tsx` ↔ `VistaCobrador.tsx`                                |
|      32 | `admin/clientes/[id]` ↔ `supervisor/clientes/[id]`                     |
|      23 | `admin/prestamos/[id]` ↔ `coordinador/creditos/[id]`                   |
|      14 | `cobranzas/page.tsx` ↔ `supervisor/page.tsx`                           |

Estas copias **divergen**, no son re-exportaciones. El coste no es el número de
líneas: es que un arreglo hay que hacerlo dos o tres veces, y en la práctica no
se ha hecho. Es el mismo precio que ya se pagó varias veces en intervenciones
anteriores.

### 4.3 Los archivos más grandes

Backend (producción):

| líneas | archivo                                      |
| -----: | -------------------------------------------- |
|  6.744 | `src/routes/routes.service.ts`               |
|  6.087 | `src/loans/loans.service.ts`                 |
|  5.587 | `src/accounting/accounting.service.ts`       |
|  4.198 | `src/approvals/approvals.service.ts`         |
|  3.232 | `src/importaciones/importaciones.service.ts` |
|  2.870 | `src/clients/clients.service.ts`             |
|  2.608 | `src/payments/payments.service.ts`           |

Frontend (producción):

| líneas | archivo                                         |
| -----: | ----------------------------------------------- |
|  4.489 | `components/dashboards/VistaCobrador.tsx`       |
|  3.613 | `components/dashboards/SupervisorCobroView.tsx` |
|  3.156 | `app/admin/contable/page.tsx`                   |
|  2.639 | `app/admin/rutas/[id]/ruta-client.tsx`          |
|  2.594 | `components/rutas/RutasPageView.tsx`            |
|  2.484 | `app/coordinador/rutas/[id]/page.tsx`           |
|  2.410 | `app/admin/users/page.tsx`                      |

`routes.service.ts` sigue por encima de las 7.000 líneas que se reportaron
—6.744 ahora— y `VistaCobrador.tsx` por debajo de las 4.300 —4.489—. Los dos
mueven dinero. Se intervienen **después** de las zonas sin riesgo financiero, no
antes.

### 4.4 Los 19 hallazgos reales de lint del backend

Solo cinco están en código de producción:

| archivo                             | regla                       | qué es                                                                                     |
| ----------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------ |
| `src/common/dinero.util.ts:77`      | `no-base-to-string`         | el mensaje de error imprime `[object Object]` si llega un objeto donde se espera una cifra |
| `src/loans/loans.controller.ts:586` | `no-unsafe-enum-comparison` | compara un enum con un literal de texto                                                    |
| `src/auth/auth.controller.ts:15`    | `no-unused-vars`            | import sin usar                                                                            |
| `src/common/metricas.service.ts:12` | `no-unused-vars`            | import sin usar                                                                            |
| `src/loans/mora.service.ts:591`     | `no-unused-vars`            | variable asignada y no usada                                                               |

Comprobado el segundo antes de llamarlo defecto: `TipoPrestamoDto.ARTICULO` vale
exactamente `'ARTICULO'`, así que la guarda de Punto de Venta **funciona**. Es un
aviso de tipado, no un agujero de permisos. Arreglarlo deja la guarda a prueba
de que alguien renombre el enum; no cambia ningún resultado hoy.

Los 14 restantes están en pruebas: aserciones de tipo innecesarias, imports sin
usar y un `eslint-disable` que ya no tapa nada.

En el frontend hay 2: dos imports sin usar, uno de ellos
(`derivarPlazoMeses` en `NotificacionDetalleModal.tsx`) en un componente de
2.341 líneas. Los otros tres avisos están en `coverage/`, que es salida generada
y debería estar excluida del lint.

---

## 5. Clasificación y orden de intervención

El criterio es el del encargo: beneficio alto y riesgo bajo antes de tocar
procesos financieros.

| #   | Intervención                                                        | Impacto | Riesgo   | Por qué en este orden                                                                                                      |
| --- | ------------------------------------------------------------------- | ------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| 1   | Maquinaria compartida de las plantillas de exportación              | alto    | **bajo** | no hay lógica financiera; es el mayor foco de duplicación del backend; se puede caracterizar comparando la salida generada |
| 2   | Hallazgos reales de lint y salida generada fuera del lint           | bajo    | **nulo** | deja el control de lint utilizable y quita ruido permanente                                                                |
| 3   | Pantalla de reportes operativos compartida entre admin y supervisor | alto    | bajo     | 58 bloques duplicados, presentación pura, sin registrar dinero                                                             |
| 4   | Detalle de cliente compartido entre admin y supervisor              | alto    | medio    | 32 bloques; la copia del supervisor tiene defectos propios que hay que tratar aparte, no de tapadillo                      |
| 5   | Reparto de `routes.service.ts` por capacidades                      | alto    | **alto** | 6.744 líneas, transacciones y cartera; exige pruebas de caracterización antes de mover una línea                           |
| 6   | Reparto de `VistaCobrador.tsx`                                      | alto    | **alto** | es la pantalla del dinero del cobrador y depende de IndexedDB y de la sincronización                                       |

Los dos últimos no se empiezan sin que lo anterior esté verificado y sin pruebas
de caracterización delante. El encargo prohíbe fragmentar transacciones
existentes, y en `routes.service.ts` el límite transaccional no está donde se
ve: eso se documenta antes de separar.

---

## 6. Metodología

Para que la comparación final sea honesta, las cifras de «antes» y «después»
salen del mismo procedimiento:

- **Tamaño y `any`**: recorrido del árbol excluyendo `node_modules`, `.next`,
  `dist`, `build` y `coverage`; clasificación en producción, pruebas, generado y
  migraciones por la ruta del archivo; `any` contado como palabra completa,
  saltando líneas de comentario.
- **Ciclos**: grafo de imports relativos y de alias `@/` resueltos a archivo
  real, y componentes fuertemente conexos. Un componente de más de un nodo es un
  ciclo.
- **Duplicación**: ventanas de 14 líneas significativas, normalizadas quitando
  comentarios, espacios y literales de texto, con huella SHA-1. Es una medida
  **conservadora**: no detecta duplicados en los que se cambiaron los nombres,
  así que el porcentaje real es igual o mayor.
- **Pruebas**: suite completa con dos workers. El backend necesita el límite
  porque cada worker pide unos 600 MB de heap.
- **Lint y TypeScript**: `eslint --format json` sobre todo el árbol y
  `tsc --noEmit`, sin filtros.

El límite de todas estas medidas: ven lo que el árbol de archivos y las pruebas
ejecutan. La duplicación semántica —dos reglas de negocio equivalentes escritas
distinto— no la detecta ninguna, y se busca leyendo.

---

## 7. Lo que queda fuera de esta intervención

Por decisión del encargo, y registrado para que no se vuelva a abrir:

- No se cambia la arquitectura: ni hexagonal, ni Clean, ni microservicios.
- No se corrige el formato en masa.
- No se añaden dependencias.
- No se tocan migraciones, esquema ni datos históricos.
- No se modifica nada en Render, Vercel ni Neon, y no se prueba carga sobre el
  entorno desplegado, que tiene que seguir en pie para las pruebas de aceptación
  de cartera.
- No hay push ni despliegue sin autorización expresa.
