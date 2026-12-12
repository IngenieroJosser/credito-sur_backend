# Lo que el backend contesta, rol por rol

Medido el 09-12-2026 contra la base aislada `credisur_e2e_fase4`, con los siete
usuarios del seed. **1.904 peticiones**: 238 endpoints x 7 roles + 1 sin token.

La regla de la medicion: **un 200 no se toma por autorizacion correcta**. Lo que
se exige es lo contrario, que es lo comprobable:

- un rol **no** declarado en `@Roles` recibe 401 o 403;
- una peticion **sin token** recibe 401;
- y un rol **si** declarado no recibe 403 cuando el dato es suyo.

Las 238 rutas se sacaron leyendo los decoradores de los 24 controladores, y se
llamaron todas con un id inventado para que el guardia -que corre ANTES de las
tuberias de validacion- decida sin que el controlador haga nada. Nueve
endpoints se omitieron a proposito, con el motivo escrito en la sonda: los seis
de `auth` que crean usuarios o rotan tokens, `POST /backup/run` (lanza un
respaldo entero) y `POST /push/test` (manda notificaciones de verdad).

## Resultado

| | cuantos |
|---|---|
| Rol NO declarado que recibio algo distinto de 401/403 — **exposicion** | **0** |
| Peticion sin token que no recibio 401 | **1**: `GET /health`, a proposito |
| Rol declarado que recibio 403 | 41, **ninguno** por un fallo de autorizacion (abajo) |

## Los 41, uno a uno

Con un id inventado un 403 puede significar dos cosas muy distintas, y
distinguirlas exigio repetir la medicion con **ids reales**:

**22 de `importaciones`: es la matriz de permisos granulares, no el rol.**
Ese controlador usa `PermisosGuard` con `@Permisos('importaciones')`, y en la
base solo el SUPER_ADMINISTRADOR tiene esa accion:

```
select r.nombre, p.accion from roles r
  join roles_permisos rp on rp.rolId = r.id
  join permisos p on p.id = rp.permisoId
 where p.accion in ('importaciones','backup','archivados');
-->  ADMIN|archivados   COORDINADOR|archivados
     SUPER_ADMINISTRADOR|archivados   SUPER_ADMINISTRADOR|importaciones
```

El `@Roles` de esos metodos nombra a ADMIN, pero el permiso manda, y el seed lo
dice expresamente: «el superadmin se lo concede desde la matriz de permisos».
Nadie tiene `backup`, asi que respaldar es solo del superadministrador.
Funciona como esta disenado; lo unico mejorable es que el `@Roles` lee como si
ADMIN pudiera.

**3 de `importaciones` que niegan al propio SUPER_ADMINISTRADOR** no son
autorizacion: el servicio de carga historica lanza
`ForbiddenException('La carga de prueba solo esta habilitada en la base
PostgreSQL aislada')`, que es una guarda de seguridad del propio caso de uso.

**11 de `routes` y 5 de `usuarios`: propiedad del dato, y es correcto.**
Repetida la medicion con la ruta real del cobrador y con el id de cada usuario:

| | con id inventado | con el dato propio |
|---|---|---|
| `GET /usuarios/:id` (los cinco roles de calle) | 403 | **200** el propio, **403** el de otro |
| `GET /routes/:id` (COBRADOR) | 403 | **200** |
| `GET /routes/:id/daily-visits` (COBRADOR) | 403 | **200** |
| `GET /routes/:id`, `/daily-visits`, `PATCH /routes/:id` (SUPERVISOR) | 403/404 | **200** con la ruta asignada a el |

Las tres del SUPERVISOR hicieron falta asignarle la ruta (`rutas.supervisorId`)
para medirlas: sin ruta asignada el backend le contesta 404 en el detalle y 403
en las visitas, que es el comportamiento correcto y encaja con como trabaja el
supervisor —sale a cobrar en LAS RUTAS QUE LLEVA, no en todas—.

## Dos cosas que la medicion dejo claras y conviene saber

- **El cobrador no puede activar su propia jornada**: `POST /routes/:id/activar-hoy`
  declara SUPERVISOR, COORDINADOR, ADMIN y SUPER_ADMINISTRADOR, y al cobrador le
  contesta 403. Es correcto, y es lo que da sentido a la autorizacion local de la
  jornada: en la calle no puede concedersela a si mismo.
- **`GET /routes/:id/activacion-hoy` contesta 404 si la ruta no tiene caja
  activa** («Caja de ruta no encontrada»), no porque falten permisos. Una ruta
  recien creada sin caja deja la pantalla del cobrador bloqueada por un motivo
  que no se parece a su causa.

