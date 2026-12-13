import { MongoClient } from 'mongodb';

const url = process.env.MONGO_URL ?? 'mongodb://localhost:27017';
const dbName = process.env.MONGO_DB ?? 'ott_lab';

const client = new MongoClient(url);
let db;

export async function connectDb() {
  await client.connect();
  db = client.db(dbName);
  await ensureIndexes();
  console.log(`Connected to MongoDB at ${url}/${dbName}`);
  return db;
}

export function sessions() {
  return db.collection('viewing_sessions');
}

export async function ensureIndexes() {
  await sessions().createIndexes([
    {
      key: { 'title.name': 'text', 'title.episode.name': 'text' },
      name: 'title_text',
      // Our docs have a `title.language` field (e.g. "ko"); don't let MongoDB treat it as a text-search language.
      default_language: 'english',
      language_override: 'textSearchLanguage',
    },
    { key: { startedAt: -1 } },
    { key: { 'user.country': 1, startedAt: -1 } },
    { key: { 'title.genres': 1 } },
    { key: { 'device.type': 1 } },
  ]);
}

export async function pingDb() {
  await db.command({ ping: 1 });
  return true;
}

export async function closeDb() {
  await client.close();
}
