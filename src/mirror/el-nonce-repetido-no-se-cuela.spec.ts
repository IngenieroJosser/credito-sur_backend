import { UnauthorizedException } from '@nestjs/common';
import { createHmac } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { MirrorReceptorController } from './mirror-receptor.controller';

/**
 * A.18: el nonce anti-replay del espejo pasó de un `Map` en memoria a la base.
 * Lo que se fija aquí es lo observable: el mismo envío firmado, repetido, no
 * entra la segunda vez — y ahora lo decide el índice único, no una variable del
 * proceso.
 */

const TOKEN = 'token-de-prueba';

function firmar(timestamp: number, nonce: string, body: unknown) {
  return createHmac('sha256', TOKEN)
    .update(`${timestamp}.${nonce}.${JSON.stringify(body)}`)
    .digest('hex');
}

function crearControlador() {
  const noceesVistos = new Set<string>();
  const prisma = {
    nonceEspejo: {
      create: jest.fn(async ({ data }: { data: { nonce: string } }) => {
        if (noceesVistos.has(data.nonce)) {
          const error = Object.assign(new Error('llave repetida'), {
            code: 'P2002',
          });
          throw error;
        }
        noceesVistos.add(data.nonce);
        return { id: 'nonce-1', ...data };
      }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    cliente: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'cliente-1' }),
    },
  };
  const config = { get: jest.fn().mockReturnValue(TOKEN) };
  const controller = new MirrorReceptorController(
    config as unknown as ConfigService,
    prisma as unknown as PrismaService,
  );
  return { controller, prisma };
}

describe('receptor del espejo: el nonce repetido no se cuela', () => {
  it('acepta el primer envío y rechaza el reintento del mismo nonce', async () => {
    const { controller } = crearControlador();
    const body = { payload: { id: 'cliente-1', nombre: 'X' } };
    const timestamp = Date.now();
    const nonce = 'nonce-1';
    const firma = firmar(timestamp, nonce, body);

    await expect(
      controller.receiveSync(
        'Cliente',
        'create',
        `Bearer ${TOKEN}`,
        'Outbox-v1',
        String(timestamp),
        nonce,
        firma,
        body,
      ),
    ).resolves.toEqual({ status: 'success', synced: true });

    await expect(
      controller.receiveSync(
        'Cliente',
        'create',
        `Bearer ${TOKEN}`,
        'Outbox-v1',
        String(timestamp),
        nonce,
        firma,
        body,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('un nonce distinto sí entra', async () => {
    const { controller } = crearControlador();
    const body = { payload: { id: 'cliente-2', nombre: 'Y' } };
    const timestamp = Date.now();

    for (const nonce of ['nonce-a', 'nonce-b']) {
      await expect(
        controller.receiveSync(
          'Cliente',
          'create',
          `Bearer ${TOKEN}`,
          'Outbox-v1',
          String(timestamp),
          nonce,
          firmar(timestamp, nonce, body),
          body,
        ),
      ).resolves.toEqual({ status: 'success', synced: true });
    }
  });
});
