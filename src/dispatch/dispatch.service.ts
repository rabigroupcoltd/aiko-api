import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Order, OrderStatus, VehicleType } from '@prisma/client';
import { haversineKm } from '../common/geo.util';
import { DROPOFFS_INCLUDE } from '../orders/dropoffs.util';
import { DriversService } from '../drivers/drivers.service';
import { RideEventsService } from '../events/ride-events.service';
import { PrismaService } from '../prisma/prisma.service';
import { QueuesService } from '../queues/queues.service';
import { RedisService } from '../redis/redis.service';
import { PlatformSettingsService } from '../settings/platform-settings.service';
import {
  DRIVER_ACTIVE_STATUSES,
  DISPATCH_EXPAND_DELAY_MS,
  INITIAL_DRIVER_RADIUS_KM,
  MAX_DRIVER_RADIUS_KM,
  RADIUS_EXPANSION_FACTOR,
} from './dispatch.constants';

function searchStart(order: Pick<Order, 'searchStartedAt' | 'createdAt'>): Date {
  return order.searchStartedAt ?? order.createdAt;
}

export interface DispatchTarget {
  driverId: string;
  distanceKm: number | null;
}

/** A rider the customer has used before and can hand a new order to right now. */
export interface PreviousRider {
  driverId: string;
  name: string | null;
  vehicleType: VehicleType;
  vehicleModel: string | null;
  vehicleColor: string | null;
  vehiclePlate: string | null;
  rating: number;
  distanceKm: number | null;
  /** Orders this rider has completed for this customer. */
  tripsTogether: number;
  lastTripAt: string | null;
  /** Orders they are carrying at the moment. */
  held: number;
}

const ANNOUNCE_MEMORY_SECONDS = 3600;
const announcedKey = (driverId: string, orderId: string) =>
  `dispatch:announced:${driverId}:${orderId}`;

const SWEEP_THROTTLE_SECONDS = Number(process.env.DRIVER_SWEEP_THROTTLE || 30);
const sweepKey = (driverId: string) => `dispatch:sweep:${driverId}`;

const MAX_SWEEP_ANNOUNCEMENTS = Number(process.env.MAX_SWEEP_ANNOUNCEMENTS || 3);

@Injectable()
export class DispatchService implements OnModuleInit {
  private readonly logger = new Logger(DispatchService.name);

  constructor(
    private prisma: PrismaService,
    private drivers: DriversService,
    private events: RideEventsService,
    private queues: QueuesService,
    private redis: RedisService,
    private settings: PlatformSettingsService,
  ) {}

  onModuleInit() {
    this.events.on<any>('driver.available').subscribe(({ payload }) => {
      this.sweepForDriver(payload).catch((e) =>
        this.logger.warn(`Marketplace sweep for ${payload?.driverId} failed: ${e?.message}`),
      );
    });
  }

  async dispatch(order: Order): Promise<DispatchTarget[]> {
    const radiusKm = order.searchRadiusKm ?? INITIAL_DRIVER_RADIUS_KM;

    const targets = await this.eligibleDrivers(order, radiusKm);
    await this.announce(order, targets, radiusKm);

    await this.queues.scheduleOrderExpansion(
      order.id,
      1,
      DISPATCH_EXPAND_DELAY_MS,
      searchStart(order).getTime(),
    );

    this.logger.log(
      this.settings.ignoresDispatchDistance()
        ? `Order ${order.id} dispatched to ${targets.length} online driver(s), distance ignored`
        : `Order ${order.id} dispatched to ${targets.length} driver(s) within ${radiusKm} km`,
    );

    return targets;
  }

  private async announce(
    order: Order,
    targets: DispatchTarget[],
    radiusKm: number,
  ): Promise<DispatchTarget[]> {
    if (targets.length === 0) return [];

    const fresh: DispatchTarget[] = [];

    for (const target of targets) {
      const claimed = await this.redis.client.set(
        announcedKey(target.driverId, order.id),
        '1',
        'EX',
        ANNOUNCE_MEMORY_SECONDS,
        'NX',
      );
      if (claimed === 'OK') fresh.push(target);
    }

    if (fresh.length === 0) return [];

    await this.redis.addOfferedDrivers(
      order.id,
      fresh.map((target) => target.driverId),
    );

    this.events.emit('order.available', { order, drivers: fresh, radiusKm });
    return fresh;
  }

