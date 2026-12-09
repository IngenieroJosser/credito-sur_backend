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
