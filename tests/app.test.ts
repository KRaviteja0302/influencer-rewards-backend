import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { endpointCount } from '../src/docs/openapi';
import { errorHandler } from '../src/middleware/errorHandler';
import { idempotency, scopedIdempotencyKey } from '../src/middleware/idempotency';
import { jsonReplacer } from '../src/utils/response';

// None of these requests reach the database: they are rejected by validation / auth / routing first.
const app = createApp();

describe('HTTP smoke tests (no database)', () => {
  it('GET /health', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: { status: 'ok' } });
    expect(res.headers['x-request-id']).toBeTruthy();
  });

  it('serves the OpenAPI spec covering every endpoint', async () => {
    const res = await request(app).get('/docs.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.0.3');
    const ops = Object.values(res.body.paths as Record<string, object>).reduce((n, p) => n + Object.keys(p).length, 0);
    expect(ops).toBe(endpointCount);
    expect(ops).toBeGreaterThanOrEqual(80);
    expect(res.body.paths['/auth/otp/request'].post.requestBody).toBeTruthy();
    expect(res.body.paths['/withdrawals'].post.parameters.some((p: { name: string }) => p.name === 'Idempotency-Key')).toBe(true);
  });

  it('serves Swagger UI at /docs', async () => {
    const res = await request(app).get('/docs/');
    expect(res.status).toBe(200);
    expect(res.text).toContain('swagger');
  });

  it('unknown routes → NOT_FOUND envelope', async () => {
    const res = await request(app).get('/api/v1/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: { code: 'NOT_FOUND', message: expect.any(String) } });
  });

  it('OTP request with invalid phone → VALIDATION_ERROR with details', async () => {
    const res = await request(app).post('/api/v1/auth/otp/request').send({ phone: '12345' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details[0]).toMatchObject({ path: 'phone' });
  });

  it('PIN login checks the number, a 4-digit PIN and the phone id before anything else', async () => {
    const res = await request(app).post('/api/v1/auth/pin/login').send({ phone: '98765', pin: '12a4', deviceId: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    const paths = (res.body.error.details as { path: string }[]).map((d) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['phone', 'pin', 'deviceId']));
    const role = await request(app).post('/api/v1/auth/pin/setup').send({ phone: '9876543210', pin: '2580', deviceId: 'device-aaaaaaaaaaaaaaaa', role: 'ADMIN' });
    expect(role.status).toBe(400);
    expect((await request(app).put('/api/v1/auth/pin').send({ pin: '2580', deviceId: 'device-aaaaaaaaaaaaaaaa' })).status).toBe(401);
    expect((await request(app).get('/api/v1/admin/pin-requests')).status).toBe(401);
  });

  it('website contact form checks every field; admin enquiry pages need a login', async () => {
    const res = await request(app).post('/api/v1/website/enquiries').send({ name: 'A', email: 'nope', phone: '12', service: 'Hacking', message: 'hi' });
    expect(res.status).toBe(400);
    const paths = (res.body.error.details as { path: string }[]).map((d) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['name', 'email', 'phone', 'service', 'message']));
    expect((await request(app).get('/api/v1/admin/website/enquiries')).status).toBe(401);
    expect((await request(app).post('/api/v1/admin/website/image')).status).toBe(401);
  });

  it('OTP verify rejects unknown fields and bad codes', async () => {
    const res = await request(app).post('/api/v1/auth/otp/verify').send({ phone: '9876543210', code: 'abc', role: 'ADMIN' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    const paths = (res.body.error.details as { path: string }[]).map((d) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['code', 'role']));
  });

  it('login with invalid email → VALIDATION_ERROR', async () => {
    const res = await request(app).post('/api/v1/auth/login').send({ email: 'not-an-email', password: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('malformed JSON → BAD_REQUEST', async () => {
    const res = await request(app).post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{"email":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
  });

  it('protected route without token → UNAUTHORIZED', async () => {
    const res = await request(app).get('/api/v1/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('expired access token → TOKEN_EXPIRED (clients refresh and retry)', async () => {
    const token = jwt.sign({ sub: '11111111-1111-4111-8111-111111111111', role: 'USER', typ: 'access' }, process.env.JWT_ACCESS_SECRET!, {
      expiresIn: -60,
      issuer: 'influencer-rewards-api',
    });
    const res = await request(app).get('/api/v1/wallet').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('admin routes without token → UNAUTHORIZED', async () => {
    const res = await request(app).get('/api/v1/admin/dashboard');
    expect(res.status).toBe(401);
  });

  it('tracking redirect with an invalid code → VALIDATION_ERROR', async () => {
    const res = await request(app).get('/c/bad!code');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('sets security headers and CORS for allowed origins only', async () => {
    const ok = await request(app).get('/health').set('Origin', 'http://localhost:3000');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    const bad = await request(app).get('/health').set('Origin', 'https://evil.example');
    expect(bad.status).toBe(403);
    expect(bad.body.error.code).toBe('FORBIDDEN');
  });
});

describe('idempotency middleware', () => {
  function mini() {
    let calls = 0;
    const a = express();
    a.set('json replacer', jsonReplacer);
    a.use(express.json());
    a.post('/pay', idempotency(), (req, res) => {
      calls += 1;
      res.status(201).json({ success: true, data: { n: calls, amount: BigInt(req.body.amount) } });
    });
    a.use(errorHandler);
    return { a, calls: () => calls };
  }

  it('scoped DB keys fit VarChar(80) without truncation collisions', () => {
    const user = '11111111-1111-4111-8111-111111111111';
    const uuidKey = '0d6f3c2e-7b1a-4a8e-9c55-2f4b7e9a1c33';
    expect(scopedIdempotencyKey(user, uuidKey)).toBe(`${user}:${uuidKey}`);
    const longA = 'a'.repeat(50) + 'X'.repeat(14);
    const longB = 'a'.repeat(50) + 'Y'.repeat(14);
    const ka = scopedIdempotencyKey(user, longA);
    const kb = scopedIdempotencyKey(user, longB);
    expect(ka.length).toBeLessThanOrEqual(80);
    expect(ka).not.toBe(kb);
  });

  it('requires the header', async () => {
    const { a } = mini();
    const res = await request(a).post('/pay').send({ amount: 1 });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Idempotency-Key/);
  });

  it('rejects malformed keys', async () => {
    const { a } = mini();
    const res = await request(a).post('/pay').set('Idempotency-Key', 'bad key!').send({ amount: 1 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('replays the stored response for a retried key without re-executing', async () => {
    const { a, calls } = mini();
    const key = '0d6f3c2e-7b1a-4a8e-9c55-2f4b7e9a1c33';
    const first = await request(a).post('/pay').set('Idempotency-Key', key).send({ amount: 500 });
    const second = await request(a).post('/pay').set('Idempotency-Key', key).send({ amount: 500 });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(first.body.data.amount).toBe(500); // BigInt serialised as number
    expect(calls()).toBe(1);
  });
});
