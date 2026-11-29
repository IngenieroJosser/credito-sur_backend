import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { MetricasService } from '../common/metricas.service';

@Global()
@Module({
  providers: [
    PrismaService,
    {
      provide: MetricasService,
      useFactory: (prisma: PrismaService) => {
        const svc = new MetricasService();
        svc.registrarPool(prisma.pool);
        return svc;
      },
      inject: [PrismaService],
    },
  ],
  exports: [PrismaService, MetricasService],
})
export class PrismaModule {}
