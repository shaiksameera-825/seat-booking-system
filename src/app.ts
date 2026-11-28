import fs from 'node:fs';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Database } from './db/database.js';
import { AppError } from './lib/errors.js';
import { getUserBySessionToken, logIn, logOut, signUp } from './services/authService.js';
import {
  cancelBooking,
  cancelHold,
  confirmHold,
  createEvent,
  getEvent,
  listEvents,
  listUserActivity,
  placeHold,
  reconcileEvent,
} from './services/bookingService.js';
import type { UserDto } from './types.js';

export const SESSION_COOKIE_NAME = 'seatlock_session';

export interface AppConfig {
  holdTtlSeconds?: number;
  trustProxy?: boolean;
  publicDir?: string;
}

interface AuthenticatedRequest extends Request {
  user?: UserDto;
  sessionToken?: string;
}

function extractSessionToken(req: Request): string | undefined {
  const cookieToken = req.cookies?.[SESSION_COOKIE_NAME];
  if (typeof cookieToken === 'string' && cookieToken.length > 0) {
    return cookieToken;
  }
  const authHeader = req.header('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    return token || undefined;
  }
  return undefined;
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const isHttps = req.secure || req.header('x-forwarded-proto') === 'https';
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' && isHttps,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

export function createApp(db: Database, config: AppConfig = {}): express.Express {
  const app = express();
  const holdTtlSeconds = config.holdTtlSeconds ?? Number(process.env.HOLD_TTL_SECONDS || 120);

  if (config.trustProxy || process.env.TRUST_PROXY === 'true') {
    app.set('trust proxy', 1);
  }

  app.use(express.json({ limit: '256kb' }));
  app.use(cookieParser());

  // Async wrapper so thrown errors forward cleanly to Express error middleware
  const asyncHandler =
    (fn: (req: AuthenticatedRequest, res: Response, next: NextFunction) => Promise<void>) =>
    (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      Promise.resolve(fn(req, res, next)).catch(next);
    };

  const requireAuth = asyncHandler(async (req, _res, next) => {
    const token = extractSessionToken(req);
    if (!token) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required.');
    }
    const user = await getUserBySessionToken(db, token);
    if (!user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Session expired or invalid. Please log in again.');
    }
    req.user = user;
    req.sessionToken = token;
    next();
  });

  // Health check
  app.get(
    '/api/health',
    asyncHandler(async (_req, res) => {
      await db.query('SELECT 1');
      res.json({
        ok: true,
        driver: db.driver,
        holdTtlSeconds,
        timestamp: new Date().toISOString(),
      });
    })
  );

  // Auth routes
  app.post(
    '/api/auth/signup',
    asyncHandler(async (req, res) => {
      const { name = '', email = '', password = '' } = req.body ?? {};
      const { user, sessionToken } = await signUp(db, {
        name: String(name),
        email: String(email),
        password: String(password),
      });
      setSessionCookie(req, res, sessionToken);
      res.status(201).json({ user });
    })
  );

  app.post(
    '/api/auth/login',
    asyncHandler(async (req, res) => {
      const { email = '', password = '' } = req.body ?? {};
      const { user, sessionToken } = await logIn(db, {
        email: String(email),
        password: String(password),
      });
      setSessionCookie(req, res, sessionToken);
      res.json({ user });
    })
  );

  app.post(
    '/api/auth/logout',
    asyncHandler(async (req, res) => {
      const token = extractSessionToken(req);
      await logOut(db, token);
      res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
      res.json({ ok: true });
    })
  );

  app.get(
    '/api/auth/me',
    requireAuth,
    asyncHandler(async (req, res) => {
      res.json({ user: req.user, holdTtlSeconds });
    })
  );

  // Events routes
  app.get(
    '/api/events',
    requireAuth,
    asyncHandler(async (_req, res) => {
      const events = await listEvents(db);
      res.json({ events, holdTtlSeconds });
    })
  );

  app.post(
    '/api/events',
    requireAuth,
    asyncHandler(async (req, res) => {
      const { name, capacity, description, venue, startsAt } = req.body ?? {};
      const event = await createEvent(db, req.user!.id, {
        name: String(name ?? ''),
        capacity: Number(capacity),
        description: description ? String(description) : '',
        venue: venue ? String(venue) : '',
        startsAt: startsAt ? String(startsAt) : null,
      });
      res.status(201).json({ event });
    })
  );

  app.get(
    '/api/events/:id',
    requireAuth,
    asyncHandler(async (req, res) => {
      const event = await getEvent(db, String(req.params.id));
      res.json({ event, holdTtlSeconds });
    })
  );

  app.get(
    '/api/events/:id/reconcile',
    requireAuth,
    asyncHandler(async (req, res) => {
      const report = await reconcileEvent(db, String(req.params.id));
      res.json({ reconciliation: report });
    })
  );

  // Holds & Bookings routes
  app.post(
    '/api/events/:id/holds',
    requireAuth,
    asyncHandler(async (req, res) => {
      const seats = Number(req.body?.seats ?? 1);
      const result = await placeHold(db, req.user!.id, String(req.params.id), seats, holdTtlSeconds);
      res.status(201).json(result);
    })
  );

  app.post(
    '/api/holds/:id/confirm',
    requireAuth,
    asyncHandler(async (req, res) => {
      const key = req.header('Idempotency-Key') ?? req.body?.idempotencyKey ?? '';
      const result = await confirmHold(db, req.user!.id, String(req.params.id), String(key));
      if (result.idempotentReplay) {
        res.setHeader('X-Idempotent-Replay', 'true');
        res.status(200).json(result);
        return;
      }
      res.status(201).json(result);
    })
  );

  app.post(
    '/api/holds/:id/cancel',
    requireAuth,
    asyncHandler(async (req, res) => {
      const result = await cancelHold(db, req.user!.id, String(req.params.id));
      res.json(result);
    })
  );

  app.post(
    '/api/bookings/:id/cancel',
    requireAuth,
    asyncHandler(async (req, res) => {
      const result = await cancelBooking(db, req.user!.id, String(req.params.id));
      res.json(result);
    })
  );

  app.get(
    '/api/my/bookings',
    requireAuth,
    asyncHandler(async (req, res) => {
      const activity = await listUserActivity(db, req.user!.id);
      res.json(activity);
    })
  );

  // Unknown API routes return JSON 404
  app.use('/api', (_req, res) => {
    res.status(404).json({
      error: { code: 'NOT_FOUND', message: 'API endpoint not found.' },
    });
  });

  // Serve built React frontend in production / after build
  const publicDir = config.publicDir ?? path.resolve(process.cwd(), 'dist/public');
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(publicDir, 'index.html'));
    });
  }

  // Centralized error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        },
      });
      return;
    }

    console.error('Unhandled error:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred.',
      },
    });
  });

  return app;
}
