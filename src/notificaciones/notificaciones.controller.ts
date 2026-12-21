import {
  Controller,
  Get,
  Patch,
  Param,
  UseGuards,
  Request,
} from '@nestjs/common';
import { NotificacionesService } from './notificaciones.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';

import { RequestConUsuario } from '../common/types';

// Solo JwtAuthGuard, sin RolesGuard: los dos endpoints son del propio usuario
// (`findAll` filtra por req.user.id y `markAsRead` exige el dueño en el where),
// y TODOS los roles las necesitan —el cobrador recibe avisos de ruta, el
// supervisor de aprobaciones, etc. Un @Roles aqui solo podria restringir de
// mas, nunca de menos.
@Controller('notificaciones')
@UseGuards(JwtAuthGuard)
export class NotificacionesController {
  constructor(private readonly notificacionesService: NotificacionesService) {}

  @Get()
  findAll(@Request() req: RequestConUsuario) {
    if (!req.user || !req.user.id) return [];
    return this.notificacionesService.findAll(req.user.id);
  }

  @Patch(':id/read')
  markAsRead(@Param('id') id: string, @Request() req: RequestConUsuario) {
    // Se pasa el usuario para que nadie marque como leída una notificación
    // ajena (antes markAsRead recibía solo el id, sin dueño).
    return this.notificacionesService.markAsRead(id, req.user?.id);
  }
}
