import express from 'express';
import { connectDb, pingDb, closeDb } from './db.js';
import importRouter from './routes/import.js';
import sessionsRouter from './routes/sessions.js';
import { httpMetrics, metricsHandler } from './metrics.js';

const app = express();
const port = Number(process.env.PORT ?? 3000);

app.use(httpMetrics);
app.use(express.json({ limit: '500mb' }));

app.get('/metrics', metricsHandler);

app.get('/health', async (req, res) => {
  const mongo = await pingDb().catch(() => false);
  res.status(mongo ? 200 : 503).json({ status: mongo ? 'ok' : 'degraded', mongo });
});

app.use('/api/import', importRouter);
app.use('/api/sessions', sessionsRouter);

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err, req, res, next) => {
  const status = err.status ?? err.statusCode ?? 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message ?? 'Internal Server Error' });
});

await connectDb();

const server = app.listen(port, () => {
  console.log(`API listening on http://localhost:${port}`);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  await new Promise((resolve) => server.close(resolve));
  await closeDb();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
