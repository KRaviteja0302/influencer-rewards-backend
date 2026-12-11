import type { App } from 'firebase-admin/app';
import { env } from '../config/env';
import { logger } from './logger';

export interface PushMessage {
  title: string;
  body: string;
  data?: Record<string, string>;
}

export interface PushResult {
  successCount: number;
  failureCount: number;
  /** Tokens FCM reported as permanently invalid (should be cleared). */
  invalidTokens: string[];
}

export interface PushSender {
  readonly enabled: boolean;
  send(tokens: string[], msg: PushMessage): Promise<PushResult>;
}

class NoopPushSender implements PushSender {
  readonly enabled = false;
  async send(tokens: string[], msg: PushMessage): Promise<PushResult> {
    logger.debug({ tokens: tokens.length, title: msg.title }, 'push (noop): FCM not configured');
    return { successCount: 0, failureCount: 0, invalidTokens: [] };
  }
}

function loadServiceAccount(): Record<string, string> | null {
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const raw = env.FIREBASE_SERVICE_ACCOUNT_JSON.trim();
    const json = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    return JSON.parse(json) as Record<string, string>;
  }
  if (env.FIREBASE_PROJECT_ID && env.FIREBASE_CLIENT_EMAIL && env.FIREBASE_PRIVATE_KEY) {
    return {
      project_id: env.FIREBASE_PROJECT_ID,
      client_email: env.FIREBASE_CLIENT_EMAIL,
      private_key: env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    };
  }
  return null;
}

const INVALID_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

class FirebasePushSender implements PushSender {
  readonly enabled = true;
  constructor(private readonly app: App) {}

  async send(tokens: string[], msg: PushMessage): Promise<PushResult> {
    const { getMessaging } = await import('firebase-admin/messaging');
    const messaging = getMessaging(this.app);
    const result: PushResult = { successCount: 0, failureCount: 0, invalidTokens: [] };
    for (let i = 0; i < tokens.length; i += 500) {
      const chunk = tokens.slice(i, i + 500);
      const res = await messaging.sendEachForMulticast({
        tokens: chunk,
        notification: { title: msg.title, body: msg.body },
        data: msg.data,
        android: { priority: 'high', notification: { channelId: 'default' } },
        apns: { payload: { aps: { sound: 'default' } } },
      });
      result.successCount += res.successCount;
      result.failureCount += res.failureCount;
      res.responses.forEach((r, idx) => {
        if (!r.success && r.error && INVALID_TOKEN_CODES.has(r.error.code)) result.invalidTokens.push(chunk[idx]!);
      });
    }
    return result;
  }
}

let sender: PushSender | null = null;

export async function getPushSender(): Promise<PushSender> {
  if (sender) return sender;
  try {
    const sa = loadServiceAccount();
    if (!sa) {
      sender = new NoopPushSender();
      logger.info('fcm: credentials not configured, push notifications disabled (noop logger)');
      return sender;
    }
    const { initializeApp, cert, getApps } = await import('firebase-admin/app');
    const app =
      getApps()[0] ??
      initializeApp({
        credential: cert({ projectId: sa.project_id, clientEmail: sa.client_email, privateKey: sa.private_key }),
      });
    sender = new FirebasePushSender(app);
    logger.info({ projectId: sa.project_id }, 'fcm: firebase-admin initialised');
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'fcm: failed to initialise, falling back to noop');
    sender = new NoopPushSender();
  }
  return sender;
}

export function setPushSender(s: PushSender | null): void {
  sender = s;
}
