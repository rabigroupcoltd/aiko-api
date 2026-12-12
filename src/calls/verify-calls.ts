/**
 * Exercises the call state machine with in-memory Redis, Prisma, push and
 * events — no database, Redis or LiveKit needed.
 *
 *   npx ts-node src/calls/verify-calls.ts
 */
// Unreachable on purpose: the check never talks to a real LiveKit server.
process.env.LIVEKIT_URL = 'ws://127.0.0.1:9';
process.env.LIVEKIT_API_KEY = 'APIexample';
process.env.LIVEKIT_API_SECRET = 'secret-'.repeat(6);
process.env.CALL_RING_TIMEOUT = '1';

import { OrderStatus } from '@prisma/client';
import { ERR } from '../common/responses/response.types';
import { CallsService } from './calls.service';

class FakeRedis {
  store = new Map<string, string>();
  async get(key: string) {
    return this.store.get(key) ?? null;
  }
  async set(key: string, value: string, ...args: unknown[]) {
    if (args.includes('NX') && this.store.has(key)) return null;
    this.store.set(key, value);
    return 'OK';
  }
  async del(key: string) {
    return this.store.delete(key) ? 1 : 0;
  }
}

const CUSTOMER = { id: 'u-customer', name: 'Musa', profilePhotoUrl: null };
const RIDER = { id: 'u-rider', name: 'Sani', profilePhotoUrl: null };

let order: any = {
  id: 'order-1',
  code: 'KMX-472',
  status: OrderStatus.PICKED_UP,
  userId: CUSTOMER.id,
  user: CUSTOMER,
  driver: { userId: RIDER.id, user: RIDER },
};

const events: string[] = [];
const pushes: { to: string[]; type: string; data: any }[] = [];

const redis = new FakeRedis();
const service = new CallsService(
  { order: { findUnique: async () => order } } as any,
  { client: redis } as any,
  { emit: (name: string) => events.push(name) } as any,
  { sendToUsers: async (to: string[], m: any) => pushes.push({ to, type: m.type, data: m.data }) } as any,
  { errorHandler: (e: any) => ({ error: ERR.EXCEPTION, body: String(e?.message ?? e) }) } as any,
);

const customer = { sub: CUSTOMER.id, email: '', roles: [] };
const rider = { sub: RIDER.id, email: '', roles: [] };
const stranger = { sub: 'u-other', email: '', roles: [] };

const problems: string[] = [];
function check(label: string, condition: boolean, detail?: unknown) {
  if (!condition) problems.push(`${label}${detail !== undefined ? ` — got ${JSON.stringify(detail)}` : ''}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  // A stranger cannot call.
  const denied = await service.startCall(order.id, stranger);
  check('stranger is refused', denied.error === ERR.FORBIDDEN, denied);

  // Customer calls rider.
  const started = await service.startCall(order.id, customer);
  check('customer can call', started.error === ERR.NONE, started);
  const call = started.body.call;
  check('callee is the rider', call.callee.id === RIDER.id && call.callee.role === 'RIDER', call.callee);
  check('caller gets a token', typeof started.body.connection?.token === 'string');
  check('ringing event', events.includes('call.ringing'));
  await sleep(10);
  check(
    'rider is rung by push',
    pushes.some((p) => p.type === 'CALL_INCOMING' && p.to[0] === RIDER.id && p.data.callId === call.id),
    pushes,
  );

  // Rider calling back while the customer's call rings is refused.
  const glare = await service.startCall(order.id, rider);
  check('call-back while being rung is a conflict', glare.error === ERR.CONFLICT, glare);

  // Only the callee can answer.
  const wrongAnswer = await service.acceptCall(call.id, customer);
  check('caller cannot answer own call', wrongAnswer.error === ERR.FORBIDDEN, wrongAnswer);

  // Accept and a decline at the same moment: exactly one wins.
  const [accepted, declined] = await Promise.all([
    service.acceptCall(call.id, rider),
    service.declineCall(call.id, rider),
  ]);
  check('accept succeeds', accepted.error === ERR.NONE, accepted);
  const afterRace = (await service.getCall(call.id, customer)).body;
  check(
    'race settles to one state',
    (afterRace.status === 'ACTIVE' && declined.body?.status !== 'ENDED') ||
      (afterRace.status === 'ENDED' && afterRace.endReason === 'COMPLETED'),
    { afterRace: afterRace.status, declined: declined.body?.status },
  );

  // Hang up.
  const ended = await service.endCall(call.id, customer);
  check('hang up ends the call', ended.body.status === 'ENDED', ended.body);
  check('answered call ends COMPLETED', ended.body.endReason === 'COMPLETED', ended.body.endReason);
  const again = await service.endCall(call.id, rider);
  check('hang up is idempotent', again.error === ERR.NONE && again.body.status === 'ENDED', again);

  // Unanswered call is missed after the ring timeout.
  const second = (await service.startCall(order.id, rider)).body.call;
  check('rider can call customer', second?.callee.id === CUSTOMER.id, second);
  await sleep(1300);
  const missed = (await service.getCall(second.id, rider)).body;
  check('unanswered call is MISSED', missed.status === 'ENDED' && missed.endReason === 'MISSED', missed);
  const late = await service.acceptCall(second.id, customer);
  check('answering a missed call is refused', late.error === ERR.BAD_REQUEST, late);
  check(
    'missed push tells the callee',
    pushes.some((p) => p.type === 'CALL_ENDED' && p.data.callId === second.id && p.data.missed === true),
  );

  // Caller cancels before an answer.
  const third = (await service.startCall(order.id, customer)).body.call;
  const cancelled = await service.endCall(third.id, customer);
  check('caller hang-up while ringing is CANCELLED', cancelled.body.endReason === 'CANCELLED', cancelled.body);

  // A new call from the same caller replaces an old one still ringing.
  const fourth = (await service.startCall(order.id, customer)).body.call;
  const fifth = (await service.startCall(order.id, customer)).body.call;
  const replaced = (await service.getCall(fourth.id, customer)).body;
  check('redial replaces the earlier call', replaced.endReason === 'REPLACED' && fifth.id !== fourth.id, replaced);
  await service.endCall(fifth.id, customer);

  // Closed orders cannot be called on.
  order = { ...order, status: OrderStatus.DELIVERED };
  const closed = await service.startCall(order.id, customer);
  check('closed order refuses calls', closed.error === ERR.BAD_REQUEST, closed);

  // No rider yet.
  order = { ...order, status: OrderStatus.PENDING, driver: null };
  const noRider = await service.startCall(order.id, customer);
  check('no rider yet refuses calls', noRider.error === ERR.BAD_REQUEST, noRider);

  service.onModuleDestroy();

  if (problems.length) {
    console.error(`Calls check FAILED:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  console.log('Calls check OK — start, answer, races, hang-up, missed, cancel, redial, closed orders.');
}

void main();
