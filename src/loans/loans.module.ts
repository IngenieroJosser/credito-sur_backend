import { Module, MiddlewareConsumer, NestModule } from '@nestjs/common';
import { LoansController } from './loans.controller';
import { LoansService } from './loans.service';
import { MoraService } from './mora.service';
import { LoansScheduler } from './loans.scheduler';
import { CorreccionInicialArticuloArranque } from './correccion-inicial-articulo-arranque';
import { CorreccionPlanHistoricoSarlinArranque } from './correccion-plan-historico-sarlin-arranque';
import { CorreccionJudithGarridoArranque } from './correccion-judith-garrido-arranque';
import { CorreccionCarmenBejaranoArranque } from './correccion-carmen-bejarano-arranque';
import { CorreccionCarmenBejaranoFechasArranque } from './correccion-carmen-bejarano-fechas-arranque';
import { CorreccionCarmenBejaranoArticuloArranque } from './correccion-carmen-bejarano-articulo-arranque';
import { CorreccionPlanesHistoricosArranque } from './correccion-planes-historicos-arranque';
import { CorreccionDianaCuestaArranque } from './correccion-diana-cuesta-arranque';
import { CorreccionPlan150kHistoricoArranque } from './correccion-plan-150k-historico-arranque';
import { ConciliacionRecibosHistoricosArranque } from './conciliacion-recibos-historicos-arranque';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { LoggerMiddleware } from '../common/middleware/logger.middleware';
import { NotificacionesModule } from '../notificaciones/notificaciones.module';
import { AuditModule } from '../audit/audit.module';
import { PushModule } from '../push/push.module';
import { ConfiguracionModule } from '../configuracion/configuracion.module';
import { ApprovalsModule } from '../approvals/approvals.module';
import { AccountingModule } from '../accounting/accounting.module';

@Module({
  imports: [
    PrismaModule,
    NotificacionesModule,
    AuditModule,
    PushModule,
    ConfiguracionModule,
    ApprovalsModule,
    AccountingModule,
  ],
  controllers: [LoansController],
  providers: [LoansService, MoraService, PrismaService, LoansScheduler, CorreccionInicialArticuloArranque, CorreccionPlanHistoricoSarlinArranque, CorreccionJudithGarridoArranque, CorreccionCarmenBejaranoArranque, CorreccionCarmenBejaranoFechasArranque, CorreccionCarmenBejaranoArticuloArranque, CorreccionPlanesHistoricosArranque, CorreccionDianaCuestaArranque, CorreccionPlan150kHistoricoArranque, ConciliacionRecibosHistoricosArranque],
  exports: [LoansService, MoraService],
})
export class LoansModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(LoggerMiddleware).forRoutes('loans');
  }
}
