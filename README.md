# Node.js Internals Lab

A hands-on, Dockerized sandbox for understanding **Node.js internals through live observation and real-world workloads**—rather than memorizing textbook definitions.

Instead of toy `setTimeout` snippets, this lab uses a realistic **OTT Viewing Sessions** dataset (100k+ nested JSON records), **MongoDB**, **Prometheus + Grafana** observability, and **autocannon** load testing to visually demonstrate _"Before vs. After"_ behavior for core runtime concepts.

---

## Architecture & Tech Stack

| Component          | Technology                           | Purpose                                                                    |
| :----------------- | :----------------------------------- | :------------------------------------------------------------------------- |
| **Runtime**        | Node.js (Latest LTS)                 | Express 5 API + official `mongodb` driver                                  |
| **Database**       | MongoDB (Latest)                     | Document store for 100k+ OTT viewing sessions                              |
| **Observability**  | Prometheus + Grafana + `prom-client` | Real-time tracking of Event Loop lag, V8 Heap, RSS, GC, CPU & HTTP latency |
| **Load Testing**   | `autocannon`                         | Simulating high-concurrency traffic to surface bottlenecks                 |
| **Infrastructure** | Docker Compose                       | Reproducible local environment                                             |

---

## Project Structure

```text
.
├── api/                     # Express 5 API, MongoDB client, routes & dataset generator
│   ├── scripts/             # Realistic OTT JSON dataset generator
│   └── src/                 # Server, DB connection, and API routes
├── data/                    # Generated JSON datasets (gitignored)
├── notes/                   # "Lab-to-Interview" 1-page summaries per concept
├── grafana/                 # Provisioned datasource + "Node.js Internals Lab" dashboard
├── prometheus/              # Prometheus scrape config
├── docker-compose.yml       # Full local stack
├── progress.md              # Lab checklist & experiment roadmap
└── CLAUDE.md                # AI mentor & lab guidelines
```

---

## Quick Start

### 1. Spin up the stack

```bash
docker compose up --build -d
```

### 2. Verify API & MongoDB health

```bash
curl -s localhost:3000/health
```

### 3. Generate the 100k OTT viewing sessions dataset

```bash
docker compose exec api npm run generate -- --count 100000
```

### 4. Bulk import the dataset into MongoDB

```bash
curl -s -X POST 'localhost:3000/api/import?drop=true' \
  -H 'Content-Type: application/json' \
  --data-binary @data/viewing-sessions.json
```

### 5. Query the API (pagination, filters, full-text search & sorting)

```bash
# Paginated sessions
curl -s 'localhost:3000/api/sessions?page=2&limit=5'

# Multi-field filtering
curl -s 'localhost:3000/api/sessions?country=IN&deviceType=tv&genre=Drama&limit=5'

# Full-text search on title / episode name
curl -s 'localhost:3000/api/sessions?q=beyond&limit=5'

# Date range + sorting
curl -s 'localhost:3000/api/sessions?from=2026-06-01&to=2026-06-30&sort=-watchedSeconds&limit=5'
```

### 6. Observability & load testing

| Service    | URL                           | Notes                                                   |
| :--------- | :---------------------------- | :------------------------------------------------------ |
| Metrics    | http://localhost:3000/metrics | `prom-client` default + HTTP metrics                    |
| Prometheus | http://localhost:9090         | Scrapes `api:3000/metrics` every 2s                     |
| Grafana    | http://localhost:3001         | `admin` / `admin` → dashboard **Node.js Internals Lab** |

```bash
# Smoke load test against GET /api/sessions (random mix of list/filter/search queries)
docker compose exec api npm run load:sessions -- --connections 100 --duration 60

# Or hammer one fixed query
docker compose exec api npm run load:sessions -- --connections 200 --duration 30 --path '/api/sessions?q=beyond&limit=20'
```

---

## Experiment Roadmap

Each experiment follows a **Before (Naive) → Measure (Grafana / V8 flags) → After (Internals-Driven Fix)** workflow, with findings documented in `notes/`:

1. **Program vs. Process vs. Thread** — Inspecting Node.js OS processes and background threads vs. PHP-FPM.
2. **Concurrency vs. Parallelism** — Concurrent MongoDB I/O vs. CPU-bound workloads under load.
3. **Blocking vs. Non-Blocking & Sync vs. Async** — Watching a 100MB synchronous JSON parse freeze the Event Loop, then fixing it with Streams.
4. **The C10K Problem & Readiness vs. Completion** — High-concurrency socket handling (`epoll`/`kqueue` vs. IOCP).
5. **libuv Internals** — OS async primitives vs. saturating `UV_THREADPOOL_SIZE`.
6. **V8 Internals** — Heap memory, Garbage Collection (`--trace-gc`), JIT Compilation (`--trace-opt`), and helper threads.
7. **`worker_threads` vs. `Cluster`** — Multi-threaded CPU offloading vs. multi-process horizontal scaling across CPU cores.

Track live progress in [`progress.md`](./progress.md).
