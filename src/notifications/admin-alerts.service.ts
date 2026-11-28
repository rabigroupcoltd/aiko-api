import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import { RideEventName, RideEventsService } from '../events/ride-events.service';
import { PushService } from './push.service';

export type AdminAlertKind = 'USER_REGISTERED' | 'KYC_SUBMITTED' | 'ORDER_CREATED' | 'ORDER_STATUS';

/** One line in the admin dashboard's notification list, and the body of its web push. */
export interface AdminAlert {
  id: string;
  kind: AdminAlertKind;
  title: string;
  body: string;
  /** Dashboard route to open on click. */
  link: string;
  /** Important alerts pop a desktop notification; the rest only land in the list. */
  important: boolean;
  /** Same tag = the newer notification replaces the older one on the desktop. */
  tag: string;
  at: string;
}

const STATUS_LABELS: Partial<Record<OrderStatus, string>> = {
  PENDING: 'is pending',
  ACCEPTED: 'was accepted',
  ARRIVED: 'rider arrived',
  IN_PROGRESS: 'is in progress',
  COMPLETED: 'was completed',
  SEARCHING_FOR_DRIVER: 'is searching for a rider',
  RESERVED: 'has a rider',
  DRIVER_ARRIVING_PICKUP: 'rider heading to pickup',
  PICKED_UP: 'was picked up',
  IN_TRANSIT: 'is in transit',
  DELIVERED: 'was delivered',
};

/** Statuses worth a desktop pop-up when reached through an ordinary status change. */
const IMPORTANT_STATUSES = new Set<string>([OrderStatus.DELIVERED, OrderStatus.COMPLETED]);

/** Statuses with their own event; skipping them in status-changed avoids a double alert. */
const OWN_EVENT_STATUSES = new Set<string>([OrderStatus.CANCELLED, OrderStatus.NO_DRIVER_FOUND]);

const DEDUPE_MS = 15_000;

/**
 * Turns platform events into admin alerts. Every alert goes to the `admin`
 * socket room (via `admin.alert`, picked up by the gateway); important ones
 * also go out as web push to every browser an admin enabled alerts in.
 */
@Injectable()
export class AdminAlertsService implements OnModuleInit {
  private readonly logger = new Logger(AdminAlertsService.name);
  private readonly recent = new Map<string, number>();

  constructor(
    private events: RideEventsService,
    private push: PushService,
  ) {}

  onModuleInit() {
    this.on('user.registered', (user) => ({
      kind: 'USER_REGISTERED',
      title: 'New user signed up',
      body: user.name || user.phone || user.email || 'A new account was created',
      link: `/users/${user.id}`,
      important: true,
      tag: `user:${user.id}`,
    }));

    this.on('driver.kyc-submitted', (d) => ({
      kind: 'KYC_SUBMITTED',
      title: d.resubmission ? 'Rider resubmitted documents' : 'New rider awaiting approval',
      body: [d.name || 'A rider', [d.vehicleType, d.vehiclePlate].filter(Boolean).join(' ')]
        .filter(Boolean)
        .join(' · '),
      link: '/kyc',
      important: true,
      tag: `kyc:${d.driverId}`,
    }));

    this.on('order.created', (order) => ({
      kind: 'ORDER_CREATED',
      title: `New order ${ref(order)}`,
      body: [route(order), money(order.fare, order.currency)].filter(Boolean).join(' · '),
      link: `/orders/${order.id}`,
      important: true,
      tag: `order:${order.id}`,
    }));

    const statusChange = (order: any) => {
      if (!order?.id || !order.status || OWN_EVENT_STATUSES.has(order.status)) return null;
      if (!this.firstTime(`${order.id}:${order.status}`)) return null;
      return orderAlert(
        order,
        `Order ${ref(order)} ${STATUS_LABELS[order.status as OrderStatus] ?? order.status.toLowerCase()}`,
        IMPORTANT_STATUSES.has(order.status),
      );
    };
    this.on('order.status-changed', statusChange);
    this.on('order.accepted', statusChange);
    this.on('order.reserved', (p) => statusChange(p?.order));

    this.on('order.cancelled', (order) =>
      orderAlert(order, `Order ${ref(order)} was cancelled`, true, order.cancellationReason),
    );
    this.on('order.no-driver-found', (order) =>
      orderAlert(order, `No rider found for order ${ref(order)}`, true, 'It needs to be assigned by hand'),
    );
    this.on('order.assignment-declined', (p) =>
      p?.order ? orderAlert(p.order, `Rider declined order ${ref(p.order)}`, true, 'It needs a new rider') : null,
    );

    this.logger.log('Admin alerts wired');
  }

  private on(name: RideEventName, build: (payload: any) => Omit<AdminAlert, 'id' | 'at'> | null) {
    this.events.on<any>(name).subscribe(({ payload }) => {
      try {
        if (!payload) return;
        const partial = build(payload);
        if (!partial) return;
        void this.publish({ ...partial, id: randomUUID(), at: new Date().toISOString() });
      } catch (e: any) {
        this.logger.error(`Could not build admin alert for ${name}: ${e?.message}`);
      }
    });
  }

  private async publish(alert: AdminAlert) {
    this.events.emit('admin.alert', alert);
    if (!alert.important) return;

    try {
      await this.push.sendToAdminBrowsers({ ...alert, important: true });
    } catch (e: any) {
      this.logger.warn(`Admin web push failed: ${e?.message}`);
    }
  }

  /** Several events can report the same transition; alert once. */
  private firstTime(key: string): boolean {
    const now = Date.now();
    const last = this.recent.get(key);
    if (last && now - last < DEDUPE_MS) return false;
    this.recent.set(key, now);
    if (this.recent.size > 2000) {
      for (const [k, at] of this.recent) if (now - at > DEDUPE_MS) this.recent.delete(k);
    }
    return true;
  }
}

function orderAlert(order: any, title: string, important: boolean, detail?: string | null) {
  if (!order?.id) return null;
  return {
    kind: 'ORDER_STATUS' as const,
    title,
    body: [detail, route(order)].filter(Boolean).join(' · ') || 'Open the order for details',
    link: `/orders/${order.id}`,
    important,
    tag: `order:${order.id}`,
  };
}

function ref(order: { id: string; code?: string | null }): string {
  return `#${order.code || order.id.slice(0, 8)}`;
}

function route(order: { pickupLocation?: string | null; dropoffLocation?: string | null }): string {
  if (!order.pickupLocation || !order.dropoffLocation) return '';
  return `${short(order.pickupLocation)} → ${short(order.dropoffLocation)}`;
}

function short(place: string): string {
  return place.split(',')[0].trim();
}

function money(amount: unknown, currency?: string | null): string {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) return '';
  const formatted = value.toLocaleString('en-NG', { maximumFractionDigits: 0 });
  return !currency || currency === 'NGN' ? `₦${formatted}` : `${currency} ${formatted}`;
}
