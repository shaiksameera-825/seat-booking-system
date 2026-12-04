# PROMPTS.md — Engineering & AI Collaboration Log

This file records the key design prompts, mistakes or subtle gaps caught in AI-generated approaches, and how each issue was resolved.

---

## 1. Initial Architecture & Database Selection

**Date:** 2026-11-28

**Commit:** [33c3552](https://github.com/shaiksameera-825/seat-booking-system/commit/33c3552)

- **Goal**: Build a limited-capacity booking system...
- **Goal**: Build a limited-capacity booking system where guarantees G1–G5 are enforced by the database engine, while keeping local setup friction-free and production deployment straightforward on managed PostgreSQL.
- **Mistake / Gap Caught**:
  - An initial instinct for zero-config local dev is to use SQLite locally and PostgreSQL in production. However, mixing SQLite and PostgreSQL introduces SQL dialect drift (`datetime('now')` vs `NOW()`, no `SELECT ... FOR UPDATE` in SQLite, different `JSON` vs `JSONB` handling, and differing concurrency semantics).
- **Fix Applied**:
  - Used **PostgreSQL everywhere**: `pg.Pool` when `DATABASE_URL` is provided (production) and `@electric-sql/pglite` (real PostgreSQL compiled to WASM, persisted to `./data/pglite`) locally. Every schema constraint (`CHECK (held_seats + booked_seats <= capacity)`, `UNIQUE (hold_id)`), `FOR UPDATE` row lock, and `INTERVAL` calculation executes identically in dev, tests, and production.

---

## 2. Concurrency & PGlite Single-Connection Interleaving

**Date:** 2026-11-28

**Commit:** [c696e74](https://github.com/shaiksameera-825/seat-booking-system/commit/c696e74)

- **Mistake / Gap Caught**:
  - Under `Promise.all` bursts (25 concurrent requests claiming seats), `pg.Pool` checks out a separate TCP connection per transaction so Postgres `SELECT ... FOR UPDATE` blocks competing transactions naturally. On embedded single-connection `PGlite`, firing multiple `BEGIN ... COMMIT` transactions concurrently without a connection checkout queue would interleave queries on the same WASM session (`there is already a transaction in progress`).
- **Fix Applied**:
  - Added an `AsyncMutex` inside the `PGlite` adapter in [`src/db/database.ts`](src/db/database.ts) so `PGlite` behaves strictly like a `Pool` of size `1` (never interleaving transactions), while `pg.Pool` uses up to `20` real connections and relies on PostgreSQL row-level `FOR UPDATE` locks.

---

## 3. Lock Ordering to Prevent Deadlocks
**Date:** 2026-11-30
**Commit:** [c696e74](https://github.com/shaiksameera-825/seat-booking-system/commit/c696e74)
- **Mistake / Gap Caught**:
  - `placeHold` locks the `events` row first. If `confirmHold` or `cancelHold` locked the `holds` row first and then locked the `events` row, a concurrent sweeper/expiry running `events -> holds` alongside a `confirmHold` running `holds -> events` could deadlock under load.
- **Fix Applied**:
  - Enforced a strict global lock hierarchy in [`src/services/bookingService.ts`](src/services/bookingService.ts): every mutation first reads the immutable `event_id`, locks `events` (`SELECT id FROM events WHERE id = $1 FOR UPDATE`), runs `expireOverdueHoldsForEvent`, and only then locks `holds` or `bookings`.

---

## 4. Idempotency vs. Hold Expiry Ordering (G3 Edge Case)
**Date:** 2026-11-30
**Commit:** [c696e74](https://github.com/shaiksameera-825/seat-booking-system/commit/c696e74)
- **Mistake / Gap Caught**:
  - If `confirmHold` checks `hold.status === 'ACTIVE'` or `hold.expires_at > NOW()` *before* checking `idempotency_keys`, then retrying an already-succeeded `confirm` request with the same `Idempotency-Key` *after* the hold's original 2-minute TTL passed could mistakenly reject or see `status = 'CONFIRMED'` as an error instead of replaying the stored booking.
- **Fix Applied**:
  - In `confirmHold`:
    1. Verify ownership first (`G4`: `403 Forbidden` if `hold.user_id !== userId`).
    2. Check `idempotency_keys` for `(user_id, idempotency_key)` **before** rejecting non-`ACTIVE` statuses (`G3`).
    3. Verify that the stored `hold_id` matches the requested `holdId` (`409` on key reuse across different holds).
    4. Verified in `tests/booking.test.ts` by waiting past the 2s TTL after a successful confirm and replaying with the same key (`200 OK`, `idempotentReplay: true`, identical booking ID).

---

## 5. Clock Skew Between App Server and Database (G2)
**Date:** 2026-11-30
**Commit:** [c696e74](https://github.com/shaiksameera-825/seat-booking-system/commit/c696e74)
- **Mistake / Gap Caught**:
  - Computing `expiresAt = new Date(Date.now() + ttl * 1000)` in Node.js while comparing against `NOW()` in PostgreSQL fails if the app host and database server clocks drift even by a few seconds.
- **Fix Applied**:
  - Both hold creation (`NOW() + ($5 * INTERVAL '1 second')`) and expiry checks (`expires_at <= NOW()`) run exclusively on the PostgreSQL database clock.

---

## 6. Frontend Idempotency Key Persistence
**Date:** 2026-11-30
**Commit:** [c696e74](https://github.com/shaiksameera-825/seat-booking-system/commit/c696e74)
- **Mistake / Gap Caught**:
  - Generating a fresh UUID inside the button click handler (`onClick={() => confirmHold(holdId, crypto.randomUUID())}`) breaks idempotency if the user clicks twice or retries after a network glitch.
- **Fix Applied**:
  - In [`web/src/App.tsx`](web/src/App.tsx), `getOrCreateHoldIdempotencyKey(holdId)` persists the key per hold in `sessionStorage` so retries on the same hold send the exact same `Idempotency-Key` header, plus a **Test Idempotent Retry** action lets reviewers trigger and observe `X-Idempotent-Replay: true` in the UI.

---

## 7. Test Execution Environment Check
**Date:** 2026-11-30
**Commit:** [c696e74](https://github.com/shaiksameera-825/seat-booking-system/commit/c696e74)
- **Issue Caught**:
  - Running Vitest + Supertest inside a restricted sandbox returned `connect EACCES 127.0.0.1:<ephemeral-port>` because loopback port binding was blocked by the sandbox.
- **Resolution**:
  - Re-ran `npm test` outside the network/port restriction so Supertest bound real loopback sockets and exercised full HTTP requests, cookies, concurrent `Promise.all` bursts, and TTL waits (7/7 tests passing).
