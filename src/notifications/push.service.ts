import { Injectable, Logger } from '@nestjs/common';
import { DevicePlatform, UserRole } from '@prisma/client';
import { MulticastMessage } from 'firebase-admin/messaging';
import { FirebaseService } from '../firebase/firebase.service';
import { PrismaService } from '../prisma/prisma.service';
import { MAX_TOKENS_PER_BATCH, PUSH_TYPES, PushType, RIDE_CHANNEL_ID } from './notifications.constants';

export interface PushMessage {
  title?: string;
  body?: string;
  type: PushType;
  data?: Record<string, string | number | boolean | null | undefined>;
  silent?: boolean;
  collapseKey?: string;
  ttlSeconds?: number;
  priority?: 'high' | 'normal';
}

export interface PushResult {
  sent: number;
  failed: number;
  pruned: number;
}

const EMPTY: PushResult = { sent: 0, failed: 0, pruned: 0 };

@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);

  constructor(
    private prisma: PrismaService,
    private firebase: FirebaseService,
  ) {}

  async sendToUsers(userIds: (string | null | undefined)[], message: PushMessage): Promise<PushResult> {
    const recipients = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
    if (recipients.length === 0) return EMPTY;

    const messaging = this.firebase.messaging;
    if (!messaging) {
      this.logger.debug(`Firebase not configured — dropping ${message.type}`);
      return EMPTY;
    }

    // WEB registrations belong to the admin dashboard and only get admin alerts.
    const devices = await this.prisma.deviceToken.findMany({
      where: { userId: { in: recipients }, platform: { not: DevicePlatform.WEB } },
      select: { token: true, platform: true },
    });

    const phones = devices.filter((device) => device.platform !== DevicePlatform.PWA);
    const browsers = devices.filter((device) => device.platform === DevicePlatform.PWA);

    const totals = await this.sendToTokens(
      phones.map((device) => device.token),
      this.buildMessage(message),
      message.type,
    );

    const webMessage = browsers.length > 0 ? buildWebMessage(message) : null;
    if (webMessage) {
      const web = await this.sendToTokens(
        browsers.map((device) => device.token),
        webMessage,
        `${message.type} (web)`,
      );
      totals.sent += web.sent;
      totals.failed += web.failed;
      totals.pruned += web.pruned;
    }

    this.logger.debug(
      `${message.type} -> ${recipients.length} user(s): ${totals.sent} sent, ` +
        `${totals.failed} failed, ${totals.pruned} pruned`,
    );

    return totals;
  }

  /**
   * Web push to every browser an admin enabled alerts in. Data-only, so the
   * dashboard's service worker decides how to show it (and stays quiet when a
   * dashboard tab is already on screen — the socket covers that case).
   */
  async sendToAdminBrowsers(data: Record<string, string | number | boolean | null | undefined>, ttlSeconds = 3600) {
    if (!this.firebase.messaging) return EMPTY;

    const devices = await this.prisma.deviceToken.findMany({
      where: {
        platform: DevicePlatform.WEB,
        user: { roles: { has: UserRole.ADMIN }, isBlocked: false },
      },
      select: { token: true },
    });

    return this.sendToTokens(
      devices.map((device) => device.token),
      {
        data: stringifyData(data),
        webpush: { headers: { Urgency: 'high', TTL: String(ttlSeconds) } },
      },
      'ADMIN_ALERT',
    );
  }

  private async sendToTokens(
    tokens: string[],
    payload: Omit<MulticastMessage, 'tokens'>,
    label: string,
  ): Promise<PushResult> {
    const messaging = this.firebase.messaging;
    if (!messaging || tokens.length === 0) return { ...EMPTY };

    const totals = { ...EMPTY };

    for (let index = 0; index < tokens.length; index += MAX_TOKENS_PER_BATCH) {
      const batch = tokens.slice(index, index + MAX_TOKENS_PER_BATCH);

      try {
        const response = await messaging.sendEachForMulticast({ ...payload, tokens: batch });
        const outcome = await this.reconcile(batch, response.responses);

        totals.sent += outcome.sent;
        totals.failed += outcome.failed;
        totals.pruned += outcome.pruned;
      } catch (e: any) {
        this.logger.error(`FCM send failed for ${label}: ${e?.message}`);
        totals.failed += batch.length;
      }
    }

    return totals;
  }

  async sendToDrivers(driverIds: (string | null | undefined)[], message: PushMessage): Promise<PushResult> {
    const ids = [...new Set(driverIds.filter((id): id is string => Boolean(id)))];
    if (ids.length === 0) return EMPTY;

    const drivers = await this.prisma.driver.findMany({
      where: { id: { in: ids } },
      select: { userId: true },
    });

    return this.sendToUsers(
      drivers.map((driver) => driver.userId),
      message,
    );
  }

  private buildMessage(message: PushMessage): Omit<MulticastMessage, 'tokens'> {
    const priority = message.priority ?? 'high';
    const data = stringifyData({ ...message.data, type: message.type });

    return {
      ...(message.silent ? {} : { notification: { title: message.title, body: message.body } }),
      data,
      android: {
        priority,
        ...(message.collapseKey ? { collapseKey: message.collapseKey } : {}),
        ...(message.ttlSeconds != null ? { ttl: message.ttlSeconds * 1000 } : {}),
        ...(message.silent
          ? {}
          : {
              notification: {
                sound: 'default',
                ...(RIDE_CHANNEL_ID ? { channelId: RIDE_CHANNEL_ID } : {}),
              },
            }),
      },
      apns: {
        headers: {
          'apns-priority': priority === 'high' ? '10' : '5',
          ...(message.collapseKey ? { 'apns-collapse-id': message.collapseKey } : {}),
        },
        payload: {
          aps: message.silent ? { contentAvailable: true } : { sound: 'default' },
        },
      },
    };
  }

  private async reconcile(
    tokens: string[],
    responses: { success: boolean; error?: { code?: string } }[],
  ): Promise<PushResult> {
    const delivered: string[] = [];
    const dead: string[] = [];
    const suspect: string[] = [];

    responses.forEach((response, index) => {
      const token = tokens[index];

      if (response.success) {
        delivered.push(token);
        return;
      }

      const code = response.error?.code ?? '';

      if (
        code === 'messaging/registration-token-not-registered' ||
        code === 'messaging/invalid-registration-token'
      ) {
        dead.push(token);
      } else if (code === 'messaging/invalid-argument') {
        suspect.push(token);
      } else {
        this.logger.warn(`FCM rejected a token: ${code || 'unknown error'}`);
      }
    });

    if (suspect.length > 0) {
      if (delivered.length > 0) {
        dead.push(...suspect);
      } else {
        this.logger.error(
          `FCM rejected all ${suspect.length} token(s) with invalid-argument — ` +
            'treating this as a bad payload and keeping the registrations',
        );
      }
    }

    if (dead.length > 0) {
      await this.prisma.deviceToken
        .deleteMany({ where: { token: { in: dead } } })
        .catch((e) => this.logger.warn(`Could not prune dead tokens: ${e?.message}`));
    }

    if (delivered.length > 0) {
      await this.prisma.deviceToken
        .updateMany({ where: { token: { in: delivered } }, data: { lastUsedAt: new Date() } })
        .catch(() => undefined);
    }

    return {
      sent: delivered.length,
      failed: responses.length - delivered.length,
      pruned: dead.length,
    };
  }
}

