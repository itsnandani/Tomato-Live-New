# Tomato Live — System Architecture

## High-Level Overview

```text
React + Vite Frontend (Customer / Restaurant / Rider)
        │  REST (HTTPS/JSON + JWT + Idempotency-Key)
        │  WebSocket (Socket.IO + JWT handshake) + authenticated SSE fallback (GET /api/orders/:id/track)
        ▼
Express.js API & Socket.IO Server (backend/src)
        ├── Auth & RBAC Middleware (JWT + bcryptjs)
        ├── Zod Request Validators
        ├── Domain Services (Orders, Riders, Dispatch, Payments, AI Support, ETA)
        ├── PostgreSQL (tomato_live_new) — Source of truth + transactions + locks
        └── Redis + BullMQ — 30s offer timeout jobs, offline rider sweep, GPS TTL cache
```

## Database Design (12 Core Tables + Migrations Ledger)

1. `users` — unified identity table (`customer | restaurant | rider | admin`, with `admin` added non-destructively by `002_add_admin_role.sql`) with unique lowercase email and `is_active` flag.
2. `customers` — default delivery address and coordinates (`1:1` with `users`).
3. `restaurants` — venue profile, coordinates, open state, prep time SLA (`1:1` with `users`).
4. `riders` — vehicle metadata, online/available flags, latest GPS coords, capacity counters (`active_order_count <= max_active_orders` CHECK constraint).
5. `menu_items` — restaurant catalog items with integer `price_cents`.
6. `orders` — lifecycle state, payment status, monetary breakdown in cents, `idempotency_key` + `request_hash`, optimistic `version`, partial unique index `(customer_id, idempotency_key)`.
7. `order_items` — immutable snapshots of item name and unit price at order time.
8. `order_history` — append-only audit trail of every status transition with actor role and note.
9. `rider_locations` — time-series GPS breadcrumb trail indexed on `(rider_id, recorded_at DESC)`.
10. `dispatch_offers` — 30-second offers with partial unique index ensuring **at most one `PENDING` offer per order**.
11. `payments` — provider-independent payment state (`PENDING|AUTHORIZED|CAPTURED|FAILED|REFUNDED`). Explicitly forbids card numbers/CVV/PAN storage.
12. `webhook_events` — idempotent log keyed by `UNIQUE(provider, event_id)`, storing signature validity and SHA-256 payload hash.

## Order State Machine

```text
PLACED -> CONFIRMED -> PREPARING -> READY_FOR_PICKUP -> DISPATCHING -> ASSIGNED -> PICKED_UP -> OUT_FOR_DELIVERY -> DELIVERED
   \         \            \              \                  \             \
    +---------+------------+--------------+------------------+-------------+--> CANCELLED
```

Transitions are strictly gated by both graph validity and actor role (`customer`, `restaurant`, `rider`, `admin`, `system`).

## Data Flow

### 1. Order Lifecycle & Live Dispatch Flow

```text
Customer (POST /api/orders + Idempotency-Key)
  └─▶ PostgreSQL transaction: idempotency check → delivery-radius check (MAX_DELIVERY_RADIUS_KM)
      → snapshot order_items → insert orders (PLACED) + order_history
  └─▶ Restaurant advances PLACED → CONFIRMED → PREPARING → READY_FOR_PICKUP
  └─▶ Auto-dispatch (dispatchOrder) runs in DB transaction:
      → locks orders row → finds nearest eligible rider (Haversine LIMIT 1 FOR UPDATE SKIP LOCKED)
      → inserts dispatch_offers (PENDING, 30s expires_at)
      → enqueues BullMQ delayed job offer-timeout-<offerId> (30s)
      → emits Socket.IO dispatch:offer to room rider:<riderId>
  └─▶ Rider discovers offer (Socket.IO push + 5s visible-tab polling fallback)
      → POST /api/dispatch/offers/:offerId/accept (or /api/riders/:id/offers/:offerId/accept)
      → transaction locks offer + order + rider → checks expiry & capacity → assigns order (ASSIGNED)
      → cancels delayed timeout job → emits dispatch:assigned & order:status_updated
  └─▶ Rider sends GPS pings (POST /api/riders/location or /:id/location)
      → updates riders latest coords + inserts rider_locations history + refreshes 60s Redis TTL
      → broadcasts order:rider_location & recomputed order:eta_updated to Socket.IO + SSE subscribers
  └─▶ Rider progresses ASSIGNED → PICKED_UP → OUT_FOR_DELIVERY → DELIVERED
```

