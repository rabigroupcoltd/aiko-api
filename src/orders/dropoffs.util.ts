import { DropoffStatus, Prisma } from '@prisma/client';

/** One pickup plus at most this many drop-offs in one booking. */
export const MAX_DROPOFFS = 3;

/** Load an order's drop-offs in the customer's order. */
export const DROPOFFS_INCLUDE = {
  orderBy: { sequence: 'asc' },
} satisfies Prisma.Order$dropoffsArgs;

export interface DropoffInput {
  location: string;
  lat: number;
  lng: number;
  phone?: string | null;
}

export interface DropoffLike {
  id: string;
  sequence: number;
  location: string;
  lat: number;
  lng: number;
  phone: string | null;
  status: DropoffStatus;
}

/**
 * The text kept in Order.dropoffLocation on a multi-drop order:
 * "Kpakungu Market → Tunga → Bosso". Older app versions, admin lists and
 * notifications show this column as-is, so every stop stays visible there.
 */
export function dropoffSummary(stops: { location: string }[]): string {
  const text = stops.map((s) => s.location.trim()).join(' → ');
  return text.length <= 500 ? text : `${text.slice(0, 497)}...`;
}

/** True when the order has a drop-off list (2+ stops). */
export function isMultiDrop(order: { dropoffs?: unknown[] | null }): boolean {
  return (order.dropoffs?.length ?? 0) > 1;
}
