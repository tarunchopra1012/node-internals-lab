# Stage 2 Code Walkthrough: Metrics, Prometheus, Grafana, autocannon

> **Goal of this doc:** understand how the numbers get from your Node process onto a Grafana chart, file by file.
> Read top to bottom. Each section ends with a **Try it** command.
> **You do not need to memorize any config file.** Section 7 says exactly what's worth knowing.
> 🔖 marks things a later experiment explains properly.

---

## 0. The map: what Stage 2 added

```text
node-internals-lab/
├── docker-compose.yml                      ← +2 services: prometheus, grafana (+1 volume)
├── api/
│   ├── package.json                        ← +prom-client, +autocannon, +"load:sessions" script
│   ├── src/
│   │   ├── metrics.js                      ← ⭐ NEW: measures things, serves GET /metrics
│   │   └── server.js                       ← ⭐ +2 lines that plug metrics.js in
│   └── scripts/
│       └── load-sessions.js                ← ⭐ NEW: the load test
├── prometheus/
│   └── prometheus.yml                      ← NEW: "fetch api:3000/metrics every 2s"
└── grafana/
    ├── provisioning/
    │   ├── datasources/prometheus.yml      ← NEW: "your data lives in Prometheus"
    │   └── dashboards/dashboards.yml       ← NEW: "load dashboards from this folder"
    └── dashboards/
        └── node-internals-lab.json         ← NEW: the 15 panels (generated, never hand-written)
```

**Stage 1's `import.js` and `sessions.js` were not touched.** The "Before" baseline is intact.

### The data flow

```text
                    every 2s: GET /metrics
 ┌──────────────┐  <─────────────────────────  ┌──────────────┐   PromQL queries   ┌──────────────┐
 │ api (Node)   │  ── plain text numbers ──>   │  Prometheus  │  <───────────────  │   Grafana    │
 │ metrics.js   │                              │ stores every │  ── time series ─> │ draws charts │
 └──────────────┘                              │ sample w/ a  │                    └──────────────┘
      :3000                                    │ timestamp    │                         :3001
                                               └──────────────┘                    (you, browser)
                                                     :9090
```

**PHP bridge:** PHP-FPM has a status page (`pm.status_path`) showing active processes and requests. Imagine:

- `/metrics` = that status page, but for Node.
- **Prometheus** = a cron job that `curl`s the status page every 2 seconds and saves each answer with a timestamp in a database.
- **Grafana** = a dashboard page that reads that database and draws line charts.

That's the whole stack. The key idea: **Prometheus pulls.** Node never pushes or sends anything; it only answers when asked.

---

## 1. ⭐ `api/src/metrics.js`: the only real code

36 lines, three parts.

### Part 1: a registry plus the default Node.js metrics

```js
import client from "prom-client";

export const register = new client.Registry(); // a "bag" that holds all our metrics
register.setDefaultLabels({ app: "ott-lab-api" }); // stamp every metric with app="ott-lab-api"

client.collectDefaultMetrics({ register, eventLoopMonitoringPrecision: 10 });
```

**`collectDefaultMetrics()` is one line that does a lot.** `prom-client` itself measures these from inside the Node process:

| Metric name (as it appears in `/metrics`)               | Plain meaning                                                          | Dashboard panel           | 🔖      |
| ------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------- | ------- |
| `nodejs_eventloop_lag_p99_seconds` / `_max_` / `_mean_` | "When Node planned to run something, how late did it actually run it?" | Event Loop Lag            | Exp 3   |
| `nodejs_active_handles_total`                           | Open long-lived things: sockets, timers, the server itself             | Active Handles & Requests | Exp 4/5 |
| `nodejs_active_requests_total`                          | In-progress one-off operations (e.g. a file read)                      | Active Handles & Requests | Exp 5   |
| `nodejs_heap_size_used_bytes` / `_total_`               | Memory V8 uses for your JS objects                                     | Heap vs. RSS              | Exp 6   |
| `process_resident_memory_bytes`                         | **All** memory the OS has given the process (RSS)                      | Heap vs. RSS              | Exp 6   |
| `nodejs_external_memory_bytes`                          | Memory outside the JS heap (e.g. Buffers)                              | Heap vs. RSS              | Exp 6   |
| `nodejs_gc_duration_seconds{kind=…}`                    | Time spent cleaning up memory, per GC type                             | GC Time                   | Exp 6   |
| `process_cpu_user_seconds_total` / `_system_`           | CPU time used: running your code vs. kernel work                       | CPU Usage                 | Exp 2   |

