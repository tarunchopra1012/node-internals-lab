# Stage 1 Code Walkthrough: Node.js API + MongoDB + OTT Dataset

> **Goal of this doc:** read the Stage 1 code the way you'd onboard onto a new project.
> Read it top to bottom, one file at a time. Each section ends with a **Try it** command. Run it before moving on.
> No internals theory here. Wherever something will matter later, it's marked 🔖 and points to the experiment that covers it.

---

## 0. The map (read this first)

```text
node-internals-lab/
├── docker-compose.yml          ← starts 2 containers: api + mongo
├── api/
│   ├── Dockerfile              ← how the api container image is built
│   ├── package.json            ← dependencies + npm scripts
│   ├── src/
│   │   ├── server.js           ← ⭐ entry point: Express app, routes, startup, shutdown
│   │   ├── db.js               ← ⭐ MongoDB connection + indexes
│   │   └── routes/
│   │       ├── import.js       ← ⭐ POST /api/import   (bulk ingest)
│   │       └── sessions.js     ← ⭐ GET  /api/sessions (pagination, filter, search)
│   └── scripts/
│       └── generate-dataset.js ← builds the 100k-record JSON file (plumbing)
└── data/
    └── viewing-sessions.json   ← generated, ~68 MB, gitignored
```

**The ⭐ files are the real application.** Everything else is setup.

**Request flow:**

```text
curl ──HTTP──> [ api container: Node.js / Express ] ──MongoDB driver──> [ mongo container ]
                server.js → routes/*.js → db.js
```

**PHP bridge:** this is the same shape as a Laravel/Slim app: `index.php` (server.js) → route files (routes/) → a DB connection class (db.js). The big difference is coming later: PHP-FPM starts a fresh process per request, while here **one long-running Node process** serves every request. 🔖 Exp 1

---

## 1. `docker-compose.yml`: the two containers

```yaml
services:
  mongo:
    image: mongo:latest
    volumes:
      - mongo-data:/data/db # data survives `docker compose down`
    healthcheck: # "is Mongo ready to accept queries?"
      test:
        ["CMD", "mongosh", "--quiet", "--eval", "db.adminCommand('ping').ok"]

  api:
    build: ./api # build from api/Dockerfile
    ports: ["3000:3000"] # your laptop:3000 → container:3000
    environment:
      MONGO_URL: mongodb://mongo:27017 # "mongo" = the service name above
    volumes:
      - ./api/src:/app/src # live-mount your code → edits apply instantly
      - ./api/scripts:/app/scripts
      - ./data:/data # the generated JSON lands on your laptop
    depends_on:
      mongo:
        condition: service_healthy # don't start api until Mongo answers the ping
```

**Why it's written this way:**

- **`mongodb://mongo:27017`:** inside Docker Compose, containers reach each other by **service name**, like a hostname. `localhost` inside the api container would mean the api container itself.
- **Named volume `mongo-data`:** MongoDB's files live outside the container, so your 100k records survive restarts.
- **Bind-mounting `./api/src`:** your editor and the container share the same files. Together with `node --watch` (next section), saving a file restarts the server. That's the hot reload.
- **`service_healthy`:** without it, the api could start before Mongo is ready and crash on connect.

**Try it:**

```bash
docker compose ps        # both containers "Up", mongo "(healthy)"
```

---

## 2. `api/Dockerfile` + `package.json`: the image

```dockerfile
FROM node:lts-slim          # official Node image, current LTS, Debian "slim"
WORKDIR /app
COPY package.json ./
RUN npm install             # install deps (no lockfile yet, so not `npm ci`)
COPY . .
CMD ["node", "--watch", "src/server.js"]
```

- **`COPY package.json` first, then `npm install`, then `COPY . .`:** Docker caches each step. If only your code changes, the slow `npm install` step is reused.
- **`node --watch`:** built into Node. It restarts the process when a file changes, replacing `nodemon`.

