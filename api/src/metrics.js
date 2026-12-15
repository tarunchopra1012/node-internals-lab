import client from 'prom-client';

export const register = new client.Registry();
register.setDefaultLabels({ app: 'ott-lab-api' });

// Default Node.js/process metrics: event loop lag, heap, RSS, CPU, handles, GC, ...
// eventLoopMonitoringPrecision = sampling resolution (ms) for the event loop lag histogram.
client.collectDefaultMetrics({ register, eventLoopMonitoringPrecision: 10 });

const httpRequestDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [register],
});

// Records duration + count for every request (except /metrics itself).
export function httpMetrics(req, res, next) {
  if (req.path === '/metrics') return next();

  const end = httpRequestDuration.startTimer();
  res.on('finish', () => {
    // Use the matched route pattern (not the raw URL) to keep label cardinality low.
    const route = req.route
      ? req.baseUrl + (req.route.path === '/' ? '' : req.route.path)
      : 'unmatched';
    end({ method: req.method, route, status_code: res.statusCode });
  });
  next();
}

export async function metricsHandler(req, res) {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
}
