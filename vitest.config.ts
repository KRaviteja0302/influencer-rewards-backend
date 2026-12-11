import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://test:test@localhost:5432/test_db?schema=public',
      JWT_ACCESS_SECRET: 'test-access-secret-that-is-at-least-32-chars-long',
      OTP_HASH_SECRET: 'test-otp-hash-secret-at-least-32-characters',
      OTP_DEV_MODE: 'true',
      LOG_LEVEL: 'silent',
      ENABLE_SCHEDULER: 'false',
      CORS_ORIGINS: 'http://localhost:3000',
    },
    testTimeout: 15000,
  },
});
