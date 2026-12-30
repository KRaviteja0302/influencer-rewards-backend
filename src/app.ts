import path from 'node:path';
import crypto from 'node:crypto';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { corsOrigins, env, isProd, s3Enabled, trustProxySetting } from './config/env';
import { buildOpenApiSpec } from './docs/openapi';
import { logger } from './lib/logger';
import { getStorage, SIGNED_URL_SECONDS, STORED_KEY_RE } from './lib/storage';
import { prisma } from './lib/prisma';
import { getRedis } from './lib/redis';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { apiLimiter } from './middleware/rateLimit';
import { redirectRouter } from './modules/tracking/routes';
import { apiRouter } from './routes';
import { ApiError } from './utils/ApiError';
import { asyncHandler } from './utils/asyncHandler';
import { jsonReplacer } from './utils/response';

export function createApp(): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', trustProxySetting());
  app.set('json replacer', jsonReplacer); // BigInt → number

  app.use((req, res, next) => {
    const incoming = req.header('x-request-id');
    req.requestId = incoming && /^[\w-]{8,64}$/.test(incoming) ? incoming : crypto.randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    next();
  });

  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).requestId ?? crypto.randomUUID(),
      autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/health/ready' },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
    }),
  );

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' }, // uploaded images are embedded by web/mobile apps
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          // swagger-ui needs inline styles/scripts on /docs
          'script-src': ["'self'", "'unsafe-inline'"],
          'img-src': ["'self'", 'data:', 'https:'],
        },
      },
    }),
  );

  app.use(
    cors({
      origin(origin, cb) {
        // Non-browser clients (mobile apps, curl) send no Origin header.
        if (!origin || corsOrigins.includes('*') || corsOrigins.includes(origin)) return cb(null, true);
        cb(new ApiError(403, 'FORBIDDEN', 'Origin not allowed by CORS'));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Request-Id'],
      exposedHeaders: ['X-Request-Id', 'Idempotent-Replayed', 'RateLimit', 'RateLimit-Policy', 'Retry-After'],
      maxAge: 600,
    }),
  );

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));

  // ── Health ──
  app.get('/health', (_req, res) => {
    res.json({ success: true, data: { status: 'ok', uptime: Math.round(process.uptime()), timestamp: new Date().toISOString() } });
  });
  app.get('/health/ready', async (_req, res) => {
    let db = 'ok';
    let redis = env.REDIS_URL ? 'ok' : 'disabled';
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      db = 'down';
    }
    const r = getRedis();
    if (r) {
      try {
        await r.ping();
      } catch {
        redis = 'down';
      }
    }
    const healthy = db === 'ok' && redis !== 'down';
    res.status(healthy ? 200 : 503).json({ success: healthy, data: { status: healthy ? 'ready' : 'degraded', db, redis } });
  });

  // ── Docs ──
  app.get('/docs.json', (_req, res) => {
    res.json(buildOpenApiSpec());
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(undefined, { swaggerOptions: { url: '/docs.json', persistAuthorization: true }, customSiteTitle: 'Influencer Rewards API' }));

  // ── Uploads: database first (older files), then R2/S3 by a short-lived signed link, else the local folder ──
  app.use(
    '/uploads',
    asyncHandler(async (req, res, next) => {
      const key = decodeURIComponent(req.path.replace(/^\//, ''));
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (!STORED_KEY_RE.test(key)) return next();
      const file = await prisma.storedFile.findUnique({ where: { key } });
      if (!file) return next();
      res.setHeader('Content-Type', file.mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', isProd ? 'public, max-age=31536000, immutable' : 'no-cache');
      res.end(Buffer.from(file.data));
    }),
  );
  if (s3Enabled) {
    app.get(
      '/uploads/*',
      asyncHandler(async (req, res) => {
        const key = decodeURIComponent(req.path.replace(/^\/uploads\//, ''));
        const storage = getStorage();
        if (!STORED_KEY_RE.test(key) || !storage.signedUrl) throw ApiError.notFound('File not found');
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.redirect(302, await storage.signedUrl(key, SIGNED_URL_SECONDS));
      }),
    );
  } else {
    app.use(
      '/uploads',
      express.static(path.resolve(env.UPLOAD_DIR), {
        index: false,
        dotfiles: 'deny',
        maxAge: isProd ? '30d' : 0,
        setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
      }),
    );
  }

  // ── Tracking redirect (public, not under /api) ──
  app.use(redirectRouter);

  // ── API ──
  app.use('/api/v1', apiLimiter, apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
