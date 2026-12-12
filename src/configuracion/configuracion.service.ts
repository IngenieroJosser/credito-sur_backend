import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { RolUsuario } from '@prisma/client';

@Injectable()
export class ConfiguracionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async getConfiguracion() {
    let config = await this.prisma.configuracionSistema.findUnique({
      where: { id: 'default' },
    });

    if (!config) {
      config = await this.prisma.configuracionSistema.create({
        data: {
          id: 'default',
          autoAprobarClientes: false,
          autoAprobarCreditos: false,
        },
      });
    }

    return config;
  }

  async updateConfiguracion(
    data: {
      autoAprobarClientes?: boolean;
      autoAprobarCreditos?: boolean;
    },
    actor?: { id?: string; rol?: RolUsuario },
  ) {
    const anterior = await this.getConfiguracion();

    const actualizado = await this.prisma.configuracionSistema.update({
      where: { id: 'default' },
      data: {
        ...data,
        actualizadoPorId: actor?.id,
      },
    });

    // Solo los campos que cambiaron de verdad: una actualizacion sin
    // modificaciones no debe generar un evento de auditoria.
    const cambios: Record<string, { anterior: unknown; nuevo: unknown }> = {};
    for (const campo of [
      'autoAprobarClientes',
      'autoAprobarCreditos',
    ] as const) {
      const nuevo = data[campo];
      if (nuevo !== undefined && anterior[campo] !== nuevo) {
        cambios[campo] = { anterior: anterior[campo], nuevo };
      }
    }

    if (actor?.id && Object.keys(cambios).length > 0) {
      await this.auditService.create({
        usuarioId: actor.id,
        rolUsuario: actor.rol ?? null,
        accion: 'CONFIG_ACTUALIZADA',
        entidad: 'ConfiguracionSistema',
        entidadId: 'default',
        datosAnteriores: cambios,
        datosNuevos: actualizado,
      });
    }

    return actualizado;
  }

  async shouldAutoApproveClients(): Promise<boolean> {
    const config = await this.getConfiguracion();
    return config.autoAprobarClientes || false;
  }

  async shouldAutoApproveCredits(): Promise<boolean> {
    const config = await this.getConfiguracion();
    return config.autoAprobarCreditos || false;
  }
}
