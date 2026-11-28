import { Prisma } from '@prisma/client';
import { randomInt } from 'crypto';

/**
 * Order codes are read aloud: the customer says it, the rider checks it
 * matches their screen before collecting. Letters and digits that sound or
 * look alike (I/1/L, O/0) are left out, so "KMX-472" is hard to mishear.
 */
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ';
const DIGITS = '23456789';

export const ORDER_CODE_PATTERN = /^[A-HJ-NP-Z]{3}-[2-9]{3}$/;

export function generateOrderCode(random: (max: number) => number = randomInt): string {
  const pick = (set: string, n: number) =>
    Array.from({ length: n }, () => set[random(set.length)]).join('');
  return `${pick(LETTERS, 3)}-${pick(DIGITS, 3)}`;
}

function isCodeClash(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const target = error.meta?.target;
  return Array.isArray(target) ? target.includes('code') : String(target ?? '').includes('code');
}

/**
 * Runs `create` with a fresh code, picking another if it is already taken.
 * With ~6 million codes a clash is rare; five tries makes failure negligible.
 */
export async function withOrderCode<T>(
  create: (code: string) => Promise<T>,
  attempts = 5,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await create(generateOrderCode());
    } catch (error) {
      if (attempt >= attempts || !isCodeClash(error)) throw error;
    }
  }
}
