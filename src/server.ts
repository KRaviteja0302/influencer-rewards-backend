import { createApp } from './app';
import { env } from './config/env';
import { startScheduler, stopScheduler } from './jobs/scheduler';
import { logger } from './lib/logger';
import { prisma } from './lib/prisma';
import { closeRedis, getRedis } from './lib/redis';
import { getStorage, repairLocalUploadUrls } from './lib/storage';
import { refreshCustomPlatforms } from './modules/campaigns/fees';

async function main() {
  await prisma.$connect();
  logger.info('database connected');
  getRedis();
  getStorage();
  await refreshCustomPlatforms().catch((err: unknown) => logger.warn({ err }, 'could not load added apps'));
  await repairLocalUploadUrls().catch((err: unknown) => logger.warn({ err }, 'could not repair upload links'));

  const app = createApp();
  const server = app.listen(env.PORT, env.HOST, () => {
    logger.info(`API listening on http://${env.HOST}:${env.PORT} (docs: ${env.API_PUBLIC_URL}/docs)`);
  });
  server.keepAliveTimeout = 65_000; // > typical load balancer idle timeout
  server.headersTimeout = 66_000;

  startScheduler();

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    stopScheduler();
    server.close(async () => {
      await Promise.allSettled([prisma.$disconnect(), closeRedis()]);
      logger.info('shutdown complete');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 15_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => logger.error({ reason }, 'unhandled rejection'));
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
