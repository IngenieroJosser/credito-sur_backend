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

import { Injectable, BadRequestException } from '@nestjs/common';
import { del, put } from '@vercel/blob';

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

    let blob;
    try {
      blob = await put(pathname, file.buffer, {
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
      tamanoBytes: file.size,
    };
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
