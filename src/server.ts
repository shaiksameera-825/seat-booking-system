import { createApp } from './app.js';
import { createDatabase } from './db/database.js';
import { seedInitialEvents } from './db/seed.js';
import { sweepExpiredHolds } from './services/bookingService.js';

const port = Number(process.env.PORT || 3000);
const sweepIntervalMs = Number(process.env.SWEEP_INTERVAL_MS || 5000);

async function start(): Promise<void> {
  const db = await createDatabase();
  await seedInitialEvents(db);
  const app = createApp(db);

  const sweeper = setInterval(() => {
    sweepExpiredHolds(db).catch((err) => {
      console.error('Background hold sweeper error:', err);
    });
  }, sweepIntervalMs);
  sweeper.unref();

  const server = app.listen(port, () => {
    console.log(`SeatLock server listening on http://localhost:${port} (db=${db.driver})`);
  });

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}, shutting down...`);
    clearInterval(sweeper);
    server.close(async () => {
      await db.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
