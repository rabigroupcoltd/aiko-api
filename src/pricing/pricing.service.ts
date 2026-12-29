import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { OrderStatus, PricingRule, VehicleType } from '@prisma/client';
import { round2 } from '../common/geo.util';
import { SUPPORTED_VEHICLE_TYPES, isSupportedVehicleType } from '../common/vehicle-types';
import { ResponsesService } from '../common/responses/responses.service';
import {
  ServiceResult,
  badRequest,
  notFound,
  ok,
} from '../common/responses/response.types';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformSettingsService } from '../settings/platform-settings.service';
import { DistanceService } from './distance.service';
import { FareEstimateDto, UpdatePricingRuleDto, UpsertPricingRuleDto } from './dto/pricing.dto';
import { DEFAULT_PRICING } from './pricing.constants';

export interface FareQuote {
  vehicleType: VehicleType;
  currency: string;
  distanceKm: number;
  durationMins: number;
  /** What the customer pays. Already discounted when `commissionWaived`. */
  fare: number;
  platformFee: number;
  driverEarnings: number;
  /** Free-ride promo: the platform takes no commission on this trip. */
  commissionWaived: boolean;
  /** Full price before the waiver, shown crossed out. Null when not discounted. */
  originalFare: number | null;
  /**
   * Free-commission rides this customer still has, counting this one. Null
   * when the promo has no per-customer limit, or on quotes made without a customer.
   */
  freeRidesLeft: number | null;
  breakdown: {
    baseFare: number;
    distanceCharge: number;
    timeCharge: number;
    bookingFee: number;
    surgeMultiplier: number;
    minimumFareApplied: boolean;
  };
}

export interface FreeRideAllowance {
  /** The customer's next order is commission-free. */
  eligible: boolean;
  /** Free rides left counting the next one; null when the promo has no per-customer limit. */
  left: number | null;
}

@Injectable()
export class PricingService implements OnModuleInit {
  private readonly logger = new Logger(PricingService.name);

  constructor(
    private prisma: PrismaService,
    private response: ResponsesService,
    private distance: DistanceService,
    private settings: PlatformSettingsService,
  ) {}

  async onModuleInit() {
    try {
      await this.ensureDefaults();
    } catch (e: any) {
      this.logger.warn(`Could not seed default pricing rules: ${e?.message}`);
    }
  }

  async ensureDefaults() {
    const existing = await this.prisma.pricingRule.findMany({
      select: { vehicleType: true, isActive: true },
    });

    const present = new Set(existing.map((rule) => rule.vehicleType));
    const missing = SUPPORTED_VEHICLE_TYPES.filter((type) => !present.has(type));

    if (missing.length > 0) {
      await this.prisma.pricingRule.createMany({
        data: missing.map((vehicleType) => ({ vehicleType, ...DEFAULT_PRICING[vehicleType] })),
        skipDuplicates: true,
      });
      this.logger.log(`Seeded default pricing for: ${missing.join(', ')}`);
    }

    const retired = existing
      .filter((rule) => rule.isActive && !isSupportedVehicleType(rule.vehicleType))
      .map((rule) => rule.vehicleType);

    if (retired.length > 0) {
      await this.prisma.pricingRule.updateMany({
        where: { vehicleType: { in: retired } },
        data: { isActive: false },
      });
      this.logger.log(`Deactivated pricing for unsupported types: ${retired.join(', ')}`);
    }
  }

