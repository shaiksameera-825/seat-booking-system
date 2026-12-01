<<<<<<< HEAD
# SeatLock — Limited-Capacity Event Booking System

SeatLock is a full-stack limited-capacity event booking system built with **TypeScript, Express, React, and PostgreSQL**. It is designed around strict database-level concurrency and consistency guarantees so popular events never oversell, unconfirmed holds automatically release back to inventory, confirmations are idempotent across retries, and every seat reconciles cleanly.

---

## Core Guarantees (G1–G5)

### G1 — No Oversell, Ever
`active_holds + confirmed_bookings <= capacity` is enforced in the database, not in application `if` checks:
1. Every hold creation (`POST /api/events/:id/holds`) opens a PostgreSQL transaction (`BEGIN ... COMMIT`) and acquires a row-level lock on the target event via `SELECT * FROM events WHERE id = $1 FOR UPDATE`.
2. Seat increment uses an atomic conditional update:
   ```sql
   UPDATE events
   SET held_seats = held_seats + $2
   WHERE id = $1 AND (held_seats + booked_seats + $2) <= capacity
   ```
3. The `events` table also enforces a hard database `CHECK` constraint:
   ```sql
   CONSTRAINT events_capacity_invariant CHECK (held_seats + booked_seats <= capacity)
   ```
4. Every transaction acquires row locks in a strict top-down order (`events` first, then `holds` or `bookings`), preventing lock-order deadlocks under concurrent load.

### G2 — Holds Release Themselves
Hold TTL defaults to `120` seconds (`HOLD_TTL_SECONDS`) and uses the **database clock** (`NOW() + ($5 * INTERVAL '1 second')`) to avoid app-server clock skew:
- **Lazy expiry inside transactions**: Before checking availability, confirming, cancelling, or reading event listings, overdue `ACTIVE` holds (`expires_at <= NOW()`) are marked `EXPIRED` and subtracted from `events.held_seats` inside the event's `FOR UPDATE` transaction.
- **Background sweeper**: A periodic sweeper (`SWEEP_INTERVAL_MS`, default `5000ms`) scans for overdue holds and releases them per event so seats return to inventory even with zero user traffic.

### G3 — Confirm Is Idempotent
`POST /api/holds/:id/confirm` requires an `Idempotency-Key` header (or `idempotencyKey` body field):
- Stored in `idempotency_keys` with `PRIMARY KEY (user_id, idempotency_key)`.
- `bookings.hold_id` also has a `UNIQUE` constraint so one hold can never produce two bookings.
- Inside the locked transaction (after verifying ownership), `confirmHold` checks `idempotency_keys` **before** checking hold status/TTL. Retrying with the same key returns the stored booking (`200 OK`, `X-Idempotent-Replay: true`) even if the hold's original TTL window has since passed, and never creates a duplicate booking.
- Reusing the same idempotency key for a different hold returns `409 Conflict`.

### G4 — Owners Only
Every mutation (`confirmHold`, `cancelHold`, `cancelBooking`) checks `row.user_id === req.user.id` inside the server-side transaction and returns `403 Forbidden` if another user's ID is supplied. `GET /api/my/bookings` filters strictly by the authenticated user's session ID.

### G5 — The Books Reconcile
`available_seats = capacity - held_seats - booked_seats` is maintained atomically on `events` and verified against the `holds` and `bookings` ledger tables via `GET /api/events/:id/reconcile` (and the **Verify Ledger** shield button in the UI).

---

## Tech Stack

- **Backend**: Node.js, TypeScript, Express 5, `pg` (PostgreSQL) / `@electric-sql/pglite` (embedded PostgreSQL for zero-config local dev & tests)
- **Auth**: Database-backed opaque sessions (`HttpOnly` cookie + `Bearer` header support), `crypto.scrypt` salted password hashing
- **Frontend**: React 19, Vite, TypeScript
- **Tests**: Vitest + Supertest (full HTTP concurrency, TTL, idempotency, ownership, and reconciliation suite)

---

## Local Setup & Running

### Prerequisites
- Node.js `>= 20` (tested on Node `v24.14.0`)
- npm
- Optional: PostgreSQL (`DATABASE_URL`). If `DATABASE_URL` is omitted locally, SeatLock runs **embedded PostgreSQL (`@electric-sql/pglite`)** persisted to `./data/pglite` with identical SQL, constraints, and `FOR UPDATE` semantics.

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment (optional for local dev)
```bash
cp .env.example .env
```
To run against an external PostgreSQL database, set `DATABASE_URL` in `.env`.

### 3. Run in development
Run the backend (with hot reload) and Vite frontend dev server in two terminals:
```bash
# Terminal 1: API server on http://localhost:3000
npm run dev

# Terminal 2: Vite UI on http://localhost:5173 (proxies /api -> :3000)
npm run dev:web
```

Or build and run as a single production server:
```bash
npm run build
npm start
# Open http://localhost:3000
```

### 4. Run the automated test suite
```bash
npm test
```
To run the test suite against an external PostgreSQL database, set `TEST_DATABASE_URL` or `DATABASE_URL` (use a dedicated test database).

---

## API Reference

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Health check (`ok`, `driver`, `holdTtlSeconds`) |
| `POST` | `/api/auth/signup` | Create account & session (`name`, `email`, `password`) |
| `POST` | `/api/auth/login` | Log in & set `HttpOnly` session cookie |
| `POST` | `/api/auth/logout` | Delete DB session & clear cookie |
| `GET` | `/api/auth/me` | Current authenticated user |
| `GET` | `/api/events` | List events with live availability (auth required) |
| `POST` | `/api/events` | Create event (`name`, `capacity`, optional `venue`, `startsAt`, `description`) |
| `GET` | `/api/events/:id` | Get single event with live availability |
| `GET` | `/api/events/:id/reconcile` | Audit `events` counters vs `holds` & `bookings` ledger |
| `POST` | `/api/events/:id/holds` | Place TTL hold (`{ seats }`) |
| `POST` | `/api/holds/:id/confirm` | Idempotent confirm (`Idempotency-Key` header or `idempotencyKey` body) |
| `POST` | `/api/holds/:id/cancel` | Cancel active hold & release seats |
| `POST` | `/api/bookings/:id/cancel` | Cancel confirmed booking & return seats |
| `GET` | `/api/my/bookings` | List current user's holds & bookings |

---

## Deploying to Production (Public URL + Managed PostgreSQL)

### Option A: Render (1-Click Blueprint with `render.yaml`)
1. Push this repository to GitHub (private during the challenge, then public).
2. In [Render](https://render.com), click **New + -> Blueprint** and connect your GitHub repo.
3. Render reads `render.yaml`, provisions a managed PostgreSQL database (`seatlock-db`) and web service (`seatlock-booking`), sets `DATABASE_URL`, runs `npm install && npm run build`, and starts `npm start`.

### Option B: Railway / Fly.io + Neon / Supabase
1. Create a PostgreSQL database on Neon, Supabase, or Railway and copy its `DATABASE_URL`.
2. Deploy this repo as a Node web service (or using the included `Dockerfile`):
   - Build command: `npm install && npm run build`
   - Start command: `npm start`
   - Environment variables:
     - `NODE_ENV=production`
     - `TRUST_PROXY=true`
     - `DATABASE_URL=<your-postgres-connection-string>`
     - `HOLD_TTL_SECONDS=120`
3. Tables and constraints are created automatically on startup (`CREATE TABLE IF NOT EXISTS ...`).
=======
# seat-booking-system
A concurrent seat reservation and booking system with temporary holds, expiration, idempotent confirmation and secure authorization.
>>>>>>> origin/main