  /**
   * One tick of an order's search. The radius widens each tick until it reaches
   * MAX_DRIVER_RADIUS_KM, then ticks keep offering it to riders who have come
   * into range, until DISPATCH_SEARCH_MINUTES have passed since the search began.
   *
   * `startedAt` ties a queued tick to one search. Reviving an order or a rider
   * handing it back starts a new search, and ticks left over from the old one
   * stop themselves here instead of running alongside the new chain.
   */
  async expandSearch(
    orderId: string,
    attempt: number,
    startedAt?: number,
  ): Promise<DispatchTarget[] | null> {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });

    if (!order) return null;
    if (order.status !== OrderStatus.SEARCHING_FOR_DRIVER || order.driverId) return null;
    if (startedAt != null && searchStart(order).getTime() !== startedAt) return null;

    const searchMs = this.settings.getNumber('DISPATCH_SEARCH_MINUTES') * 60_000;
    if (Date.now() - searchStart(order).getTime() >= searchMs) {
      await this.giveUp(order);
      return null;
    }

    const previous = order.searchRadiusKm ?? INITIAL_DRIVER_RADIUS_KM;
    const widened = Math.min(previous * RADIUS_EXPANSION_FACTOR, MAX_DRIVER_RADIUS_KM);

    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: { searchRadiusKm: widened, dispatchAttempts: attempt },
    });

    const targets = await this.eligibleDrivers(updated, widened);
    const fresh = await this.announce(updated, targets, widened);

    await this.queues.scheduleOrderExpansion(
      orderId,
      attempt + 1,
      DISPATCH_EXPAND_DELAY_MS,
      searchStart(updated).getTime(),
    );

    this.logger.log(
      `Order ${orderId} search tick ${attempt} at ${widened} km — ` +
        `${targets.length} eligible, ${fresh.length} newly notified`,
    );

    return fresh;
  }

  /**
   * Start a fresh search for an order that is back on the market — revived by
   * an admin or handed back by a rider. Riders already told about it are told
   * again, except `excludeDriverId` (the rider who just handed it back).
   */
  async restartSearch(order: Order, excludeDriverId?: string): Promise<DispatchTarget[]> {
    const offered = await this.redis.takeOfferedDrivers(order.id);
    const forget = offered.filter((driverId) => driverId !== excludeDriverId);
    if (forget.length) {
      await this.redis.client.del(...forget.map((driverId) => announcedKey(driverId, order.id)));
    }
    if (excludeDriverId) {
      await this.redis.client.set(
        announcedKey(excludeDriverId, order.id),
        '1',
        'EX',
        ANNOUNCE_MEMORY_SECONDS,
      );
    }
    return this.dispatch(order);
  }

  private async giveUp(order: Order): Promise<void> {
    const closed = await this.prisma.order.updateMany({
      where: { id: order.id, status: OrderStatus.SEARCHING_FOR_DRIVER, driverId: null },
      data: { status: OrderStatus.NO_DRIVER_FOUND },
    });

    if (closed.count === 0) return;

    const final = await this.prisma.order.findUnique({ where: { id: order.id } });
    this.events.emit('order.no-driver-found', final);

    this.logger.warn(`Order ${order.id} closed as NO_DRIVER_FOUND`);
  }

  private async sweepForDriver(payload: {
    driverId: string;
    lat: number;
    lng: number;
  }): Promise<void> {
    const { driverId, lat, lng } = payload ?? ({} as any);
    const ignoreDistance = this.settings.ignoresDispatchDistance();
    if (!driverId) return;
    if (!ignoreDistance && (lat == null || lng == null)) return;

    const claimed = await this.redis.client.set(
      sweepKey(driverId),
      '1',
      'EX',
      SWEEP_THROTTLE_SECONDS,
      'NX',
    );
    if (claimed !== 'OK') return;

    const driver = await this.prisma.driver.findUnique({ where: { id: driverId } });
    if (!driver || this.drivers.workBlockReason(driver)) return;

    const held = await this.prisma.order.count({
      where: { driverId, status: { in: DRIVER_ACTIVE_STATUSES } },
    });
    if (held >= this.settings.maxOrdersPerRider()) return;

    const open = await this.prisma.order.findMany({
      where: {
        status: OrderStatus.SEARCHING_FOR_DRIVER,
        driverId: null,
        vehicleType: driver.vehicleType,
        userId: { not: driver.userId },
        driverActions: { none: { driverId, action: 'SKIPPED' } },
      },
      include: { dropoffs: DROPOFFS_INCLUDE },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });

    const within = open
      .filter((order) => {
        if (ignoreDistance) return true;
        const radius = order.searchRadiusKm ?? INITIAL_DRIVER_RADIUS_KM;
        return haversineKm(lat, lng, order.pickupLat, order.pickupLng) <= radius;
      })
      .slice(0, MAX_SWEEP_ANNOUNCEMENTS);

    if (within.length === 0) return;

    let announced = 0;
    for (const order of within) {
      const fresh = await this.announce(
        order,
        [{ driverId, distanceKm: null }],
        order.searchRadiusKm ?? INITIAL_DRIVER_RADIUS_KM,
      );
      announced += fresh.length;
    }

    if (announced > 0) {
      this.logger.log(`Swept ${announced} open order(s) to driver ${driverId}`);
    }
  }

  /**
   * Riders who have completed an order for this customer and could take another
   * now, most recent first. Stricter than eligibleDrivers: the order goes to one
   * rider only, so their app must be connected, not just their shift switched on.
   */
  async previousRiders(
    userId: string,
    vehicleType: VehicleType,
    pickup: { lat: number; lng: number },
  ): Promise<PreviousRider[]> {
    const history = await this.prisma.order.groupBy({
      by: ['driverId'],
      where: {
        userId,
        driverId: { not: null },
        status: { in: [OrderStatus.DELIVERED, OrderStatus.COMPLETED] },
      },
      _count: { _all: true },
      _max: { createdAt: true },
    });
    if (history.length === 0) return [];

    const online = await this.drivers.onlineDrivers({
      vehicleType,
      pickup,
      driverIds: history.map((row) => row.driverId!),
    });
    if (online.length === 0) return [];

    const [connected, loads] = await Promise.all([
      Promise.all(online.map((rider) => this.redis.isOnline(rider.driverId).catch(() => false))),
      this.prisma.order.groupBy({
        by: ['driverId'],
        where: {
          driverId: { in: online.map((rider) => rider.driverId) },
          status: { in: DRIVER_ACTIVE_STATUSES },
        },
        _count: { _all: true },
      }),
    ]);
    const heldById = new Map(loads.map((row) => [row.driverId!, row._count._all]));
    const historyById = new Map(history.map((row) => [row.driverId!, row]));
    const ignoreDistance = this.settings.ignoresDispatchDistance();

    return online
      .filter((_, index) => connected[index])
      .filter((rider) => (heldById.get(rider.driverId) ?? 0) < this.settings.maxOrdersPerRider())
      .filter(
        (rider) =>
          ignoreDistance || (rider.distanceKm != null && rider.distanceKm <= MAX_DRIVER_RADIUS_KM),
      )
      .map((rider) => {
        const past = historyById.get(rider.driverId)!;
        return {
          driverId: rider.driverId,
          name: rider.name,
          vehicleType: rider.vehicleType,
          vehicleModel: rider.vehicleModel,
          vehicleColor: rider.vehicleColor,
          vehiclePlate: rider.vehiclePlate,
          rating: rider.rating,
          distanceKm: rider.distanceKm,
          tripsTogether: past._count._all,
          lastTripAt: past._max.createdAt?.toISOString() ?? null,
          held: heldById.get(rider.driverId) ?? 0,
        };
      })
      .sort((a, b) => (b.lastTripAt ?? '').localeCompare(a.lastTripAt ?? ''));
  }

  private async eligibleDrivers(order: Order, radiusKm: number): Promise<DispatchTarget[]> {
    const nearby = this.settings.ignoresDispatchDistance()
      ? await this.drivers.onlineDrivers({
          vehicleType: order.vehicleType,
          pickup: { lat: order.pickupLat, lng: order.pickupLng },
        })
      : await this.drivers.nearbyDrivers({
          lat: order.pickupLat,
          lng: order.pickupLng,
          radiusKm,
          limit: 30,
          vehicleType: order.vehicleType,
        });

    if (nearby.length === 0) return [];

    const ids = nearby.map((driver) => driver.driverId);

    const loads = await this.prisma.order.groupBy({
      by: ['driverId'],
      where: { driverId: { in: ids }, status: { in: DRIVER_ACTIVE_STATUSES } },
      _count: { _all: true },
    });

    const heldById = new Map(loads.map((row) => [row.driverId!, row._count._all]));

    const owner = await this.prisma.driver.findUnique({
      where: { userId: order.userId },
      select: { id: true },
    });

    return nearby
      .filter((driver) => driver.driverId !== owner?.id)
      .filter((driver) => (heldById.get(driver.driverId) ?? 0) < this.settings.maxOrdersPerRider())
      .map((driver) => ({ driverId: driver.driverId, distanceKm: driver.distanceKm }));
  }
}
