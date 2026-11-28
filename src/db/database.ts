import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { SCHEMA_SQL } from './schema.js';

export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface DbClient {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface Database {
  readonly driver: 'postgres' | 'pglite';
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface DatabaseOptions {
  databaseUrl?: string;
  pgliteDir?: string;
}

/**
 * Simple FIFO async mutex so single-connection PGlite behaves like a 1-connection pool
 * without interleaving concurrent queries across active BEGIN/COMMIT transactions.
 */
class AsyncMutex {
  private queue: Array<() => void> = [];
  private locked = false;

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.locked) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.locked = true;
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) {
        next();
      } else {
        this.locked = false;
      }
    }
  }
}

export async function createDatabase(options: DatabaseOptions = {}): Promise<Database> {
  const databaseUrl =
    options.databaseUrl !== undefined
      ? options.databaseUrl.trim()
      : options.pgliteDir !== undefined
        ? ''
        : process.env.DATABASE_URL?.trim() || '';

  if (databaseUrl) {
    const sslRequired =
      process.env.PGSSLMODE === 'require' ||
      databaseUrl.includes('sslmode=require') ||
      databaseUrl.includes('neon.tech') ||
      databaseUrl.includes('supabase.co') ||
      databaseUrl.includes('render.com');

    const pool = new pg.Pool({
      connectionString: databaseUrl,
      max: 20,
      ssl: sslRequired ? { rejectUnauthorized: false } : undefined,
    });

    await pool.query(SCHEMA_SQL);

    return {
      driver: 'postgres',
      async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
        const res = await pool.query(sql, params);
        return {
          rows: res.rows as T[],
          rowCount: res.rowCount ?? res.rows.length,
        };
      },
      async withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const txClient: DbClient = {
            async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
              const res = await client.query(sql, params);
              return {
                rows: res.rows as R[],
                rowCount: res.rowCount ?? res.rows.length,
              };
            },
          };
          const result = await fn(txClient);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      },
      async close(): Promise<void> {
        await pool.end();
      },
    };
  }

  // Embedded PostgreSQL (PGlite) for zero-setup local dev & automated tests
  const dir = options.pgliteDir ?? process.env.PGLITE_DATA_DIR ?? path.resolve(process.cwd(), 'data/pglite');
  const pglite =
    dir === ':memory:'
      ? new PGlite()
      : (() => {
          fs.mkdirSync(dir, { recursive: true });
          return new PGlite(dir);
        })();

  await pglite.waitReady;
  await pglite.exec(SCHEMA_SQL);

  const mutex = new AsyncMutex();

  const rawClient: DbClient = {
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
      const res = await pglite.query<T>(sql, params);
      return {
        rows: res.rows,
        rowCount: res.affectedRows ?? res.rows.length,
      };
    },
  };

  return {
    driver: 'pglite',
    query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
      return mutex.runExclusive(() => rawClient.query<T>(sql, params));
    },
    withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
      return mutex.runExclusive(async () => {
        await pglite.query('BEGIN');
        try {
          const result = await fn(rawClient);
          await pglite.query('COMMIT');
          return result;
        } catch (err) {
          await pglite.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      });
    },
    async close(): Promise<void> {
      await pglite.close();
    },
  };
}
