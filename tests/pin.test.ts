import { describe, expect, it } from 'vitest';
import { deviceHash, isWeakPin, lockMinutesAfter, minutesText, triesLeft } from '../src/modules/auth/pin';

describe('PIN rules', () => {
  it('turns down PINs that are easy to guess', () => {
    for (const p of ['0000', '1111', '1234', '6789', '4321', '9876', '0123']) expect(isWeakPin(p), p).toBe(true);
    for (const p of ['1357', '2580', '1122', '9071', '1235']) expect(isWeakPin(p), p).toBe(false);
  });

  it('locks after every 5th wrong PIN, longer each time, at most one day', () => {
    expect([1, 2, 3, 4].map(lockMinutesAfter)).toEqual([null, null, null, null]);
    expect(lockMinutesAfter(5)).toBe(15);
    expect(lockMinutesAfter(6)).toBeNull();
    expect(lockMinutesAfter(10)).toBe(30);
    expect(lockMinutesAfter(15)).toBe(60);
    expect(lockMinutesAfter(50)).toBe(24 * 60);
    expect([1, 4, 5, 6].map(triesLeft)).toEqual([4, 1, 5, 4]);
  });

  it('keeps only a hash of the phone id, and says waits in plain words', () => {
    expect(deviceHash('abc-device-id-1234')).toMatch(/^[0-9a-f]{64}$/);
    expect(deviceHash('abc-device-id-1234')).not.toBe(deviceHash('abc-device-id-1235'));
    expect(minutesText(30_000)).toBe('1 minute');
    expect(minutesText(15 * 60_000)).toBe('15 minutes');
    expect(minutesText(23.5 * 3_600_000)).toBe('24 hours');
  });
});
