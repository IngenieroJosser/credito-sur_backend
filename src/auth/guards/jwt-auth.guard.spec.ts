import 'reflect-metadata';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import { Publico } from '../decorators/public.decorator';
import { cookieExtractor } from '../strategies/jwt.strategy';

describe('JwtAuthGuard y @Publico()', () => {
  class ControladorDePrueba {
    @Publico()
    publico() {}

    privado() {}
  }

  const contexto = (handler: object, clase: object) =>
    ({
      getHandler: () => handler,
      getClass: () => clase,
    }) as unknown as ExecutionContext;

  it('deja pasar la ruta marcada @Publico sin consultar el JWT', () => {
    const guard = new JwtAuthGuard(new Reflector());
    const padre = Object.getPrototypeOf(JwtAuthGuard.prototype);
    const spy = jest.spyOn(padre, 'canActivate');
    expect(
      guard.canActivate(
        contexto(ControladorDePrueba.prototype.publico, ControladorDePrueba),
      ),
    ).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('las rutas sin @Publico pasan por la validación del JWT', () => {
    const guard = new JwtAuthGuard(new Reflector());
    const padre = Object.getPrototypeOf(JwtAuthGuard.prototype);
    const spy = jest.spyOn(padre, 'canActivate').mockReturnValue(true);
    expect(
      guard.canActivate(
        contexto(ControladorDePrueba.prototype.privado, ControladorDePrueba),
      ),
    ).toBe(true);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('cookieExtractor', () => {
  it('acepta la cookie en lecturas', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(
        cookieExtractor({
          method,
          headers: { cookie: 'otra=1; token=abc.def' },
        }),
      ).toBe('abc.def');
    }
  });

  it('ignora la cookie en operaciones que cambian datos', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(
        cookieExtractor({ method, headers: { cookie: 'token=abc.def' } }),
      ).toBeNull();
    }
  });
});
