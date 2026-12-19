/**
 * ============================================================================
 * StorageService
 * ============================================================================
 * Servicio centralizado para subir archivos a Vercel Blob.
 * Reemplaza a CloudinaryService: los archivos nuevos van a Blob y los que ya
 * estaban en Cloudinary siguen visibles por sus URLs guardadas en la BD.
 *
 * Uso:
 *   const result = await this.storageService.subirArchivo(file, { folder });
 */

import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { del, put } from '@vercel/blob';
import type { SharpConstructor } from 'sharp';
// sharp se exporta como función CommonJS; con `module: commonjs` y sin
// esModuleInterop ni `import sharp from` ni `import =` resuelven bien sus
// tipos, así que se carga con require y se tipa a mano.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const sharp = require('sharp') as SharpConstructor;

export interface StorageUploadOptions {
  /** Subcarpeta dentro del root del store (ej: 'pagos/comprobantes') */
  folder?: string;
}

export interface StorageUploadResult {
  /** Pathname del blob dentro del store (sirve para borrarlo después) */
  publicId: string;
  url: string;
  formato: string;
  tamanoBytes: number;
}

@Injectable()
export class StorageService {
  private static readonly MAX_NOMBRE = 80;
  private static readonly MAX_DIMENSION_IMAGEN = 2048;
  private readonly logger = new Logger(StorageService.name);

  /**
   * Sube un archivo a Vercel Blob y retorna la URL pública y el pathname.
   */
  async subirArchivo(
    file: Express.Multer.File,
    options: StorageUploadOptions = {},
  ): Promise<StorageUploadResult> {
    const isHostedProd =
      process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
    const rootFolder =
      process.env.BLOB_ROOT_FOLDER ||
      (isHostedProd ? 'creditos-del-sur' : 'creditos-del-sur-local');
    const subFolder = this.sanitize(options.folder || 'general');
    const nombre = this.nombreArchivo(file.originalname, file.mimetype);
    const pathname = `${rootFolder}/${subFolder}/${nombre}`;

    // Las fotos de celular pesan varios MB y cada visualización vuelve a
    // contar como transferencia: se re-encolan a un tamaño razonable antes
    // de subir. Videos, PDF y formatos que sharp no procesa pasan intactos.
    const contenido = await this.optimizarImagen(file);

    let blob;
    try {
      blob = await put(pathname, contenido.datos, {
        access: 'public',
        // El sufijo aleatorio evita pisar archivos cuando dos clientes
        // suben un comprobante con el mismo nombre el mismo día.
        addRandomSuffix: true,
        contentType: file.mimetype,
      });
    } catch (error) {
      const detalle = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(
        `No se pudo subir el archivo al almacenamiento: ${detalle}. ` +
          'Verifique que BLOB_READ_WRITE_TOKEN esté configurado.',
      );
    }

    return {
      publicId: blob.pathname,
      url: blob.url,
      formato: file.mimetype.split('/')[1] || 'bin',
      tamanoBytes: contenido.tamanoBytes,
    };
  }

  /**
   * Re-encola imágenes (jpeg/png/webp) a máximo 2048px y calidad razonable.
   * Conserva el formato para no cambiar el mimetype declarado. Si algo falla
   * se sube el original: la optimización nunca debe impedir una carga.
   */
  private async optimizarImagen(file: Express.Multer.File): Promise<{
    datos: Buffer;
    tamanoBytes: number;
  }> {
    const original = { datos: file.buffer, tamanoBytes: file.size };
    const mime = file.mimetype.toLowerCase();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
      return original;
    }

    try {
      const imagen = sharp(file.buffer, { failOn: 'none' }).rotate();
      const meta = await imagen.metadata();
      const max = StorageService.MAX_DIMENSION_IMAGEN;
      const pipeline =
        (meta.width ?? 0) > max || (meta.height ?? 0) > max
          ? imagen.resize(max, max, {
              fit: 'inside',
              withoutEnlargement: true,
            })
          : imagen;

      const datos =
        mime === 'image/png'
          ? await pipeline.png({ compressionLevel: 9 }).toBuffer()
          : mime === 'image/webp'
            ? await pipeline.webp({ quality: 82 }).toBuffer()
            : await pipeline.jpeg({ quality: 82, mozjpeg: true }).toBuffer();

      // Si la compresión no ahorró nada (imagen ya óptima), queda el original.
      if (datos.length >= file.buffer.length) return original;
      return { datos, tamanoBytes: datos.length };
    } catch (error) {
      this.logger.warn(
        `No se pudo optimizar la imagen (${file.originalname}): ${
          error instanceof Error ? error.message : error
        }`,
      );
      return original;
    }
  }

  /**
   * Elimina un archivo del store por URL o pathname.
   */
  async eliminarArchivo(urlOPathname: string): Promise<void> {
    try {
      await del(urlOPathname);
    } catch (error) {
      const detalle = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(
        `No se pudo eliminar el archivo del almacenamiento: ${detalle}`,
      );
    }
  }

  /**
   * Nombre de archivo seguro para el pathname: sin tildes ni separadores
   * raros, con la extensión que corresponde al mimetype.
   */
  private nombreArchivo(
    originalname: string | undefined,
    mimetype: string,
  ): string {
    const base = (originalname || 'archivo')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, StorageService.MAX_NOMBRE);
    const ext = mimetype.split('/')[1]?.replace('jpeg', 'jpg') || 'bin';
    const nombre = base.includes('.') ? base : `${base}.${ext}`;
    return nombre || `archivo-${Date.now()}.${ext}`;
  }

  private sanitize(valor: string): string {
    return valor
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9/-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^\/+|\/+$/g, '')
      .slice(0, 120);
  }
}