### 2. Payment Webhook Flow

```text
Customer initiates payment (POST /api/payments/orders/:orderId/initiate)
  └─▶ Payment provider (currently mock) posts signed event to POST /api/payments/webhook[/:provider]
  └─▶ Express preserves exact raw bytes (req.rawBody)
  └─▶ HMAC-SHA256 verification (X-Signature: t=<unix>,v1=<hex>, ±300s replay window, timingSafeEqual)
  └─▶ Provider binding + exact INR major/minor amount validation against payments.amount_cents
  └─▶ Atomic webhook_events insert (UNIQUE(provider, event_id); payload_hash mismatch → 409)
  └─▶ Updates payments + orders.payment_status inside transaction → emits payment:updated
```

### 3. AI Customer Support Flow

```text
Customer calls POST /api/support/ask (or /api/support/chat) with JWT
  └─▶ Queries PostgreSQL strictly scoped to customer_id (orders + restaurants + riders + payments)
  └─▶ Computes live ETA (eta.service.js) and deterministic delay classification from created_at
  └─▶ Builds verified orderContext (currency INR / ₹, totalFormatted, status, riderName, minutesOverdue)
  └─▶ Calls configured OpenAI-compatible provider (Gemini in production) with grounded system prompt
  └─▶ Post-checks output: sanitizes hallucinated USD symbols for INR orders, rejects contradictory delay claims
  └─▶ Returns LLM reply (source: "llm") or deterministic DB-grounded fallback (source: "grounded-fallback")
```

## Rider GPS Ingestion

- **Target design cadence:** A ping interval of every **5 seconds** is the target cadence for actively moving rider apps.
- **Current web dashboard behavior:** The browser-based React Rider Console (`RiderDashboard.jsx` + `riderHeartbeat.js`) sends adaptive **Socket.IO-first** GPS heartbeats via the authenticated `rider:location_update` event (with automatic fallback to `POST /api/riders/location` if disconnected, rejected, or timed out, omitting `isAvailable` so in-flight pings never overwrite a pause action):
  - **5 seconds** during active delivery (`ASSIGNED`, `PICKED_UP`, `OUT_FOR_DELIVERY`).
  - **25 seconds** while idle and `Available` with valid saved coordinates.
  - **Visibility handling:** Automatic heartbeats pause when the browser tab is hidden and trigger an immediate recovery ping when visibility returns (`visibilitychange`), with overlap protection and manual GPS controls.
  - **Platform limitation:** This is strictly **browser-based GPS** — **native mobile background GPS is not implemented** (no native iOS/Android background location daemon exists, and browsers throttle background timers).
- **Storage pipeline:**
  - `riders` stores the latest denormalized coordinates (`current_latitude`, `current_longitude`, `last_location_at`, `is_online`, `is_available`) for fast dispatch lookups.
  - `rider_locations` appends the time-series breadcrumb trail indexed on `(rider_id, recorded_at DESC)`.
  - Redis caches hot coordinates (`rider:loc:<riderId>`) with a **60-second TTL** (non-fatal if cache write fails).
- **Stale rider detection:** Both dispatch queries and `GET /api/riders/me` check `last_location_at >= NOW() - make_interval(secs => 60)` inside PostgreSQL (`TIMESTAMPTZ` UTC), eliminating Node/DB clock skew. A recurring BullMQ `offline-rider-sweep` job marks inactive riders `is_online = FALSE` and emits `rider:offline`.
- **Live broadcast:** Every accepted GPS ping broadcasts `order:rider_location` and dynamically recomputed `order:eta_updated` to authorized Socket.IO rooms and SSE (`GET /api/orders/:id/track`) subscribers.

## Concurrency & Safety Guarantees

1. **Idempotent Order Creation**: Inside a DB transaction, checks `(customer_id, idempotency_key)`. Identical request hash replays the original order (`200`); altered payload returns `409 IDEMPOTENCY_KEY_REUSED`. Unique index catches simultaneous races. Delivery-radius validation (`MAX_DELIVERY_RADIUS_KM`, default `25` km) runs before any `INSERT`.
2. **Dispatch Race Safety**:
   - Partial unique index `idx_dispatch_one_pending_per_order` prevents concurrent pending offers on one order.
   - `FOR UPDATE OF rd SKIP LOCKED` with DB-side Haversine `LIMIT 1` locks only the single selected rider row instead of the full eligible table.
   - Post-lock pending-offer count re-check closes the PostgreSQL `READ COMMITTED` snapshot-to-`LockRows` race window.
   - `acceptOffer` locks `dispatch_offers`, `orders`, and `riders` rows inside one transaction and checks expiry, assignment status, and rider capacity before committing. If capacity is reached, it atomically cancels the unusable offer and triggers reassignment.
