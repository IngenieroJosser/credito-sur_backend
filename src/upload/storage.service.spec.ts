import { StorageService } from './storage.service';
import type { SharpConstructor } from 'sharp';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const sharp = require('sharp') as SharpConstructor;

jest.mock('@vercel/blob', () => ({
  put: jest.fn(async (pathname: string) => ({
    pathname,
    url: `https://store.public.blob.vercel-storage.com/${pathname}`,
  })),
  del: jest.fn(async () => undefined),
}));

const { put } = jest.requireMock('@vercel/blob') as { put: jest.Mock };

const servicio = new StorageService();

function archivo(buffer: Buffer, mimetype: string, nombre = 'foto.jpg') {
  return {
    buffer,
    size: buffer.length,
    mimetype,
    originalname: nombre,
  } as Express.Multer.File;
}

async function imagenGran(): Promise<Buffer> {
  // 3000x2000 ruidosa: sin optimizar pesa ~1-2 MB.
  const ruido = Buffer.alloc(3000 * 2000 * 3);
  for (let i = 0; i < ruido.length; i += 4096) ruido[i] = i % 251;
  return sharp(ruido, {
    raw: { width: 3000, height: 2000, channels: 3 },
  })
    .jpeg({ quality: 95 })
    .toBuffer();
}

describe('StorageService.subirArchivo — optimización de imágenes', () => {
  beforeEach(() => put.mockClear());

  it('re-encola una foto grande a máximo 2048px antes de subirla', async () => {
    const grande = await imagenGran();
    const resultado = await servicio.subirArchivo(archivo(grande, 'image/jpeg'));

    const datosSubidos = put.mock.calls[0][1] as Buffer;
    const meta = await sharp(datosSubidos).metadata();
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(2048);
    expect(resultado.tamanoBytes).toBe(datosSubidos.length);
    expect(resultado.tamanoBytes).toBeLessThan(grande.length);
  });

  it('un video pasa intacto: no se toca ni se re-encola', async () => {
    const video = Buffer.alloc(1024, 7);
    await servicio.subirArchivo(archivo(video, 'video/mp4', 'clip.mp4'));
    expect(put.mock.calls[0][1]).toBe(video);
  });

  it('un PDF pasa intacto', async () => {
    const pdf = Buffer.from('%PDF-1.4 fake');
    await servicio.subirArchivo(archivo(pdf, 'application/pdf', 'doc.pdf'));
    expect(put.mock.calls[0][1]).toBe(pdf);
  });

  it('una imagen que sharp no puede leer se sube igual (fail-open)', async () => {
    const noEsImagen = Buffer.from('esto no es una imagen');
    const resultado = await servicio.subirArchivo(
      archivo(noEsImagen, 'image/jpeg', 'roto.jpg'),
    );
    expect(put.mock.calls[0][1]).toBe(noEsImagen);
    expect(resultado.tamanoBytes).toBe(noEsImagen.length);
  });
});
