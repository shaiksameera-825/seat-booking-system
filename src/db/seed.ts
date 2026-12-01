import crypto from 'node:crypto';
import type { Database } from './database.js';
import { hashPassword } from '../lib/crypto.js';

const DEMO_EVENTS = [
  {
    name: 'Midnight Synthwave Live',
    venue: 'Echo Arena, Main Hall',
    description: 'Intimate standing & balcony concert with live analog visuals. Doors open at 7:30 PM.',
    capacity: 24,
    daysFromNow: 3,
  },
  {
    name: 'Express Intercity Coach #402',
    venue: 'Central Terminal Gate B -> Bayfront',
    description: 'Non-stop evening luxury sleeper coach with reserved reclining window and aisle seats.',
    capacity: 12,
    daysFromNow: 1,
  },
  {
    name: 'Distributed Systems Hands-On Workshop',
    venue: 'Foundry Lab, Room 304',
    description: 'Small-group engineering workshop covering locks, queues, and transactional reliability.',
    capacity: 15,
    daysFromNow: 5,
  },
  {
    name: 'Stand-Up Comedy Late Show',
    venue: 'The Velvet Cellar Club',
    description: 'Two-hour curated lineup with headliners. Limited front-room seating.',
    capacity: 18,
    daysFromNow: 2,
  },
  {
    name: 'Sunrise Coastal Ferry Charter',
    venue: 'Pier 7 Marina',
    description: 'Early morning scenic crossing with upper-deck seating and onboard coffee bar.',
    capacity: 10,
    daysFromNow: 4,
  },
  {
    name: 'AI & Product Architecture Summit',
    venue: 'Civic Auditorium, West Wing',
    description: 'Full-day single-track conference with live Q&A and builder demos.',
    capacity: 40,
    daysFromNow: 7,
  },
];

export async function seedInitialEvents(db: Database): Promise<void> {
  const countRes = await db.query<{ count: string | number }>(`SELECT COUNT(*)::int AS count FROM events`);
  const existingCount = Number(countRes.rows[0]?.count ?? 0);
  if (existingCount > 0) return;

  const organizerEmail = 'events@seatlock.app';
  let organizerId: string;

  const existingOrg = await db.query<{ id: string }>(
    `SELECT id FROM users WHERE email = $1`,
    [organizerEmail]
  );

  if (existingOrg.rows.length > 0) {
    organizerId = existingOrg.rows[0].id;
  } else {
    organizerId = crypto.randomUUID();
    const passwordHash = await hashPassword(crypto.randomBytes(24).toString('hex'));
    await db.query(
      `INSERT INTO users (id, email, name, password_hash)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING`,
      [organizerId, organizerEmail, 'SeatLock Box Office', passwordHash]
    );
    const orgRow = await db.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [
      organizerEmail,
    ]);
    organizerId = orgRow.rows[0].id;
  }

  for (const ev of DEMO_EVENTS) {
    const startsAt = new Date(Date.now() + ev.daysFromNow * 24 * 60 * 60 * 1000);
    startsAt.setHours(19, 30, 0, 0);
    await db.query(
      `INSERT INTO events (id, organizer_id, name, description, venue, starts_at, capacity)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        crypto.randomUUID(),
        organizerId,
        ev.name,
        ev.description,
        ev.venue,
        startsAt.toISOString(),
        ev.capacity,
      ]
    );
  }
}
