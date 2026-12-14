import { Router } from 'express';
import { sessions } from '../db.js';

const router = Router();

const SORTS = {
  startedAt: { startedAt: 1 },
  '-startedAt': { startedAt: -1 },
  watchedSeconds: { 'playback.watchedSeconds': 1 },
  '-watchedSeconds': { 'playback.watchedSeconds': -1 },
};

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function parseDate(value, name) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw badRequest(`Invalid date for "${name}"`);
  return date;
}

function buildFilter(query) {
  const filter = {};

  if (query.country) filter['user.country'] = query.country;
  if (query.plan) filter['user.plan'] = query.plan;
  if (query.deviceType) filter['device.type'] = query.deviceType;
  if (query.genre) filter['title.genres'] = query.genre;
  if (query.type) filter['title.type'] = query.type;
  if (query.quality) filter['playback.quality'] = query.quality;
  if (query.completed !== undefined) {
    if (query.completed !== 'true' && query.completed !== 'false') {
      throw badRequest('completed must be "true" or "false"');
    }
    filter['playback.completed'] = query.completed === 'true';
  }

  if (query.from || query.to) {
    filter.startedAt = {};
    if (query.from) filter.startedAt.$gte = parseDate(query.from, 'from');
    if (query.to) filter.startedAt.$lte = parseDate(query.to, 'to');
  }

  if (query.minWatchedSeconds) {
    const min = Number(query.minWatchedSeconds);
    if (Number.isNaN(min)) throw badRequest('minWatchedSeconds must be a number');
    filter['playback.watchedSeconds'] = { $gte: min };
  }

  if (query.q) filter.$text = { $search: query.q };

  return filter;
}

// GET /api/sessions?page=1&limit=20&country=IN&genre=Drama&q=night&sort=-startedAt
router.get('/', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const sortKey = req.query.sort ?? '-startedAt';
  const sort = SORTS[sortKey];
  if (!sort) throw badRequest(`sort must be one of: ${Object.keys(SORTS).join(', ')}`);

  const filter = buildFilter(req.query);
  const collection = sessions();

  const [total, data] = await Promise.all([
    collection.countDocuments(filter),
    collection
      .find(filter)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
  ]);

  res.json({
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit),
    data,
  });
});

export default router;
