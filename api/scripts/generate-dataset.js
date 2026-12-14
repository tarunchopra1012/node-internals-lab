// Generates a heavy OTT viewing-sessions dataset as one JSON array.
// Usage: npm run generate -- --count 100000 [--out /data/viewing-sessions.json]
import { createWriteStream, mkdirSync } from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { faker } from '@faker-js/faker';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : fallback;
}

const COUNT = Number(arg('count', 100000));
const OUT = arg('out', path.join(process.env.DATA_DIR ?? './data', 'viewing-sessions.json'));
const CATALOG_SIZE = 2000;
const USER_POOL = 20000;

faker.seed(2030);

const GENRES = ['Drama', 'Comedy', 'Action', 'Thriller', 'Sci-Fi', 'Romance', 'Horror',
  'Documentary', 'Animation', 'Crime', 'Fantasy', 'Kids', 'Reality', 'Sports'];
const COUNTRIES = ['IN', 'US', 'GB', 'BR', 'DE', 'JP', 'CA', 'AU', 'MX', 'FR', 'KR', 'ES'];
const LANGUAGES = ['en', 'hi', 'es', 'pt', 'de', 'ja', 'ko', 'fr', 'ta', 'te'];
const MATURITY = ['U', 'U/A 7+', 'U/A 13+', 'U/A 16+', 'A'];
const PLANS = ['basic', 'standard', 'premium'];
const AGE_GROUPS = ['13-17', '18-24', '25-34', '35-44', '45-54', '55+'];
const DEVICES = {
  tv: ['Tizen', 'webOS', 'Android TV', 'tvOS', 'Fire OS'],
  mobile: ['Android', 'iOS'],
  tablet: ['iPadOS', 'Android'],
  web: ['Chrome', 'Safari', 'Firefox', 'Edge'],
  console: ['PlayStation', 'Xbox'],
};
const QUALITY_BY_PLAN = { basic: ['SD'], standard: ['SD', 'HD'], premium: ['SD', 'HD', '4K'] };

function titleName() {
  const patterns = [
    () => `The ${faker.word.adjective()} ${faker.word.noun()}`,
    () => `${faker.word.noun()} of ${faker.location.city()}`,
    () => `${faker.person.firstName()}'s ${faker.word.noun()}`,
    () => `Beyond the ${faker.word.noun()}`,
    () => `${faker.word.adjective()} ${faker.word.noun()}s`,
  ];
  const name = faker.helpers.arrayElement(patterns)();
  return name.replace(/\b\w/g, (c) => c.toUpperCase());
}

const catalog = Array.from({ length: CATALOG_SIZE }, (_, i) => {
  const type = faker.helpers.weightedArrayElement([
    { weight: 6, value: 'series' },
    { weight: 4, value: 'movie' },
  ]);
  return {
    titleId: `tt${String(i + 1).padStart(6, '0')}`,
    name: titleName(),
    type,
    genres: faker.helpers.arrayElements(GENRES, { min: 1, max: 3 }),
    releaseYear: faker.number.int({ min: 1985, max: 2026 }),
    language: faker.helpers.arrayElement(LANGUAGES),
    maturityRating: faker.helpers.arrayElement(MATURITY),
    durationSeconds: type === 'movie'
      ? faker.number.int({ min: 80, max: 180 }) * 60
      : faker.number.int({ min: 20, max: 60 }) * 60,
    seasons: type === 'series' ? faker.number.int({ min: 1, max: 8 }) : 0,
  };
});

const users = Array.from({ length: USER_POOL }, (_, i) => {
  const firstName = faker.person.firstName();
  const lastName = faker.person.lastName();
  return {
    userId: `u${String(i + 1).padStart(6, '0')}`,
    name: `${firstName} ${lastName}`,
    email: faker.internet.email({ firstName, lastName }).toLowerCase(),
    country: faker.helpers.arrayElement(COUNTRIES),
    plan: faker.helpers.weightedArrayElement([
      { weight: 3, value: 'basic' },
      { weight: 5, value: 'standard' },
      { weight: 2, value: 'premium' },
    ]),
    ageGroup: faker.helpers.arrayElement(AGE_GROUPS),
  };
});

const rangeStart = new Date('2026-01-01T00:00:00Z');
const rangeEnd = new Date('2026-11-30T23:59:59Z');

function makeSession(i) {
  const user = faker.helpers.arrayElement(users);
  const t = faker.helpers.arrayElement(catalog);
  const deviceType = faker.helpers.arrayElement(Object.keys(DEVICES));
  const startedAt = faker.date.between({ from: rangeStart, to: rangeEnd });
  const completed = faker.datatype.boolean({ probability: 0.45 });
  const watchedSeconds = completed
    ? t.durationSeconds
    : faker.number.int({ min: 30, max: t.durationSeconds - 1 });
  const endedAt = new Date(startedAt.getTime() + watchedSeconds * 1000
    + faker.number.int({ min: 0, max: 600 }) * 1000);

  const bufferingEvents = Array.from(
    { length: faker.number.int({ min: 0, max: 5 }) },
    () => ({
      at: faker.number.int({ min: 0, max: watchedSeconds }),
      durationMs: faker.number.int({ min: 200, max: 8000 }),
    }),
  ).sort((a, b) => a.at - b.at);

  const title = {
    titleId: t.titleId,
    name: t.name,
    type: t.type,
    genres: t.genres,
    releaseYear: t.releaseYear,
    language: t.language,
    maturityRating: t.maturityRating,
  };
  if (t.type === 'series') {
    title.episode = {
      season: faker.number.int({ min: 1, max: t.seasons }),
      number: faker.number.int({ min: 1, max: 12 }),
      name: titleName(),
    };
  }

  const session = {
    sessionId: `s${String(i + 1).padStart(7, '0')}`,
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    user,
    title,
    device: {
      type: deviceType,
      os: faker.helpers.arrayElement(DEVICES[deviceType]),
      appVersion: faker.system.semver(),
    },
    playback: {
      watchedSeconds,
      durationSeconds: t.durationSeconds,
      completed,
      quality: faker.helpers.arrayElement(QUALITY_BY_PLAN[user.plan]),
      bufferingEvents,
      subtitles: faker.helpers.maybe(() => faker.helpers.arrayElement(LANGUAGES), { probability: 0.35 }) ?? null,
    },
  };

  if (completed && faker.datatype.boolean({ probability: 0.3 })) {
    session.ratings = {
      stars: faker.number.int({ min: 1, max: 5 }),
      reviewedAt: new Date(endedAt.getTime() + faker.number.int({ min: 60, max: 86400 }) * 1000).toISOString(),
    };
  }

  return session;
}

const started = Date.now();
mkdirSync(path.dirname(OUT), { recursive: true });
const out = createWriteStream(OUT);

out.write('[\n');
for (let i = 0; i < COUNT; i++) {
  const line = (i ? ',\n' : '') + JSON.stringify(makeSession(i));
  if (!out.write(line)) await once(out, 'drain');
}
out.end('\n]\n');
await once(out, 'finish');

console.log(`Wrote ${COUNT} sessions to ${OUT} in ${Date.now() - started}ms`);
