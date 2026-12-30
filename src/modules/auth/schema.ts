import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';
import { normalizeIndianPhone } from '../../utils/phone';

export const phoneSchema = z
  .string({ required_error: 'phone is required' })
  .trim()
  .transform((v, ctx) => {
    const p = normalizeIndianPhone(v);
    if (!p) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter a valid 10-digit Indian mobile number' });
      return z.NEVER;
    }
    return p;
  });

export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128)
  .regex(/[A-Za-z]/, 'Password must contain a letter')
  .regex(/\d/, 'Password must contain a digit');

/** purpose DELETE: a suspended user may still get a code to ask for account deletion. */
export const otpRequestBody = z.object({ phone: phoneSchema, purpose: z.enum(['LOGIN', 'DELETE']).optional() }).strict();
export type OtpRequestBody = z.infer<typeof otpRequestBody>;

export const otpVerifyBody = z
  .object({
    phone: phoneSchema,
    code: z.string().trim().regex(/^\d{6}$/, 'OTP must be 6 digits'),
    role: z.enum(['USER', 'INFLUENCER']).optional(),
  })
  .strict();
export type OtpVerifyBody = z.infer<typeof otpVerifyBody>;

export const webDeleteRequestBody = z
  .object({
    phone: phoneSchema,
    code: z.string().trim().regex(/^\d{6}$/, 'OTP must be 6 digits'),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();
export type WebDeleteRequestBody = z.infer<typeof webDeleteRequestBody>;

export const loginBody = z
  .object({
    email: z.string().trim().toLowerCase().email().max(255),
    password: z.string().min(1).max(128),
  })
  .strict();
export type LoginBody = z.infer<typeof loginBody>;

export const refreshBody = z.object({ refreshToken: z.string().min(20).max(512) }).strict();
export type RefreshBody = z.infer<typeof refreshBody>;

export const logoutBody = z.object({ refreshToken: z.string().min(20).max(512) }).strict();

export const passwordBody = z
  .object({
    currentPassword: z.string().min(1).max(128).optional(),
    newPassword: passwordSchema,
  })
  .strict();
export type PasswordBody = z.infer<typeof passwordBody>;

export const fcmTokenBody = z.object({ fcmToken: z.string().trim().min(10).max(4096) }).strict();

// ───────────────────────────── PIN login (app) ─────────────────────────────

export const pinSchema = z.string({ required_error: 'pin is required' }).regex(/^\d{4}$/, 'PIN must be 4 digits');
/** Random id the app makes once and keeps on the phone. */
export const deviceIdSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{16,128}$/, 'Invalid device id');

export const pinStatusBody = z.object({ phone: phoneSchema }).strict();
export const pinLoginBody = z.object({ phone: phoneSchema, pin: pinSchema, deviceId: deviceIdSchema }).strict();
export type PinLoginBody = z.infer<typeof pinLoginBody>;
export const pinSetupBody = z
  .object({ phone: phoneSchema, pin: pinSchema, deviceId: deviceIdSchema, role: z.enum(['USER', 'INFLUENCER']).optional() })
  .strict();
export type PinSetupBody = z.infer<typeof pinSetupBody>;
export const pinForgotBody = pinLoginBody;
export const pinChangeBody = z.object({ currentPin: pinSchema.optional(), pin: pinSchema, deviceId: deviceIdSchema }).strict();
export type PinChangeBody = z.infer<typeof pinChangeBody>;

export const PIN_REQUEST_STATUSES = ['PENDING', 'ALLOWED', 'REJECTED'] as const;
export const adminPinRequestsQuery = paginationQuery.extend({ status: z.enum(PIN_REQUEST_STATUSES).optional() });
export type AdminPinRequestsQuery = z.infer<typeof adminPinRequestsQuery>;
export const pinRequestIdParam = z.object({ id: z.string().uuid() });
