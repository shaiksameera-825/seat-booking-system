import crypto from 'node:crypto';
import type { Database, DbClient } from '../db/database.js';
import { AppError, isPgCheckViolation, isPgUniqueViolation } from '../lib/errors.js';
import type { BookingDto, EventDto, HoldDto, ReconciliationDto } from '../types.js';

interface EventRow {
  id: string;
  organizer_id: string;
  organizer_name?: string;
  name: string;
  description: string;
  venue: string;
  starts_at: Date | string | null;
  capacity: number;
  held_seats: number;
  booked_seats: number;
  created_at: Date | string;
}

interface HoldRow {
  id: string;
  event_id: string;
  event_name?: string;
  user_id: string;
  seats: number;
  status: 'ACTIVE' | 'CONFIRMED' | 'CANCELLED' | 'EXPIRED';
  expires_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface BookingRow {
  id: string;
  event_id: string;
  event_name?: string;
  user_id: string;
  hold_id: string;
  seats: number;
  status: 'CONFIRMED' | 'CANCELLED';
  idempotency_key: string;
  created_at: Date | string;
  cancelled_at: Date | string | null;
}

interface IdempotencyRow {
  user_id: string;
  idempotency_key: string;
  hold_id: string;
  booking_id: string;
  response_status: number;
  response_body: ConfirmResult | string;
}

export interface ConfirmResult {
  booking: BookingDto;
  hold: HoldDto;
  event: EventDto;
  idempotentReplay: boolean;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertValidUuid(id: string, label: string): void {
  if (!UUID_REGEX.test(id)) {
    throw new AppError(400, 'INVALID_ID', `Invalid ${label} ID.`);
  }
}

function toEventDto(row: EventRow): EventDto {
  const capacity = Number(row.capacity);
  const heldSeats = Number(row.held_seats);
  const bookedSeats = Number(row.booked_seats);
  return {
    id: row.id,
    organizerId: row.organizer_id,
    organizerName: row.organizer_name ?? 'Organizer',
    name: row.name,
    description: row.description,
    venue: row.venue,
    startsAt: row.starts_at ? new Date(row.starts_at).toISOString() : null,
    capacity,
    heldSeats,
    bookedSeats,
    availableSeats: capacity - heldSeats - bookedSeats,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function toHoldDto(row: HoldRow): HoldDto {
  return {
    id: row.id,
    eventId: row.event_id,
    ...(row.event_name ? { eventName: row.event_name } : {}),
    userId: row.user_id,
    seats: Number(row.seats),
    status: row.status,
    expiresAt: new Date(row.expires_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function toBookingDto(row: BookingRow): BookingDto {
  return {
    id: row.id,
    eventId: row.event_id,
    ...(row.event_name ? { eventName: row.event_name } : {}),
    userId: row.user_id,
    holdId: row.hold_id,
    seats: Number(row.seats),
    status: row.status,
    idempotencyKey: row.idempotency_key,
    createdAt: new Date(row.created_at).toISOString(),
    cancelledAt: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
  };
}

async function fetchEventWithOrganizer(tx: DbClient, eventId: string): Promise<EventDto> {
  const res = await tx.query<EventRow>(
    `SELECT e.*, u.name AS organizer_name
     FROM events e
     JOIN users u ON u.id = e.organizer_id
     WHERE e.id = $1`,
    [eventId]
  );
  if (res.rows.length === 0) {
    throw new AppError(404, 'EVENT_NOT_FOUND', 'Event not found.');
  }
  return toEventDto(res.rows[0]);
}

/**
 * Releases any expired ACTIVE holds for an event inside an existing transaction
 * that already holds a FOR UPDATE lock on the event row.
 */
export async function expireOverdueHoldsForEvent(tx: DbClient, eventId: string): Promise<number> {
  const expired = await tx.query<{ seats: number }>(
    `UPDATE holds
     SET status = 'EXPIRED', updated_at = NOW()
     WHERE event_id = $1
       AND status = 'ACTIVE'
       AND expires_at <= NOW()
     RETURNING seats`,
    [eventId]
  );

  const releasedSeats = expired.rows.reduce((sum, row) => sum + Number(row.seats), 0);
  if (releasedSeats > 0) {
    await tx.query(
      `UPDATE events
       SET held_seats = held_seats - $2
       WHERE id = $1`,
      [eventId, releasedSeats]
    );
  }
  return releasedSeats;
}

/**
 * Sweeps all overdue ACTIVE holds across all events using per-event row locks.
 * Safe to invoke both lazily on read endpoints and periodically in the background.
 */
export async function sweepExpiredHolds(db: Database): Promise<number> {
  const staleEvents = await db.query<{ event_id: string }>(
    `SELECT DISTINCT event_id
     FROM holds
     WHERE status = 'ACTIVE' AND expires_at <= NOW()`
  );

  let totalReleased = 0;
  for (const row of staleEvents.rows) {
    const released = await db.withTransaction(async (tx) => {
      const ev = await tx.query<{ id: string }>(
        `SELECT id FROM events WHERE id = $1 FOR UPDATE`,
        [row.event_id]
      );
      if (ev.rows.length === 0) return 0;
      return expireOverdueHoldsForEvent(tx, row.event_id);
    });
    totalReleased += released;
  }
  return totalReleased;
}

export async function createEvent(
  db: Database,
  organizerId: string,
  input: { name: string; capacity: number; description?: string; venue?: string; startsAt?: string | null }
): Promise<EventDto> {
  const name = input.name?.trim() ?? '';
  const description = input.description?.trim() ?? '';
  const venue = input.venue?.trim() ?? '';
  const capacity = Number(input.capacity);

  if (name.length < 2 || name.length > 120) {
    throw new AppError(400, 'INVALID_EVENT_NAME', 'Event name must be between 2 and 120 characters.');
  }
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 1_000_000) {
    throw new AppError(400, 'INVALID_CAPACITY', 'Capacity must be a positive integer.');
  }

  let startsAtIso: string | null = null;
  if (input.startsAt) {
    const parsed = new Date(input.startsAt);
    if (Number.isNaN(parsed.getTime())) {
      throw new AppError(400, 'INVALID_DATE', 'Invalid start date/time.');
    }
    startsAtIso = parsed.toISOString();
  }

  const eventId = crypto.randomUUID();
  return db.withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO events (id, organizer_id, name, description, venue, starts_at, capacity)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [eventId, organizerId, name, description, venue, startsAtIso, capacity]
    );
    return fetchEventWithOrganizer(tx, eventId);
  });
}

export async function listEvents(db: Database): Promise<EventDto[]> {
  await sweepExpiredHolds(db);
  const res = await db.query<EventRow>(
    `SELECT e.*, u.name AS organizer_name
     FROM events e
     JOIN users u ON u.id = e.organizer_id
     ORDER BY e.created_at DESC`
  );
  return res.rows.map(toEventDto);
}

export async function getEvent(db: Database, eventId: string): Promise<EventDto> {
  assertValidUuid(eventId, 'event');
  return db.withTransaction(async (tx) => {
    const locked = await tx.query<{ id: string }>(
      `SELECT id FROM events WHERE id = $1 FOR UPDATE`,
      [eventId]
    );
    if (locked.rows.length === 0) {
      throw new AppError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    }
    await expireOverdueHoldsForEvent(tx, eventId);
    return fetchEventWithOrganizer(tx, eventId);
  });
}

export async function placeHold(
  db: Database,
  userId: string,
  eventId: string,
  seats: number,
  ttlSeconds: number
): Promise<{ hold: HoldDto; event: EventDto }> {
  assertValidUuid(eventId, 'event');
  if (!Number.isInteger(seats) || seats < 1) {
    throw new AppError(400, 'INVALID_SEATS', 'Seats must be a positive integer.');
  }
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new AppError(400, 'INVALID_TTL', 'Hold TTL must be positive.');
  }

  try {
    return await db.withTransaction(async (tx) => {
      // G1: Lock the event row first so concurrent claims serialize in the database.
      const eventRes = await tx.query<EventRow>(
        `SELECT * FROM events WHERE id = $1 FOR UPDATE`,
        [eventId]
      );
      if (eventRes.rows.length === 0) {
        throw new AppError(404, 'EVENT_NOT_FOUND', 'Event not found.');
      }

      // G2: Reclaim any expired holds on this event before checking availability.
      await expireOverdueHoldsForEvent(tx, eventId);

      // Atomic conditional UPDATE guarded by capacity check + DB CHECK constraint.
      const updated = await tx.query<EventRow>(
        `UPDATE events
         SET held_seats = held_seats + $2
         WHERE id = $1
           AND (held_seats + booked_seats + $2) <= capacity
         RETURNING *`,
        [eventId, seats]
      );

      if (updated.rowCount === 0) {
        const current = await fetchEventWithOrganizer(tx, eventId);
        throw new AppError(
          409,
          'INSUFFICIENT_SEATS',
          `Only ${current.availableSeats} seat(s) available; requested ${seats}.`,
          { availableSeats: current.availableSeats, requestedSeats: seats }
        );
      }

      const holdId = crypto.randomUUID();
      const holdRes = await tx.query<HoldRow>(
        `INSERT INTO holds (id, event_id, user_id, seats, status, expires_at)
         VALUES ($1, $2, $3, $4, 'ACTIVE', NOW() + ($5 * INTERVAL '1 second'))
         RETURNING *`,
        [holdId, eventId, userId, seats, ttlSeconds]
      );

      const event = await fetchEventWithOrganizer(tx, eventId);
      return { hold: toHoldDto(holdRes.rows[0]), event };
    });
  } catch (err) {
    if (isPgCheckViolation(err)) {
      throw new AppError(409, 'INSUFFICIENT_SEATS', 'Not enough seats remaining.');
    }
    throw err;
  }
}

export async function confirmHold(
  db: Database,
  userId: string,
  holdId: string,
  rawIdempotencyKey: string
): Promise<ConfirmResult> {
  assertValidUuid(holdId, 'hold');
  const idempotencyKey = rawIdempotencyKey?.trim() ?? '';
  if (!idempotencyKey || idempotencyKey.length > 255) {
    throw new AppError(
      400,
      'MISSING_IDEMPOTENCY_KEY',
      'A non-empty Idempotency-Key header or idempotencyKey field is required.'
    );
  }

  return db.withTransaction(async (tx) => {
    // Look up event_id first so every transaction acquires locks in consistent order: events -> holds.
    const lookup = await tx.query<{ id: string; event_id: string }>(
      `SELECT id, event_id FROM holds WHERE id = $1`,
      [holdId]
    );
    if (lookup.rows.length === 0) {
      throw new AppError(404, 'HOLD_NOT_FOUND', 'Hold not found.');
    }
    const eventId = lookup.rows[0].event_id;

    // 1. Lock event row
    await tx.query(`SELECT id FROM events WHERE id = $1 FOR UPDATE`, [eventId]);

    // 2. Expire overdue active holds for this event (does not touch CONFIRMED holds)
    await expireOverdueHoldsForEvent(tx, eventId);

    // 3. Lock hold row
    const holdRes = await tx.query<HoldRow>(
      `SELECT * FROM holds WHERE id = $1 FOR UPDATE`,
      [holdId]
    );
    const holdRow = holdRes.rows[0];
    if (!holdRow) {
      throw new AppError(404, 'HOLD_NOT_FOUND', 'Hold not found.');
    }

    // 4. G4: Owners only — refuse server-side before revealing or modifying anything.
    if (holdRow.user_id !== userId) {
      throw new AppError(403, 'FORBIDDEN', 'You do not own this hold.');
    }

    // 5. G3: Check idempotency key BEFORE hold status so retries always return the stored booking.
    const existingIdem = await tx.query<IdempotencyRow>(
      `SELECT * FROM idempotency_keys
       WHERE user_id = $1 AND idempotency_key = $2`,
      [userId, idempotencyKey]
    );
    if (existingIdem.rows.length > 0) {
      const record = existingIdem.rows[0];
      if (record.hold_id !== holdId) {
        throw new AppError(
          409,
          'IDEMPOTENCY_KEY_CONFLICT',
          'This idempotency key was already used for a different hold.'
        );
      }
      const storedBody =
        typeof record.response_body === 'string'
          ? (JSON.parse(record.response_body) as ConfirmResult)
          : record.response_body;

      return {
        ...storedBody,
        idempotentReplay: true,
      };
    }

    // 6. Validate hold state
    if (holdRow.status === 'EXPIRED') {
      throw new AppError(410, 'HOLD_EXPIRED', 'This hold has expired and its seats were returned.');
    }
    if (holdRow.status === 'CANCELLED') {
      throw new AppError(409, 'HOLD_CANCELLED', 'This hold has been cancelled.');
    }
    if (holdRow.status === 'CONFIRMED') {
      throw new AppError(
        409,
        'HOLD_ALREADY_CONFIRMED',
        'This hold has already been confirmed with a different idempotency key.'
      );
    }

    const seats = Number(holdRow.seats);

    // 7. Move seats from held_seats -> booked_seats atomically
    const eventUpdate = await tx.query<EventRow>(
      `UPDATE events
       SET held_seats = held_seats - $2,
           booked_seats = booked_seats + $2
       WHERE id = $1
         AND held_seats >= $2
       RETURNING *`,
      [eventId, seats]
    );
    if (eventUpdate.rowCount === 0) {
      throw new AppError(409, 'HOLD_STATE_CONFLICT', 'Could not transfer held seats to booked seats.');
    }

    // 8. Mark hold confirmed
    const updatedHoldRes = await tx.query<HoldRow>(
      `UPDATE holds
       SET status = 'CONFIRMED', updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [holdId]
    );

    // 9. Create booking (UNIQUE constraint on hold_id provides secondary DB guard)
    const bookingId = crypto.randomUUID();
    let bookingRes;
    try {
      bookingRes = await tx.query<BookingRow>(
        `INSERT INTO bookings (id, event_id, user_id, hold_id, seats, status, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, 'CONFIRMED', $6)
         RETURNING *`,
        [bookingId, eventId, userId, holdId, seats, idempotencyKey]
      );
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new AppError(409, 'HOLD_ALREADY_CONFIRMED', 'Hold is already confirmed.');
      }
      throw err;
    }

    const event = await fetchEventWithOrganizer(tx, eventId);
    const resultPayload: ConfirmResult = {
      booking: {
        ...toBookingDto(bookingRes.rows[0]),
        eventName: event.name,
      },
      hold: {
        ...toHoldDto(updatedHoldRes.rows[0]),
        eventName: event.name,
      },
      event,
      idempotentReplay: false,
    };

    await tx.query(
      `INSERT INTO idempotency_keys (user_id, idempotency_key, hold_id, booking_id, response_status, response_body)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [userId, idempotencyKey, holdId, bookingId, 201, JSON.stringify(resultPayload)]
    );

    return resultPayload;
  });
}

export async function cancelHold(
  db: Database,
  userId: string,
  holdId: string
): Promise<{ hold: HoldDto; event: EventDto }> {
  assertValidUuid(holdId, 'hold');

  return db.withTransaction(async (tx) => {
    const lookup = await tx.query<{ id: string; event_id: string }>(
      `SELECT id, event_id FROM holds WHERE id = $1`,
      [holdId]
    );
    if (lookup.rows.length === 0) {
      throw new AppError(404, 'HOLD_NOT_FOUND', 'Hold not found.');
    }
    const eventId = lookup.rows[0].event_id;

    await tx.query(`SELECT id FROM events WHERE id = $1 FOR UPDATE`, [eventId]);
    await expireOverdueHoldsForEvent(tx, eventId);

    const holdRes = await tx.query<HoldRow>(
      `SELECT * FROM holds WHERE id = $1 FOR UPDATE`,
      [holdId]
    );
    const holdRow = holdRes.rows[0];
    if (!holdRow) {
      throw new AppError(404, 'HOLD_NOT_FOUND', 'Hold not found.');
    }

    // G4: Owners only
    if (holdRow.user_id !== userId) {
      throw new AppError(403, 'FORBIDDEN', 'You do not own this hold.');
    }

    if (holdRow.status === 'EXPIRED') {
      throw new AppError(410, 'HOLD_EXPIRED', 'This hold has already expired.');
    }
    if (holdRow.status === 'CANCELLED') {
      throw new AppError(409, 'HOLD_ALREADY_CANCELLED', 'This hold is already cancelled.');
    }
    if (holdRow.status === 'CONFIRMED') {
      throw new AppError(409, 'HOLD_ALREADY_CONFIRMED', 'This hold is already confirmed; cancel the booking instead.');
    }

    const updatedHold = await tx.query<HoldRow>(
      `UPDATE holds
       SET status = 'CANCELLED', updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [holdId]
    );

    await tx.query(
      `UPDATE events
       SET held_seats = held_seats - $2
       WHERE id = $1 AND held_seats >= $2`,
      [eventId, Number(holdRow.seats)]
    );

    const event = await fetchEventWithOrganizer(tx, eventId);
    return {
      hold: { ...toHoldDto(updatedHold.rows[0]), eventName: event.name },
      event,
    };
  });
}

export async function cancelBooking(
  db: Database,
  userId: string,
  bookingId: string
): Promise<{ booking: BookingDto; event: EventDto }> {
  assertValidUuid(bookingId, 'booking');

  return db.withTransaction(async (tx) => {
    const lookup = await tx.query<{ id: string; event_id: string }>(
      `SELECT id, event_id FROM bookings WHERE id = $1`,
      [bookingId]
    );
    if (lookup.rows.length === 0) {
      throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }
    const eventId = lookup.rows[0].event_id;

    await tx.query(`SELECT id FROM events WHERE id = $1 FOR UPDATE`, [eventId]);
    await expireOverdueHoldsForEvent(tx, eventId);

    const bookingRes = await tx.query<BookingRow>(
      `SELECT * FROM bookings WHERE id = $1 FOR UPDATE`,
      [bookingId]
    );
    const bookingRow = bookingRes.rows[0];
    if (!bookingRow) {
      throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    // G4: Owners only
    if (bookingRow.user_id !== userId) {
      throw new AppError(403, 'FORBIDDEN', 'You do not own this booking.');
    }

    if (bookingRow.status === 'CANCELLED') {
      throw new AppError(409, 'BOOKING_ALREADY_CANCELLED', 'This booking is already cancelled.');
    }

    const updatedBooking = await tx.query<BookingRow>(
      `UPDATE bookings
       SET status = 'CANCELLED', cancelled_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [bookingId]
    );

    await tx.query(
      `UPDATE events
       SET booked_seats = booked_seats - $2
       WHERE id = $1 AND booked_seats >= $2`,
      [eventId, Number(bookingRow.seats)]
    );

    const event = await fetchEventWithOrganizer(tx, eventId);
    return {
      booking: { ...toBookingDto(updatedBooking.rows[0]), eventName: event.name },
      event,
    };
  });
}

export async function listUserActivity(
  db: Database,
  userId: string
): Promise<{ holds: HoldDto[]; bookings: BookingDto[] }> {
  await sweepExpiredHolds(db);

  const [holdsRes, bookingsRes] = await Promise.all([
    db.query<HoldRow>(
      `SELECT h.*, e.name AS event_name
       FROM holds h
       JOIN events e ON e.id = h.event_id
       WHERE h.user_id = $1
       ORDER BY h.created_at DESC`,
      [userId]
    ),
    db.query<BookingRow>(
      `SELECT b.*, e.name AS event_name
       FROM bookings b
       JOIN events e ON e.id = b.event_id
       WHERE b.user_id = $1
       ORDER BY b.created_at DESC`,
      [userId]
    ),
  ]);

  return {
    holds: holdsRes.rows.map(toHoldDto),
    bookings: bookingsRes.rows.map(toBookingDto),
  };
}

export async function reconcileEvent(db: Database, eventId: string): Promise<ReconciliationDto> {
  assertValidUuid(eventId, 'event');

  return db.withTransaction(async (tx) => {
    const evRes = await tx.query<EventRow>(
      `SELECT * FROM events WHERE id = $1 FOR UPDATE`,
      [eventId]
    );
    if (evRes.rows.length === 0) {
      throw new AppError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    }

    await expireOverdueHoldsForEvent(tx, eventId);

    const freshRes = await tx.query<EventRow>(`SELECT * FROM events WHERE id = $1`, [eventId]);
    const ev = freshRes.rows[0];

    const holdsSumRes = await tx.query<{ total: number }>(
      `SELECT COALESCE(SUM(seats), 0)::int AS total
       FROM holds
       WHERE event_id = $1 AND status = 'ACTIVE'`,
      [eventId]
    );
    const bookingsSumRes = await tx.query<{ total: number }>(
      `SELECT COALESCE(SUM(seats), 0)::int AS total
       FROM bookings
       WHERE event_id = $1 AND status = 'CONFIRMED'`,
      [eventId]
    );

    const capacity = Number(ev.capacity);
    const heldSeats = Number(ev.held_seats);
    const bookedSeats = Number(ev.booked_seats);
    const availableSeats = capacity - heldSeats - bookedSeats;
    const ledgerActiveHolds = Number(holdsSumRes.rows[0].total);
    const ledgerConfirmedBookings = Number(bookingsSumRes.rows[0].total);

    const reconciled =
      heldSeats === ledgerActiveHolds &&
      bookedSeats === ledgerConfirmedBookings &&
      availableSeats >= 0 &&
      availableSeats + heldSeats + bookedSeats === capacity;

    return {
      eventId: ev.id,
      eventName: ev.name,
      capacity,
      heldSeats,
      bookedSeats,
      availableSeats,
      ledgerActiveHolds,
      ledgerConfirmedBookings,
      reconciled,
      checkedAt: new Date().toISOString(),
    };
  });
}