  async findAll(options: { activeOnly?: boolean } = {}): Promise<ServiceResult> {
    try {
      const rules = await this.prisma.pricingRule.findMany({
        where: options.activeOnly ? { isActive: true } : undefined,
        orderBy: { vehicleType: 'asc' },
      });
      return ok(rules);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async findOne(vehicleType: VehicleType): Promise<ServiceResult> {
    try {
      const rule = await this.prisma.pricingRule.findUnique({ where: { vehicleType } });
      if (!rule) return notFound(`No pricing rule for ${vehicleType}`);
      return ok(rule);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async upsert(vehicleType: VehicleType, dto: UpsertPricingRuleDto): Promise<ServiceResult> {
    try {
      const blocked = await this.lastActiveBlock(vehicleType, dto.isActive);
      if (blocked) return badRequest(blocked);

      const rule = await this.prisma.pricingRule.upsert({
        where: { vehicleType },
        create: { vehicleType, ...dto },
        update: dto,
      });
      return ok(rule);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async update(vehicleType: VehicleType, dto: UpdatePricingRuleDto): Promise<ServiceResult> {
    try {
      const existing = await this.prisma.pricingRule.findUnique({ where: { vehicleType } });
      if (!existing) return notFound(`No pricing rule for ${vehicleType}`);

      const blocked = await this.lastActiveBlock(vehicleType, dto.isActive);
      if (blocked) return badRequest(blocked);

      const rule = await this.prisma.pricingRule.update({ where: { vehicleType }, data: dto });
      return ok(rule);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  /** Switching off the only bookable vehicle type would stop every booking, so it is refused. */
  private async lastActiveBlock(vehicleType: VehicleType, isActive?: boolean): Promise<string | null> {
    if (isActive !== false) return null;

    const others = await this.prisma.pricingRule.count({
      where: {
        isActive: true,
        vehicleType: { in: SUPPORTED_VEHICLE_TYPES.filter((type) => type !== vehicleType) },
      },
    });
    return others > 0 ? null : 'At least one vehicle type must stay available for booking';
  }

  async getActiveRule(vehicleType: VehicleType): Promise<ServiceResult<PricingRule | string>> {
    try {
      if (!isSupportedVehicleType(vehicleType)) {
        return badRequest(`Aiko only dispatches ${SUPPORTED_VEHICLE_TYPES.join(' and ')} right now`);
      }

      const rule = await this.prisma.pricingRule.findUnique({ where: { vehicleType } });

      if (!rule) return badRequest(`Pricing is not configured for ${vehicleType}`);
      if (!rule.isActive) return badRequest(`${vehicleType} is not available for booking`);

      return ok(rule);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  /** Pass `userId` to price for that customer, applying their free-ride promo if they have one left. */
  async estimate(dto: FareEstimateDto, userId?: string): Promise<ServiceResult<FareQuote | string>> {
    try {
      const ruleResult = await this.getActiveRule(dto.vehicleType as VehicleType);
      if (ruleResult.error) return ruleResult as ServiceResult<string>;

      const [distanceKm, allowance] = await Promise.all([
        this.tripDistanceKm(dto),
        userId ? this.freeRideAllowance(userId) : Promise.resolve(null),
      ]);

      const quote = this.quoteFromRule(ruleResult.body as PricingRule, distanceKm);
      return ok(this.applyFreeRide(quote, allowance));
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async estimateAll(dto: Omit<FareEstimateDto, 'vehicleType'>, userId?: string): Promise<ServiceResult> {
    try {
      const rules = await this.prisma.pricingRule.findMany({ where: { isActive: true } });
      const [distanceKm, allowance] = await Promise.all([
        this.tripDistanceKm(dto),
        userId ? this.freeRideAllowance(userId) : Promise.resolve(null),
      ]);

      return ok(
        rules.map((rule) => this.applyFreeRide(this.quoteFromRule(rule, distanceKm), allowance)),
      );
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  /**
   * Whether this customer's next order is commission-free, per the promo in
   * admin Settings. `left` is how many free rides remain counting the next
   * one, or null when the promo has no per-customer limit. Within a promo
   * round, a slot is used by any waived order that is not cancelled and did
   * not end with no rider found, so a ride that never happened gives it back.
   */
  async freeRideAllowance(userId: string): Promise<FreeRideAllowance> {
    const promo = this.settings.freeCommission();
    if (!promo.enabled) return { eligible: false, left: 0 };
    if (promo.perCustomer === null) return { eligible: true, left: null };

    const used = await this.prisma.order.count({
      where: {
        userId,
        commissionWaived: true,
        createdAt: { gte: promo.startedAt },
        status: { notIn: [OrderStatus.CANCELLED, OrderStatus.NO_DRIVER_FOUND] },
      },
    });
    const left = Math.max(0, promo.perCustomer - used);
    return { eligible: left > 0, left };
  }

  /**
   * On a free ride, the platform drops its commission and the customer pays
   * only the rider's share: ₦1,200 with a 10% fee becomes ₦1,080, and the
   * rider still earns ₦1,080. A trip with no commission to waive is left alone
   * so it does not use up a slot.
   */
  applyFreeRide(quote: FareQuote, allowance: FreeRideAllowance | null): FareQuote {
    const withCount = { ...quote, freeRidesLeft: allowance?.left ?? null };
    if (!allowance?.eligible || quote.platformFee <= 0) return withCount;

    return {
      ...withCount,
      originalFare: quote.fare,
      fare: quote.fare - quote.platformFee,
      platformFee: 0,
      driverEarnings: quote.fare - quote.platformFee,
      commissionWaived: true,
    };
  }

  /**
   * Road distance of the whole trip. With several drop-offs it is the sum of
   * each leg in the customer's order: pickup → 1st → 2nd → 3rd.
   */
  async tripDistanceKm(dto: Omit<FareEstimateDto, 'vehicleType'>): Promise<number> {
    const stops =
      dto.dropoffs && dto.dropoffs.length > 1
        ? dto.dropoffs
        : [{ lat: dto.dropoffLat, lng: dto.dropoffLng }];
    const points = [{ lat: dto.pickupLat, lng: dto.pickupLng }, ...stops];

    const legs = await Promise.all(
      stops.map((stop, index) => this.distance.roadDistanceKm(points[index], stop)),
    );
    return Math.round(legs.reduce((sum, leg) => sum + leg.distanceKm, 0) * 100) / 100;
  }

  quoteFromRule(rule: PricingRule, distanceKm: number): FareQuote {
    const durationMins = round2((distanceKm / Math.max(rule.avgSpeedKph, 1)) * 60);

    const distanceCharge = rule.perKm * distanceKm;
    const timeCharge = rule.perMinute * durationMins;

    const raw = rule.baseFare + distanceCharge + timeCharge;
    const minimumFareApplied = raw < rule.minimumFare;
    const subtotal = Math.max(raw, rule.minimumFare);

    const roundingStep = this.settings.getNumber('FARE_ROUNDING_STEP');
    const fare = roundUpTo(subtotal * rule.surgeMultiplier + rule.bookingFee, roundingStep);
    const platformFee = Math.round((fare * rule.platformFeePercent) / 100);

    return {
      vehicleType: rule.vehicleType,
      currency: rule.currency,
      distanceKm,
      durationMins,
      fare,
      platformFee,
      driverEarnings: fare - platformFee,
      commissionWaived: false,
      originalFare: null,
      freeRidesLeft: null,
      breakdown: {
        baseFare: rule.baseFare,
        distanceCharge: round2(distanceCharge),
        timeCharge: round2(timeCharge),
        bookingFee: rule.bookingFee,
        surgeMultiplier: rule.surgeMultiplier,
        minimumFareApplied,
      },
    };
  }
}

function roundUpTo(value: number, step: number): number {
  if (step <= 1) return Math.round(value);
  return Math.ceil(value / step) * step;
}
