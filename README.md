# Tomato Live (New)

A completely fresh, independent full-stack food delivery platform built from scratch for the **AccioJob India AI Open Round 2 Backend Software Engineer** assignment.

> Built in an isolated directory (`Tomato-Live-New`) with a dedicated PostgreSQL database (`tomato_live_new`). No files, tables, or logic from any prior project were reused or modified.

---

## Features Implemented

- **M1 — Authentication & RBAC**: Customer, Restaurant, Rider, and Admin role support (`002_add_admin_role.sql`; public signup cannot create `admin`), bcrypt password hashing, JWT authentication, Zod validation, role-based access control.
- **M2 — Order Management**: Server-side total calculation, menu price snapshots, `Idempotency-Key` duplicate prevention (with payload-hash mismatch `409 Conflict`), strict state machine transitions per role, ownership enforcement, full audit history (`order_history`).
- **M3 — Rider Location**: GPS coordinate validation, PostgreSQL time-series trail (`rider_locations`), latest-coord denormalization on `riders`, Redis TTL caching (60s), and offline detection sweep after 60 seconds of inactivity.
- **M4 — Dispatch Engine**: Haversine nearest-rider selection, capacity enforcement (`active_order_count < max_active_orders`), partial unique index guaranteeing at most one `PENDING` offer per order, 30-second offer TTL, transactional accept/reject (`SELECT ... FOR UPDATE`), timeout expiry, automatic reassignment, and BullMQ background workers.
- **M5 — Live Tracking (Socket.IO + SSE Fallback)**: JWT-authenticated Socket.IO primary tracking (`order:<id>` room authorization, live rider GPS, status, payment, and dynamic Haversine ETA updates) with automatic authenticated `fetch`-based SSE fallback (`GET /api/orders/:id/track`, strict `Authorization: Bearer` header, strict `orderId` validation, event deduplication, exponential backoff, and non-retrying `sse-error` pause handling on fatal `401`/`403`/`404` responses).
- **M6 — Payments & Webhooks**: Provider-independent payment records (never stores card numbers, CVV, expiry, or PANs), raw-body HMAC-SHA256 webhook verification (`crypto.timingSafeEqual`), idempotent `webhook_events` deduplication (`UNIQUE(provider, event_id)`), safe state transitions, dev-only mock webhook simulation, and **Razorpay Checkout** integration (`GET /api/payments/config`, `createRazorpayOrder`, `POST /api/payments/orders/:orderId/verify` timing-safe `order_id|payment_id` verification, lazy `checkout.js` in `OrderTracker.jsx`, webhook normalization with dedicated `RAZORPAY_WEBHOOK_SECRET`, strict `503 RAZORPAY_NOT_CONFIGURED` fail-closed when keys are unset).
- **M7 — AI Customer Support**: Queries the real PostgreSQL database strictly scoped to the authenticated customer, classifies delays (`ON_TIME`, `SLIGHT_DELAY`, `MODERATE_DELAY`, `SEVERE_DELAY`), integrates with any OpenAI-compatible provider via env vars, and falls back deterministically to grounded DB answers when no API key is set.
- **Admin Dashboard & RBAC APIs**: Dedicated responsive Admin Console (`/api/admin/stats`, `/orders`, `/customers`, `/restaurants`, `/riders`) protected by strict `admin` role middleware with masked emails, search/filter controls, and live order monitoring.
- **Production Hardening (Multi-Instance Ready)**: Shared Redis-backed rate limiting & login brute-force protection (`RedisRateLimitStore` atomic Lua `INCR+PEXPIRE+PTTL`, graceful bounded in-memory fallback, `429 LOGIN_RATE_LIMITED`), Socket.IO Redis adapter (`@socket.io/redis-adapter`), multi-instance SSE Redis Pub/Sub (`tomato:order_events` with self-echo suppression), and automatic BullMQ worker/scheduler/adapter/SSE recovery when Redis disconnects or is unavailable at boot.
- **Swagger / OpenAPI**: Interactive documentation served at `/api-docs` and `/docs` (raw OpenAPI JSON at `/api-docs.json` and `/docs.json`).
- **Frontend (React + Vite)**: Responsive Customer, Restaurant, Rider, and Admin dashboards wired to live backend APIs and Socket.IO/SSE.

