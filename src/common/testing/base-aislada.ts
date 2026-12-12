import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../../prisma/prisma.service';

const urlPruebas = process.env.CREDISUR_IMPORTACION_TEST_URL;

/**
 * Suites que exigen la base PostgreSQL aislada `fase3_pruebas`
 * (`CREDISUR_IMPORTACION_TEST_URL`). Sin la variable el suite se omite;
 * con ella se valida que la URL apunte a 127.0.0.1 y a la base de pruebas
 * antes de conectar — nunca contra Neon ni contra otra base.
 *
 * `prisma` se entrega como proxy perezoso: la instancia real se crea en
 * `beforeAll`, después de fijar `DATABASE_URL`, y las pruebas la reciben
 * ya conectada. Los métodos se enlazan a la instancia real.
 */
export function describeConBaseAislada(
  nombre: string,
  motivo: string,
  suite: (prisma: PrismaService) => void,
): void {
  (urlPruebas ? describe : describe.skip)(nombre, () => {
    let instancia: PrismaService | undefined;
    const anterior = process.env.DATABASE_URL;
    const prisma = new Proxy({} as PrismaService, {
      get: (_destino, propiedad) => {
        const valor = (instancia as Record<PropertyKey, unknown> | undefined)?.[
          propiedad
        ];
        return typeof valor === 'function'
          ? (valor as (...args: unknown[]) => unknown).bind(instancia)
          : valor;
      },
    });

    beforeAll(async () => {
      const url = new URL(urlPruebas!);
      if (
        url.protocol !== 'postgresql:' ||
        url.hostname !== '127.0.0.1' ||
        !url.port ||
        url.port === '5432' ||
        url.pathname !== '/fase3_pruebas'
      ) {
        throw new Error(
          `La prueba de ${motivo} requiere la base aislada fase3_pruebas.`,
        );
      }
      process.env.DATABASE_URL = url.href;
      instancia = new PrismaService(new EventEmitter2());
      await instancia.$connect();
    });

    afterAll(async () => {
      await instancia?.$disconnect();
      if (anterior === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = anterior;
    });

    suite(prisma);
  });
}
