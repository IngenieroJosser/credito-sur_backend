import { Module } from '@nestjs/common';
import { SyncConflictsService } from './sync-conflicts.service';
import { SyncConflictsController } from './sync-conflicts.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { jwtConstants } from '../auth/constants';
import { AuditModule } from '../audit/audit.module';

@Module({
  imports: [
    PrismaModule,
    ConfigModule,
    AuditModule,
    JwtModule.registerAsync({
      useFactory: () => ({ secret: jwtConstants.secret }),
    }),
  ],
  controllers: [SyncConflictsController],
  providers: [SyncConflictsService],
})
export class SyncConflictsModule {}
