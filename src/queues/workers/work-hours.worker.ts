import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Queue } from 'bullmq';
import { DriversService } from '../../drivers/drivers.service';
import { RedisService } from '../../redis/redis.service';
import { PlatformSettingsService } from '../../settings/platform-settings.service';
import {
  JOB_END_SHIFTS,
  QUEUE_WORK_HOURS,
  WORK_HOURS_CHECK_INTERVAL_MS,
  WORKER_OPTIONS,
} from '../queues.constants';

/**
 * Switches riders offline once work hours end (set from the admin dashboard).
 * Going online outside the hours is already refused; this handles riders who
 * were online when the hours ran out.
 */
@Processor(QUEUE_WORK_HOURS, WORKER_OPTIONS)
export class WorkHoursWorker extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(WorkHoursWorker.name);
  /** True once this closed period has had a full sweep. */
  private sweptThisClosure = false;

  constructor(
    @InjectQueue(QUEUE_WORK_HOURS) private queue: Queue,
    private drivers: DriversService,
    private settings: PlatformSettingsService,
    private redis: RedisService,
  ) {
    super();
  }

  async onModuleInit() {
    try {
      await this.queue.add(
        JOB_END_SHIFTS,
        {},
        {
          repeat: { every: WORK_HOURS_CHECK_INTERVAL_MS },
          jobId: JOB_END_SHIFTS,
          removeOnComplete: true,
        },
      );
    } catch (error: any) {
      this.logger.warn(`Could not schedule the work-hours job: ${error?.message}`);
    }
  }

  async process(): Promise<{ ended: number; stillDelivering: number }> {
    if (this.settings.workHours().open) {
      this.sweptThisClosure = false;
      return { ended: 0, stillDelivering: 0 };
    }

    // After the first sweep, only riders finishing a delivery can still be on
    // shift, and they keep a heartbeat going. With no heartbeat anywhere, skip
    // Postgres so Neon can scale to zero overnight.
    if (this.sweptThisClosure && !(await this.redis.hasAnyOnlineDriver())) {
      return { ended: 0, stillDelivering: 0 };
    }

    const result = await this.drivers.endShiftsOutsideWorkHours();
    this.sweptThisClosure = true;

    if (result.ended > 0) {
      this.logger.log(
        `Work hours over: ${result.ended} rider(s) taken offline, ${result.stillDelivering} still delivering`,
      );
    }
    return result;
  }
}
