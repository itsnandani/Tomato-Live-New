# Tomato Live — System Architecture

## High-Level Overview

```text
React + Vite Frontend (Customer / Restaurant / Rider)
        │  REST (HTTPS/JSON + JWT + Idempotency-Key)
        │  WebSocket (Socket.IO + JWT handshake)
        ▼
Express.js API & Socket.IO Server (backend/src)
        ├── Auth & RBAC Middleware (JWT + bcryptjs)
        ├── Zod Request Validators
        ├── Domain Services (Orders, Riders, Dispatch, Payments, AI Support, ETA)
        ├── PostgreSQL (tomato_live_new) — Source of truth + transactions + locks
        └── Redis + BullMQ — 30s offer timeout jobs, offline rider sweep, GPS TTL cache
```

## Database Design (12 Core Tables + Migrations Ledger)

1. `users` — unified identity table (`customer | restaurant | rider`) with unique lowercase email.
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

Transitions are strictly gated by both graph validity and actor role (`customer`, `restaurant`, `rider`, `system`).

## Concurrency & Safety Guarantees

1. **Idempotent Order Creation**: Inside a DB transaction, checks `(customer_id, idempotency_key)`. Identical request hash replays the original order (`200`); altered payload returns `409 IDEMPOTENCY_KEY_REUSED`. Unique index catches simultaneous races.
2. **Dispatch Race Safety**:
   - Partial unique index `idx_dispatch_one_pending_per_order` prevents concurrent pending offers on one order.
   - `FOR UPDATE OF rd SKIP LOCKED` prevents dispatch workers from double-selecting the same rider simultaneously.
   - `acceptOffer` locks `dispatch_offers`, `orders`, and `riders` rows inside one transaction and checks expiry, assignment status, and rider capacity before committing.
3. **30s Offer Timeout & Auto-Reassignment**:
   - Creating an offer enqueues a delayed BullMQ job (`delay = 30000ms`).
   - Rejecting an offer cancels the delayed job and immediately calls `dispatchOrder` for the next nearest eligible rider.
   - Expiring an offer marks it `EXPIRED` idempotently and calls `dispatchOrder` to reassign.
   - A repeatable 15s BullMQ sweep catches any overdue offers or stale riders (`> 60s` since `last_location_at`).
4. **Payment Webhook Security**:
   - `express.json({ verify })` preserves raw request bytes on `req.rawBody`.
   - `crypto.timingSafeEqual` verifies HMAC-SHA256 signatures (supporting raw hex, `sha256=`, and `t=...,v1=`).
   - Atomic `INSERT ... ON CONFLICT (provider, event_id) DO NOTHING` guarantees every webhook event is processed at most once.
   - Metadata sanitizer recursively strips `cardNumber`, `cvv`, `cvc`, `pan`, `expiry`, and related sensitive keys.
5. **Socket.IO Authorization**:
   - JWT verified in `io.use(...)` handshake middleware.
   - `order:join` checks DB ownership (`customer_id`, `restaurant_id`, or `rider_id`) before joining room `order:<id>`.
6. **AI Customer Support Safety**:
   - Ownership-scoped DB lookups ensure customers can only inspect their own orders.
   - External LLM receives only verified DB context and falls back cleanly to deterministic grounded responses if `AI_PROVIDER_API_KEY` is unset or unreachable.

## API Endpoint Map

| Method | Path | Auth / Role | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | Public | Postgres & Redis health |
| GET | `/api-docs` | Public | Swagger UI |
| POST | `/api/auth/register/customer` | Public | Register customer |
| POST | `/api/auth/register/restaurant` | Public | Register restaurant |
| POST | `/api/auth/register/rider` | Public | Register rider |
| POST | `/api/auth/login` | Public | JWT login |
| GET | `/api/auth/me` | JWT | Current user profile |
| GET | `/api/restaurants` | Public | Browse restaurants |
| GET | `/api/restaurants/:id` | Public | Restaurant detail & menu |
| GET/PATCH | `/api/restaurants/me/profile`, `/me/status` | Restaurant | Self profile & open toggle |
| POST/PATCH/DELETE | `/api/restaurants/me/menu[/:itemId]` | Restaurant | Manage menu items |
| POST | `/api/orders` | Customer | Create order (`Idempotency-Key`) |
| GET | `/api/orders` | Any Auth | Role-scoped order list |
| GET | `/api/orders/:id` | Owner | Order details + ETA + history |
| GET | `/api/orders/:id/history` | Owner | Order audit log |
| PATCH | `/api/orders/:id/status` | Owner + Role | State transition (+ auto-dispatch) |
| GET | `/api/riders/me` | Rider | Profile + effective online state |
| POST | `/api/riders/location` | Rider | Update GPS & broadcast live |
| PATCH | `/api/riders/availability` | Rider | Toggle availability |
| GET | `/api/riders/locations/history` | Rider | GPS breadcrumb trail |
| POST | `/api/dispatch/orders/:orderId/trigger` | Restaurant | Trigger rider dispatch |
| GET | `/api/dispatch/orders/:orderId/offers` | Cust/Rest | List dispatch attempts |
| GET | `/api/dispatch/offers/pending` | Rider | Pending 30s offers |
| POST | `/api/dispatch/offers/:offerId/accept` | Rider | Accept offer transactionally |
| POST | `/api/dispatch/offers/:offerId/reject` | Rider | Reject & reassign immediately |
| POST | `/api/payments/orders/:orderId/initiate` | Customer | Create payment intent record |
| GET | `/api/payments/orders/:orderId` | Owner | Payment status |
| POST | `/api/payments/webhook[/:provider]` | HMAC Sig | Idempotent webhook receiver |
| POST | `/api/payments/orders/:orderId/simulate` | Customer (dev) | Simulate signed mock webhook |
| POST | `/api/support/chat` | Any Auth | Grounded AI customer support |