/**
 * The customer web app's version of a push: data-only, so its service worker
 * (public/sw.js) shows it — and stays quiet while the app is on screen, where
 * the socket already updated it. Browsers punish pushes that show nothing, so
 * a push with nothing to show (e.g. a rider's silent refresh) returns null
 * and is not sent to browsers at all.
 */
function buildWebMessage(message: PushMessage): Omit<MulticastMessage, 'tokens'> | null {
  const data = message.data ?? {};
  let title = message.title ?? (typeof data.title === 'string' ? data.title : undefined);
  let body = message.body ?? (typeof data.body === 'string' ? data.body : undefined);
  let tag = message.collapseKey;
  let requireInteraction = false;

  if (message.type === PUSH_TYPES.CALL_INCOMING) {
    title = `${data.callerName || 'Someone'} is calling`;
    body = 'Aiko call — tap to answer';
    tag = `call:${data.callId}`;
    requireInteraction = true;
  } else if (message.type === PUSH_TYPES.CALL_ENDED) {
    // Only a call they never picked up is worth a notification; it replaces the ringing one.
    if (data.missed !== true && data.missed !== 'true') return null;
    title = 'Missed call';
    body = `${data.callerName || 'Someone'} called you on Aiko`;
    tag = `call:${data.callId}`;
  }

  if (!title) return null;

  const ttlSeconds = message.ttlSeconds ?? 3600;

  return {
    data: stringifyData({
      ...data,
      type: message.type,
      title,
      body: body ?? '',
      tag: tag ?? '',
      requireInteraction,
    }),
    webpush: {
      headers: {
        Urgency: (message.priority ?? 'high') === 'high' ? 'high' : 'normal',
        TTL: String(ttlSeconds),
      },
    },
  };
}

function stringifyData(
  data: Record<string, string | number | boolean | null | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};

  for (const [key, value] of Object.entries(data)) {
    if (value === null || value === undefined) continue;
    out[key] = typeof value === 'string' ? value : String(value);
  }

  return out;
}
