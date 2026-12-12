export type CallStatus = 'RINGING' | 'ACTIVE' | 'ENDED';

/**
 * Why a call ended. MISSED: nobody answered before RING_TIMEOUT_SECONDS.
 * DECLINED: the callee pressed Decline. CANCELLED: the caller hung up while it
 * was still ringing. COMPLETED: an answered call was hung up by either side.
 * REPLACED: a new call on the same order superseded it.
 */
export type CallEndReason = 'MISSED' | 'DECLINED' | 'CANCELLED' | 'COMPLETED' | 'REPLACED';

export type CallPartyRole = 'CUSTOMER' | 'RIDER';

export interface CallParty {
  id: string;
  name: string | null;
  photoUrl: string | null;
  role: CallPartyRole;
}

/** A call as kept in Redis and returned to clients. */
export interface CallRecord {
  id: string;
  orderId: string;
  orderCode: string | null;
  roomName: string;
  status: CallStatus;
  caller: CallParty;
  callee: CallParty;
  createdAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  endReason: CallEndReason | null;
  endedBy: string | null;
}

/** What a participant needs to join the LiveKit room. */
export interface CallConnection {
  url: string;
  token: string;
}

export interface CallEndedEvent {
  call: CallRecord;
}
