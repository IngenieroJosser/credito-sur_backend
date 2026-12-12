/**
 * ============================================================
 * VALIDACION DE VARIABLES DE ENTORNO — Arranque Seguro
 * ============================================================
 *
 * Este módulo valida que todas las variables de entorno críticas
 * existan y tengan un formato válido ANTES de que la aplicación
 * intente usarlas.
 *
 * Si alguna variable falta, el servidor falla inmediatamente con
 * un mensaje claro, en lugar de fallar silenciosamente en runtime.
 *
 * Uso: llamar `validateEnv()` al inicio de `main.ts`.
 */

import { Logger } from '@nestjs/common';

interface EnvVar {
  key: string;
  required: boolean;
  description: string;
  validator?: (value: string) => boolean;
  validatorMessage?: string;
}

const logger = new Logger('EnvValidation');

const ENV_VARS: EnvVar[] = [
  // --- Críticas: sin estas el sistema no funciona ---
  {
    key: 'DATABASE_URL',
    required: true,
    description: 'URL de conexión a la base de datos PostgreSQL',
    validator: (v) =>
      v.startsWith('postgresql://') || v.startsWith('postgres://'),
    validatorMessage: 'Debe comenzar con postgresql:// o postgres://',
  },
  {
    key: 'JWT_SECRET',
    required: true,
    description: 'Clave secreta para firmar tokens JWT',
    validator: (v) => v.length >= 32,
    validatorMessage: 'Debe tener al menos 32 caracteres para ser segura',
  },

  // --- Importantes: funcionalidades degradadas sin ellas ---
  {
    key: 'SMTP_HOST',
    required: false,
    description:
      'Host del servidor SMTP (requerido para recuperación de contraseña)',
  },
  {
    key: 'SMTP_USER',
    required: false,
    description: 'Usuario SMTP para autenticación',
  },
  {
    key: 'SMTP_PASS',
    required: false,
    description: 'Contraseña SMTP para autenticación',
  },

  // --- Configuración: tienen defaults razonables ---
  {
    key: 'PORT',
    required: false,
    description: 'Puerto del servidor HTTP (default: 3001)',
    validator: (v) => {
      const puerto = Number.parseInt(v, 10);
      return !Number.isNaN(puerto) && puerto > 0;
    },
    validatorMessage: 'Debe ser un número de puerto válido',
  },
  {
    key: 'REDIS_PORT',
    required: false,
    description: 'Puerto de Redis (default: 6379)',
    validator: (v) => {
      const puerto = Number.parseInt(v, 10);
      return !Number.isNaN(puerto) && puerto > 0;
    },
    validatorMessage: 'Debe ser un número de puerto válido',
  },
  {
    key: 'OFFLINE_SYNC_MAX_DAYS',
    required: false,
    description:
      'Días calendario que tiene un cobro sin señal para llegar solo (default: 7). ' +
      'Pasado el plazo el pago NO se descarta: se rechaza y queda en sync-conflicts ' +
      'para revisión administrativa.',
    validator: (v) => {
      const dias = Number.parseInt(v, 10);
      return !Number.isNaN(dias) && dias >= 1;
    },
    validatorMessage: 'Debe ser un número de días mayor o igual a 1',
  },
];

export function validateEnv(): void {
  const errors: string[] = [];
  const warnings: string[] = [];

  const nodeEnv = (process.env.NODE_ENV || '').toLowerCase();
  const isProduction = nodeEnv === 'production';

  if (isProduction) {
    /*
     * Redis dejo de ser obligatorio.
     *
     * Aqui se exigian REDIS_HOST y REDIS_PASSWORD en produccion «para
     * BullMQ/colas», asi que sin Redis el arranque fallaba: ese era el coste
     * obligatorio. La cola de BullMQ se quito —la replica al espejo la lleva
     * el outbox, que es una tabla de Postgres— y lo unico que queda usando
     * Redis es el limitador de peticiones.
     *
     * Y ese ya sabe vivir sin el: `RateLimitGuard` crea el cliente solo si
     * REDIS_HOST existe y, si no, cuenta en memoria. La diferencia es que el
     * limite pasa a ser POR INSTANCIA en vez de compartido, que con un solo
     * proceso de backend es lo mismo. Por eso baja a aviso: con varias
     * instancias conviene tenerlo, y sin Redis el sistema arranca.
     */
    const redisHost = process.env.REDIS_HOST;
    const redisPassword = process.env.REDIS_PASSWORD;

    if (!redisHost || redisHost.trim() === '') {
      warnings.push(
        'Sin REDIS_HOST: el limite de peticiones se cuenta en memoria y por instancia. Con un solo backend es equivalente.',
      );
    } else if (!redisPassword || redisPassword.trim() === '') {
      errors.push(
        'REDIS_HOST esta puesto pero falta REDIS_PASSWORD. Un Redis sin clave expuesto a internet no es una opcion.',
      );
    }

    if (!process.env.SETUP_SECRET || process.env.SETUP_SECRET.length < 32) {
      errors.push(
        '❌ FALTA VARIABLE CRÍTICA: SETUP_SECRET\n   → Debe existir y tener al menos 32 caracteres en producción',
      );
    }
  }

  for (const envVar of ENV_VARS) {
    const value = process.env[envVar.key];

    if (!value || value.trim() === '') {
      if (envVar.required) {
        errors.push(
          `❌ FALTA VARIABLE CRÍTICA: ${envVar.key}\n   → ${envVar.description}`,
        );
      } else {
        warnings.push(
          `⚠️  Variable opcional no configurada: ${envVar.key} — ${envVar.description}`,
        );
      }
      continue;
    }

    // Ejecutar validador de formato si existe
    if (envVar.validator && !envVar.validator(value)) {
      const msg = `❌ VARIABLE INVÁLIDA: ${envVar.key} — ${envVar.validatorMessage}`;
      if (envVar.required) {
        errors.push(msg);
      } else {
        warnings.push(msg.replace('❌', '⚠️'));
      }
    }
  }

  // Mostrar advertencias de variables opcionales
  if (warnings.length > 0) {
    logger.warn('─────────────────────────────────────────────');
    logger.warn('Variables opcionales no configuradas:');
    warnings.forEach((w) => logger.warn(w));
    logger.warn('─────────────────────────────────────────────');
  }

  // Si hay errores en variables críticas, terminar el proceso
  if (errors.length > 0) {
    logger.error('═════════════════════════════════════════════');
    logger.error('FALLO EN VALIDACIÓN DE VARIABLES DE ENTORNO');
    logger.error('El servidor no puede iniciar con la configuración actual.');
    logger.error('─────────────────────────────────────────────');
    errors.forEach((e) => logger.error(e));
    logger.error('═════════════════════════════════════════════');
    logger.error(
      'Agrega las variables faltantes en Render → Environment y reinicia el servicio.',
    );
    process.exit(1);
  }

  logger.log('✅ Variables de entorno validadas correctamente');
}
