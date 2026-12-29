import { Injectable, Logger } from '@nestjs/common';
import {
  Driver,
  DropoffStatus,
  KycStatus,
  Order,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  PricingRule,
  Prisma,
  VehicleType,
} from '@prisma/client';
import { JwtUser } from '../common/current-user.decorator';
import { CONTACT_USER_SELECT } from '../common/prisma.selects';
import { ResponsesService } from '../common/responses/responses.service';
import {
  ServiceResult,
  badRequest,
  conflict,
  ERR,
  forbidden,
  notFound,
  ok,
} from '../common/responses/response.types';
import { DispatchService } from '../dispatch/dispatch.service';
import {
  DRIVER_ACTIVE_STATUSES,
  INITIAL_DRIVER_RADIUS_KM,
  IN_HAND_STATUSES,
  LEGACY_ACTIVE_STATUSES,
} from '../dispatch/dispatch.constants';
import { MarketplaceService } from '../dispatch/marketplace.service';
import { RouteOptimizerService } from '../dispatch/route-optimizer.service';
import { DriversService } from '../drivers/drivers.service';
import { RideEventsService } from '../events/ride-events.service';
import { FareQuote, PricingService } from '../pricing/pricing.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { PlatformSettingsService } from '../settings/platform-settings.service';
import {
  CreateOrderDto,
  ListOrdersQueryDto,
  PreviousRidersQueryDto,
  RateOrderDto,
  SendMessageDto,
} from './dto/order.dto';
import { DROPOFFS_INCLUDE, dropoffSummary } from './dropoffs.util';
import { withOrderCode } from './order-code';

/** Thrown inside the settle transaction when another request already finished the order. */
class AlreadySettledError extends Error {}

const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  [OrderStatus.PENDING]: [OrderStatus.ACCEPTED, OrderStatus.CANCELLED],
  [OrderStatus.ACCEPTED]: [OrderStatus.ARRIVED, OrderStatus.IN_PROGRESS, OrderStatus.CANCELLED],
  [OrderStatus.ARRIVED]: [OrderStatus.IN_PROGRESS, OrderStatus.CANCELLED],
  [OrderStatus.IN_PROGRESS]: [OrderStatus.COMPLETED, OrderStatus.CANCELLED],
  [OrderStatus.COMPLETED]: [],
  [OrderStatus.CANCELLED]: [],

  [OrderStatus.SEARCHING_FOR_DRIVER]: [OrderStatus.CANCELLED, OrderStatus.NO_DRIVER_FOUND],
  [OrderStatus.RESERVED]: [
    OrderStatus.DRIVER_ARRIVING_PICKUP,
    OrderStatus.PICKED_UP,
    OrderStatus.CANCELLED,
  ],
  [OrderStatus.DRIVER_ARRIVING_PICKUP]: [OrderStatus.PICKED_UP, OrderStatus.CANCELLED],
  [OrderStatus.PICKED_UP]: [OrderStatus.IN_TRANSIT, OrderStatus.DELIVERED, OrderStatus.CANCELLED],
  [OrderStatus.IN_TRANSIT]: [OrderStatus.DELIVERED, OrderStatus.CANCELLED],
  [OrderStatus.DELIVERED]: [],
  [OrderStatus.NO_DRIVER_FOUND]: [],
};

const SETTLING_STATUSES: OrderStatus[] = [OrderStatus.COMPLETED, OrderStatus.DELIVERED];

const CUSTOMER_CANCELLABLE: OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.SEARCHING_FOR_DRIVER,
  OrderStatus.ACCEPTED,
  OrderStatus.ARRIVED,
  OrderStatus.RESERVED,
  OrderStatus.DRIVER_ARRIVING_PICKUP,
];

const DRIVER_ONLY_TRANSITIONS: OrderStatus[] = [
  OrderStatus.DRIVER_ARRIVING_PICKUP,
  OrderStatus.PICKED_UP,
  OrderStatus.IN_TRANSIT,
  OrderStatus.DELIVERED,
  OrderStatus.ARRIVED,
  OrderStatus.IN_PROGRESS,
  OrderStatus.COMPLETED,
];

const TRACKABLE_STATUSES: OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.SEARCHING_FOR_DRIVER,
  ...DRIVER_ACTIVE_STATUSES,
  ...LEGACY_ACTIVE_STATUSES,
];

