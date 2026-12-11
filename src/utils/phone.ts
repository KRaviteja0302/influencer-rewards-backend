/**
 * Normalises Indian mobile numbers to E.164 (+91XXXXXXXXXX).
 * Accepts: 9876543210, 09876543210, 919876543210, +919876543210, +91 98765-43210.
 * Returns null when the number is not a valid Indian mobile (must start with 6-9).
 */
export function normalizeIndianPhone(input: string): string | null {
  if (typeof input !== 'string') return null;
  const cleaned = input.trim().replace(/[\s\-().]/g, '');
  let digits: string;
  if (/^\+91\d{10}$/.test(cleaned)) digits = cleaned.slice(3);
  else if (/^91\d{10}$/.test(cleaned)) digits = cleaned.slice(2);
  else if (/^0\d{10}$/.test(cleaned)) digits = cleaned.slice(1);
  else if (/^\d{10}$/.test(cleaned)) digits = cleaned;
  else return null;
  if (!/^[6-9]\d{9}$/.test(digits)) return null;
  return `+91${digits}`;
}