3. **30s Offer Timeout, Cooldown & Auto-Reassignment**:
   - Creating an offer enqueues a delayed BullMQ job (`delay = 30000ms`).
   - Rejecting an offer cancels the delayed job, permanently excludes that rider for the order, and immediately calls `dispatchOrder`.
   - Expiring an offer marks it `EXPIRED` idempotently (`responded_at = NOW()`). Riders with an `EXPIRED` offer enter a **60-second cooldown** for immediate failover, then become eligible again as a **deprioritized fallback** behind fresh riders so single-rider zones do not stay stranded permanently.
   - A repeatable BullMQ sweep (`DISPATCH_SWEEP_INTERVAL_MS`; `15000ms` default, `60000ms` on Upstash free tier) handles overdue offers, stale riders (`> 60s`), and unassigned `READY_FOR_PICKUP` recovery (filtering by eligible rider radius in SQL to prevent cross-region head-of-line blocking).
4. **Payment Webhook Security**:
   - `express.json({ verify })` preserves raw request bytes on `req.rawBody`.
   - `crypto.timingSafeEqual` verifies HMAC-SHA256 signatures (supporting evaluator `X-Signature: t=<unix>,v1=<hex>`, `sha256=`, Stripe `v0`/multi-`v1`, and raw hex).
   - Replay window (`±300s`), provider binding, exact INR major/minor amount cross-checks, and `UNIQUE(provider, event_id)` with `payload_hash` conflict detection (`409 WEBHOOK_EVENT_CONFLICT`) protect payment consistency.
   - Metadata sanitizer recursively strips `cardNumber`, `cvv`, `cvc`, `pan`, `expiry`, `token`, `secret`, `password`, and related sensitive keys (depth-limited).
5. **Socket.IO & SSE Authorization + Frontend Fallback**:
   - JWT verified in `io.use(...)` handshake middleware and on `GET /api/orders/:id/track` (`Authorization: Bearer <token>` only — no query-string token leakage).
   - `order:join` and SSE check DB ownership (`customer_id`, `restaurant_id`, `rider_id`, or `admin`).
   - Both channels share `emitToOrder` fan-out via `orderStream.js` with `.unref()` heartbeats and idempotent disconnect cleanup.
   - Frontend tracking (`OrderTracker.jsx` + `orderTracking.js`) keeps Socket.IO as primary and automatically opens an authenticated `fetch()` + `ReadableStream` SSE fallback on missing socket, `disconnect`, or `connect_error`.
   - `dispatchEvent()` enforces strict `orderId` validation for both Socket.IO and SSE server events (rejecting `null`, non-objects, arrays, non-string/empty/missing `orderId`, and mismatched `orderId`); the internal `transport:recovered` reconciliation signal bypasses server payload validation.
   - Transient disconnects and non-fatal HTTP errors retry with exponential backoff (`1s → 2s → 4s → 8s → max 15s`); fatal `401`, `403`, and `404` responses stop retrying immediately, transition transport state to `sse-error`, suppress repeated reopen on `disconnect`, and display a static user-facing pause notice (`Live updates paused — refresh to retry.`) without exposing raw responses or JWTs.
   - When Socket.IO reconnects, SSE aborts cleanly, rooms rejoin, and `transport:recovered` triggers reconciliation via `GET /api/orders/:id`. A 4-second bounded deduplicator suppresses overlapping handoff frames.
6. **AI Customer Support Safety**:
   - Ownership-scoped DB lookups ensure customers can only inspect their own orders.
   - External LLM receives only verified DB context (including `INR` / `₹` formatted totals and authoritative `minutesOverdue`) with currency sanitization and contradictory-delay rejection, falling back cleanly to deterministic grounded responses if unavailable.

## Trade-offs and Scaling Limitations

