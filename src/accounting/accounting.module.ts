import { Module } from '@nestjs/common';
import { AccountingService } from './accounting.service';
import { AccountingController } from './accounting.controller';
import { LedgerService } from './ledger.service';
import { UploadModule } from '../upload/upload.module';

@Module({
  imports: [UploadModule],
  controllers: [AccountingController],
  providers: [AccountingService, LedgerService],
  exports: [LedgerService, AccountingService],
})
export class AccountingModule {}