## Limites de esta medicion

- Mide **el guardia**, no el contenido: que un rol reciba 200 no dice que la
  respuesta no traiga datos que no deberia ver. Eso es otra medicion.
- Los endpoints de escritura se llamaron con cuerpo vacio, asi que los roles
  autorizados responden 400 de validacion. Sirve igual para lo que se mide
  —403 o no 403— porque el guardia corre antes de validar.
- Es la base de pruebas: un usuario por rol y una sola ruta.

## Lo que falta aqui, y donde esta medido (09-12-2026)

Esta medicion mide **el guardia**. La otra pregunta —que trae la respuesta
cuando la llamada SI esta autorizada— se midio aparte el 09-12-2026, con los
cinco roles que tienen usuario en el seed, contra la misma base aislada:

| endpoint | ADMIN | SUPERVISOR | COBRADOR | CONTADOR | PUNTO_DE_VENTA |
|---|---|---|---|---|---|
| `GET /clients` | 200, 153 | 200, 127 | 200, 127 | 200, 153 | 200, 153 |
| `GET /loans` | 200, 100 | 200, 100 | 200, 100 | 200, 100 | 200, 0 |
| `GET /payments` | 200, 187 | 200, 187 | 200, 187 | 200, 187 | **403** |
| `GET /routes` | 200, 1 | 200, 1 | 200, 1 | 200, 1 | 200, 1 |
| `GET /usuarios` | 200, 8 | 200, 8 | 200, 8 | 200, 8 | 200, 8 |

Y, para el cobrador, comparando lo devuelto contra lo que el propio backend
declara como su alcance (`GET /clients/ids-autorizados`, 127 ids):

- clientes devueltos: 127; **fuera de sus ids autorizados: 0**
- creditos devueltos: 100; **de un cliente fuera de su alcance: 0**
- pagos devueltos: 187; **de otro cobrador: 0**
- el ADMIN ve 153 clientes: el recorte del cobrador es real, no un casual

### El unico recorte que no tenia prueba: `GET /usuarios`

Los cinco roles reciben los **8** usuarios, pero no los mismos campos:

| rol | campos por registro |
|---|---|
| ADMIN (y SUPER_ADMINISTRADOR, COORDINADOR, SUPERVISOR) | 12: `correo`, `telefono`, `nombreUsuario`, `permisos`, `ultimoIngreso`, `creadoEn`, `esPrincipal`... |
| COBRADOR, CONTADOR, PUNTO_DE_VENTA | 5: `id`, `nombres`, `apellidos`, `rol`, `estado` |

El recorte esta escrito a proposito en `users.service.ts` y su comentario dice
de donde viene («antes cualquier rol veia el directorio entero, incluidos
correos de superadmins»), pero **no tenia ni una prueba**: buscado en todo
`src`, cero menciones en los `.spec.ts`. Quitarlo no rompe ninguna pantalla,
asi que se iria sin que nada se queje. Lo fija ahora
`src/users/el-directorio-no-reparte-correos.spec.ts` (14 pruebas), comprobada
al reves: con `if (false && !puedeVerDirectorioCompleto)` fallan **7 de 14** y
las cuatro de los roles que si mandan siguen pasando, que es lo que distingue
un recorte perdido de un endpoint roto.

El `hashContrasena` no entra en esta cuenta: no esta en el `select`, de modo que
Prisma no lo trae para nadie.

### Limite de ESTA medicion de contenido

La base de pruebas tiene **una sola ruta** y todos los clientes de prueba
cuelgan de ella, asi que los ceros de «fuera de su alcance» dicen que el filtro
existe y no contradice al propio backend, pero **no** pueden distinguir un
filtro correcto de uno que no filtra nada en `/loans`, `/payments` y `/routes`:
no hay un segundo cobrador con cartera propia con el que contrastar. Lo que si
discrimina es `/clients` (153 contra 127) y `/usuarios` (12 campos contra 5).
El filtrado por ruta y por cobrador de los otros tres esta cubierto por las
pruebas unitarias, que si pueden montar dos actores: `payments.service.spec.ts`
(4 pruebas de alcance del cobrador), `routes.service.spec.ts` (listado y detalle
acotados al supervisor), `la-ruta-de-otro-supervisor.spec.ts` (6),
`la-caja-es-la-de-tu-ruta.spec.ts` (5), `lo-que-dejo-de-estar-autorizado.spec.ts`
(6), `upload.acceso.spec.ts` (7) y `la-meta-del-periodo-en-el-reporte.spec.ts`
(15).
