// PM2 process file: `pm2 start ecosystem.config.cjs --env production`
// Run `npm run build` and `npx prisma migrate deploy` before starting.
// With instances > 1, set REDIS_URL so rate limits / idempotency / scheduler locks are shared.
module.exports = {
  apps: [
    {
      name: 'influencer-api',
      script: 'dist/server.js',
      cwd: __dirname,
      instances: process.env.PM2_INSTANCES || 2,
      exec_mode: 'cluster',
      max_memory_restart: '512M',
      kill_timeout: 15000,
      listen_timeout: 10000,
      merge_logs: true,
      time: true,
      env: { NODE_ENV: 'development' },
      env_production: { NODE_ENV: 'production' },
    },
  ],
};