- **Free-tier evaluation deployment (not 50,000 orders/day certified):** The live deployment runs on **Render Free**, **Neon Free PostgreSQL**, and **Upstash Free Redis**. It is intended for functional evaluation and demos — **not** proven production throughput for 50,000 orders/day.
  - A local in-process G2 simulation (`backend/scripts/simulate-dispatch.js`, 200 orders / 100 riders) achieved **200/200 assigned**, **0 double assignments**, and **0 capacity violations** in `12.05s` total (`dispatchPhaseMs: 3405.9`, `createOrder p95: 55.05ms`, `acceptOffer p95: 37.1ms`).
  - A local single-node load test (`backend/scripts/load-test-50k.js --orders=500 --riders=260 --capacity=2 --concurrency=15 --with-redis`) achieved **500/500 assigned**, **0 double assignments**, **0 capacity violations**, and **0 errors** in `11.50s` (**`43.48 orders/sec`** vs `0.58` daily avg / `2.78` peak / `5.56` 2× burst for 50k/day; `createOrder p95: 94.26ms`, `statusTransition p95: 100.31ms`, `acceptOffer p95: 84.9ms`).
  - A local 2-instance mixed-traffic profile test (`--instances=2 --mode=profile --include-mixed-traffic --with-redis`, `150` orders / `100` riders, `1,552` requests) achieved **150/150 assigned**, **`0%` errors**, **`0` double assignments**, **`0` capacity violations**, hitting `1.55 rps` (ramp), `2.80 rps` (peak), and `5.63 rps` (2× burst) with `pg_stat_activity` `maxTotal=22`, `maxActive=5`. An isolated multi-instance staging blueprint (PostgreSQL + PgBouncer + Redis + 2 backend replicas + Nginx) is provided in `docker-compose.staging.yml` + `nginx.staging.conf`. None of the local runs certify cloud 50,000 orders/day throughput.
- **Horizontal scaling & resilience (implemented vs still required):**
  - **Shared rate limiting (implemented):** `backend/src/middleware/rateLimiters.js` provides `RedisRateLimitStore` using an atomic Lua `INCR+PEXPIRE+PTTL` script (`500/15m` API limiter, `10 failed attempts/15m` per `ip:email` login brute-force limiter with `skipSuccessfulRequests: true`), degrading gracefully to a bounded in-memory `Map` if Redis is unavailable.
  - **Realtime fan-out (implemented):** `socketManager.attachRedisAdapter()` attaches `@socket.io/redis-adapter`, and `orderStream.initRedisPubSub()` fans out SSE events across replicas on Redis channel `tomato:order_events` with `instanceId` self-echo suppression.
  - **BullMQ outage recovery (implemented):** `backend/src/config/redis.js` schedules exponential reconnects (`5s → 10s → 15s → max 30s`), and `server.ensureRedisSubsystems()` idempotently initializes the BullMQ worker (`startDispatchWorker()`), schedulers, Socket.IO adapter, and SSE Pub/Sub whenever Redis connects or recovers after an outage.
  - **Database connection pooling:** Code defaults `PG_POOL_MAX` to `20` (`backend/src/config/env.js`). Higher concurrency requires connection pooling (e.g., PgBouncer / Neon pooled endpoint), read replicas for browse/analytics queries, and periodic partitioning/archival of `rider_locations` and `order_history`.
  - **Redis capacity & command budgets:** Upstash free-tier command quotas motivated `DISPATCH_SWEEP_INTERVAL_MS=60000`. Higher scale needs a dedicated Redis tier sized for BullMQ jobs, pub/sub, rate limits, token revocation, and GPS cache.
  - **Worker isolation & concurrency:** Currently the BullMQ worker runs in-process with the Express HTTP server (`concurrency: 5`). Production scale should separate stateless API pods from dedicated worker processes with autoscaling on queue depth.
  - **Observability & monitoring:** Logs are structured JSON to stdout. Production operations should add centralized log aggregation, Prometheus/OpenTelemetry metrics (latency, dispatch time, queue depth, failed-job alerts), uptime checks, and dead-letter alerting.
