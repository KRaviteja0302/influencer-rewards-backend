import type { Response } from 'express';
import type { PageMeta } from './pagination';

export function ok<T>(res: Response, data: T, meta?: PageMeta | Record<string, unknown>, status = 200): Response {
  const body: Record<string, unknown> = { success: true, data };
  if (meta) body.meta = meta;
  return res.status(status).json(body);
}

export function created<T>(res: Response, data: T): Response {
  return ok(res, data, undefined, 201);
}

/** JSON replacer: BigInt → number (paise values are far below 2^53). */
export function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  return value;
}

/** Recursively converts BigInt values to numbers (useful before caching / hashing). */
export function serialize<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, jsonReplacer)) as T;
}

export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) return '****';
  const last = digits.slice(-4);
  const prefix = phone.startsWith('+91') ? '+91 ' : '';
  return `${prefix}******${last}`;
}

export function maskAccountNumber(acc: string | null | undefined): string | null {
  if (!acc) return null;
  const last = acc.slice(-4);
  return `${'X'.repeat(Math.max(0, acc.length - 4))}${last}`;
}

export function toNum(v: bigint | number | null | undefined): number {
  if (v === null || v === undefined) return 0;
  return typeof v === 'bigint' ? Number(v) : v;
}
