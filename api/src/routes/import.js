import { Router } from 'express';
import { sessions } from '../db.js';

const router = Router();
const BATCH_SIZE = 5000;

function toDocument(record) {
  const doc = {
    ...record,
    startedAt: new Date(record.startedAt),
    endedAt: new Date(record.endedAt),
  };
  if (record.ratings?.reviewedAt) {
    doc.ratings = { ...record.ratings, reviewedAt: new Date(record.ratings.reviewedAt) };
  }
  return doc;
}

// POST /api/import?drop=true
// Body: a JSON array of viewing sessions.
router.post('/', async (req, res) => {
  const records = req.body;
  if (!Array.isArray(records)) {
    return res.status(400).json({ error: 'Request body must be a JSON array' });
  }

  const started = Date.now();
  const collection = sessions();

  if (req.query.drop === 'true') {
    await collection.deleteMany({});
  }

  let inserted = 0;
  for (let i = 0; i < records.length; i += BATCH_SIZE) {
    const batch = records.slice(i, i + BATCH_SIZE).map(toDocument);
    const result = await collection.insertMany(batch, { ordered: false });
    inserted += result.insertedCount;
  }

  res.status(201).json({
    received: records.length,
    inserted,
    durationMs: Date.now() - started,
  });
});

export default router;
