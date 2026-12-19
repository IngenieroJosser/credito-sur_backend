import { Module } from '@nestjs/common';
import { UploadController } from './upload.controller';
import { StorageService } from './storage.service';
import { PrismaModule } from '../prisma/prisma.module';
import { AuditModule } from '../audit/audit.module';

@Module({
  imports: [PrismaModule, AuditModule],
  controllers: [UploadController],
  providers: [StorageService],
  exports: [StorageService], // Exportado para ser usado en PaymentsModule, etc.
})
export class UploadModule {}
