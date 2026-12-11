# Influencer Marketing & Rewards Platform — Backend API

Node.js + Express + TypeScript (strict) + Prisma + PostgreSQL. Money is handled in integer **paise** (INR).
The API contract shared with the web and mobile apps lives in [`../docs/API_CONTRACT.md`](../docs/API_CONTRACT.md);
the live OpenAPI spec is served at **`/docs`** (Swagger UI) and **`/docs.json`**.

| | |
|---|---|
| Base URL | `http://localhost:4000/api/v1` (Android emulator: `http://10.0.2.2:4000/api/v1`) |
| Tracking redirect | `GET http://localhost:4000/c/:code` |
| Health | `GET /health` (liveness), `GET /health/ready` (DB + Redis) |

## Contents

- [Architecture](#architecture)
- [Prerequisites](#prerequisites)
- [Setup on Windows](#setup-on-windows)
- [Setup on Ubuntu](#setup-on-ubuntu)
- [Environment variables](#environment-variables)
- [Database: migrate & seed](#database-migrate--seed)
- [Run](#run)
- [Test, typecheck, lint](#test-typecheck-lint)
- [Deploy](#deploy) — PM2, Docker, Nginx + TLS
- [Money & ledger rules](#money--ledger-rules)
- [Notes for web / mobile clients](#notes-for-web--mobile-clients)

## Architecture

```
src/
  app.ts, server.ts, routes.ts      Express app, process entry, /api/v1 router
  config/env.ts                     zod-validated environment
  lib/                              prisma, redis (optional), logger (pino), storage (local|S3),
                                    fcm (firebase|noop), sms (console|MSG91), jwt, money (pure ledger math)
  middleware/                       auth, requireRole, requirePermission, validate, errorHandler,
                                    idempotency, rateLimit, upload (multer)
  modules/<name>/{routes,controller,service,schema}.ts
     auth users influencers campaigns approvals tracking activities(submissions) evidence rewards
     wallet transactions withdrawals payments notifications analytics fraud admin audit support
  services/                         DTO mappers (contract shapes), system config cache
  jobs/scheduler.ts                 campaign status transitions + auth cleanup (setInterval, Redis lock)
  docs/openapi.ts                   OpenAPI 3 spec (request schemas generated from the zod validators)
prisma/
  schema.prisma, migrations/0001_init, seed.ts
tests/                              vitest + supertest (run without a database)
```

Key design points

- **Ledger**: every wallet mutation runs in `prisma.$transaction` (`withTx`), locks the wallet row with
  `SELECT … FOR UPDATE`, computes the next state with pure functions in `lib/money.ts`, and writes/transitions a
  `wallet_transactions` row with a unique `idempotencyKey` (`sub:<id>`, `wd:<id>`, `wdrev:<id>`, `adj:<user>:<key>`).
  A second credit is impossible: PENDING→COMPLETED transitions are guarded on status and
  `conversions.submission_id` is unique.
- **Budget**: submissions reserve the reward on the campaign budget row (locked `FOR UPDATE`); `409 CONFLICT` if insufficient.
- **Clicks are analytics only.** They are never converted into likes/comments/shares and never credit money.
  Rewards are only paid when an admin approves a submission.
- **Fraud**: click velocity per fingerprint/IP, duplicate evidence (sha256), many accounts per IP, withdrawal soon
  after many approvals → `fraud_flags` (thresholds in `system_configs`).
- **Audit**: every admin action and every money action writes `audit_logs` (money actions inside the same DB transaction).
- **Campaign lifecycle**: `APPROVED → ACTIVE` at `startDate`, `ACTIVE/PAUSED/APPROVED → COMPLETED` after `endDate`,
  applied by the scheduler every minute and on read.
- **Optional infrastructure**: without `REDIS_URL` rate limits/idempotency use memory; without S3 env files go to
  `uploads/` (served at `/uploads`); without Firebase credentials push is a no-op logger; `SMS_PROVIDER=console` logs OTPs.

## Prerequisites

- Node.js **20+** (developed on Node 24) and npm
- PostgreSQL **14+** (16 recommended)
- Optional: Redis 7, Docker, an S3 bucket, a Firebase project, an MSG91 account (DLT-approved OTP template)

## Setup on Windows

```powershell
# 1. PostgreSQL: install from https://www.postgresql.org/download/windows/ (or use Docker Desktop, see below)
#    then create a database (psql from the "SQL Shell" start-menu entry):
#      CREATE USER influencer WITH PASSWORD 'influencer';
#      CREATE DATABASE influencer_rewards OWNER influencer;

# 2. Backend
cd "d:\influncer project\backend"
npm install                      # npm 11+/12 may ask to approve install scripts:
npm install-scripts approve prisma @prisma/client @prisma/engines bcrypt esbuild   # (already recorded in package.json)
Copy-Item .env.example .env      # edit DATABASE_URL, secrets, SEED_ADMIN_*
npx prisma migrate deploy        # create tables
npm run seed                     # reward rules, config, FAQ, super admin
npm run dev                      # http://localhost:4000/docs
```

Quick database with Docker Desktop instead of a local install:

```powershell
cd "d:\influncer project"
docker compose up -d postgres redis
# DATABASE_URL=postgresql://influencer:influencer@localhost:5432/influencer_rewards?schema=public
# REDIS_URL=redis://localhost:6379
```

## Setup on Ubuntu

```bash
# Node 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs build-essential

# PostgreSQL 16 + Redis (Redis optional)
sudo apt-get install -y postgresql redis-server
sudo -u postgres psql -c "CREATE USER influencer WITH PASSWORD 'change-me';"
sudo -u postgres psql -c "CREATE DATABASE influencer_rewards OWNER influencer;"

cd backend
npm ci
cp .env.example .env && nano .env      # set DATABASE_URL, JWT_ACCESS_SECRET, OTP_HASH_SECRET, SEED_ADMIN_*
npx prisma migrate deploy
npm run seed
npm run dev
```

Generate secrets: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`

## Environment variables

Every variable is documented in [`.env.example`](.env.example) and validated by `src/config/env.ts`.
The essentials:

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `JWT_ACCESS_SECRET` | yes | ≥ 32 chars, signs 15-minute access tokens |
| `OTP_HASH_SECRET` | yes | ≥ 16 chars, HMAC key for OTP hashes |
| `CORS_ORIGINS` | prod | Comma-separated browser origins (web app, admin) |
| `API_PUBLIC_URL` | prod | Public URL of this API (upload URLs, docs) |
| `PUBLIC_LINK_BASE` | prod | Web app URL; campaign links are `{PUBLIC_LINK_BASE}/campaign/{code}` |
| `REDIS_URL` | multi-instance | Shared rate limits / idempotency / scheduler lock |
| `SMS_PROVIDER`, `MSG91_AUTH_KEY`, `MSG91_TEMPLATE_ID` | prod | Real OTP delivery |
| `OTP_DEV_MODE` | dev | Returns `devCode` from `/auth/otp/request` when not in production |
| `S3_*` | optional | Object storage instead of local `uploads/` |
| `FIREBASE_*` | optional | Push notifications |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_ADMIN_PHONE` | seed | Super admin created by `npm run seed` |

## Database: migrate & seed

```bash
npx prisma migrate deploy   # apply prisma/migrations (production & CI)
npm run prisma:migrate      # `prisma migrate dev` — create new migrations while developing
npm run seed                # idempotent; never overwrites existing config values / reward rules
npm run prisma:studio       # browse data
```

The seed creates **only reference data**: a reward rule for every `ActivityType`, default `system_configs`
(`withdrawal.minPaise=10000`, `withdrawal.maxPaisePerDay`, `withdrawal.maxOpenRequests`, fraud thresholds,
`support.faq`, `support.contact`) and the super admin from `SEED_ADMIN_*`. No demo users or campaigns.

## Run

```bash
npm run dev      # tsx watch, pretty logs
npm run build    # compile to dist/
npm start        # node dist/server.js
```

## Test, typecheck, lint

```bash
npm test               # vitest: money/ledger, OTP, JWT, validation, click uniqueness, HTTP smoke tests
npx tsc --noEmit       # strict typecheck
npm run lint           # eslint
npx prisma validate
```

The test suite does not need PostgreSQL or Redis: ledger and click logic are exercised against an in-memory
transaction double, and HTTP tests only hit paths that are answered before any query (validation, auth, routing, docs).

## Deploy

### Option A — PM2 on Ubuntu

```bash
sudo npm i -g pm2
cd /srv/influencer/backend
npm ci && npm run build && npx prisma migrate deploy && npm run seed
NODE_ENV=production pm2 start ecosystem.config.cjs --env production
pm2 save && pm2 startup systemd      # follow the printed command
pm2 logs influencer-api
```

`ecosystem.config.cjs` runs 2 cluster instances; set `REDIS_URL` so all instances share rate limits,
idempotency records and the scheduler lock. Set `UPLOAD_DIR` to a persistent path (or use S3).

### Option B — Docker Compose

From the repository root:

```bash
cp backend/.env.example backend/.env    # set secrets; DATABASE_URL/REDIS_URL are overridden by compose
docker compose up -d --build            # postgres:16, redis:7, backend (runs `prisma migrate deploy` on start)
docker compose exec backend npx tsx prisma/seed.ts
docker compose logs -f backend
```

The image is a multi-stage build (`backend/Dockerfile`) running as the non-root `node` user with a `/health`
healthcheck. Uploaded files persist in the `uploads` volume.

### Nginx reverse proxy with TLS

```nginx
# /etc/nginx/sites-available/api.example.com
server {
    listen 80;
    server_name api.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name api.example.com;

    ssl_certificate     /etc/letsencrypt/live/api.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.example.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;

    client_max_body_size 20m;          # 3 evidence images × 5 MB + fields

    location / {
        proxy_pass         http://127.0.0.1:4000;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

```bash
sudo apt-get install -y nginx certbot python3-certbot-nginx
sudo ln -s /etc/nginx/sites-available/api.example.com /etc/nginx/sites-enabled/
sudo certbot --nginx -d api.example.com     # obtains + auto-renews certificates
sudo nginx -t && sudo systemctl reload nginx
```

Keep `TRUST_PROXY=1` (one proxy hop) so rate limiting and fraud checks see the real client IP, and set
`API_PUBLIC_URL=https://api.example.com`.

### Production checklist

- `NODE_ENV=production`, strong `JWT_ACCESS_SECRET` / `OTP_HASH_SECRET` (startup fails on placeholder secrets)
- `SMS_PROVIDER=msg91` with a DLT-approved template (`OTP_DEV_MODE` is ignored in production)
- `CORS_ORIGINS` lists only your web/admin origins
- `REDIS_URL` when running more than one instance
- S3 (or a persistent volume) for uploads; PostgreSQL backups (e.g. daily `pg_dump`)

## Money & ledger rules

| Event | Campaign budget | Wallet | Ledger (`wallet_transactions`) |
|---|---|---|---|
| Submission created | `reserved += reward` (409 if insufficient) | `pending += reward` | CREDIT/REWARD **PENDING** `sub:<id>` |
| Submission approved | `reserved → spent` | `pending → available`, `lifetimeEarned +=` | `sub:<id>` → **COMPLETED**; `conversions` row |
| Submission rejected | reserve released | `pending −=` | `sub:<id>` → **REVERSED** |
| Withdrawal requested | — | `available → locked` | DEBIT/WITHDRAWAL **PENDING** `wd:<id>` |
| Withdrawal paid | — | `locked −=` | `wd:<id>` → **COMPLETED**; payment SUCCESS |
| Withdrawal rejected | — | `locked → available` | `wd:<id>` → **REVERSED** + CREDIT/WITHDRAWAL_REVERSAL `wdrev:<id>` |
| Admin adjustment | — | `available ±=` | CREDIT/DEBIT ADJUSTMENT `adj:<userId>:<Idempotency-Key>` |

`balanceAfterPaise` on a ledger row is the wallet's **available** balance after the change.

## Notes for web / mobile clients

- Envelopes, error codes and shapes follow `docs/API_CONTRACT.md` exactly. Validation errors are HTTP 400 with
  `error.code = "VALIDATION_ERROR"` and `error.details = [{ path, message, code }]`.
- On `401` with `error.code = "TOKEN_EXPIRED"` call `POST /auth/refresh` once and retry. Refresh tokens rotate; a
  refresh token reused more than 30 s after rotation revokes all of that user's sessions.
- Send `Idempotency-Key: <uuid>` on `POST /submissions`, `POST /withdrawals`, `POST /admin/wallets/:userId/adjust`.
  A retried request with the same key returns the original response (`Idempotent-Replayed: true`).
- `POST /submissions` is `multipart/form-data` with field `files` (or `files[]`), up to 3 JPG/PNG/WEBP images ≤ 5 MB.
- Campaign `reelUrl` must be an `https://instagram.com/...` URL (it is the target of the public `/c/:code` redirect).
- Additive endpoints (not in the contract, safe to ignore): `GET /rewards/rules` (reward limits for the campaign
  builder), `GET /evidence/:id`. Admin withdrawal responses additionally include the full `accountNumber` (needed
  to make the payout) and `payments[]`.
