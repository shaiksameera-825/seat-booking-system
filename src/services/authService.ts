import crypto from 'node:crypto';
import type { Database } from '../db/database.js';
import { generateSessionToken, hashPassword, hashSessionToken, verifyPassword } from '../lib/crypto.js';
import { AppError, isPgUniqueViolation } from '../lib/errors.js';
import type { UserDto } from '../types.js';

interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  created_at: Date | string;
}

interface SessionUserRow {
  id: string;
  email: string;
  name: string;
  created_at: Date | string;
}

const SESSION_TTL_DAYS = 7;

function toUserDto(row: Pick<UserRow, 'id' | 'email' | 'name' | 'created_at'>): UserDto {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function signUp(
  db: Database,
  input: { name: string; email: string; password: string }
): Promise<{ user: UserDto; sessionToken: string }> {
  const name = input.name.trim();
  const email = normalizeEmail(input.email);
  const password = input.password;

  if (name.length < 2 || name.length > 80) {
    throw new AppError(400, 'INVALID_NAME', 'Name must be between 2 and 80 characters.');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AppError(400, 'INVALID_EMAIL', 'Please enter a valid email address.');
  }
  if (password.length < 6 || password.length > 128) {
    throw new AppError(400, 'INVALID_PASSWORD', 'Password must be at least 6 characters.');
  }

  const userId = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  const rawToken = generateSessionToken();
  const tokenHash = hashSessionToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);

  try {
    const user = await db.withTransaction(async (tx) => {
      const inserted = await tx.query<UserRow>(
        `INSERT INTO users (id, email, name, password_hash)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, name, password_hash, created_at`,
        [userId, email, name, passwordHash]
      );

      await tx.query(
        `INSERT INTO sessions (id, user_id, expires_at)
         VALUES ($1, $2, $3)`,
        [tokenHash, userId, expiresAt.toISOString()]
      );

      return toUserDto(inserted.rows[0]);
    });

    return { user, sessionToken: rawToken };
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
    }
    throw err;
  }
}

export async function logIn(
  db: Database,
  input: { email: string; password: string }
): Promise<{ user: UserDto; sessionToken: string }> {
  const email = normalizeEmail(input.email);
  const password = input.password;

  if (!email || !password) {
    throw new AppError(400, 'MISSING_CREDENTIALS', 'Email and password are required.');
  }

  const res = await db.query<UserRow>(
    `SELECT id, email, name, password_hash, created_at
     FROM users
     WHERE email = $1`,
    [email]
  );

  const userRow = res.rows[0];
  if (!userRow || !(await verifyPassword(password, userRow.password_hash))) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  }

  const rawToken = generateSessionToken();
  const tokenHash = hashSessionToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);

  await db.query(
    `INSERT INTO sessions (id, user_id, expires_at)
     VALUES ($1, $2, $3)`,
    [tokenHash, userRow.id, expiresAt.toISOString()]
  );

  return { user: toUserDto(userRow), sessionToken: rawToken };
}

export async function getUserBySessionToken(db: Database, rawToken: string): Promise<UserDto | null> {
  if (!rawToken) return null;
  const tokenHash = hashSessionToken(rawToken);

  const res = await db.query<SessionUserRow>(
    `SELECT u.id, u.email, u.name, u.created_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.id = $1 AND s.expires_at > NOW()`,
    [tokenHash]
  );

  const row = res.rows[0];
  return row ? toUserDto(row) : null;
}

export async function logOut(db: Database, rawToken: string | undefined): Promise<void> {
  if (!rawToken) return;
  const tokenHash = hashSessionToken(rawToken);
  await db.query(`DELETE FROM sessions WHERE id = $1`, [tokenHash]);
}
