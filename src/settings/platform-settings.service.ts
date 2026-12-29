import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ResponsesService } from '../common/responses/responses.service';
import { ServiceResult, badRequest, ok } from '../common/responses/response.types';
import { PrismaService } from '../prisma/prisma.service';
import {
  PLATFORM_SETTINGS,
  PlatformSettingKey,
  WHOLE_NUMBER_SETTINGS,
  isPlatformSettingKey,
} from './platform-settings.constants';
import { WorkHours, workHours } from './work-hours.util';

/**
 * Hidden row (not an admin-editable setting): when the current free-commission
 * promo round began, as epoch milliseconds. Written when the promo is switched on.
 */
const FREE_COMMISSION_STARTED_AT = 'FREE_COMMISSION_STARTED_AT';

@Injectable()
export class PlatformSettingsService implements OnModuleInit {
  private readonly logger = new Logger(PlatformSettingsService.name);
  private readonly cache = new Map<PlatformSettingKey, number>();
  private freeCommissionStartedAt = new Date(0);

  constructor(
    private prisma: PrismaService,
    private response: ResponsesService,
  ) {}

  async onModuleInit() {
    try {
      await this.ensureDefaults();
    } catch (e: any) {
      this.logger.warn(`Could not load platform settings: ${e?.message}`);
    }
  }

  async ensureDefaults() {
    const existing = await this.prisma.platformSetting.findMany({
      where: { key: { in: Object.keys(PLATFORM_SETTINGS) } },
    });
    const byKey = new Map(existing.map((row) => [row.key, row]));

    for (const key of Object.keys(PLATFORM_SETTINGS) as PlatformSettingKey[]) {
      const row = byKey.get(key);
      const definition = PLATFORM_SETTINGS[key];

      if (!row) {
        await this.prisma.platformSetting.create({
          data: { key, value: String(definition.default), description: definition.description },
        });
        this.cache.set(key, definition.default);
        continue;
      }

      const parsed = Number(row.value);
      this.cache.set(key, Number.isFinite(parsed) ? parsed : definition.default);
    }

    const started = await this.prisma.platformSetting.findUnique({
      where: { key: FREE_COMMISSION_STARTED_AT },
    });
    const startedMs = Number(started?.value);
    // No row yet: the first round covers every order ever placed.
    this.freeCommissionStartedAt = new Date(Number.isFinite(startedMs) ? startedMs : 0);
  }

  getNumber(key: PlatformSettingKey): number {
    return this.cache.get(key) ?? PLATFORM_SETTINGS[key].default;
  }

  /**
   * The free-commission promo as it stands now. `perCustomer` null means no
   * limit. Only orders placed since `startedAt` count against the limit.
   */
  freeCommission(): { enabled: boolean; perCustomer: number | null; startedAt: Date } {
    const limit = this.getNumber('FREE_COMMISSION_RIDES');
    return {
      enabled: this.getNumber('FREE_COMMISSION_ENABLED') === 1,
      perCustomer: limit > 0 ? limit : null,
      startedAt: this.freeCommissionStartedAt,
    };
  }

  /** True when dispatch should offer work to every online rider, regardless of where they are. */
  ignoresDispatchDistance(): boolean {
    return this.getNumber('DISPATCH_IGNORE_DISTANCE') === 1;
  }

  /** The most orders one rider can hold at the same time. */
  maxOrdersPerRider(): number {
    return this.getNumber('MAX_RESERVED_ORDERS_PER_DRIVER');
  }

  workHours(at: Date = new Date()): WorkHours {
    return workHours(
      this.getNumber('DRIVER_SHIFT_START_MINUTE'),
      this.getNumber('DRIVER_SHIFT_END_MINUTE'),
      at,
    );
  }

  private describe(key: PlatformSettingKey, value: number, updatedAt: Date | null) {
    const definition = PLATFORM_SETTINGS[key];
    return {
      key,
      label: definition.label,
      value,
      min: definition.min,
      max: definition.max,
      format: definition.format,
      description: definition.description,
      updatedAt: updatedAt?.toISOString() ?? null,
    };
  }

  async findAll(): Promise<ServiceResult> {
    try {
      const rows = await this.prisma.platformSetting.findMany({
        where: { key: { in: Object.keys(PLATFORM_SETTINGS) } },
        orderBy: { key: 'asc' },
      });
      const byKey = new Map(rows.map((row) => [row.key, row]));

      return ok(
        (Object.keys(PLATFORM_SETTINGS) as PlatformSettingKey[]).map((key) =>
          this.describe(key, this.getNumber(key), byKey.get(key)?.updatedAt ?? null),
        ),
      );
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async update(key: string, value: number): Promise<ServiceResult> {
    try {
      if (!isPlatformSettingKey(key)) return badRequest(`Unknown setting "${key}"`);
      if (!Number.isFinite(value)) return badRequest('value must be a finite number');

      const definition = PLATFORM_SETTINGS[key];
      if (value < definition.min) {
        return badRequest(`${definition.label} cannot be less than ${definition.min}`);
      }
      if (definition.max !== null && value > definition.max) {
        return badRequest(`${definition.label} cannot be more than ${definition.max}`);
      }
      if (definition.format === 'time' && !Number.isInteger(value)) {
        return badRequest(`${definition.label} must be a whole number of minutes`);
      }
      if (WHOLE_NUMBER_SETTINGS.includes(key) && !Number.isInteger(value)) {
        return badRequest(`${definition.label} must be a whole number`);
      }
      if (definition.format === 'toggle' && value !== 0 && value !== 1) {
        return badRequest(`${definition.label} must be 0 (off) or 1 (on)`);
      }

      // Switching the promo from off to on starts a new round: every
      // customer's free-ride count starts again from zero.
      const startsPromoRound =
        key === 'FREE_COMMISSION_ENABLED' && value === 1 && this.getNumber(key) !== 1;

      const row = await this.prisma.platformSetting.upsert({
        where: { key },
        create: { key, value: String(value), description: definition.description },
        update: { value: String(value) },
      });

      if (startsPromoRound) {
        const now = new Date();
        await this.prisma.platformSetting.upsert({
          where: { key: FREE_COMMISSION_STARTED_AT },
          create: {
            key: FREE_COMMISSION_STARTED_AT,
            value: String(now.getTime()),
            description: 'When the current free-commission promo round began (epoch ms). Set automatically.',
          },
          update: { value: String(now.getTime()) },
        });
        this.freeCommissionStartedAt = now;
      }

      this.cache.set(key, value);

      return ok(this.describe(key, value, row.updatedAt));
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }
}