---

## Folder Structure

```text
Tomato-Live-New/
├── backend/
│   ├── migrations/
│   │   ├── 001_initial_schema.sql
│   │   └── 002_add_admin_role.sql
│   ├── src/
│   │   ├── config/          # env, db, redis, swagger
│   │   ├── controllers/     # HTTP route handlers
│   │   ├── middleware/      # auth, validate, errorHandler, asyncHandler, rateLimiters
│   │   ├── queues/          # BullMQ dispatch queue
│   │   ├── routes/          # Express route definitions
│   │   ├── services/        # Core domain business logic & state machine
│   │   ├── sockets/         # JWT-secured Socket.IO server, Redis adapter & SSE Pub/Sub hub
│   │   ├── utils/           # crypto, geo, errors, logger, migrate, seed
│   │   ├── validators/      # Zod request schemas & metadata sanitizer
│   │   ├── workers/         # BullMQ dispatch worker & sweep jobs
│   │   ├── app.js           # Express app assembly
│   │   └── server.js        # HTTP + Socket.IO + Redis + Worker bootstrap
│   ├── scripts/
│   │   ├── simulate-dispatch.js # Reproducible G2 200-order / 100-rider simulator
│   │   └── load-test-50k.js     # Reproducible 50k/day local load-test harness
│   ├── tests/               # Unit + end-to-end integration tests
│   ├── .env.example
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── components/      # Navbar, OrderTracker, SupportChat, CustomerProfile
│   │   ├── context/         # AuthContext
│   │   ├── hooks/           # useSocket
│   │   ├── pages/           # AuthPage, Customer, Restaurant, Rider Dashboards
│   │   ├── services/        # api.js, socket.js, cuisineMedia.js, deliveryGeo.js, riderHeartbeat.js, riderOffers.js, orderTracking.js
│   │   ├── App.jsx
│   │   ├── main.jsx
│   │   └── styles.css
│   ├── .env.example
│   ├── index.html
│   ├── vite.config.js
│   └── package.json
├── docker-compose.yml       # Optional fresh Postgres 16 + Redis 7
├── ARCHITECTURE.md
└── README.md
```

---

## Live Deployment Status

> See [DEPLOYMENT.md](DEPLOYMENT.md) for the complete free-tier deployment guide (Neon PostgreSQL + Upstash Redis + Render Free + Vercel Free).

- **GitHub**: https://github.com/itsnandani/Tomato-Live-New
- **Frontend (Vercel)**: https://tomato-live-new.vercel.app/
- **Backend (Render Free)**: https://tomato-live-backend-p141.onrender.com
- **Swagger UI**: https://tomato-live-backend-p141.onrender.com/api-docs (alias: `/docs`; raw JSON: `/api-docs.json`, `/docs.json`)
- **API Health**: https://tomato-live-backend-p141.onrender.com/health

**Production stack & notes:**
- **Database**: PostgreSQL hosted on **Neon**.
- **Redis & Queues**: Redis hosted on **Upstash** (backing BullMQ dispatch queues/workers and token revocation).
- **AI Support**: Uses **Gemini** via the OpenAI-compatible API (`AI_PROVIDER_BASE_URL` / `AI_MODEL`), grounded in live order data with deterministic INR formatting and safe database-backed fallback if the provider is unavailable.
- **Payments**: Currently configured with the **`mock`** payment provider (`PAYMENT_PROVIDER=mock`) for demo/testing. Signed HMAC-SHA256 webhook verification, replay protection, and idempotency are implemented, but **no real payment processing** occurs.

---

## Local Development Setup

### 1. Prerequisites
- Node.js `>= 18`
- PostgreSQL `>= 14` (dedicated database named `tomato_live_new`)
- Redis `>= 6` (optional in dev; BullMQ & location TTL cache activate automatically when reachable)

