import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { signAccessToken } from '../src/lib/jwt';
import { apiKey } from '../src/middleware/rateLimit';

const key = (authorization?: string) => apiKey({ ip: '198.51.100.7', headers: { authorization } } as unknown as Request);

describe('API limit key', () => {
  it('counts each logged-in user alone, even on the same network', () => {
    const a = key(`Bearer ${signAccessToken('u1', 'USER')}`);
    expect(a).toBe('user:u1');
    expect(key(`Bearer ${signAccessToken('u2', 'USER')}`)).not.toBe(a);
  });

  it('no token or a made-up token counts by IP', () => {
    expect(key('Bearer made-up')).toBe(key());
    expect(key()).not.toContain('user:');
  });
});