You don't need to understand these deeply yet. Each one gets its own experiment. For now just know that **one line produced all of them.**

- **`eventLoopMonitoringPrecision: 10`:** check the event loop's lateness every 10 ms. Smaller = more precise, slightly more overhead.
- **`setDefaultLabels`:** every line in `/metrics` gets `app="ott-lab-api"`. Useful once you have several services.

### Part 2: our own metric, an HTTP request timer

`prom-client` can't know about HTTP requests by itself, so we added a **histogram**:

```js
const httpRequestDuration = new client.Histogram({
  name: "http_request_duration_seconds",
  labelNames: ["method", "route", "status_code"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
});
```

**What a histogram is, in plain terms:** a row of counters, one per "bucket" (time limit). Every finished request adds 1 to each bucket it fits under:

```text
a 0.3 s request →  ≤0.005 ✗  ≤0.01 ✗ … ≤0.25 ✗  ≤0.5 ✓  ≤1 ✓  ≤2.5 ✓ … ≤30 ✓
```

It also keeps a total count and a total sum. From those counters Prometheus can later estimate **"95% of requests were faster than X"**, which is the p95. 🔖 Session 0

- **Why these buckets?** They span 5 ms to 30 s, roughly evenly on a log scale: fine-grained where fast requests live, and wide enough to catch the 68 MB import.
- **Why labels?** So you can split the numbers: per `route`, per `status_code` (200 vs. 400 vs. 500), per `method`.

### Part 3: the middleware that times each request

```js
export function httpMetrics(req, res, next) {
  if (req.path === "/metrics") return next(); // don't time Prometheus's own scrapes

  const end = httpRequestDuration.startTimer(); // ⏱ start
  res.on("finish", () => {
    // fires when the response is fully sent
    const route = req.route
      ? req.baseUrl + (req.route.path === "/" ? "" : req.route.path) // e.g. "/api/sessions"
      : "unmatched"; // 404s
    end({ method: req.method, route, status_code: res.statusCode }); // ⏱ stop + record
  });
  next();
}
```

- **`res.on('finish')`:** we don't wrap the handler. We subscribe to the response's "I'm done" event. Works for every route, sync or async, success or error.
- **Route pattern, not the raw URL (important, and a good interview point):** if we labelled by `req.originalUrl`, then `/api/sessions?page=1`, `?page=2`, … `?page=50` would each become a **separate time series** in Prometheus. With random load-test URLs that's thousands of series, which slowly eats Prometheus's memory. This is called a **"high cardinality"** problem and it's one of the most common real-world monitoring mistakes. `req.baseUrl + req.route.path` collapses them all into `/api/sessions`.
- **Skipping `/metrics`:** otherwise the chart would show a steady 0.5 req/s of Prometheus traffic mixed into your real traffic.

### Part 4: the endpoint Prometheus reads

```js
export async function metricsHandler(req, res) {
  res.set("Content-Type", register.contentType);
  res.end(await register.metrics()); // render every metric as plain text
}
```

**Try it** (this is exactly what Prometheus sees):

```bash
curl -s localhost:3000/metrics | grep -E '^nodejs_eventloop_lag_p99|^nodejs_heap_size_used|^process_resident_memory'
curl -s localhost:3000/metrics | grep 'http_request_duration_seconds_bucket' | head -13
```

In the second command, watch the bucket counts grow from left to right. Each bucket includes all the faster ones.

---

## 2. ⭐ `api/src/server.js`: 3 added lines

```diff
+import { httpMetrics, metricsHandler } from './metrics.js';
 ...
+app.use(httpMetrics);                          // FIRST middleware, so the timer covers everything after it,
 app.use(express.json({ limit: '500mb' }));     // including JSON body parsing
+
+app.get('/metrics', metricsHandler);
```

**Order matters:** `httpMetrics` is registered **before** `express.json()`. So for `POST /api/import`, the measured time includes parsing the 68 MB body, not just the database inserts. 🔖 Exp 3 relies on this.

---

## 3. `prometheus/prometheus.yml`: "fetch every 2 seconds"

```yaml
global:
  scrape_interval: 2s # how often to fetch /metrics
  evaluation_interval: 2s # how often to evaluate rules (we have none yet; kept in sync)

scrape_configs:
  - job_name: ott-lab-api # Prometheus adds job="ott-lab-api" to everything it fetches here
    metrics_path: /metrics
    static_configs:
      - targets: ["api:3000"] # Docker service name + port
```