### 2. Optional: Start fresh PostgreSQL & Redis with Docker
```bash
docker compose up -d
```
This runs PostgreSQL on `localhost:5433` (or change to `5432`) and Redis on `localhost:6379` exclusively for `tomato_live_new`.

### 3. Database Setup (without Docker)
Create a brand-new dedicated database (do NOT touch any old database):
```sql
CREATE DATABASE tomato_live_new;
```

### 4. Backend Setup
```bash
cd backend
cp .env.example .env
# Edit .env with your DATABASE_URL, REDIS_URL, JWT_SECRET, PAYMENT_WEBHOOK_SECRET
npm install
npm run migrate
npm run seed          # Dev: demo customer, restaurants, menus, riders (production/showcase mode: 9 restaurants, 53 items, owners disabled)
npm run dev           # Starts API + Socket.IO on http://localhost:5001
```

Swagger UI: `http://localhost:5001/api-docs`  
Health Check: `http://localhost:5001/health`

### 5. Frontend Setup
```bash
cd frontend
cp .env.example .env
npm install
npm run dev           # Starts Vite UI on http://localhost:5173
```

### 6. Seeded Demo Accounts — Local Development Only (password: `DemoPass@123`)
> These credentials are created **only** in local development seed mode (`NODE_ENV=development`). Production showcase mode (`NODE_ENV=production` or `SEED_DEMO_MODE=showcase`) inserts **9** showcase restaurants and **53** menu items with `users.is_active = FALSE` and random unprinted bcrypt hashes, and creates **zero** demo customer or rider accounts.

- Customer: `customer@tomatolive.dev`
- Restaurant: `spicegarden@tomatolive.dev`, `trattoria@tomatolive.dev`, `dakshin@tomatolive.dev`, `lanternwok@tomatolive.dev`, `nizamroyal@tomatolive.dev`, `ballygunge@tomatolive.dev`, `crunchcraft@tomatolive.dev`, `chaatbazaar@tomatolive.dev`, `velvetcrumb@tomatolive.dev`
- Rider: `rider1@tomatolive.dev`, `rider2@tomatolive.dev`

---

## Running Automated Tests

```bash
cd backend
npm test
```

Unit tests (`orderState`, `geo`, `crypto-payment`, `support`, `simulate-dispatch`) run standalone without any DB.
Integration tests execute automatically when `DATABASE_URL` points to a running `tomato_live_new` PostgreSQL instance.

### Latest Verified Test Results
- **Full backend Jest suite with Redis enabled** (`npm test`, local PostgreSQL 18 + local WSL Redis on `127.0.0.1:6379`, exit code `0`):
  - **Test suites:** `19 passed`, `0 failed`, `0 skipped` (`19` total)
  - **Tests:** `161 passed`, `0 failed`, `0 skipped` (`161` total)
  - Includes `tests/redis-bullmq.test.js` (`5/5` passed), `tests/production-hardening.test.js` (`14/14` passed, including real Redis Lua rate limiting, PostgreSQL native Razorpay webhook HMAC/idempotency, and full stub-HTTP Razorpay Checkout E2E: config, initiate, verify, fail, capture, duplicate, refund), `tests/admin-role.test.js`, `tests/dispatch-race.test.js`, and `tests/rider-heartbeat-dispatch.test.js`.
- **Two-instance live backend verification** (3 real `server.js` processes on `:5511`, `:5512`, `:5513` with local PostgreSQL + WSL Redis, exit code `0`):
  - Shared Redis-backed login rate limiting: 6× `401` on Instance A + 4× `401` on Instance B → `429 LOGIN_RATE_LIMITED` on both A and B.
  - Cross-instance Socket.IO Redis adapter & SSE Redis Pub/Sub: order mutation (`CONFIRMED`) on Instance A delivered exactly `1` `order:status_updated` event to both the Socket.IO client and authenticated SSE client on Instance B (`0` duplicates).
  - BullMQ startup-outage recovery: Instance C booted against closed port `6399` serving HTTP `200` (`redis: unavailable`, `bullmq: unavailable`), then automatically recovered to `redis: ok`, `bullmq: ok` (dispatch worker started) when the Redis TCP proxy opened.
