import { Module } from '@nestjs/common';
import { DispatchModule } from '../dispatch/dispatch.module';
import { DriversModule } from '../drivers/drivers.module';
import { RideModule } from '../ride/ride.module';
import { DriverLocationWorker } from './workers/driver-location.worker';
import { DriverWatchdogWorker } from './workers/driver-watchdog.worker';
import { OrderDispatchWorker } from './workers/order-dispatch.worker';
import { RideMatchingWorker } from './workers/ride-matching.worker';
import { RideTimeoutWorker } from './workers/ride-timeout.worker';
import { WorkHoursWorker } from './workers/work-hours.worker';

@Module({
  imports: [RideModule, DispatchModule, DriversModule],
  providers: [
    DriverLocationWorker,
    RideMatchingWorker,
    RideTimeoutWorker,
    OrderDispatchWorker,
    DriverWatchdogWorker,
    WorkHoursWorker,
  ],
})
export class WorkersModule {}
