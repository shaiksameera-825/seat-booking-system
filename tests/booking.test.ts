import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createDatabase, type Database } from '../src/db/database.js';
import { sweepExpiredHolds } from '../src/services/bookingService.js';

async function createAuthedAgent(
  app: ReturnType<typeof createApp>,
  name: string,
  email: string,
  password = 'password123'
) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/signup').send({ name, email, password });
  expect(res.status).toBe(201);
  return { agent, user: res.body.user as { id: string; email: string; name: string } };
}

describe('SeatLock booking guarantees (G1-G5)', () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    db = await createDatabase({
      databaseUrl: process.env.TEST_DATABASE_URL,
      pgliteDir: ':memory:',
    });
    // Short 2-second TTL for fast real-time TTL expiry testing
    app = createApp(db, { holdTtlSeconds: 2 });
  });

  afterAll(async () => {
    await db?.close();
  });

  it('requires authentication for browsing and booking endpoints', async () => {
    const res = await request(app).get('/api/events');
    expect(res.status).toBe(401);

    const myRes = await request(app).get('/api/my/bookings');
    expect(myRes.status).toBe(401);
  });

  it('G1: never oversells under a concurrent rush for limited seats', async () => {
    const { agent: organizer } = await createAuthedAgent(app, 'Org One', 'org1@test.dev');
    const eventRes = await organizer
      .post('/api/events')
      .send({ name: 'Rushed Concert', capacity: 10, venue: 'Main Stage' });
    expect(eventRes.status).toBe(201);
    const eventId = eventRes.body.event.id as string;

    // Create 25 distinct users and fire 25 concurrent 1-seat hold requests at the same instant
    const users = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        createAuthedAgent(app, `Racer ${i}`, `racer-${i}@test.dev`)
      )
    );

    const holdResponses = await Promise.all(
      users.map(({ agent }) => agent.post(`/api/events/${eventId}/holds`).send({ seats: 1 }))
    );

    const successes = holdResponses.filter((r) => r.status === 201);
    const conflicts = holdResponses.filter((r) => r.status === 409);

    expect(successes).toHaveLength(10);
    expect(conflicts).toHaveLength(15);

    const reconRes = await organizer.get(`/api/events/${eventId}/reconcile`);
    expect(reconRes.status).toBe(200);
    expect(reconRes.body.reconciliation).toMatchObject({
      capacity: 10,
      heldSeats: 10,
      bookedSeats: 0,
      availableSeats: 0,
      ledgerActiveHolds: 10,
      ledgerConfirmedBookings: 0,
      reconciled: true,
    });
  });

  it('G1: handles multi-seat concurrent rushes accurately without partial oversell', async () => {
    const { agent: organizer } = await createAuthedAgent(app, 'Bus Co', 'bus@test.dev');
    const eventRes = await organizer
      .post('/api/events')
      .send({ name: 'Midnight Express Bus', capacity: 5 });
    expect(eventRes.status).toBe(201);
    const eventId = eventRes.body.event.id as string;

    const claimants = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        createAuthedAgent(app, `Passenger ${i}`, `pass-${i}@test.dev`)
      )
    );

    // 8 concurrent requests for 2 seats each against capacity 5 -> at most 2 succeed (4 seats)
    const results = await Promise.all(
      claimants.map(({ agent }) => agent.post(`/api/events/${eventId}/holds`).send({ seats: 2 }))
    );

    const ok = results.filter((r) => r.status === 201);
    expect(ok).toHaveLength(2);

    // Remaining 1 seat can still be claimed by a 1-seat request, but a 2-seat request fails
    const twoSeatAttempt = await claimants[7].agent
      .post(`/api/events/${eventId}/holds`)
      .send({ seats: 2 });
    expect(twoSeatAttempt.status).toBe(409);

    const oneSeatAttempt = await claimants[7].agent
      .post(`/api/events/${eventId}/holds`)
      .send({ seats: 1 });
    expect(oneSeatAttempt.status).toBe(201);

    const recon = await organizer.get(`/api/events/${eventId}/reconcile`);
    expect(recon.body.reconciliation).toMatchObject({
      capacity: 5,
      heldSeats: 5,
      bookedSeats: 0,
      availableSeats: 0,
      reconciled: true,
    });
  });

  it('G2: releases unconfirmed holds automatically once TTL passes', async () => {
    const { agent: organizer } = await createAuthedAgent(app, 'Workshop Host', 'host@test.dev');
    const { agent: alice } = await createAuthedAgent(app, 'Alice', 'alice-g2@test.dev');
    const { agent: bob } = await createAuthedAgent(app, 'Bob', 'bob-g2@test.dev');

    const eventRes = await organizer
      .post('/api/events')
      .send({ name: 'Database Internals Workshop', capacity: 3 });
    const eventId = eventRes.body.event.id as string;

    // Alice holds all 3 seats (2s TTL)
    const holdRes = await alice.post(`/api/events/${eventId}/holds`).send({ seats: 3 });
    expect(holdRes.status).toBe(201);
    const holdId = holdRes.body.hold.id as string;

    // Immediately, Bob cannot hold even 1 seat
    const bobBlocked = await bob.post(`/api/events/${eventId}/holds`).send({ seats: 1 });
    expect(bobBlocked.status).toBe(409);

    // Wait for the 2s TTL to lapse
    await new Promise((resolve) => setTimeout(resolve, 2300));

    // Lazy expiry on read / claim releases the seats and lets Bob book all 3
    const bobClaim = await bob.post(`/api/events/${eventId}/holds`).send({ seats: 3 });
    expect(bobClaim.status).toBe(201);

    // Alice's expired hold cannot be confirmed anymore
    const aliceLateConfirm = await alice
      .post(`/api/holds/${holdId}/confirm`)
      .set('Idempotency-Key', 'late-confirm-1')
      .send({});
    expect(aliceLateConfirm.status).toBe(410);

    // Sweeper also leaves everything cleanly reconciled
    await sweepExpiredHolds(db);
    const recon = await organizer.get(`/api/events/${eventId}/reconcile`);
    expect(recon.body.reconciliation).toMatchObject({
      capacity: 3,
      heldSeats: 3,
      bookedSeats: 0,
      availableSeats: 0,
      reconciled: true,
    });
  });

  it('G3: confirm is idempotent across sequential and concurrent retries', async () => {
    const { agent: organizer } = await createAuthedAgent(app, 'Idem Org', 'idem-org@test.dev');
    const { agent: buyer } = await createAuthedAgent(app, 'Buyer', 'buyer-g3@test.dev');

    const eventRes = await organizer
      .post('/api/events')
      .send({ name: 'Idempotency Summit', capacity: 6 });
    const eventId = eventRes.body.event.id as string;

    const holdRes = await buyer.post(`/api/events/${eventId}/holds`).send({ seats: 2 });
    expect(holdRes.status).toBe(201);
    const holdId = holdRes.body.hold.id as string;

    // Missing idempotency key is rejected
    const missingKey = await buyer.post(`/api/holds/${holdId}/confirm`).send({});
    expect(missingKey.status).toBe(400);

    // Concurrent confirms with the SAME idempotency key produce exactly 1 booking
    const idemKey = 'checkout-retry-key-abc';
    const concurrentConfirms = await Promise.all(
      Array.from({ length: 6 }, () =>
        buyer
          .post(`/api/holds/${holdId}/confirm`)
          .set('Idempotency-Key', idemKey)
          .send({})
      )
    );

    const bookingIds = new Set(concurrentConfirms.map((r) => r.body.booking.id));
    expect(bookingIds.size).toBe(1);

    const statuses = concurrentConfirms.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);

    // Sequential retry even after TTL window returns the exact same booking
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const lateRetry = await buyer
      .post(`/api/holds/${holdId}/confirm`)
      .set('Idempotency-Key', idemKey)
      .send({});
    expect(lateRetry.status).toBe(200);
    expect(lateRetry.body.idempotentReplay).toBe(true);
    expect(lateRetry.body.booking.id).toBe([...bookingIds][0]);

    // Confirming the same hold with a DIFFERENT idempotency key is rejected
    const differentKey = await buyer
      .post(`/api/holds/${holdId}/confirm`)
      .set('Idempotency-Key', 'brand-new-key')
      .send({});
    expect(differentKey.status).toBe(409);

    // Reusing the same idempotency key on a different hold is rejected
    const secondHoldRes = await buyer.post(`/api/events/${eventId}/holds`).send({ seats: 1 });
    const reusedKey = await buyer
      .post(`/api/holds/${secondHoldRes.body.hold.id}/confirm`)
      .set('Idempotency-Key', idemKey)
      .send({});
    expect(reusedKey.status).toBe(409);

    // Clean up second hold and reconcile
    await buyer.post(`/api/holds/${secondHoldRes.body.hold.id}/cancel`).send({});
    const recon = await organizer.get(`/api/events/${eventId}/reconcile`);
    expect(recon.body.reconciliation).toMatchObject({
      capacity: 6,
      heldSeats: 0,
      bookedSeats: 2,
      availableSeats: 4,
      reconciled: true,
    });
  });

  it('G4: refuses confirm/cancel for another user hold or booking server-side', async () => {
    const { agent: organizer } = await createAuthedAgent(app, 'Owner Org', 'owner-org@test.dev');
    const { agent: owner } = await createAuthedAgent(app, 'Owner User', 'owner-u@test.dev');
    const { agent: intruder } = await createAuthedAgent(app, 'Intruder', 'intruder@test.dev');

    const eventRes = await organizer
      .post('/api/events')
      .send({ name: 'Private Chamber', capacity: 4 });
    const eventId = eventRes.body.event.id as string;

    const holdRes = await owner.post(`/api/events/${eventId}/holds`).send({ seats: 2 });
    const holdId = holdRes.body.hold.id as string;

    // Intruder tries to confirm owner's hold -> 403
    const intruderConfirm = await intruder
      .post(`/api/holds/${holdId}/confirm`)
      .set('Idempotency-Key', 'steal-hold')
      .send({});
    expect(intruderConfirm.status).toBe(403);

    // Intruder tries to cancel owner's hold -> 403
    const intruderCancelHold = await intruder.post(`/api/holds/${holdId}/cancel`).send({});
    expect(intruderCancelHold.status).toBe(403);

    // Owner confirms cleanly
    const ownerConfirm = await owner
      .post(`/api/holds/${holdId}/confirm`)
      .set('Idempotency-Key', 'owner-confirm')
      .send({});
    expect(ownerConfirm.status).toBe(201);
    const bookingId = ownerConfirm.body.booking.id as string;

    // Intruder tries to cancel owner's booking -> 403
    const intruderCancelBooking = await intruder
      .post(`/api/bookings/${bookingId}/cancel`)
      .send({});
    expect(intruderCancelBooking.status).toBe(403);

    // Intruder's My Bookings does not contain owner's hold or booking
    const intruderMy = await intruder.get('/api/my/bookings');
    expect(intruderMy.body.holds).toHaveLength(0);
    expect(intruderMy.body.bookings).toHaveLength(0);
  });

  it('G5: cancels holds and bookings and keeps ledger reconciliation exact', async () => {
    const { agent: organizer } = await createAuthedAgent(app, 'Recon Org', 'recon-org@test.dev');
    const { agent: userA } = await createAuthedAgent(app, 'User A', 'user-a@test.dev');
    const { agent: userB } = await createAuthedAgent(app, 'User B', 'user-b@test.dev');

    const eventRes = await organizer
      .post('/api/events')
      .send({ name: 'Reconciliation Gala', capacity: 10 });
    const eventId = eventRes.body.event.id as string;

    // Hold 4, Confirm 4; Hold 3, Cancel 3; Hold 5
    const hold1 = (await userA.post(`/api/events/${eventId}/holds`).send({ seats: 4 })).body.hold;
    const booking1 = (
      await userA
        .post(`/api/holds/${hold1.id}/confirm`)
        .set('Idempotency-Key', 'recon-k1')
        .send({})
    ).body.booking;

    const hold2 = (await userB.post(`/api/events/${eventId}/holds`).send({ seats: 3 })).body.hold;
    await userB.post(`/api/holds/${hold2.id}/cancel`).send({});

    const hold3 = (await userB.post(`/api/events/${eventId}/holds`).send({ seats: 5 })).body.hold;
    expect(hold3.seats).toBe(5);

    // Right now: 4 booked + 5 held + 1 available = 10
    let recon = (await organizer.get(`/api/events/${eventId}/reconcile`)).body.reconciliation;
    expect(recon).toMatchObject({
      capacity: 10,
      heldSeats: 5,
      bookedSeats: 4,
      availableSeats: 1,
      ledgerActiveHolds: 5,
      ledgerConfirmedBookings: 4,
      reconciled: true,
    });

    // Cancel booking1 (4 seats) -> available jumps to 5
    const cancelB = await userA.post(`/api/bookings/${booking1.id}/cancel`).send({});
    expect(cancelB.status).toBe(200);
    expect(cancelB.body.booking.status).toBe('CANCELLED');

    recon = (await organizer.get(`/api/events/${eventId}/reconcile`)).body.reconciliation;
    expect(recon).toMatchObject({
      capacity: 10,
      heldSeats: 5,
      bookedSeats: 0,
      availableSeats: 5,
      ledgerActiveHolds: 5,
      ledgerConfirmedBookings: 0,
      reconciled: true,
    });
  });

  it('handles signup, login, logout, validation, and concurrent cancel without double-refund', async () => {
    const agent = request.agent(app);
    const signup = await agent.post('/api/auth/signup').send({
      name: 'Lifecycle User',
      email: 'lifecycle@test.dev',
      password: 'secret123',
    });
    expect(signup.status).toBe(201);

    // Duplicate email rejected
    const dupSignup = await request(app).post('/api/auth/signup').send({
      name: 'Dup',
      email: 'lifecycle@test.dev',
      password: 'secret123',
    });
    expect(dupSignup.status).toBe(409);

    // Logout invalidates session
    await agent.post('/api/auth/logout');
    const meAfterLogout = await agent.get('/api/auth/me');
    expect(meAfterLogout.status).toBe(401);

    // Wrong password rejected, correct password logs in
    const badLogin = await agent
      .post('/api/auth/login')
      .send({ email: 'lifecycle@test.dev', password: 'wrong' });
    expect(badLogin.status).toBe(401);

    const goodLogin = await agent
      .post('/api/auth/login')
      .send({ email: 'lifecycle@test.dev', password: 'secret123' });
    expect(goodLogin.status).toBe(200);

    // Create event and place hold
    const ev = await agent.post('/api/events').send({ name: 'Double Cancel Guard', capacity: 4 });
    const eventId = ev.body.event.id as string;

    const hold = await agent.post(`/api/events/${eventId}/holds`).send({ seats: 3 });
    const holdId = hold.body.hold.id as string;

    // Concurrent cancel on the same hold only releases seats once
    const cancels = await Promise.all([
      agent.post(`/api/holds/${holdId}/cancel`).send({}),
      agent.post(`/api/holds/${holdId}/cancel`).send({}),
    ]);
    expect(cancels.filter((r) => r.status === 200)).toHaveLength(1);
    expect(cancels.filter((r) => r.status === 409)).toHaveLength(1);

    const recon = await agent.get(`/api/events/${eventId}/reconcile`);
    expect(recon.body.reconciliation).toMatchObject({
      capacity: 4,
      heldSeats: 0,
      bookedSeats: 0,
      availableSeats: 4,
      reconciled: true,
    });
  });
});
