import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RoutingController } from './routing.controller';
import { RoutingService } from './routing.service';

@Global()
@Module({
  imports: [AuthModule],
  controllers: [RoutingController],
  providers: [RoutingService],
  exports: [RoutingService],
})
export class RoutingModule {}
