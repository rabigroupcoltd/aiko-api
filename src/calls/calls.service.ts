import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { JwtUser } from '../common/current-user.decorator';
import {
  ERR,
  ServiceResult,
  badRequest,
  conflict,
  forbidden,
  notFound,
  ok,
} from '../common/responses/response.types';
import { ResponsesService } from '../common/responses/responses.service';
import { RideEventsService } from '../events/ride-events.service';
import { PUSH_TYPES } from '../notifications/notifications.constants';
import { PushService } from '../notifications/push.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import type {
  CallConnection,
  CallEndReason,
  CallParty,
  CallPartyRole,
  CallRecord,
} from './calls.types';

/** How long the callee's phone rings before the call counts as missed. */
export const RING_TIMEOUT_SECONDS = Number(process.env.CALL_RING_TIMEOUT || 35);

/** Upper bound on a call; the record and the LiveKit token both expire after it. */
const CALL_MAX_SECONDS = Number(process.env.CALL_MAX_SECONDS || 2 * 60 * 60);

/** Ended calls are kept briefly so a late accept/decline gets a clear answer. */
const ENDED_KEEP_SECONDS = 10 * 60;

/** Orders whose people may still need to reach each other. */
const CLOSED_STATUSES: OrderStatus[] = [
  OrderStatus.COMPLETED,
  OrderStatus.DELIVERED,
  OrderStatus.CANCELLED,
  OrderStatus.NO_DRIVER_FOUND,
];

const callKey = (callId: string) => `call:${callId}`;
const orderCallKey = (orderId: string) => `call:order:${orderId}`;
const lockKey = (callId: string) => `call:${callId}:lock`;

@Injectable()
export class CallsService implements OnModuleDestroy {
  private readonly logger = new Logger(CallsService.name);

  /** Ring timers for calls this instance started. A lost timer is backstopped in getCall. */
  private readonly ringTimers = new Map<string, NodeJS.Timeout>();

  private readonly url = process.env.LIVEKIT_URL || '';
  private readonly apiKey = process.env.LIVEKIT_API_KEY || '';
  private readonly apiSecret = process.env.LIVEKIT_API_SECRET || '';