- **Payment gateway & mock mode:** `PAYMENT_PROVIDER=mock` is active for demo/evaluation. Native **Razorpay** Orders API (`createRazorpayOrder`, Basic Auth, integer paise, timeout, strict `503 RAZORPAY_NOT_CONFIGURED` when credentials are missing) and webhook normalization (`normalizeIncomingWebhookPayload`, dedicated `RAZORPAY_WEBHOOK_SECRET`, `x-razorpay-event-id` idempotency) are implemented, verified with mocked HTTP and real PostgreSQL HMAC tests; **live/sandbox Razorpay execution is blocked until credentials are configured**.
- **BullMQ retries & retained failed jobs:**
  - Queue defaults (`backend/src/queues/dispatch.queue.js`): `attempts: 3`, exponential backoff (`delay: 1000ms`), `removeOnComplete: 100`, `removeOnFail: 200`.
  - Normal business outcomes (`NO_RIDERS_AVAILABLE`, expired offers, stale-rider sweeps) return normally and **do not** increment `failed`. Only thrown exceptions that exhaust all 3 retries land in `failed`.
  - Because `removeOnFail: 200` retains up to 200 failed jobs in Redis, historical failures (such as the earlier resolved `ENOTFOUND base` `DATABASE_URL` misconfiguration) remain visible in `/health` until evicted by newer failures or manually cleared.

## API Endpoint Map

| Method | Path | Auth / Role | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | Public | Postgres, Redis & BullMQ health |
| GET | `/docs`, `/api-docs` | Public | Swagger UI (`/docs.json`, `/api-docs.json`) |
| POST | `/api/auth/register/customer` | Public | Register customer |
| POST | `/api/auth/register/restaurant` | Public | Register restaurant |
| POST | `/api/auth/register/rider` | Public | Register rider |
| POST | `/api/auth/login` | Public | JWT login |
| GET | `/api/auth/me` | JWT | Current user profile |
| POST | `/api/auth/logout` | JWT | Revoke token (when Redis available) |
| GET | `/api/restaurants` | Public | Browse restaurants |
| GET | `/api/restaurants/:id` | Public | Restaurant detail, menu & `maxDeliveryRadiusKm` |
| GET/PATCH | `/api/restaurants/me/profile`, `/me/status` | Restaurant | Self profile & open toggle |
| POST/PATCH/DELETE | `/api/restaurants/me/menu[/:itemId]` | Restaurant | Manage menu items |
| POST | `/api/orders` | Customer | Create order (`Idempotency-Key` + radius check) |
| GET | `/api/orders` | Any Auth | Role-scoped order list (`admin` lists all) |
| GET | `/api/orders/:id` | Owner / Admin | Order details + ETA + history |
| GET | `/api/orders/:id/track` | Owner / Admin | Authenticated SSE live order stream |
| GET | `/api/orders/:id/history` | Owner / Admin | Order audit log |
| PATCH/POST | `/api/orders/:id/status` | Owner + Role / Admin | State transition (+ auto-dispatch) |
| GET | `/api/riders/me` | Rider | Profile, DB-computed freshness & pending count |
| POST | `/api/riders/location`, `/:id/location` | Rider (owner) | Update GPS & broadcast live |
| GET | `/api/riders/:id/offers` | Rider (owner) | Pending offers (contract response) |
| POST | `/api/riders/:id/offers/:offerId/accept` | Rider (owner) | Accept offer (contract response) |
| PATCH | `/api/riders/availability` | Rider | Toggle availability |
| GET | `/api/riders/locations/history` | Rider | GPS breadcrumb trail |
| POST | `/api/dispatch/orders/:orderId/trigger` | Restaurant | Trigger rider dispatch |
| GET | `/api/dispatch/orders/:orderId/offers` | Cust/Rest | List dispatch attempts |
| GET | `/api/dispatch/offers/pending` | Rider | Pending 30s offers |
| POST | `/api/dispatch/offers/:offerId/accept` | Rider | Accept offer transactionally |
| POST | `/api/dispatch/offers/:offerId/reject` | Rider | Reject & reassign immediately |
| GET | `/api/payments/config` | Any Auth | Safe public payment config (no secrets) |
| POST | `/api/payments/orders/:orderId/initiate` | Customer | Create payment intent / Razorpay order |
| POST | `/api/payments/orders/:orderId/verify` | Customer | Timing-safe Razorpay Checkout signature verify |
| GET | `/api/payments/orders/:orderId` | Owner / Admin | Payment status |
| POST | `/api/payments/webhook[/:provider]` | HMAC Sig | Idempotent webhook receiver |
| POST | `/api/payments/orders/:orderId/simulate` | Customer (flag) | Simulate signed mock webhook |
| POST | `/api/support/chat`, `/api/support/ask` | Any Auth | Grounded AI customer support |
| GET | `/api/admin/stats`, `/orders`, `/customers`, `/restaurants`, `/riders` | Admin | Platform stats & searchable admin views |
| POST | `/api/eval/actors` | Flag + IP Limit | Disabled (`404`) unless `ENABLE_EVAL_ACTORS=true` |
