import { hashToken } from '../../lib/jwt';

export const PIN_LENGTH = 4;
/** Wrong PINs in a row before the account is locked for a while. */
export const PIN_TRIES = 5;
/** Withdrawals wait this long after a PIN is changed, so a stolen account cannot be emptied at once. */
export const WITHDRAW_HOLD_AFTER_PIN_CHANGE_MS = 24 * 60 * 60 * 1000;

/** Easy to guess: one digit repeated (1111) or a run (1234, 9876). */
export function isWeakPin(pin: string): boolean {
  const d = [...pin].map(Number);
  const steps = d.slice(1).map((v, i) => v - d[i]!);
  return steps.every((s) => s === 0) || steps.every((s) => s === 1) || steps.every((s) => s === -1);
}

/**
 * Lock after every 5th wrong PIN in a row: 15 min, then 30, 60 … up to one day.
 * Null when this wrong PIN does not lock.
 */
export function lockMinutesAfter(failuresInARow: number): number | null {
  if (failuresInARow <= 0 || failuresInARow % PIN_TRIES !== 0) return null;
  return Math.min(24 * 60, 15 * 2 ** (failuresInARow / PIN_TRIES - 1));
}

/** Tries left before the next lock. */
export function triesLeft(failuresInARow: number): number {
  return PIN_TRIES - (failuresInARow % PIN_TRIES);
}

/** The phone's random app id is kept only as a hash. */
export function deviceHash(deviceId: string): string {
  return hashToken(`device:${deviceId}`);
}

export function minutesText(ms: number): string {
  const min = Math.max(1, Math.ceil(ms / 60_000));
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'}`;
  const h = Math.ceil(min / 60);
  return `${h} hour${h === 1 ? '' : 's'}`;
}
