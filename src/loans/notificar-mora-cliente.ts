import type { Logger } from '@nestjs/common';
import type { NotificacionesService } from '../notificaciones/notificaciones.service';
import type { PushService } from '../push/push.service';
import { mensajeDeError } from '../common/error.util';
import type { nivelRiesgoPorDias } from './resumen-mora-cliente';

/** Emoji de alerta según etiqueta */
function emojiMora(etiqueta: string): string {
  switch (etiqueta) {
    case 'Crítico':
      return '🔴';
    case 'Moderado':
      return '🟠';
    case 'Precaución':
      return '🟡';
    case 'Leve':
      return '🟢';
    default:
      return '✅';
  }
}

type ClienteEnMora = {
  id: string;
  nombres: string;
  apellidos: string;
  dni: string | null;
  asignacionesRuta: readonly {
    ruta: {
      id: string;
      nombre: string;
      zona: string | null;
      cobrador: { id: string; nombres: string; apellidos: string } | null;
    } | null;
  }[];
};

export async function notificarMoraCliente(
  servicios: {
    logger: Pick<Logger, 'warn' | 'log'>;
    notificacionesService: Pick<NotificacionesService, 'notifyApprovers' | 'create'>;
    pushService: Pick<PushService, 'sendPushNotification'>;
  },
  cliente: ClienteEnMora,
  cambio: { diasMoraMax: number; nuevaEtiqueta: string; nuevoNivelPrisma: ReturnType<typeof nivelRiesgoPorDias> },
  resultado: { notificacionesEnviadas: number },
) {
  const { diasMoraMax, nuevaEtiqueta, nuevoNivelPrisma } = cambio;
  const nombreCliente = `${cliente.nombres} ${cliente.apellidos}`;
  const asignacion = cliente.asignacionesRuta[0];
  const ruta = asignacion?.ruta;
  const cobrador = ruta?.cobrador;
  const emoji = emojiMora(nuevaEtiqueta);

  const tituloNotif = `${emoji} Cliente en mora: ${nuevaEtiqueta}`;
  const mensajeNotif =
    `${nombreCliente} (C.C. ${cliente.dni}) tiene ${diasMoraMax} día${diasMoraMax !== 1 ? 's' : ''} en mora` +
    ` y está en nivel ${nuevaEtiqueta}.` +
    (ruta
      ? ` Ruta: ${ruta.nombre} (${ruta.zona}).`
      : ' Sin ruta asignada.') +
    (cobrador
      ? ` Cobrador: ${cobrador.nombres} ${cobrador.apellidos}.`
      : '');

  const metadataNotif = {
    clienteId: cliente.id,
    clienteNombre: nombreCliente,
    clienteDni: cliente.dni,
    diasEnMora: diasMoraMax,
    etiquetaMora: nuevaEtiqueta,
    nivelRiesgo: nuevoNivelPrisma,
    rutaId: ruta?.id,
    rutaNombre: ruta?.nombre,
    rutaZona: ruta?.zona,
    cobradorId: cobrador?.id,
    cobradorNombre: cobrador
      ? `${cobrador.nombres} ${cobrador.apellidos}`
      : null,
  };

  try {
    await servicios.notificacionesService.notifyApprovers({
      titulo: tituloNotif,
      mensaje: mensajeNotif,
      tipo: 'ALERTA',
      entidad: 'Cliente',
      entidadId: cliente.id,
      metadata: metadataNotif,
    });
    resultado.notificacionesEnviadas++;
  } catch (err) {
    servicios.logger.warn(
      `[MORA] Error notif interna cliente ${cliente.id}: ${mensajeDeError(err)}`,
    );
  }

  if (cobrador?.id) {
    try {
      await servicios.notificacionesService.create({
        usuarioId: cobrador.id,
        titulo: tituloNotif,
        mensaje:
          `Tu cliente ${nombreCliente} tiene ${diasMoraMax} día${diasMoraMax !== 1 ? 's' : ''} ` +
          `en mora (nivel ${nuevaEtiqueta}). Por favor gestionar el cobro.`,
        tipo: 'ALERTA',
        entidad: 'Cliente',
        entidadId: cliente.id,
        metadata: metadataNotif,
      });
      resultado.notificacionesEnviadas++;
    } catch (err) {
      servicios.logger.warn(
        `[MORA] Error notif cobrador ${cobrador.id}: ${mensajeDeError(err)}`,
      );
    }
  }

  try {
    await servicios.pushService.sendPushNotification({
      title: tituloNotif,
      body: mensajeNotif,
      roleFilter: [
        'ADMIN',
        'SUPER_ADMINISTRADOR',
        'COORDINADOR',
        'SUPERVISOR',
      ],
      data: {
        type: 'MORA_NIVEL',
        clienteId: cliente.id,
        etiqueta: nuevaEtiqueta,
        diasEnMora: diasMoraMax,
        rutaNombre: ruta?.nombre ?? null,
      },
    });
    resultado.notificacionesEnviadas++;
  } catch (err) {
    servicios.logger.warn(
      `[MORA] Error push admins: ${mensajeDeError(err)}`,
    );
  }

  if (cobrador?.id) {
    try {
      await servicios.pushService.sendPushNotification({
        title: tituloNotif,
        body: `${nombreCliente} lleva ${diasMoraMax} días sin pagar. Nivel: ${nuevaEtiqueta}. Gestiona el cobro hoy.`,
        userId: cobrador.id,
        data: {
          type: 'MORA_NIVEL',
          clienteId: cliente.id,
          etiqueta: nuevaEtiqueta,
          diasEnMora: diasMoraMax,
        },
      });
      resultado.notificacionesEnviadas++;
    } catch (err) {
      servicios.logger.warn(
        `[MORA] Error push cobrador ${cobrador.id}: ${mensajeDeError(err)}`,
      );
    }
  }

  servicios.logger.log(
    `[MORA] 🔔 Notificado: ${nombreCliente} → ${nuevaEtiqueta} (${diasMoraMax} días)` +
      (ruta ? ` | Ruta: ${ruta.nombre}` : ''),
  );
}
