import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Request,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { PushService } from './push.service';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles, TODOS_LOS_ROLES } from '../auth/decorators/roles.decorator';
import { RolUsuario } from '@prisma/client';
import { SendPushNotificationDto } from './dto/send-push-notification.dto';

@ApiTags('Push Notifications')
@Controller('push')
@UseGuards(JwtAuthGuard, RolesGuard)
export class PushController {
  constructor(private readonly pushService: PushService) {}

  @Post('subscribe')
  @Roles(...TODOS_LOS_ROLES)
  @ApiOperation({ summary: 'Suscribir usuario a notificaciones push' })
  async subscribe(
    @Body()
    body: {
      subscription: {
        endpoint: string;
        keys: { p256dh: string; auth: string };
      };
    },
    @Request() req: { user?: { id?: string } },
  ) {
    return this.pushService.subscribeUser(
      String(req.user?.id || ''),
      body.subscription,
    );
  }

  @Delete('unsubscribe/:endpoint')
  @Roles(...TODOS_LOS_ROLES)
  @ApiOperation({ summary: 'Desuscribir usuario de notificaciones push' })
  async unsubscribe(
    @Param('endpoint') endpoint: string,
    @Request() req: { user?: { id?: string } },
  ) {
    return this.pushService.unsubscribeUser(
      decodeURIComponent(endpoint),
      String(req.user?.id || ''),
    );
  }

  @Get('subscriptions')
  @ApiOperation({
    summary: 'Listar suscripciones push activas del usuario autenticado',
  })
  async getUserSubscriptions(@Request() req: { user?: { id?: string } }) {
    return this.pushService.getUserSubscriptions(String(req.user?.id || ''));
  }

  /**
   * Envía una notificación de prueba SOLO a los dispositivos de quien la pide.
   *
   * Existe aparte de `send` porque esa ruta está limitada a roles de oficina:
   * el botón de prueba fallaba siempre para cobradores y supervisores.
   * Devuelve el resultado para que la app muestre si la prueba llegó.
   */
  @Post('test')
  @Roles(...TODOS_LOS_ROLES)
  @ApiOperation({
    summary: 'Enviar una notificación de prueba al usuario autenticado',
  })
  async enviarPrueba(@Request() req: { user?: { id?: string } }) {
    const userId = String(req.user?.id || '');
    // Sin usuario no se envía: con userId vacío el servicio no filtra y le
    // llegaría la prueba a TODOS los dispositivos registrados.
    if (!userId) throw new UnauthorizedException('Usuario no autenticado');
    return this.pushService.sendPushNotification({
      userId,
      title: 'Notificación de prueba',
      body: 'Si ves esto, las notificaciones de Credisur llegan a este dispositivo.',
      data: { tipo: 'TEST', url: '/' },
    });
  }

  /*
   * Sin COORDINADOR: este endpoint difunde texto arbitrario a usuarios o a
   * roles enteros (`userId`/`roleFilter`), y el frontend no lo usa —la app
   * solo llama a `/push/test`, que se limita al propio usuario—. Un
   * coordinador podía mandarle a todo el superadmin un aviso falso con la
   * forma de una notificación real del sistema.
   */
  @Post('send')
  @Roles(
    RolUsuario.SUPER_ADMINISTRADOR,
    RolUsuario.ADMIN,
  )
  @ApiOperation({ summary: 'Enviar notificación push' })
  // El DTO ya existia (`pushService.sendPushNotification` lo declara como parametro) y este
  // controlador no lo usaba, asi que el ValidationPipe no validaba nada de este cuerpo.
  async send(@Body() data: SendPushNotificationDto) {
    return this.pushService.sendPushNotification(data);
  }
}