`package.json` notes:

- `"type": "module"` means we use `import`/`export` (ES modules) instead of `require`. That's also why `server.js` can use `await` at the top level.
- Dependencies: **`express`** (web framework, v5), **`mongodb`** (the official driver; deliberately no Mongoose, so there's less magic between you and the database), **`@faker-js/faker`** (fake but realistic data).
- Scripts: `npm run generate` → the dataset generator.

**Try it:**

```bash
docker compose exec api node --version   # v26.x, the LTS
```

---

## 3. ⭐ `api/src/db.js`: one shared MongoDB connection

```js
const client = new MongoClient(url); // created once, when the file is first imported
let db;

export async function connectDb() {
  await client.connect();
  db = client.db(dbName);
  await ensureIndexes();
}

export function sessions() {
  return db.collection("viewing_sessions");
}
```

**Read it as:** "One `MongoClient` for the whole app, connected once at startup, shared by every request."

- The client holds a **connection pool** internally: a set of open TCP connections to Mongo that requests take turns using. 🔖 Exp 2 / Exp 4
- **PHP bridge:** in PHP each request usually opens its own DB connection (or uses a persistent one per FPM worker) and throws it away. Here the connection outlives every request, because the **process** outlives every request.

### Indexes: `ensureIndexes()`

```js
{ key: { 'title.name': 'text', 'title.episode.name': 'text' }, name: 'title_text',
  default_language: 'english', language_override: 'textSearchLanguage' },
{ key: { startedAt: -1 } },                       // default sort: newest first
{ key: { 'user.country': 1, startedAt: -1 } },    // filter by country + sort by date
{ key: { 'title.genres': 1 } },                   // filter by genre (array field)
{ key: { 'device.type': 1 } },                    // filter by device
```

- Each index matches a query the `/api/sessions` route actually runs. Indexes = "make these lookups fast".
- `createIndexes` is safe to run on every startup. If the index already exists, Mongo does nothing.
- **The `language_override` story (a real bug we hit):** MongoDB text indexes treat any field called `language` as "the language this document is written in". Our records have `title.language: "ko"` (Korean), which MongoDB text search doesn't support, so the first import failed with `language override unsupported: ko`. Pointing the override at a field that doesn't exist (`textSearchLanguage`) fixed it. A good "real incident" story for interviews.

**Try it:**

```bash
docker compose exec mongo mongosh --quiet ott_lab --eval 'db.viewing_sessions.getIndexes().map(i => i.name)'
```

---

## 4. ⭐ `api/src/server.js`: the entry point

Read it in four blocks.

**Block 1: middleware (runs on every request, in order)**

```js
app.use(httpMetrics); // (added in Stage 2, ignore for now)
app.use(express.json({ limit: "500mb" })); // parse JSON bodies, up to 500 MB
```

`express.json()` reads the whole request body and runs `JSON.parse` on it **before** your route sees `req.body`. The 500 MB limit exists because `/api/import` receives a 68 MB file. 🔖 Exp 3: this is where the "heavy JSON parsing" experiment will happen.

**Block 2: routes**

```js
app.get('/health', ...)                       // pings Mongo → 200 ok / 503 degraded
app.use('/api/import', importRouter);
app.use('/api/sessions', sessionsRouter);
```

**Block 3: error handling (always last)**

```js
app.use((req, res) => res.status(404)...)             // no route matched
app.use((err, req, res, next) => { ... })             // anything that threw
```

- An error with `err.status = 400` (thrown by our validation) → 400 with the message. Anything else → 500 and logged.
- **Express 5 detail:** if an `async` route handler throws or rejects, Express 5 forwards it here automatically. In Express 4 you needed `try/catch` + `next(err)` or a wrapper library. That's why the routes have no `try/catch`.

**Block 4: startup and graceful shutdown**

```js
await connectDb();                       // connect to Mongo FIRST…
const server = app.listen(port, ...);    // …only then accept traffic

async function shutdown(signal) {
  if (shuttingDown) return;              // ignore a second Ctrl+C / signal
  shuttingDown = true;
  await new Promise((resolve) => server.close(resolve));  // stop new connections, let in-flight ones finish
  await closeDb();
  process.exit(0);
}
process.on('SIGTERM', shutdown);         // `docker compose stop` sends SIGTERM
```

- **Top-level `await`:** allowed because of `"type": "module"`.
- **Graceful shutdown:** when Docker stops the container it sends `SIGTERM`. We finish in-flight requests, close Mongo, then exit. You saw this in the logs as `SIGTERM received, shutting down` every time `--watch` restarted the server. 🔖 Exp 1: signals are how the OS talks to a process.

**Try it:**

```bash
curl -s localhost:3000/health
curl -s localhost:3000/nope            # → 404 JSON
```

---

## 5. ⭐ `api/src/routes/import.js`: `POST /api/import`

**What it does:** receives the whole dataset as one JSON array in the request body and inserts it into Mongo in batches of 5,000.

```js
router.post('/', async (req, res) => {
  const records = req.body;                        // already parsed by express.json()
  if (!Array.isArray(records)) return res.status(400)...

  if (req.query.drop === 'true') await collection.deleteMany({});

  for (let i = 0; i < records.length; i += BATCH_SIZE) {
    const batch = records.slice(i, i + BATCH_SIZE).map(toDocument);
    const result = await collection.insertMany(batch, { ordered: false });
    inserted += result.insertedCount;
  }
  res.status(201).json({ received, inserted, durationMs });
});
```

- **`toDocument()`** turns ISO date strings (`"2026-09-09T01:51:13Z"`) into real `Date` objects. JSON has no date type, but MongoDB does. Without this, the `from`/`to` date filters wouldn't work.
- **Batches of 5,000:** one `insertMany` of 100k documents would be a single huge network message. Batches keep each round trip reasonable. 20 batches × ~135 ms ≈ the **~2.7 s** you saw.
- **`ordered: false`:** if one document fails, Mongo keeps inserting the rest instead of stopping.
- `?drop=true` clears the collection first, so re-running the import doesn't duplicate data.

> ⚠️ **This route is intentionally naive. It's our "Before" baseline.**
> The whole 68 MB body is read into memory and parsed in one go before the handler even runs.
> It works fine with one user. Do not "fix" it yet. 🔖 Exp 3 (event loop blocking) and Exp 6 (heap / GC) are built on exactly this.

**Try it:**

```bash
curl -s -X POST 'localhost:3000/api/import?drop=true' \
  -H 'Content-Type: application/json' --data-binary @data/viewing-sessions.json
# → {"received":100000,"inserted":100000,"durationMs":~2700}
```

---

## 6. ⭐ `api/src/routes/sessions.js`: `GET /api/sessions`

The "real API" endpoint: pagination + filtering + search + sorting.

**Step 1: read and clamp the paging params**

```js
const page = Math.max(1, parseInt(req.query.page, 10) || 1); // ≥ 1
const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20)); // 1..100
```

Clamping means `?limit=999999` can't make the server dump the whole collection.

**Step 2: sort whitelist**

```js
const SORTS = { startedAt: {...}, '-startedAt': {...}, watchedSeconds: {...}, '-watchedSeconds': {...} };
const sort = SORTS[sortKey];
if (!sort) throw badRequest(...);
```

Only known sort keys are allowed, so users can't sort on unindexed fields.

**Step 3: `buildFilter(query)` turns query-string params into a Mongo filter**

| Query param             | Becomes Mongo filter                                                       |
| ----------------------- | -------------------------------------------------------------------------- |
| `country=IN`            | `{ 'user.country': 'IN' }`                                                 |
| `genre=Drama`           | `{ 'title.genres': 'Drama' }`: matches if the **array contains** "Drama"   |
| `completed=true`        | `{ 'playback.completed': true }`: anything other than `true`/`false` → 400 |
| `from=…&to=…`           | `{ startedAt: { $gte: Date, $lte: Date } }`: invalid date → 400            |
| `minWatchedSeconds=600` | `{ 'playback.watchedSeconds': { $gte: 600 } }`                             |
| `q=beyond`              | `{ $text: { $search: 'beyond' } }`: uses the text index                    |

Dotted paths like `'user.country'` reach into nested objects. That's the MongoDB document model at work: one document holds user, title, device and playback together, so there are no JOINs.

**Step 4: two queries in parallel**

```js
const [total, data] = await Promise.all([
  collection.countDocuments(filter), // how many match in total?
  collection
    .find(filter)
    .sort(sort)
    .skip((page - 1) * limit)
    .limit(limit)
    .toArray(), // this page
]);
```

- `Promise.all` sends both queries to Mongo **at the same time** and waits for both. One `await` after the other would take roughly the sum of both times instead of the slower one.
- **`skip` + `limit` pagination:** to show page 50, Mongo walks past 980 documents and throws them away. Simple, common, and fine for now.

> 🔖 **Keep this route in mind for Session 0.** In the Stage 2 load test this endpoint had a median of ~544 ms while Node's event loop was barely busy. The question "who is slow?" starts here.

**Try it:**

```bash
curl -s 'localhost:3000/api/sessions?page=2&limit=5'
curl -s 'localhost:3000/api/sessions?country=IN&deviceType=tv&genre=Drama&limit=5'
curl -s 'localhost:3000/api/sessions?q=beyond&limit=5'
curl -s 'localhost:3000/api/sessions?completed=maybe'     # → 400
```

---

## 7. `api/scripts/generate-dataset.js`: the dataset (plumbing, skim it)

You only need to know **what it produces**, not how.

- Run: `docker compose exec api npm run generate -- --count 100000`
- Output: `data/viewing-sessions.json`, one JSON array of 100k viewing sessions (~68 MB).
- **Deterministic:** `faker.seed(2030)` means the same input always produces the same data, so experiment results are comparable between runs.
- **Realistic repetition:** titles come from a pool of 2,000 and users from a pool of 20,000, so searches and filters hit repeats like a real catalog.
- **Writes with a stream:** records are written one at a time instead of building one giant 68 MB string first. The importer does the opposite (it parses everything at once), and that contrast will matter. 🔖 Exp 3 / Exp 6

One record looks like:

```json
{
  "sessionId": "s0000001",
  "startedAt": "2026-09-09T01:51:13.352Z",
  "endedAt": "...",
  "user": {
    "userId": "u003079",
    "name": "...",
    "country": "MX",
    "plan": "standard",
    "ageGroup": "25-34"
  },
  "title": {
    "titleId": "tt000310",
    "name": "Calculating Goats",
    "type": "series",
    "genres": ["Comedy", "Action"],
    "language": "ko",
    "episode": { "season": 1, "number": 7, "name": "..." }
  },
  "device": { "type": "console", "os": "Xbox", "appVersion": "2.3.1" },
  "playback": {
    "watchedSeconds": 394,
    "durationSeconds": 2820,
    "completed": false,
    "quality": "HD",
    "bufferingEvents": [{ "at": 6, "durationMs": 1723 }],
    "subtitles": null
  }
}
```

---

## Stage 1 in 5 lines (say this out loud)

1. Two containers: a Node.js API and MongoDB, talking over Docker's network by service name.
2. One long-running Node process holds one shared Mongo connection pool for every request.
3. `POST /api/import` takes a 68 MB JSON array, parses it in one go, and inserts in 5k batches (our naive "Before").
4. `GET /api/sessions` turns query params into a Mongo filter, then runs count + page in parallel with skip/limit pagination.
5. Indexes match the actual queries; the text index needed a `language_override` fix for our data.