**Where did this content come from?** It's Prometheus's documented config format. Every Prometheus setup starts from this same skeleton. The only real decisions:

- **`2s` instead of the default 15s.** Event-loop spikes can last a second or two. With 15s sampling, a spike can happen entirely between two samples and you'd never see it.
- **`api:3000`, not `localhost:3000`.** Inside Prometheus's container, `localhost` is Prometheus itself. `api` is the Compose service name.

**Try it:** open http://localhost:9090/targets. You should see `http://api:3000/metrics` with state **UP**.
Then go to http://localhost:9090/graph, type `nodejs_heap_size_used_bytes` and click _Execute_.

---

## 4. `grafana/provisioning/…`: clicking, written down

Normally you'd set up Grafana by clicking through its UI. **Provisioning** means writing those clicks down as files, so Grafana is ready the moment it starts. This is the format Grafana documents.

### `datasources/prometheus.yml` = clicking _Connections → Add data source → Prometheus_

```yaml
datasources:
  - name: Prometheus
    uid: prometheus # a fixed ID; the dashboard JSON refers to it by this
    type: prometheus
    url: http://prometheus:9090 # service name again
    isDefault: true
    jsonData:
      timeInterval: 2s # "my data points are 2s apart" (matches the scrape interval)
```

`timeInterval: 2s` lets Grafana pick tight time windows for rate calculations. Without it, Grafana assumes 15s and smooths away short spikes.

### `dashboards/dashboards.yml` = clicking _Dashboards → Import_

```yaml
providers:
  - name: node-internals-lab
    folder: Node Internals Lab # the folder you see in Grafana's UI
    type: file
    allowUiUpdates: true # you may edit panels in the UI (edits reset on restart)
    options:
      path: /var/lib/grafana/dashboards # "load every .json in this folder"
```

---

## 5. `grafana/dashboards/node-internals-lab.json`: don't read this file

842 lines of JSON. **Nobody writes this by hand.** The normal workflow is: build panels by clicking in Grafana → _Share → Export → JSON_ → save the file into the repo. For this lab I generated it with a small script instead.

What's worth knowing is **the layout** and **the query behind each panel**:

| Row         | Panel                             | Query, in plain words                             |
| ----------- | --------------------------------- | ------------------------------------------------- |
| Overview    | Request rate                      | requests per second, all routes                   |
| Overview    | HTTP p99 latency                  | "99% of requests were faster than…"               |
| Overview    | Event loop lag p99 / Heap used    | the latest value of each                          |
| Event Loop  | Event Loop Lag (p99 / max / mean) | the 3 lag numbers over time                       |
| Event Loop  | Active Handles & Requests         | open sockets/timers, in-flight operations         |
| Memory & GC | V8 Heap Used vs. RSS              | heap used, heap total, RSS, external              |
| Memory & GC | GC Time per Second                | seconds spent in GC each second, split by GC kind |
| CPU         | CPU Usage (% of one core)         | user + system CPU, stacked; 100% = one full core  |
| HTTP        | Request Rate (by route / status)  | req/s split by route and status code              |
| HTTP        | Latency p95 / p99 (by route)      | per-route p95 and p99                             |

### Three PromQL patterns cover every panel

PromQL is Prometheus's query language. You'll recognize these three shapes:

```promql
# 1. Read a value as-is (gauges: things that go up and down)
nodejs_heap_size_used_bytes{job="ott-lab-api"}

# 2. rate(): turn an ever-growing counter into "per second"
rate(process_cpu_user_seconds_total{job="ott-lab-api"}[$__rate_interval]) * 100

# 3. histogram_quantile(): turn the bucket counters into a percentile
histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket{job="ott-lab-api"}[$__rate_interval])))
```

- `{job="ott-lab-api"}` is the label Prometheus added (from `job_name` in section 3).
- `$__rate_interval` is a Grafana variable for "a sensible time window", tuned by the `timeInterval: 2s` from section 4.
- `le` = "less than or equal", the bucket boundary label from the histogram.

---

## 6. `docker-compose.yml`: the two new services

