import * as fs from 'node:fs';
import * as path from 'node:path';

const src = path.join(__dirname, '..');

function sinComentarios(fuente: string): string {
  return fuente.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

describe('la regla del backend sigue siendo la que se documentó', () => {
  /*
   * Si alguien quita el pisado del `cobradorId`, el pago del supervisor pasará
   * a acreditarse al cobrador de la ruta y el efectivo quedará contado en la
   * caja equivocada. Esta prueba no lo prohíbe: avisa de que la explicación de
   * arriba —y el rótulo de la tarjeta— dejaron de corresponder al código.
   */
  const servicio = path.join(src, 'payments', 'payments.service.ts')

  it('encuentra el servicio de pagos', () => {
    expect(fs.existsSync(servicio)).toBe(true)
  })

  it('el supervisor sigue quedando acreditado con su propio pago', () => {
    const fuente = sinComentarios(fs.readFileSync(servicio, 'utf8'))
    const veces = (
      fuente.match(/rolActor === RolUsuario\.SUPERVISOR && actor\?\.id/g) || []
    ).length

    expect(veces).toBeGreaterThan(0)
  })

  it('y el recaudo de la ruta se sigue contando por ruta, no por cobrador', () => {
    /*
     * Es lo que hace que la meta no se pierda. Si esto cambiara a filtrar por
     * `cobradorId`, el pago del supervisor desapareceria del avance del dia.
     *
     * La consulta se MOVIO: antes era un `prestamo: { rutaId }` de Prisma en
     * `routes.service.ts` y ahora el listado la hace en SQL dentro de
     * `estadisticas-listado.ts`, por pagina en vez de por ruta. La intencion es
     * la misma, asi que la prueba mira donde vive ahora, en los dos sitios que
     * cuentan recaudo de una ruta: el listado y el detalle.
     */
    const listado = sinComentarios(
      fs.readFileSync(
        path.join(src, 'routes', 'estadisticas-listado.ts'),
        'utf8',
      ),
    )
    const rutas = sinComentarios(
      fs.readFileSync(
        path.join(src, 'routes', 'routes.service.ts'),
        'utf8',
      ),
    )

    // El listado: el pago se une al prestamo y se agrupa por la ruta DEL
    // PRESTAMO, no por quien cobro.
    expect(listado).toMatch(/JOIN "Prestamo" l ON l\.id=p\."prestamoId"/)
    expect(listado).toMatch(/l\."rutaId" IN/)
    expect(listado).not.toMatch(/p\."cobradorId"/)

    // El detalle: la misma regla, en Prisma.
    expect(rutas).toMatch(/prestamo:\s*\{\s*rutaId(\s*\}|:\s*id\s*\})/)
  })
})

/**
 * El segundo caso en que no cobro el cobrador: el cliente pago en la OFICINA.
 *
 * Lo pidio el negocio —muchos clientes no esperan al cobrador y van a pagar a
 * la sede, donde los recibe el coordinador— y es mas silencioso que el del
 * supervisor, porque aqui el `cobradorId` del pago NO se pisa: se fuerza al
 * cobrador de la RUTA para que el recaudo y la meta lo cuenten. Asi que por ese
 * campo el pago de oficina es indistinguible de un cobro en la calle, y
 * `cobradoPorOtro` —que compara contra `visita.cobradorId`— no se activaba
 * nunca.
 *
 * La marca va en `origenGestion`, la pone el servidor por el rol de quien
 * registra, y la ruta la traduce a un `cobradoPor` con el centinela `OFICINA`.
 */
describe('el pago recibido en la oficina se dice', () => {
  const pagos = path.join(src, 'payments', 'payments.service.ts')
  /*
   * La traduccion vive en `proyeccion-visitas.ts`, no en `routes.service.ts`:
   * la proyeccion de la jornada se saco del servicio a su propio modulo porque
   * no toca la base de datos ni abre transaccion. La regla no cambio, cambio de
   * archivo, y esta prueba lo noto —que es para lo que esta—.
   */
  const rutas = path.join(src, 'routes', 'proyeccion-visitas.ts')
  const origen = path.join(src, 'payments', 'origen-de-gestion.ts')

  it('existen los tres archivos que lo sostienen', () => {
    for (const f of [pagos, rutas, origen]) {
      expect(fs.existsSync(f)).toBe(true)
    }
  })

  it('el pago nace marcado, y no copiando lo que mande el cliente', () => {
    const fuente = sinComentarios(fs.readFileSync(pagos, 'utf8'))

    // El DTO solo admite CIERRE_PENDIENTE, asi que copiar el campo tal cual
    // era la via por la que la marca no podia entrar nunca.
    expect(fuente).not.toMatch(/origenGestion: paymentDto\.origenGestion\b/)
    expect(
      (fuente.match(/origenGestion: resolverOrigenDeGestion\(/g) || []).length,
    ).toBe(2)
  })

  it('el coordinador cuenta como oficina, y el cobrador y el supervisor no', () => {
    const fuente = sinComentarios(fs.readFileSync(origen, 'utf8'))

    expect(fuente).toMatch(/RolUsuario\.COORDINADOR/)
    expect(fuente).toMatch(/RolUsuario\.ADMIN/)
    expect(fuente).toMatch(/RolUsuario\.SUPER_ADMINISTRADOR/)
    expect(fuente).not.toMatch(/RolUsuario\.COBRADOR/)
    expect(fuente).not.toMatch(/RolUsuario\.SUPERVISOR/)
  })

  it('la ruta lo traduce a un `cobradoPor` que la tarjeta ya sabe pintar', () => {
    const fuente = sinComentarios(fs.readFileSync(rutas, 'utf8'))

    expect(fuente).toMatch(/origenGestion \|\| ''\)\.toUpperCase\(\) === ORIGEN_OFICINA/)
    expect(fuente).toMatch(/nombre: 'la oficina'/)
  })
})
