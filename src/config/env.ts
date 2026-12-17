import 'dotenv/config';
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0', 'yes', 'no', ''])
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : ['true', '1', 'yes'].includes(v)));

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined));

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(4000),
    HOST: z.string().default('0.0.0.0'),
    // Render sets RENDER_EXTERNAL_URL itself, so image links work there without extra settings.
    API_PUBLIC_URL: z
      .string()
      .url()
      .default(process.env.RENDER_EXTERNAL_URL?.trim() || 'http://localhost:4000'),
    PUBLIC_LINK_BASE: z.string().url().default('http://localhost:3000'),
    TRUST_PROXY: z.string().default('1'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    REDIS_URL: optionalString,

    CORS_ORIGINS: z.string().default('http://localhost:3000'),

    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    JWT_ACCESS_TTL: z.string().default('15m'),
    JWT_ISSUER: z.string().default('influencer-rewards-api'),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
    BCRYPT_ROUNDS: z.coerce.number().int().min(8).max(15).default(12),

    OTP_HASH_SECRET: z.string().min(16, 'OTP_HASH_SECRET must be at least 16 characters'),
    OTP_TTL_SECONDS: z.coerce.number().int().positive().default(300),
    OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
    OTP_DEV_MODE: bool(false),
    SMS_PROVIDER: z.enum(['console', 'msg91']).default('console'),
    MSG91_AUTH_KEY: optionalString,
    MSG91_TEMPLATE_ID: optionalString,
    MSG91_BASE_URL: z.string().url().default('https://control.msg91.com'),

    UPLOAD_DIR: z.string().default('uploads'),
    // Where images go when S3 is not set: the database (kept across restarts) or the local disk.
    STORAGE_DRIVER: z.enum(['database', 'local']).default('database'),
    MAX_UPLOAD_MB: z.coerce.number().positive().default(5),
    S3_BUCKET: optionalString,
    S3_REGION: optionalString,
    S3_ACCESS_KEY_ID: optionalString,
    S3_SECRET_ACCESS_KEY: optionalString,
    S3_ENDPOINT: optionalString,
    S3_PUBLIC_BASE_URL: optionalString,
    S3_FORCE_PATH_STYLE: bool(false),

    FIREBASE_SERVICE_ACCOUNT_JSON: optionalString,
    FIREBASE_PROJECT_ID: optionalString,
    FIREBASE_CLIENT_EMAIL: optionalString,
    FIREBASE_PRIVATE_KEY: optionalString,

    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),

    ENABLE_SCHEDULER: bool(true),
    SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(5_000).default(60_000),

    SEED_ADMIN_EMAIL: optionalString,
    SEED_ADMIN_PASSWORD: optionalString,
    SEED_ADMIN_PHONE: optionalString,
    SEED_ADMIN_NAME: optionalString,
  })
  .superRefine((e, ctx) => {
    if (e.SMS_PROVIDER === 'msg91' && (!e.MSG91_AUTH_KEY || !e.MSG91_TEMPLATE_ID)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MSG91_AUTH_KEY'],
        message: 'MSG91_AUTH_KEY and MSG91_TEMPLATE_ID are required when SMS_PROVIDER=msg91',
      });
    }
    if (e.S3_BUCKET && !e.S3_REGION) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['S3_REGION'], message: 'S3_REGION is required when S3_BUCKET is set' });
    }
    if (e.NODE_ENV === 'production' && /change[-_]?me/i.test(e.JWT_ACCESS_SECRET)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['JWT_ACCESS_SECRET'], message: 'Use a real secret in production' });
    }
  });

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
     
    console.error(`Invalid environment configuration:\n${issues}`);
    throw new Error('Invalid environment configuration');
  }
  return parsed.data;
}

export const env = loadEnv();

export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
/** devCode is only ever returned outside production and only when explicitly enabled. */
export const otpDevModeEnabled = !isProd && env.OTP_DEV_MODE;
export const corsOrigins = env.CORS_ORIGINS.split(',')
  .map((o) => o.trim())
  .filter(Boolean);
export const s3Enabled = Boolean(env.S3_BUCKET && env.S3_REGION);

export function trustProxySetting(): boolean | number | string {
  const v = env.TRUST_PROXY.trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}