- **Frontend production build** (`cd frontend && npm run build`):
  - **PASS** (`vite build`, `84` modules transformed). Note: `frontend/package.json` currently has no `lint` or component test runner configured.
- **Local G2 dispatch simulation** (`node backend/scripts/simulate-dispatch.js --in-process --orders=200 --riders=100`):
  - **PASS:** `200/200` orders created and assigned across `100` riders in `12.05s` total (`dispatchPhaseMs: 3405.9`, `createOrder p95: 55.05ms`, `acceptOffer p95: 37.1ms`, `0` double assignments, `0` capacity violations, `0` failures).
- **Local 50k/day burst load test** (`node backend/scripts/load-test-50k.js --orders=500 --riders=260 --capacity=2 --concurrency=15 --with-redis`, single-node local PostgreSQL + WSL Redis):
  - **PASS:** `500/500` created and assigned in `11.50s` (`43.48 orders/sec` vs `0.58` daily avg / `2.78` peak / `5.56` 2× burst for 50k/day), `0` errors, `0` double assignments, `0` capacity violations, `queueLag` drained to `waiting: 0, active: 0, delayed: 0, failed: 0`.
  - Latencies: `createOrder` (`p50=62.79ms`, `p95=94.26ms`, `p99=160.17ms`), `statusTransition` (`p50=58.34ms`, `p95=100.31ms`, `p99=113.38ms`), `acceptOffer` (`p50=63.97ms`, `p95=84.9ms`, `p99=94.05ms`).
- **Local 2-instance mixed-traffic profile test** (`node backend/scripts/load-test-50k.js --orders=150 --riders=100 --capacity=2 --concurrency=12 --instances=2 --mode=profile --include-mixed-traffic --with-redis`, 2 real `server.js` processes + local PostgreSQL + WSL Redis):
  - **PASS:** `150/150` created & assigned (`Wave 1: 148`, `Wave 2: 2` reassigned), **`1,552` total HTTP requests, `0` errors (`0%`)**, `0` double assignments, `0` capacity violations.
  - Phases: `ramp-up` (`30` orders, target `1.5` → achieved **`1.55 rps`**, `create p95=80.45ms`), `peak-hour` (`75` orders, target `2.78` → achieved **`2.80 rps`**, `create p95=82.16ms`), `burst-2x` (`45` orders, target `5.56` → achieved **`5.63 rps`**, `create p95=83.41ms`).
  - Endpoint latencies: `createOrder` (`p50=23.39ms`, `p95=82.16ms`, `p99=89.62ms`), `statusTransition` (`p50=9.70ms`, `p95=18.34ms`, `p99=21.92ms`), `acceptOffer` (`p50=39.02ms`, `p95=69.53ms`, `p99=305.01ms`), `riderGps` (`p50=10.19ms`, `p95=18.15ms`, `p99=21.23ms`), `trackingRead` (`p50=6.39ms`, `p95=9.09ms`, `p99=13.36ms`), `paymentWebhook` (`p50=5.09ms`, `p95=7.45ms`, `p99=18.19ms`).
  - DB connections (`pg_stat_activity`, `56` samples): `maxTotal=22`, `maxActive=5`, `avgTotal=14.3`; queue `waiting=0, active=0, failed=0`.
  - **Important disclaimer:** Local benchmarks validate correctness, concurrency, and local latency only — **not** certified cloud throughput for 50,000 orders/day. Use [docker-compose.staging.yml](docker-compose.staging.yml) on dedicated staging infrastructure for full 50k/day cloud certification.

---

## Known Limitations & Disclosures