const CLOSED_STATUSES: OrderStatus[] = [
  OrderStatus.COMPLETED,
  OrderStatus.DELIVERED,
  OrderStatus.CANCELLED,
  OrderStatus.NO_DRIVER_FOUND,
];

const ORDER_INCLUDE = {
  user: { select: CONTACT_USER_SELECT },
  driver: { include: { user: { select: CONTACT_USER_SELECT } } },
  dropoffs: DROPOFFS_INCLUDE,
} satisfies Prisma.OrderInclude;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private prisma: PrismaService,
    private pricing: PricingService,
    private drivers: DriversService,
    private redis: RedisService,
    private events: RideEventsService,
    private dispatch: DispatchService,
    private marketplace: MarketplaceService,
    private routes: RouteOptimizerService,
    private response: ResponsesService,
    private settings: PlatformSettingsService,
  ) {}

  async create(userId: string, dto: CreateOrderDto): Promise<ServiceResult> {
    try {
      // Multi-drop: the list is the truth; the flat dropoff* columns are
      // derived from it (last stop's position, all names) for older clients.
      const stops = dto.dropoffs && dto.dropoffs.length > 1 ? dto.dropoffs : null;
      const last = stops ? stops[stops.length - 1] : null;
      const dropoff = stops
        ? {
            location: dropoffSummary(stops),
            lat: last!.lat,
            lng: last!.lng,
            phone: stops[0].phone ?? dto.dropoffPhone,
          }
        : {
            location: dto.dropoffLocation,
            lat: dto.dropoffLat,
            lng: dto.dropoffLng,
            phone: dto.dropoffPhone,
          };

      const quoted = await this.pricing.estimate({
        vehicleType: dto.vehicleType,
        pickupLat: dto.pickupLat,
        pickupLng: dto.pickupLng,
        dropoffLat: dropoff.lat,
        dropoffLng: dropoff.lng,
        dropoffs: stops?.map(({ lat, lng }) => ({ lat, lng })),
      }, userId);
      if (quoted.error) return quoted as ServiceResult<string>;

      const quote = quoted.body as FareQuote;
      const toMarketplace = dto.dispatch === true || Boolean(dto.preferredDriverId);

      // Checked before the order exists, so the customer can pick someone else.
      if (dto.preferredDriverId) {
        const riders = await this.dispatch.previousRiders(userId, dto.vehicleType as VehicleType, {
          lat: dto.pickupLat,
          lng: dto.pickupLng,
        });
        if (!riders.some((rider) => rider.driverId === dto.preferredDriverId)) {
          return conflict(
            'That rider is no longer available. Choose another rider, or let us find one for you.',
          );
        }
      }

      const order = await withOrderCode((code) => this.prisma.order.create({
        data: {
          code,
          userId,
          vehicleType: dto.vehicleType as VehicleType,
          description: dto.description,
          pickupLocation: dto.pickupLocation,
          dropoffLocation: dropoff.location,
          pickupLat: dto.pickupLat,
          pickupLng: dto.pickupLng,
          dropoffLat: dropoff.lat,
          dropoffLng: dropoff.lng,
          pickupPhone: dto.pickupPhone,
          dropoffPhone: dropoff.phone,
          ...(stops
            ? {
                dropoffs: {
                  create: stops.map((stop, index) => ({
                    sequence: index + 1,
                    location: stop.location.trim(),
                    lat: stop.lat,
                    lng: stop.lng,
                    phone: stop.phone ?? null,
                  })),
                },
              }
            : {}),
          distanceKm: quote.distanceKm,
          durationMins: quote.durationMins,
          fare: quote.fare,
          currency: quote.currency,
          pricingSnapshot: quote.breakdown as unknown as Prisma.InputJsonValue,
          platformFee: quote.platformFee,
          driverEarnings: quote.driverEarnings,
          commissionWaived: quote.commissionWaived,
          originalFare: quote.originalFare,
          paymentMethod: dto.paymentMethod as PaymentMethod,
          ...(toMarketplace
            ? {
                status: OrderStatus.SEARCHING_FOR_DRIVER,
                searchRadiusKm: INITIAL_DRIVER_RADIUS_KM,
              }
            : {}),
          ...(dto.rideRequestId ? { rideRequest: { connect: { id: dto.rideRequestId } } } : {}),
        },
        include: ORDER_INCLUDE,
      }));

      this.events.emit('order.created', order);

      if (dto.preferredDriverId) {
        const assigned = await this.assignPreferred(order.id, dto.preferredDriverId, userId);
        if (assigned) return ok(assigned);
      }

      // Also reached when the chosen rider filled up in the last moment: the
      // order is already placed, so it goes to every rider instead.
      if (toMarketplace) {
        this.dispatch.dispatch(order).catch((e) =>
          this.logger.error(`Dispatch for order ${order.id} failed: ${e?.message ?? e}`),
        );
      }

      return ok(order);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async previousRiders(userId: string, query: PreviousRidersQueryDto): Promise<ServiceResult> {
    try {
      const riders = await this.dispatch.previousRiders(userId, query.vehicleType as VehicleType, {
        lat: query.pickupLat,
        lng: query.pickupLng,
      });
      return ok({ riders });
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  /**
   * Gives a new order to the rider the customer chose. `assignedById` is the
   * customer, which is what tells their pick from an admin's and lets the rider
   * hand it back. Null when the rider could not take it after all.
   */
  private async assignPreferred(orderId: string, driverId: string, userId: string) {
    try {
      const outcome = await this.marketplace.claim(orderId, driverId, { assignedById: userId });
      if (outcome !== 'OK') return null;
    } catch (e: any) {
      this.logger.warn(`Could not give order ${orderId} to ${driverId}: ${e?.message ?? e}`);
      return null;
    }

    const reserved = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    const [eta, held] = await Promise.all([
      this.routes.customerEta(reserved).catch(() => null),
      this.prisma.order.count({ where: { driverId, status: { in: DRIVER_ACTIVE_STATUSES } } }),
    ]);

    this.events.emit('order.reserved', {
      order: reserved,
      driverId,
      eta,
      heldByDriver: held,
      assignedByCustomer: true,
    });
    return reserved;
  }

  async createFromRideRequest(
    requestId: string,
    driverId: string,
    fareOverride?: number,
  ): Promise<ServiceResult> {
    try {
      const request = await this.prisma.rideRequest.findUnique({ where: { id: requestId } });
      if (!request) return notFound('Ride request not found');

      const ruleResult = await this.pricing.getActiveRule(request.vehicleType);
      if (ruleResult.error) return ruleResult as ServiceResult<string>;

      const rule = ruleResult.body as PricingRule;
      const quote = this.pricing.quoteFromRule(rule, request.distanceKm);

      // A driver's bid replaces the quoted fare; the free-ride promo then
      // applies to the agreed price the same way it does to a quote.
      const agreedFare = fareOverride ?? quote.fare;
      const priced = this.pricing.applyFreeRide(
        {
          ...quote,
          fare: agreedFare,
          platformFee: Math.round((agreedFare * rule.platformFeePercent) / 100),
        },
        await this.pricing.freeRideAllowance(request.userId),
      );
      const { fare, platformFee, commissionWaived, originalFare } = priced;

      const order = await withOrderCode((code) => this.prisma.order.create({
        data: {
          code,
          userId: request.userId,
          driverId,
          vehicleType: request.vehicleType,
          pickupLocation: request.pickupLocation,
          dropoffLocation: request.dropoffLocation,
          pickupLat: request.pickupLat,
          pickupLng: request.pickupLng,
          dropoffLat: request.dropoffLat,
          dropoffLng: request.dropoffLng,
          distanceKm: request.distanceKm,
          durationMins: request.durationMins,
          fare,
          currency: quote.currency,
          pricingSnapshot: {
            ...quote.breakdown,
            fareOverridden: fareOverride != null,
          } as unknown as Prisma.InputJsonValue,
          platformFee,
          driverEarnings: fare - platformFee,
          commissionWaived,
          originalFare,
          paymentMethod: request.paymentMethod,
          status: OrderStatus.ACCEPTED,
          acceptedAt: new Date(),
        },
        include: ORDER_INCLUDE,
      }));

      await this.prisma.driver.update({
        where: { id: driverId },
        data: { acceptedTrips: { increment: 1 } },
      });

      this.events.emit('order.accepted', order);
      return ok(order);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async findAll(query: ListOrdersQueryDto, user: JwtUser): Promise<ServiceResult> {
    try {
      const where: Prisma.OrderWhereInput = {};

      if (query.status) where.status = query.status as OrderStatus;
      if (query.vehicleType) where.vehicleType = query.vehicleType as VehicleType;
      if (query.userId) where.userId = query.userId;
      if (query.driverId) where.driverId = query.driverId;

      if (!isStaffViewer(user)) {
        const driver = await this.prisma.driver.findUnique({ where: { userId: user.sub } });
        where.OR = driver ? [{ userId: user.sub }, { driverId: driver.id }] : [{ userId: user.sub }];
      }

      const limit = query.limit ?? 20;
      const offset = query.offset ?? 0;

      const [totalItems, result] = await this.prisma.$transaction([
        this.prisma.order.count({ where }),
        this.prisma.order.findMany({
          where,
          include: ORDER_INCLUDE,
          orderBy: { createdAt: 'desc' },
          take: limit,
          skip: offset,
        }),
      ]);

      return ok(
        this.response.pagingData({ totalItems, result }, Math.floor(offset / limit) + 1, limit),
      );
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async findOne(id: string, user?: JwtUser): Promise<ServiceResult> {
    try {
      const order = await this.prisma.order.findUnique({ where: { id }, include: ORDER_INCLUDE });
      if (!order) return notFound('Order not found');

      if (user) {
        const allowed = await this.assertParticipant(order, user);
        if (allowed.error) return allowed;
      }

      return ok(order);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async acceptOrder(orderId: string, userId: string): Promise<ServiceResult> {
    try {
      const found = await this.drivers.requireDriverForUser(userId);
      if (found.error) return found;

      const driver = found.body as Driver;

      if (driver.kycStatus !== KycStatus.APPROVED) return badRequest('Driver KYC not approved');
      if (driver.isBlocked) return badRequest('Driver is blocked due to debt');
      if (!driver.isAvailable) return badRequest('Driver is not available');

      const order = await this.prisma.order.findUnique({ where: { id: orderId } });
      if (!order) return notFound('Order not found');
      if (order.status !== OrderStatus.PENDING) return badRequest('Order is not available');

      if (order.vehicleType !== driver.vehicleType) {
        return badRequest(
          `This order requires a ${order.vehicleType}, your vehicle is a ${driver.vehicleType}`,
        );
      }

      const claim = await this.prisma.order.updateMany({
        where: { id: orderId, status: OrderStatus.PENDING, driverId: null },
        data: { driverId: driver.id, status: OrderStatus.ACCEPTED, acceptedAt: new Date() },
      });

      if (claim.count === 0) return conflict('Order was already accepted by another driver');

      await this.prisma.driver.update({
        where: { id: driver.id },
        data: { acceptedTrips: { increment: 1 } },
      });

      const accepted = await this.findOne(orderId);
      if (accepted.error) return accepted;

      this.events.emit('order.accepted', accepted.body);
      return accepted;
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async updateStatus(
    orderId: string,
    status: OrderStatus,
    user: JwtUser,
    reason?: string,
  ): Promise<ServiceResult> {
    try {
      const order = await this.prisma.order.findUnique({ where: { id: orderId } });
      if (!order) return notFound('Order not found');

      const allowed = await this.assertParticipant(order, user);
      if (allowed.error) return allowed;

      if (!TRANSITIONS[order.status].includes(status)) {
        return badRequest(`Cannot move an order from ${order.status} to ${status}`);
      }

      if (DRIVER_ONLY_TRANSITIONS.includes(status)) {
        const isDriver = await this.isAssignedDriver(order, user);
        if (!isDriver && !user.roles?.includes('ADMIN')) {
          return forbidden('Only the assigned driver can move the order to this stage');
        }
      }

      if (SETTLING_STATUSES.includes(status)) return this.complete(order, status);
      if (status === OrderStatus.CANCELLED) return this.cancel(order, user, reason);

      const now = new Date();

      const updated = await this.prisma.order.update({
        where: { id: orderId },
        data: {
          status,
          ...(status === OrderStatus.ARRIVED ? { arrivedAt: now } : {}),
          ...(status === OrderStatus.IN_PROGRESS ? { startedAt: now } : {}),
          ...(status === OrderStatus.PICKED_UP ? { pickedUpAt: now, startedAt: now } : {}),
        },
        include: ORDER_INCLUDE,
      });

      this.events.emit('order.status-changed', updated);
      if (status === OrderStatus.PICKED_UP) this.events.emit('order.picked-up', updated);

      return ok(updated);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async driverLocation(orderId: string, user: JwtUser): Promise<ServiceResult> {
    try {
      const order = await this.prisma.order.findUnique({ where: { id: orderId } });
      if (!order) return notFound('Order not found');

      const allowed = await this.assertParticipant(order, user);
      if (allowed.error) return allowed;

      const active = [...DRIVER_ACTIVE_STATUSES, ...LEGACY_ACTIVE_STATUSES].includes(order.status);
      if (!order.driverId || !active) return ok(null);

      const driver = await this.prisma.driver.findUnique({
        where: { id: order.driverId },
        include: { location: true },
      });
      if (!driver) return ok(null);

      return ok(await this.positionOf(driver));
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async tracking(userId: string): Promise<ServiceResult> {
    try {
      const orders = await this.prisma.order.findMany({
        where: { userId, status: { in: TRACKABLE_STATUSES } },
        include: {
          dropoffs: DROPOFFS_INCLUDE,
          driver: {
            include: {
              location: true,
              user: { select: { name: true, phone: true, profilePhotoUrl: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      const result = await Promise.all(
        orders.map(async (order) => {
          const driver = order.driver;
          return {
            orderId: order.id,
            // The customer's own orders only, so the pickup code is safe to include.
            code: order.code,
            status: order.status,
            description: order.description,
            vehicleType: order.vehicleType,
            fare: order.fare,
            currency: order.currency,
            pickup: { name: order.pickupLocation, lat: order.pickupLat, lng: order.pickupLng },
            dropoff: { name: order.dropoffLocation, lat: order.dropoffLat, lng: order.dropoffLng },
            // Multi-drop orders only; empty for a single drop-off.
            dropoffs:
              order.dropoffs.length > 1
                ? order.dropoffs.map((d) => ({
                    id: d.id,
                    sequence: d.sequence,
                    name: d.location,
                    lat: d.lat,
                    lng: d.lng,
                    status: d.status,
                    deliveredAt: d.deliveredAt?.toISOString() ?? null,
                  }))
                : [],
            createdAt: order.createdAt.toISOString(),
            driver: driver
              ? {
                  driverId: driver.id,
                  name: driver.user?.name ?? null,
                  phone: driver.user?.phone ?? null,
                  photoUrl: driver.user?.profilePhotoUrl ?? null,
                  vehicleType: driver.vehicleType,
                  vehiclePlate: driver.vehiclePlate,
                  vehicleBrand: driver.vehicleBrand,
                  vehicleModel: driver.vehicleModel,
                  rating: driver.rating,
                  position: await this.positionOf(driver),
                }
              : null,
          };
        }),
      );

      return ok(result);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  private async positionOf(driver: {
    id: string;
    vehicleType: VehicleType;
    location: { latitude: number; longitude: number; heading: number | null; recordedAt: Date } | null;
  }) {
    const live = await this.redis.getDriverLocation(driver.id, driver.vehicleType).catch(() => null);
    if (live?.lat != null && live.lng != null) {
      return {
        driverId: driver.id,
        lat: live.lat,
        lng: live.lng,
        heading: live.heading ?? null,
        recordedAt: live.recordedAt ?? null,
        source: 'live' as const,
      };
    }
    if (driver.location) {
      return {
        driverId: driver.id,
        lat: driver.location.latitude,
        lng: driver.location.longitude,
        heading: driver.location.heading,
        recordedAt: driver.location.recordedAt.toISOString(),
        source: 'last-known' as const,
      };
    }
    return null;
  }

  async customerEta(orderId: string, user: JwtUser): Promise<ServiceResult> {
    try {
      const order = await this.prisma.order.findUnique({ where: { id: orderId } });
      if (!order) return notFound('Order not found');

      const allowed = await this.assertParticipant(order, user);
      if (allowed.error) return allowed;

      const eta = await this.routes.customerEta(order);

      const otherOrders = order.driverId
        ? await this.prisma.order.count({
            where: {
              driverId: order.driverId,
              id: { not: order.id },
              status: { in: DRIVER_ACTIVE_STATUSES },
            },
          })
        : 0;

      return ok({ ...eta, driverHandlingOtherOrders: otherOrders > 0 });
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  private async complete(order: Order, status: OrderStatus): Promise<ServiceResult> {
    if (!order.driverId) return badRequest('Order has no assigned driver');

    const isCash = order.paymentMethod === PaymentMethod.CASH;

    let updated;
    try {
      updated = await this.settle(order, status, isCash);
    } catch (e) {
      if (e instanceof AlreadySettledError) return conflict('This order is already finished');
      throw e;
    }

    if (updated.driver && this.drivers.workBlockReason(updated.driver)) {
      await this.redis.setUnavailable(updated.driver.id, updated.driver.vehicleType);
    }

    this.events.emit('order.status-changed', updated);
    if (status === OrderStatus.DELIVERED) this.events.emit('order.delivered', updated);

    await this.announceCapacityFreed(updated.driverId);

    return ok(updated);
  }

  /** Pays out and closes the order, exactly once even if two requests race. */
  private settle(order: Order, status: OrderStatus, isCash: boolean) {
    return this.prisma.$transaction(async (tx) => {
      // Claim the order first: a second, concurrent "delivered" finds nothing to
      // claim and stops before the wallet is touched.
      const claimed = await tx.order.updateMany({
        where: { id: order.id, status: { notIn: [...SETTLING_STATUSES, ...CLOSED_STATUSES] } },
        data: { status },
      });
      if (claimed.count === 0) throw new AlreadySettledError();

      const wallet = await tx.driverWallet.upsert({
        where: { driverId: order.driverId! },
        create: { driverId: order.driverId! },
        update: {},
      });

      const balanceAfter = isCash
        ? wallet.availableBalance
        : wallet.availableBalance + order.driverEarnings;

      await tx.driverWallet.update({
        where: { driverId: order.driverId! },
        data: isCash
          ? { totalDebt: { increment: order.platformFee } }
          : {
              totalEarnings: { increment: order.driverEarnings },
              availableBalance: { increment: order.driverEarnings },
            },
      });

      await tx.driver.update({
        where: { id: order.driverId! },
        data: {
          totalTrips: { increment: 1 },
          ...(isCash ? { currentDebt: { increment: order.platformFee } } : {}),
        },
      });

      await tx.ledgerTransaction.create({
        data: {
          driverId: order.driverId!,
          type: isCash ? 'PLATFORM_FEE' : 'RIDE_EARNINGS',
          amount: isCash ? -order.platformFee : order.driverEarnings,
          balanceAfter,
          reference: `ORDER-${order.id}`,
          description: isCash
            ? order.commissionWaived
              ? `No platform fee on cash trip ${order.id} (customer's free ride)`
              : `Platform fee owed on cash trip ${order.id}`
            : `Ride earnings for trip ${order.id}`,
        },
      });

      const now = new Date();

      // Multi-drop: finishing the order covers any stop not yet ticked off
      // (an admin closing it, or an older rider app that only knows "delivered").
      await tx.orderDropoff.updateMany({
        where: { orderId: order.id, status: DropoffStatus.PENDING },
        data: { status: DropoffStatus.DELIVERED, deliveredAt: now },
      });

      return tx.order.update({
        where: { id: order.id },
        data: {
          status,
          completedAt: now,
          ...(status === OrderStatus.DELIVERED ? { deliveredAt: now } : {}),
          paymentStatus: PaymentStatus.PAID,
        },
        include: ORDER_INCLUDE,
      });
    });
  }

  /**
   * Multi-drop: the rider handed over the package at one drop-off. The last one
   * finishes the order (same as "delivered" on a single-drop order).
   */
  async deliverDropoff(orderId: string, dropoffId: string, user: JwtUser): Promise<ServiceResult> {
    try {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: { dropoffs: DROPOFFS_INCLUDE },
      });
      if (!order) return notFound('Order not found');

      const isDriver = await this.isAssignedDriver(order, user);
      if (!isDriver && !user.roles?.includes('ADMIN')) {
        return forbidden('Only the assigned rider can mark a drop-off delivered');
      }

      const stop = order.dropoffs.find((d) => d.id === dropoffId);
      if (!stop) return notFound('That drop-off is not on this order');
      if (stop.status === DropoffStatus.DELIVERED) return conflict('This drop-off is already marked delivered');

      if (!IN_HAND_STATUSES.includes(order.status)) {
        return badRequest(
          CLOSED_STATUSES.includes(order.status)
            ? 'This order is already finished'
            : 'Confirm the pickup first, then the drop-offs',
        );
      }

      const marked = await this.prisma.orderDropoff.updateMany({
        where: { id: dropoffId, status: DropoffStatus.PENDING },
        data: { status: DropoffStatus.DELIVERED, deliveredAt: new Date() },
      });
      if (marked.count === 0) return conflict('This drop-off is already marked delivered');

      // Count from the database, not the list read above: two stops ticked at
      // the same moment must still finish the order.
      const remaining = await this.prisma.orderDropoff.count({
        where: { orderId, status: DropoffStatus.PENDING },
      });

      if (remaining === 0) {
        const done = await this.complete(order, OrderStatus.DELIVERED);
        // Lost a race with another "last stop": the order is finished either way.
        if (done.error === ERR.CONFLICT) return this.findOne(orderId);
        return done;
      }

      const updated = await this.prisma.order.update({
        where: { id: orderId },
        data: order.status === OrderStatus.PICKED_UP ? { status: OrderStatus.IN_TRANSIT } : {},
        include: ORDER_INCLUDE,
      });

      this.events.emit('order.status-changed', updated);
      this.events.emit('order.dropoff-delivered', {
        order: updated,
        dropoff: { ...stop, status: DropoffStatus.DELIVERED },
        delivered: updated.dropoffs.length - remaining,
        total: updated.dropoffs.length,
      });

      return ok(updated);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  private async announceCapacityFreed(driverId: string | null): Promise<void> {
    if (!driverId) return;

    const driver = await this.prisma.driver.findUnique({ where: { id: driverId } });
    if (!driver?.isAvailable || driver.isBlocked) return;

    const held = await this.prisma.order.count({
      where: { driverId, status: { in: DRIVER_ACTIVE_STATUSES } },
    });
    if (held >= this.settings.maxOrdersPerRider()) return;

    const position = await this.redis.getDriverLocation(driverId, driver.vehicleType);
    if (!position) return;

    this.events.emit('driver.available', {
      driverId,
      userId: driver.userId,
      vehicleType: driver.vehicleType,
      lat: position.lat,
      lng: position.lng,
    });
  }

  private async cancel(order: Order, user: JwtUser, reason?: string): Promise<ServiceResult> {
    const assignedDriver = order.driverId
      ? await this.prisma.driver.findUnique({ where: { id: order.driverId } })
      : null;
    const cancelledByDriver = assignedDriver?.userId === user.sub;
    const isAdmin = Boolean(user.roles?.includes('ADMIN'));
    const cancelledByCustomer = order.userId === user.sub && !cancelledByDriver;

    if (cancelledByCustomer && !isAdmin && !CUSTOMER_CANCELLABLE.includes(order.status)) {
      return badRequest(
        'Your order has already been collected — contact support to sort it out',
      );
    }

    const uncommitted =
      order.status === OrderStatus.PENDING || order.status === OrderStatus.SEARCHING_FOR_DRIVER;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (order.driverId && cancelledByDriver && !uncommitted) {
        await tx.driver.update({
          where: { id: order.driverId },
          data: { cancelledTrips: { increment: 1 } },
        });
      }

      return tx.order.update({
        where: { id: order.id },
        data: {
          status: OrderStatus.CANCELLED,
          cancelledAt: new Date(),
          cancellationReason: reason,
        },
        include: ORDER_INCLUDE,
      });
    });

    this.events.emit('order.cancelled', updated);

    if (order.driverId) await this.announceCapacityFreed(order.driverId);

    return ok(updated);
  }

  async sendMessage(orderId: string, user: JwtUser, dto: SendMessageDto): Promise<ServiceResult> {
    try {
      const order = await this.prisma.order.findUnique({ where: { id: orderId } });
      if (!order) return notFound('Order not found');

      const allowed = await this.assertParticipant(order, user);
      if (allowed.error) return allowed;

      if (CLOSED_STATUSES.includes(order.status)) return badRequest('This order is closed');
      if (!order.driverId) return badRequest('Chat opens once a driver takes your order');

      const message = await this.prisma.rideMessage.create({
        data: { orderId, senderId: user.sub, content: dto.content },
        include: { sender: { select: CONTACT_USER_SELECT } },
      });

      this.events.emit('order.message', message);
      return ok(message);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async getMessages(orderId: string, user: JwtUser): Promise<ServiceResult> {
    try {
      const order = await this.prisma.order.findUnique({ where: { id: orderId } });
      if (!order) return notFound('Order not found');

      const allowed = await this.assertParticipant(order, user);
      if (allowed.error) return allowed;

      const messages = await this.prisma.rideMessage.findMany({
        where: { orderId },
        include: { sender: { select: CONTACT_USER_SELECT } },
        orderBy: { createdAt: 'asc' },
      });

      return ok(messages);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async markMessagesRead(orderId: string, user: JwtUser): Promise<ServiceResult> {
    try {
      const order = await this.prisma.order.findUnique({ where: { id: orderId } });
      if (!order) return notFound('Order not found');

      const allowed = await this.assertParticipant(order, user);
      if (allowed.error) return allowed;

      const readAt = new Date();
      const { count } = await this.prisma.rideMessage.updateMany({
        where: { orderId, senderId: { not: user.sub }, readAt: null },
        data: { readAt },
      });

      if (count > 0) {
        this.events.emit('order.messages-read', {
          orderId,
          readerId: user.sub,
          readAt,
          count,
        });
      }

      return ok({ orderId, read: count, readAt });
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async unreadCounts(user: JwtUser): Promise<ServiceResult> {
    try {
      const driver = await this.prisma.driver.findUnique({
        where: { userId: user.sub },
        select: { id: true },
      });

      const rows = await this.prisma.rideMessage.groupBy({
        by: ['orderId'],
        where: {
          readAt: null,
          senderId: { not: user.sub },
          order: {
            status: { notIn: CLOSED_STATUSES },
            OR: [
              { userId: user.sub },
              ...(driver ? [{ driverId: driver.id }] : []),
            ],
          },
        },
        _count: { _all: true },
      });

      const counts = Object.fromEntries(rows.map((row) => [row.orderId, row._count._all]));

      return ok({
        counts,
        total: rows.reduce((sum, row) => sum + row._count._all, 0),
      });
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async rate(orderId: string, user: JwtUser, dto: RateOrderDto): Promise<ServiceResult> {
    try {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: { driver: true },
      });
      if (!order) return notFound('Order not found');

      const allowed = await this.assertParticipant(order, user);
      if (allowed.error) return allowed;

      if (!SETTLING_STATUSES.includes(order.status)) {
        return badRequest('You can only rate a completed order');
      }

      const isPassenger = order.userId === user.sub;
      const rateeId = isPassenger ? order.driver?.userId : order.userId;
      if (!rateeId) return badRequest('Nobody to rate on this trip');

      const existing = await this.prisma.rideRating.findUnique({
        where: { orderId_raterId: { orderId, raterId: user.sub } },
      });
      if (existing) return conflict('You already rated this trip');

      const rating = await this.prisma.$transaction(async (tx) => {
        const created = await tx.rideRating.create({
          data: { orderId, raterId: user.sub, rateeId, score: dto.score, comment: dto.comment },
        });

        if (isPassenger && order.driver) {
          const { rating: current, ratingCount } = order.driver;
          const nextCount = ratingCount + 1;
          const nextRating = (current * ratingCount + dto.score) / nextCount;

          await tx.driver.update({
            where: { id: order.driver.id },
            data: { rating: Math.round(nextRating * 100) / 100, ratingCount: nextCount },
          });
        }

        return created;
      });

      this.events.emit('order.rated', rating);
      return ok(rating);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  private async assertParticipant(order: Order, user: JwtUser): Promise<ServiceResult> {
    if (isStaffViewer(user)) return ok(true);
    if (order.userId === user.sub) return ok(true);

    if (order.driverId) {
      const driver = await this.prisma.driver.findUnique({ where: { id: order.driverId } });
      if (driver?.userId === user.sub) return ok(true);
    }

    return forbidden('You are not a participant in this trip');
  }

  private async isAssignedDriver(order: Order, user: JwtUser): Promise<boolean> {
    if (!order.driverId) return false;
    const driver = await this.prisma.driver.findUnique({ where: { id: order.driverId } });
    return driver?.userId === user.sub;
  }
}

function isStaffViewer(user: JwtUser): boolean {
  return Boolean(user.roles?.includes('ADMIN') || user.roles?.includes('SUPPORT'));
}
