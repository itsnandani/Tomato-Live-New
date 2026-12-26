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
- **M6 — Payments & Webhooks**: Provider-independent payment records (never stores card numbers, CVV, expiry, or PANs), raw-body HMAC-SHA256 webhook verification (`crypto.timingSafeEqual`), idempotent `webhook_events` deduplication (`UNIQUE(provider, event_id)`), safe state transitions, and dev-only mock webhook simulation.
- **M7 — AI Customer Support**: Queries the real PostgreSQL database strictly scoped to the authenticated customer, classifies delays (`ON_TIME`, `SLIGHT_DELAY`, `MODERATE_DELAY`, `SEVERE_DELAY`), integrates with any OpenAI-compatible provider via env vars, and falls back deterministically to grounded DB answers when no API key is set.
- **Swagger / OpenAPI**: Interactive documentation served at `/api-docs` and `/docs` (raw OpenAPI JSON at `/api-docs.json` and `/docs.json`).
- **Frontend (React + Vite)**: Responsive Customer, Restaurant, and Rider dashboards wired to live backend APIs and Socket.IO.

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
│   │   ├── middleware/      # auth, validate, errorHandler, asyncHandler
│   │   ├── queues/          # BullMQ dispatch queue
│   │   ├── routes/          # Express route definitions
│   │   ├── services/        # Core domain business logic & state machine
│   │   ├── sockets/         # JWT-secured Socket.IO server & room guards
│   │   ├── utils/           # crypto, geo, errors, logger, migrate, seed
│   │   ├── validators/      # Zod request schemas & metadata sanitizer
│   │   ├── workers/         # BullMQ dispatch worker & sweep jobs
│   │   ├── app.js           # Express app assembly
│   │   └── server.js        # HTTP + Socket.IO + Redis + Worker bootstrap
│   ├── scripts/
│   │   └── simulate-dispatch.js # Reproducible G2 200-order / 100-rider simulator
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
- **Main backend Jest run** (`npm test`, local PostgreSQL 18; local Redis stopped):
  - **Test suites:** `17 passed`, `1 skipped`, `0 failed` (`18` total)
  - **Tests:** `140 passed`, `5 skipped`, `0 failed` (`145` total)
  - **Skipped tests:** `backend/tests/redis-bullmq.test.js` (`5` tests genuinely skipped via `test.skip` when local Redis on `localhost:6379` is stopped — **not** counted as passed in the main run).
- **Separate Redis/BullMQ integration run** (`npm test -- tests/redis-bullmq.test.js`, executed separately against local WSL Redis on `127.0.0.1:6379`):
  - **Test suites:** `1 passed`, `0 failed` (`1` total)
  - **Tests:** `5 passed`, `0 failed`, `0 skipped` (`5` total)
- **Combined across both runs:** `145 passed`, `5 skipped`, `0 failed` (`150` test executions across the two runs). All 18 unique test suites passed across the main run and separate Redis/BullMQ run; the main run had 1 skipped suite.
- **Frontend production build** (`cd frontend && npm run build`):
  - **PASS** (`vite build`, `83` modules transformed). Note: `frontend/package.json` currently has no `lint` or component test runner configured.
- **Local G2 dispatch simulation** (`npm run simulate:dispatch -- --in-process`, earlier pre-`2efc3d3` run — not rerun on `4074898`):
  - `200/200` orders assigned across `100` riders in `11.65s` total (`0` double assignments, `0` capacity violations, `6` transient `RIDER_CAPACITY_EXCEEDED` conflicts released & reassigned). Validates local correctness/latency only — **not** 50,000 orders/day production capacity.

---

## Known Limitations & Disclosures

- **Mock payments only:** Production uses `PAYMENT_PROVIDER=mock` (`ALLOW_MOCK_PAYMENT_SIMULATION=true`). Raw-body HMAC-SHA256 webhook verification, replay protection, and idempotency are implemented, but **no real payment gateway or real money processing** occurs.
- **Free-tier evaluation hosting:** Deployed on Vercel, Render Free, Neon PostgreSQL, and Upstash Redis for evaluation/demo — **not** load-tested for 50,000 orders/day. See [ARCHITECTURE.md](ARCHITECTURE.md#trade-offs-and-scaling-limitations) for horizontal scaling requirements.
- **Rider GPS cadence:** The browser-based React Rider Console sends adaptive **Socket.IO-first** GPS heartbeats (`rider:location_update` with automatic HTTP `POST /api/riders/location` fallback when disconnected, rejected, or timed out): every **5 seconds** during active delivery (`ASSIGNED`, `PICKED_UP`, `OUT_FOR_DELIVERY`) and every **25 seconds** while idle and `Available`. Heartbeats pause when the browser tab is hidden and trigger an immediate recovery ping when visibility returns. This is browser-based GPS — **native mobile background GPS is not implemented**.
- **Eval provisioning disabled by default:** `POST /api/eval/actors` returns `404 EVAL_DISABLED` unless `ENABLE_EVAL_ACTORS=true` is explicitly set during automated evaluation.
- **Historical BullMQ failed count (as of 2026-12-26):** Live `/health` retains `51` historical failed jobs from an earlier resolved `DATABASE_URL` incident on `2026-12-25` (`removeOnFail: 200`); `failed` has not increased since the fix.
- **In-memory single-instance primitives:** Rate limiting and the SSE subscriber hub are in-memory per process; multi-instance production requires Redis-backed shared stores.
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
| `AI_PROVIDER_API_KEY` | Optional | Enables OpenAI-compatible LLM replies; falls back safely to grounded DB responses when empty |
| `AI_PROVIDER_BASE_URL` | Optional | Defaults to `https://api.openai.com/v1` |
| `AI_MODEL` | Optional | Defaults to `gpt-4o-mini` |