```yaml
prometheus:
  image: prom/prometheus:latest
  ports: ["9090:9090"]
  volumes:
    - ./prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro # our config → where Prometheus looks
    - prometheus-data:/prometheus # keep history across restarts
  depends_on: [api]

grafana:
  image: grafana/grafana:latest
  ports: ["3001:3000"] # api already owns 3000 on your laptop
  environment:
    GF_SECURITY_ADMIN_USER: admin
    GF_SECURITY_ADMIN_PASSWORD: admin
    GF_DASHBOARDS_DEFAULT_HOME_DASHBOARD_PATH: /var/lib/grafana/dashboards/node-internals-lab.json
  volumes:
    - ./grafana/provisioning:/etc/grafana/provisioning:ro # section 4 files
    - ./grafana/dashboards:/var/lib/grafana/dashboards:ro # section 5 file
  depends_on: [prometheus]
```

**The pattern:** each tool looks for its config in a fixed folder inside its container. We **mount our repo files into exactly those folders.** That's all the "setup" there is.

- `:ro` = read-only, so the container can't modify your repo files.
- `prometheus-data` volume: metric history survives `docker compose down`, so you can compare "Before" and "After" runs later.
- Grafana env vars (`GF_*`) set the login and make our dashboard the home page. Any Grafana setting can be set this way.

---

## 7. ⭐ `api/scripts/load-sessions.js` + `package.json`: the load test

```js
const instance = autocannon({
  url: baseUrl, // default http://localhost:3000
  connections, // default 100 → 100 "users" hitting the API at the same time
  duration, // default 30 seconds
  requests: [
    {
      method: "GET",
      setupRequest: (req) => ({ ...req, path: fixedPath ?? randomPath() }), // new URL for every request
    },
  ],
});
autocannon.track(instance, { renderProgressBar: true }); // print the results table at the end
```

- **`connections: 100`:** autocannon opens 100 connections, and each one sends a request, waits for the answer, then immediately sends the next. So there are always ~100 requests in flight.
- **`randomPath()`** picks one of 6 realistic query shapes (list, filter, genre+sort, premium/4K, text search, date range) plus a random page 1–50. This avoids hammering one cached query.
- **Flags:** `--connections`, `--duration`, `--path` (pin one URL), `--url`.
- `package.json`: `autocannon` is a **devDependency** (a tool, not part of the app) and `"load:sessions": "node scripts/load-sessions.js"`.

> ⚠️ **Lab caveat:** we run autocannon **inside the api container**, so the load generator and the API share the same CPU allowance. Fine for smoke tests. When we measure CPU in later experiments we may move it to its own container.

**Try it** (keep Grafana open at http://localhost:3001 while it runs):

```bash
docker compose exec api npm run load:sessions -- --connections 100 --duration 60
```

**Reading the result table** (your Stage 2 run, 100 connections, 15 s):

```text
Latency  2.5%: 264 ms   50%: 544 ms   97.5%: 1299 ms   99%: 1547 ms   Max: 2325 ms
Req/Sec  avg: 160
```

- **50% = 544 ms:** half the requests were faster than 544 ms (the median, or p50).
- **99% = 1547 ms:** 1 in 100 requests took 1.5 s or longer. That's the p99.
- **Req/Sec 160:** throughput.

🔖 **Session 0 starts from these exact numbers**: why is the API this slow when the event loop lag panel showed only ~15 ms?

---

## 8. What to know well vs. what to ignore

| ✅ Know well (interview material)                                  | 👀 Recognize when you see it                       | 🙈 Ignore (look it up when needed) |
| ------------------------------------------------------------------ | -------------------------------------------------- | ---------------------------------- |
| The pull flow: Node exposes → Prometheus scrapes → Grafana queries | `collectDefaultMetrics()` + a histogram middleware | YAML / provisioning syntax         |
| What each panel means (learned one per experiment)                 | `rate()` and `histogram_quantile()`                | The 842-line dashboard JSON        |
| Why you label by route pattern, not by raw URL                     | Scrape interval and why 2s                         | `GF_*` env vars                    |
| p50 / p95 / p99 and why averages hide pain                         | Service names as hostnames in Compose              | Bucket boundaries                  |

---

## Stage 2 in 5 lines (say this out loud)

1. `prom-client` measures Node's own health (event loop lag, heap, RSS, GC, CPU) with one line, plus our own HTTP timer.
2. The HTTP timer is a histogram labelled by **route pattern**, so the number of series stays small.
3. Node only exposes numbers at `/metrics`; **Prometheus pulls** them every 2 s and stores them with timestamps.
4. Grafana is configured by files (provisioning), so the data source and dashboard exist the moment it starts.
5. `autocannon` simulates 100 simultaneous users so the charts have something to show.