  private readonly rooms = this.configured
    ? new RoomServiceClient(this.url.replace(/^ws/, 'http'), this.apiKey, this.apiSecret)
    : null;

  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private events: RideEventsService,
    private push: PushService,
    private response: ResponsesService,
  ) {
    if (!this.configured) {
      this.logger.warn('LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET not set — in-app calls are off');
    }
  }

  onModuleDestroy() {
    this.ringTimers.forEach((timer) => clearTimeout(timer));
    this.ringTimers.clear();
  }

  private get configured(): boolean {
    return Boolean(this.url && this.apiKey && this.apiSecret);
  }

  // ─── Public API ────────────────────────────────────────────────────────────

  /** The caller rings the other person on an order. */
  async startCall(orderId: string, user: JwtUser): Promise<ServiceResult> {
    try {
      if (!this.configured) {
        return { error: ERR.UNAVAILABLE, body: 'In-app calls are not available right now' };
      }

      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          code: true,
          status: true,
          userId: true,
          user: { select: { id: true, name: true, profilePhotoUrl: true } },
          driver: {
            select: {
              userId: true,
              user: { select: { id: true, name: true, profilePhotoUrl: true } },
            },
          },
        },
      });
      if (!order) return notFound('Order not found');

      const customer = order.user;
      const rider = order.driver?.user;

      const isCustomer = order.userId === user.sub;
      const isRider = order.driver?.userId === user.sub;
      if (!isCustomer && !isRider) return forbidden('You are not a participant in this trip');

      if (!rider) return badRequest('You can call once a rider takes the order');
      if (CLOSED_STATUSES.includes(order.status)) return badRequest('This order is closed');

      const party = (u: { id: string; name: string | null; profilePhotoUrl: string | null }, role: CallPartyRole): CallParty => ({
        id: u.id,
        name: u.name,
        photoUrl: u.profilePhotoUrl,
        role,
      });

      const caller = isCustomer ? party(customer, 'CUSTOMER') : party(rider, 'RIDER');
      const callee = isCustomer ? party(rider, 'RIDER') : party(customer, 'CUSTOMER');

      // One call per order. A call still ringing from the other person is not
      // overwritten — the client is told so it can answer that one instead.
      const existing = await this.currentCallForOrder(orderId);
      if (existing) {
        if (existing.status === 'RINGING' && existing.caller.id === callee.id) {
          return conflict(`${callee.name ?? 'They'} is calling you right now`);
        }
        await this.finish(existing, 'REPLACED', user.sub);
      }

      const id = randomUUID();
      const call: CallRecord = {
        id,
        orderId,
        orderCode: order.code,
        roomName: `aiko-call-${id}`,
        status: 'RINGING',
        caller,
        callee,
        createdAt: new Date().toISOString(),
        answeredAt: null,
        endedAt: null,
        endReason: null,
        endedBy: null,
      };

      await this.save(call, CALL_MAX_SECONDS);
      await this.redis.client.set(orderCallKey(orderId), id, 'EX', CALL_MAX_SECONDS);

      this.armRingTimer(call);
      this.events.emit('call.ringing', { call });
      void this.ringCallee(call);

      return ok({ call, connection: await this.connectionFor(call, caller) });
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async getCall(callId: string, user: JwtUser): Promise<ServiceResult> {
    try {
      const call = await this.load(callId);
      if (!call) return notFound('This call has ended');
      if (!this.isParty(call, user.sub)) return forbidden('This is not your call');

      // Backstop for a ring timer lost to a restart.
      if (call.status === 'RINGING' && this.ringExpired(call)) {
        return ok(await this.finish(call, 'MISSED', null));
      }

      return ok(call);
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  /** The callee picks up. Returns the token for joining the room. */
  async acceptCall(callId: string, user: JwtUser): Promise<ServiceResult> {
    try {
      return await this.transition(callId, async (call) => {
        if (call.callee.id !== user.sub) return forbidden('Only the person being called can answer');
        if (call.status === 'ENDED') return badRequest(endedMessage(call));
        if (call.status === 'ACTIVE') {
          // Answered already — e.g. from the notification and then the app. Rejoin.
          return ok({ call, connection: await this.connectionFor(call, call.callee) });
        }
        if (this.ringExpired(call)) {
          const missed = await this.finish(call, 'MISSED', null);
          return badRequest(endedMessage(missed));
        }

        const answered: CallRecord = {
          ...call,
          status: 'ACTIVE',
          answeredAt: new Date().toISOString(),
        };

        this.clearRingTimer(call.id);
        await this.save(answered, CALL_MAX_SECONDS);
        this.events.emit('call.accepted', { call: answered });
        // Stop the ringing on the callee's other devices.
        void this.clearRinging(answered);

        return ok({ call: answered, connection: await this.connectionFor(answered, answered.callee) });
      });
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  async declineCall(callId: string, user: JwtUser): Promise<ServiceResult> {
    try {
      return await this.transition(callId, async (call) => {
        if (call.callee.id !== user.sub) return forbidden('Only the person being called can decline');
        if (call.status === 'ENDED') return ok(call);
        if (call.status === 'ACTIVE') return ok(await this.finish(call, 'COMPLETED', user.sub));
        return ok(await this.finish(call, 'DECLINED', user.sub));
      });
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  /** Either side hangs up. Before an answer, this is the caller cancelling. */
  async endCall(callId: string, user: JwtUser): Promise<ServiceResult> {
    try {
      return await this.transition(callId, async (call) => {
        if (!this.isParty(call, user.sub)) return forbidden('This is not your call');
        if (call.status === 'ENDED') return ok(call);

        const reason: CallEndReason =
          call.status === 'ACTIVE'
            ? 'COMPLETED'
            : call.callee.id === user.sub
              ? 'DECLINED'
              : 'CANCELLED';

        return ok(await this.finish(call, reason, user.sub));
      });
    } catch (e) {
      return this.response.errorHandler(e);
    }
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  private isParty(call: CallRecord, userId: string): boolean {
    return call.caller.id === userId || call.callee.id === userId;
  }

  private ringExpired(call: CallRecord): boolean {
    return Date.now() - Date.parse(call.createdAt) > RING_TIMEOUT_SECONDS * 1000;
  }

  private async connectionFor(call: CallRecord, party: CallParty): Promise<CallConnection> {
    const token = new AccessToken(this.apiKey, this.apiSecret, {
      identity: party.id,
      name: party.name ?? undefined,
      ttl: CALL_MAX_SECONDS,
      metadata: JSON.stringify({ role: party.role, callId: call.id }),
    });

    token.addGrant({
      room: call.roomName,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
    });

    return { url: this.url, token: await token.toJwt() };
  }

  private async currentCallForOrder(orderId: string): Promise<CallRecord | null> {
    const id = await this.redis.client.get(orderCallKey(orderId));
    if (!id) return null;

    const call = await this.load(id);
    if (!call || call.status === 'ENDED') return null;
    return call;
  }

  private async load(callId: string): Promise<CallRecord | null> {
    const raw = await this.redis.client.get(callKey(callId));
    if (!raw) return null;

    try {
      return JSON.parse(raw) as CallRecord;
    } catch {
      return null;
    }
  }

  private async save(call: CallRecord, ttlSeconds: number): Promise<void> {
    await this.redis.client.set(callKey(call.id), JSON.stringify(call), 'EX', ttlSeconds);
  }

  /**
   * Runs one state change on a call at a time, so an accept racing a decline,
   * a hang-up or the ring timeout cannot both win.
   */
  private async transition(
    callId: string,
    change: (call: CallRecord) => Promise<ServiceResult>,
  ): Promise<ServiceResult> {
    const token = randomUUID();

    for (let attempt = 0; attempt < 20; attempt++) {
      const locked = await this.redis.client.set(lockKey(callId), token, 'EX', 5, 'NX');
      if (locked) {
        try {
          const call = await this.load(callId);
          if (!call) return notFound('This call has ended');
          return await change(call);
        } finally {
          if ((await this.redis.client.get(lockKey(callId))) === token) {
            await this.redis.client.del(lockKey(callId));
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    return conflict('The call is busy, please try again');
  }

  private async finish(
    call: CallRecord,
    reason: CallEndReason,
    endedBy: string | null,
  ): Promise<CallRecord> {
    const ended: CallRecord = {
      ...call,
      status: 'ENDED',
      endReason: reason,
      endedBy,
      endedAt: new Date().toISOString(),
    };

    this.clearRingTimer(call.id);
    await this.save(ended, ENDED_KEEP_SECONDS);

    if ((await this.redis.client.get(orderCallKey(call.orderId))) === call.id) {
      await this.redis.client.del(orderCallKey(call.orderId));
    }

    this.events.emit('call.ended', { call: ended });
    void this.notifyEnded(ended);
    void this.closeRoom(ended);

    this.logger.debug(`Call ${call.id} on order ${call.orderId} ended: ${reason}`);
    return ended;
  }

  private armRingTimer(call: CallRecord) {
    const timer = setTimeout(() => {
      this.ringTimers.delete(call.id);
      void this.transition(call.id, async (current) => {
        if (current.status !== 'RINGING') return ok(current);
        return ok(await this.finish(current, 'MISSED', null));
      }).catch((error) => this.logger.warn(`Ring timeout for ${call.id} failed: ${error?.message}`));
    }, RING_TIMEOUT_SECONDS * 1000);

    timer.unref?.();
    this.ringTimers.set(call.id, timer);
  }

  private clearRingTimer(callId: string) {
    const timer = this.ringTimers.get(callId);
    if (timer) clearTimeout(timer);
    this.ringTimers.delete(callId);
  }

  /** Wakes the callee's phone with a full-screen incoming-call notification. */
  private async ringCallee(call: CallRecord) {
    try {
      await this.push.sendToUsers([call.callee.id], {
        type: PUSH_TYPES.CALL_INCOMING,
        silent: true,
        priority: 'high',
        collapseKey: `call:${call.id}`,
        ttlSeconds: RING_TIMEOUT_SECONDS,
        data: {
          callId: call.id,
          orderId: call.orderId,
          orderCode: call.orderCode,
          callerId: call.caller.id,
          callerName: call.caller.name,
          callerPhotoUrl: call.caller.photoUrl,
          callerRole: call.caller.role,
          createdAt: call.createdAt,
          ringSeconds: RING_TIMEOUT_SECONDS,
        },
      });
    } catch (error: any) {
      this.logger.warn(`Could not ring ${call.callee.id} for call ${call.id}: ${error?.message}`);
    }
  }

  /** Clears the ringing screen on the callee's devices without ending the call. */
  private async clearRinging(call: CallRecord) {
    try {
      await this.push.sendToUsers([call.callee.id], {
        type: PUSH_TYPES.CALL_ENDED,
        silent: true,
        priority: 'high',
        collapseKey: `call:${call.id}`,
        ttlSeconds: 60,
        data: { callId: call.id, orderId: call.orderId, status: call.status },
      });
    } catch (error: any) {
      this.logger.warn(`Could not clear ringing for call ${call.id}: ${error?.message}`);
    }
  }

  /** Stops the callee's ringing and, for a call they never answered, leaves a missed-call note. */
  private async notifyEnded(call: CallRecord) {
    try {
      await this.push.sendToUsers([call.callee.id], {
        type: PUSH_TYPES.CALL_ENDED,
        silent: true,
        priority: 'high',
        collapseKey: `call:${call.id}`,
        ttlSeconds: 15 * 60,
        data: {
          callId: call.id,
          orderId: call.orderId,
          status: call.status,
          reason: call.endReason,
          missed: call.answeredAt == null && call.endReason !== 'DECLINED',
          callerName: call.caller.name,
        },
      });
    } catch (error: any) {
      this.logger.warn(`Could not send call end for ${call.id}: ${error?.message}`);
    }
  }

  /** Disconnects anybody still in the room once the call is over. */
  private async closeRoom(call: CallRecord) {
    if (!this.rooms || call.answeredAt == null) return;

    try {
      await this.rooms.deleteRoom(call.roomName);
    } catch (error: any) {
      // The room is gone already when both people left on their own.
      this.logger.debug(`Room ${call.roomName} not closed: ${error?.message}`);
    }
  }
}

function endedMessage(call: CallRecord): string {
  switch (call.endReason) {
    case 'MISSED':
      return 'You missed this call';
    case 'CANCELLED':
      return 'The caller hung up';
    case 'DECLINED':
      return 'This call was declined';
    default:
      return 'This call has ended';
  }
}
