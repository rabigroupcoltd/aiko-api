import { KycStatus } from '@prisma/client';

export type DispatchStatus = 'OFFLINE' | 'AVAILABLE' | 'BUSY';

export interface DispatchStatusInput {
  isAvailable: boolean;
  isBlocked: boolean;
  debtLocked?: boolean;
  kycStatus: KycStatus;
  heldCount: number;
  legacyCount: number;
  /** The most orders a rider can hold, from admin Settings. */
  capacity: number;
}

export function deriveDispatchStatus(input: DispatchStatusInput): DispatchStatus {
  if (!input.isAvailable || input.isBlocked || input.kycStatus !== KycStatus.APPROVED) {
    return 'OFFLINE';
  }

  if (input.debtLocked) {
    return input.heldCount + input.legacyCount > 0 ? 'BUSY' : 'OFFLINE';
  }

  if (input.heldCount >= input.capacity) return 'BUSY';

  return input.legacyCount > 0 ? 'BUSY' : 'AVAILABLE';
}
