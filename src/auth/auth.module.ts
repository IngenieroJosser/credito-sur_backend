import { Module } from '@nestjs/common';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { UsersModule } from '../users/users.module';
import { PassportModule } from '@nestjs/passport';
import { JwtModule } from '@nestjs/jwt';
import { jwtConstants, JWT_SESSION_TTL } from './constants';
import { JwtStrategy } from './strategies/jwt.strategy';
import { AuditModule } from '../audit/audit.module';
import { SincronizarPermisosArranque } from './sincronizar-permisos-arranque';

@Module({
  imports: [
    UsersModule,
    AuditModule,
    PassportModule,
    // registerAsync para que el secreto se lea al construir el modulo y no
    // al importar el fichero, cuando el .env aun no esta cargado.
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: jwtConstants.secret,
        signOptions: { expiresIn: JWT_SESSION_TTL },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, JwtStrategy, SincronizarPermisosArranque],
  exports: [AuthService],
})
export class AuthModule {}
