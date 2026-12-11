import { env, isProd } from '../config/env';
import { logger } from './logger';

export interface SmsProvider {
  readonly name: string;
  /** phone in E.164 (+91XXXXXXXXXX) */
  sendOtp(phone: string, code: string, ttlSeconds: number): Promise<void>;
}

export class SmsDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmsDeliveryError';
  }
}

/** Development provider: logs the OTP. Never use in production. */
export class ConsoleSmsProvider implements SmsProvider {
  readonly name = 'console';
  async sendOtp(phone: string, code: string, ttlSeconds: number): Promise<void> {
    if (isProd) {
      logger.warn({ phone: phone.slice(0, 3) + '******' + phone.slice(-4) }, 'console SMS provider used in production — OTP not delivered');
      return;
    }
    logger.info({ phone, code, ttlSeconds }, '[DEV SMS] OTP generated');
  }
}

/**
 * MSG91 OTP API v5.
 * POST {base}/api/v5/otp?template_id=..&mobile=91XXXXXXXXXX&otp=123456&otp_expiry=<minutes>
 * Header: authkey. Response: { type: "success", request_id } | { type: "error", message }.
 * The DLT-approved template must contain the ##OTP## variable.
 */
export class Msg91SmsProvider implements SmsProvider {
  readonly name = 'msg91';
  constructor(
    private readonly authKey: string,
    private readonly templateId: string,
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async sendOtp(phone: string, code: string, ttlSeconds: number): Promise<void> {
    const mobile = phone.replace(/^\+/, '');
    const url = new URL('/api/v5/otp', this.baseUrl);
    url.searchParams.set('template_id', this.templateId);
    url.searchParams.set('mobile', mobile);
    url.searchParams.set('otp', code);
    url.searchParams.set('otp_expiry', String(Math.max(1, Math.ceil(ttlSeconds / 60))));
    url.searchParams.set('realTimeResponse', '1');

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { authkey: this.authKey, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new SmsDeliveryError(`MSG91 request failed: ${(err as Error).message}`);
    }
    const text = await res.text();
    let payload: { type?: string; message?: string; request_id?: string } = {};
    try {
      payload = text ? (JSON.parse(text) as typeof payload) : {};
    } catch {
      payload = { message: text };
    }
    if (!res.ok || payload.type === 'error') {
      throw new SmsDeliveryError(`MSG91 error (${res.status}): ${payload.message ?? 'unknown error'}`);
    }
    logger.info({ requestId: payload.request_id }, 'msg91: OTP dispatched');
  }
}

let provider: SmsProvider | null = null;

export function getSmsProvider(): SmsProvider {
  if (provider) return provider;
  provider =
    env.SMS_PROVIDER === 'msg91'
      ? new Msg91SmsProvider(env.MSG91_AUTH_KEY!, env.MSG91_TEMPLATE_ID!, env.MSG91_BASE_URL)
      : new ConsoleSmsProvider();
  return provider;
}

export function setSmsProvider(p: SmsProvider | null): void {
  provider = p;
}
