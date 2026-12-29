import type { Socket } from 'socket.io';
import type { PrismaService } from '../prisma/prisma.service';

const MINUTO = 60_000;

/** Solo señales recibidas del cliente autenticado, nunca el reloj del navegador. */
export class ActividadDeConexion {
  private readonly minutos = new Map<string, number>();

  constructor(
    private readonly prisma: Pick<PrismaService, '$executeRaw'>,
    private readonly informarError: () => void,
  ) {}

  observar(socket: Socket, usuarioId: string, expiraEn: number) {
    const registrar = () => {
      const ahora = Date.now();
      if (ahora >= expiraEn) return;
      const minuto = Math.floor(ahora / MINUTO);
      if (this.minutos.get(usuarioId) === minuto) return;
      this.minutos.set(usuarioId, minuto);
      const fecha = new Date(minuto * MINUTO);
      // Telemetría de conexión: no cambia actualizadoEn ni genera eventos del outbox.
      void this.prisma.$executeRaw`
        UPDATE "Usuario" SET "ultimaActividad" = ${fecha}
        WHERE "id" = ${usuarioId} AND "estado" = 'ACTIVO' AND "eliminadoEn" IS NULL
          AND ("ultimaActividad" IS NULL OR "ultimaActividad" < ${fecha})
      `.catch(() => {
        if (this.minutos.get(usuarioId) === minuto) this.minutos.delete(usuarioId);
        this.informarError();
      });
    };

    const recibir = (paquete: { type: string }) => {
      if (paquete.type === 'pong' || paquete.type === 'message') registrar();
    };
    socket.conn.on('packet', recibir);
    socket.once('disconnect', (motivo) => {
      socket.conn.off('packet', recibir);
      // Un timeout puede llegar después de que el usuario perdió la red.
      if (motivo === 'client namespace disconnect') registrar();
    });
    registrar();
  }
}