- **Mock payments active; Razorpay sandbox BLOCKED pending credentials:** Production currently uses `PAYMENT_PROVIDER=mock` (`ALLOW_MOCK_PAYMENT_SIMULATION=true`). Native **Razorpay** Orders API and webhook normalization are implemented and fail closed (`503 RAZORPAY_NOT_CONFIGURED`) when keys are missing. To activate live/sandbox Razorpay payments, set `PAYMENT_PROVIDER=razorpay`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` (optional: `RAZORPAY_API_BASE_URL`, `RAZORPAY_TIMEOUT_MS`).
- **Free-tier evaluation hosting:** Deployed on Vercel, Render Free, Neon PostgreSQL, and Upstash Redis for evaluation/demo — **not** load-tested on cloud infrastructure for 50,000 orders/day. See [ARCHITECTURE.md](ARCHITECTURE.md#trade-offs-and-scaling-limitations) for horizontal scaling requirements.
- **Rider GPS cadence:** The browser-based React Rider Console sends adaptive **Socket.IO-first** GPS heartbeats (`rider:location_update` with automatic HTTP `POST /api/riders/location` fallback when disconnected, rejected, or timed out, omitting `isAvailable`): every **5 seconds** during active delivery (`ASSIGNED`, `PICKED_UP`, `OUT_FOR_DELIVERY`) and every **25 seconds** while idle and `Available`. Heartbeats pause when the browser tab is hidden and trigger an immediate recovery ping when visibility returns. This is browser-based GPS — **native mobile background GPS is not implemented**.
- **Eval provisioning disabled by default:** `POST /api/eval/actors` returns `404 EVAL_DISABLED` unless `ENABLE_EVAL_ACTORS=true` is explicitly set during automated evaluation.
- **Historical BullMQ failed count (as of 2026-12-26):** Live `/health` retains `51` historical failed jobs from an earlier resolved `DATABASE_URL` incident on `2026-12-25` (`removeOnFail: 200`); `failed` has not increased since the fix.
- **Graceful single-instance degradation:** Shared rate limiting, Socket.IO adapter, and SSE Pub/Sub are Redis-backed when Redis is available and gracefully degrade to per-process in-memory operation during transient Redis outages (with automatic reconnect and BullMQ worker recovery).
- **Dependency audit (`npm audit --omit=dev`):** Frontend has `0` vulnerabilities. Backend reports `3` moderate transitive advisories (`cron-parser` and `semver` under `bullmq`; `0` high/critical). Tomato Live uses fixed `every` interval schedulers, not user-supplied cron strings.

---

## AI Usage Disclosure

AI coding assistants were used to assist with development, debugging, code review, test authoring, and documentation drafting. All code, architecture decisions, security checks, and deployment configurations remain the responsibility of the developer, who must understand and be able to explain every submitted component.

---

## Environment Variables (External Credentials)

| Variable | Required | Notes |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Dedicated `tomato_live_new` PostgreSQL connection string |
| `REDIS_URL` | Optional | Enables BullMQ dispatch worker & 60s rider TTL cache |
| `JWT_SECRET` | Yes (prod) | Strong random secret (min 32 chars) |
| `PAYMENT_WEBHOOK_SECRET` | Yes (prod) | HMAC-SHA256 secret shared with payment provider |
| `PAYMENT_PROVIDER` | Optional | `mock` (default), `stripe`, `razorpay`, or `custom` |
| `RAZORPAY_KEY_ID` | For Razorpay | Public Razorpay Key ID (required when `PAYMENT_PROVIDER=razorpay`) |
| `RAZORPAY_KEY_SECRET` | For Razorpay | Razorpay Key Secret (never exposed to clients or logs) |
| `RAZORPAY_WEBHOOK_SECRET` | For Razorpay | Dedicated HMAC secret for `x-razorpay-signature` webhook verification |
| `RAZORPAY_API_BASE_URL` | Optional | Defaults to `https://api.razorpay.com/v1` |
| `RAZORPAY_TIMEOUT_MS` | Optional | Defaults to `10000` |
| `AI_PROVIDER_API_KEY` | Optional | Enables OpenAI-compatible LLM replies; falls back safely to grounded DB responses when empty |
| `AI_PROVIDER_BASE_URL` | Optional | Defaults to `https://api.openai.com/v1` |
| `AI_MODEL` | Optional | Defaults to `gpt-4o-mini` |
