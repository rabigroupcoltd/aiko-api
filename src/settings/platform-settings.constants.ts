export const PLATFORM_SETTINGS = {
  FARE_ROUNDING_STEP: {
    label: 'Fare rounding step',
    description:
      'Every fare is rounded up to the nearest multiple of this many currency units (e.g. 10 rounds ₦1,234 up to ₦1,240).',
    default: Number(process.env.FARE_ROUNDING_STEP || 10),
    min: 1,
    max: null,
    format: 'number',
  },
  ROAD_DISTANCE_FACTOR: {
    label: 'Road distance factor',
    description:
      "Multiplier applied to straight-line distance for a fare quote when Google's Distance Matrix is unreachable or unconfigured — real roads are never straight, so this pads the estimate. Does not affect driver route planning, which keeps its own copy of this factor (see route.util.ts).",
    default: Number(process.env.ROAD_DISTANCE_FACTOR || 1.3),
    min: 1,
    max: null,
    format: 'number',
  },
  DRIVER_DEBT_LIMIT: {
    label: 'Driver debt limit',
    description:
      'The most platform commission a driver may owe from cash trips. At or above this, they cannot go online or take new orders until an admin records their payment. Individual drivers can be given their own limit from their profile. 0 turns the limit off.',
    default: Number(process.env.DRIVER_DEBT_LIMIT || 5000),
    min: 0,
    max: null,
    format: 'number',
  },
  MAX_RESERVED_ORDERS_PER_DRIVER: {
    label: 'Orders per rider',
    description:
      'The most orders one rider can hold at the same time. At the limit they stop being offered new orders until they deliver one. Lowering it does not take away orders riders already hold. Admins can still assign past the limit after confirming.',
    default: Number(process.env.MAX_RESERVED_ORDERS_PER_DRIVER || 3),
    min: 1,
    max: 20,
    format: 'number',
  },
  FREE_COMMISSION_ENABLED: {
    label: 'Free-commission promo',
    description:
      "When on, customers' orders carry no platform commission: the customer pays only the rider's share (the full fare is shown crossed out) and the rider owes no commission. Each time you switch it on, a new promo round starts and every customer's count starts again from zero. Runs until you switch it off.",
    // Database-only: managed from admin Settings, no env override.
    default: 1,
    min: 0,
    max: 1,
    format: 'toggle',
  },
  FREE_COMMISSION_RIDES: {
    label: 'Free-commission rides per customer',
    description:
      'While the free-commission promo is on, how many discounted orders each customer gets in the current round. After that they pay full price until the next round. Cancelled orders and orders that found no rider give the slot back. 0 means no limit: every order is discounted until you switch the promo off.',
    default: Number(process.env.FREE_COMMISSION_RIDES ?? 5),
    min: 0,
    max: null,
    format: 'number',
  },
  DRIVER_SHIFT_START_MINUTE: {
    label: 'Work hours start',
    description:
      'Earliest time (Lagos time, GMT+1) drivers can go online, stored as minutes past midnight (420 = 7:00 AM). Set start and end to the same time to allow drivers online at any hour.',
    default: Number(process.env.DRIVER_SHIFT_START_MINUTE || 7 * 60),
    min: 0,
    max: 24 * 60 - 1,
    format: 'time',
  },
  DRIVER_SHIFT_END_MINUTE: {
    label: 'Work hours end',
    description:
      'Time (Lagos time, GMT+1) after which drivers can no longer go online or take new work, stored as minutes past midnight (1080 = 6:00 PM). Drivers can still finish orders they already hold. An end earlier than the start means an overnight shift.',
    default: Number(process.env.DRIVER_SHIFT_END_MINUTE || 18 * 60),
    min: 0,
    max: 24 * 60 - 1,
    format: 'time',
  },
  DISPATCH_SEARCH_MINUTES: {
    label: 'Rider search time',
    description:
      'How long an order keeps looking for a rider before it closes as "No driver found". While it searches, the radius widens to its limit and riders who come online are offered it, and admins can assign a rider by hand. Restarts when an admin revives an order or a rider hands an assigned order back.',
    default: Number(process.env.DISPATCH_SEARCH_MINUTES || 10),
    min: 1,
    max: 120,
    format: 'number',
  },
  DISPATCH_IGNORE_DISTANCE: {
    label: 'Ignore distance in dispatch',
    description:
      "When on, every new order and ride request is pushed to every rider who is online with the right vehicle — whether or not their location is reaching the server — and the first to accept gets it. Riders can see and take orders without location turned on, and route detour limits are not applied (the per-rider order limit still is). When off, only riders within the search radius are offered work, and widening the radius over time applies again.",
    // Database-only: managed from admin Settings, no env override.
    default: 1,
    min: 0,
    max: 1,
    format: 'toggle',
  },
} as const;

export type PlatformSettingKey = keyof typeof PLATFORM_SETTINGS;

/** Number settings that count things, so a fraction makes no sense. */
export const WHOLE_NUMBER_SETTINGS: PlatformSettingKey[] = ['MAX_RESERVED_ORDERS_PER_DRIVER'];

export const PLATFORM_SETTING_KEYS = Object.keys(PLATFORM_SETTINGS) as PlatformSettingKey[];

export function isPlatformSettingKey(key: string): key is PlatformSettingKey {
  return PLATFORM_SETTING_KEYS.includes(key as PlatformSettingKey);
}
