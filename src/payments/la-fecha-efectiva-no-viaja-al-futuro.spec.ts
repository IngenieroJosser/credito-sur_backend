/**
 * La fecha efectiva de un pago no viaja al futuro.
 *
 * ── El defecto ──────────────────────────────────────────────────────────────
 *
 * `fechaPago` lo validaba el DTO con `@IsDateString()` y nada mas. Comprobado
 * contra la API del entorno aislado: un pago con `fechaPago: "2027-06-01"` se
 * registro sin una sola queja y quedo con fecha efectiva de junio de 2027
 * mientras `creadoEn` decia diciembre de 2026. Los reportes y el dashboard
 * filtran por `fechaPago` -que es lo correcto-, asi que ese dinero desaparecia
 * del recaudo del dia y reaparecia en un reporte de dentro de seis meses.
 *
 * ── Lo que si tiene que seguir funcionando ──────────────────────────────────
 *
 * En Credisur hay operaciones que se hacen un dia y se registran al siguiente.
 * La fecha efectiva ANTERIOR a la de registro es el caso normal, no el raro, y
 * tiene que pasar. Lo que no existe es recibir dinero que todavia no se ha
 * entregado, ni recibirlo antes de que el credito existiera.
 */
import { BadRequestException } from '@nestjs/common';

import { PaymentsService } from './payments.service';
import { dependenciaSinUsar } from '../common/testing/dobles';

class ServicioExpuesto extends PaymentsService {
  comprobarFecha(
    fecha: Date,
    prestamo: { fechaInicio?: Date | null },
    raw: string,
  ) {
    return this.validarFechaEfectiva(fecha, prestamo, raw);
  }
}

const servicio = () =>
  new ServicioExpuesto(
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
    dependenciaSinUsar(),
  );

const CREDITO = { fechaInicio: new Date('2026-11-01T00:00:00.000-05:00') };

describe('la fecha efectiva de un pago', () => {
  it('rechaza una fecha en el futuro', () => {
    const dentroDeUnAnio = new Date(Date.now() + 365 * 86_400_000);
    expect(() =>
      servicio().comprobarFecha(dentroDeUnAnio, CREDITO, '2027-06-01'),
    ).toThrow(BadRequestException);
    expect(() =>
      servicio().comprobarFecha(dentroDeUnAnio, CREDITO, '2027-06-01'),
    ).toThrow(/está en el futuro/);
  });

  it('rechaza una fecha anterior al inicio del crédito', () => {
    expect(() =>
      servicio().comprobarFecha(
        new Date('2020-01-01T10:00:00.000-05:00'),
        CREDITO,
        '2020-01-01',
      ),
    ).toThrow(/anterior al inicio del crédito/);
  });

  it('acepta una operación de ayer registrada hoy', () => {
    const ayer = new Date(Date.now() - 86_400_000);
    expect(() =>
      servicio().comprobarFecha(ayer, CREDITO, ayer.toISOString()),
    ).not.toThrow();
  });

  it('acepta el mismo día de hoy', () => {
    const ahora = new Date();
    expect(() =>
      servicio().comprobarFecha(ahora, CREDITO, ahora.toISOString()),
    ).not.toThrow();
  });

  it('no valida nada cuando el cliente no manda fecha: la pone el servidor', () => {
    const dentroDeUnAnio = new Date(Date.now() + 365 * 86_400_000);
    expect(() =>
      servicio().comprobarFecha(dentroDeUnAnio, CREDITO, ''),
    ).not.toThrow();
  });

  it('avisa cuando la fecha no se entiende', () => {
    expect(() =>
      servicio().comprobarFecha(new Date('no-es-fecha'), CREDITO, 'ayer'),
    ).toThrow(/no se entiende/);
  });

  it('un crédito sin fecha de inicio solo se valida contra el futuro', () => {
    expect(() =>
      servicio().comprobarFecha(
        new Date('2020-01-01T10:00:00.000-05:00'),
        { fechaInicio: null },
        '2020-01-01',
      ),
    ).not.toThrow();
  });
});
