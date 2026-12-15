// Smoke load test for GET /api/sessions.
// Usage: npm run load:sessions -- [--connections 100] [--duration 30] [--path '/api/sessions?limit=20']
import autocannon from 'autocannon';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : fallback;
}

const baseUrl = arg('url', process.env.TARGET_URL ?? 'http://localhost:3000');
const connections = Number(arg('connections', 100));
const duration = Number(arg('duration', 30));
const fixedPath = arg('path');

// A realistic mix of list / filter / search / sort queries across random pages.
const QUERIES = [
  'limit=20',
  'country=IN&deviceType=tv&limit=20',
  'genre=Drama&sort=-watchedSeconds&limit=20',
  'plan=premium&quality=4K&completed=true&limit=20',
  'q=beyond&limit=20',
  'from=2026-06-01&to=2026-06-30&limit=20',
];

function randomPath() {
  const query = QUERIES[Math.floor(Math.random() * QUERIES.length)];
  const page = 1 + Math.floor(Math.random() * 50);
  return `/api/sessions?${query}&page=${page}`;
}

console.log(`Load testing ${baseUrl} — ${connections} connections for ${duration}s`);
console.log(fixedPath ? `Path: ${fixedPath}` : 'Path: random mix of /api/sessions queries');

const instance = autocannon({
  url: baseUrl,
  connections,
  duration,
  requests: [
    {
      method: 'GET',
      setupRequest: (req) => ({ ...req, path: fixedPath ?? randomPath() }),
    },
  ],
});

autocannon.track(instance, { renderProgressBar: true });
