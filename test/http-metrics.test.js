// End-to-end in-memory check of the http.server.request.duration histogram
// (Requirements 8.1, 8.2, 8.3; Properties 9, 12, 13, 14).
//
// Runs in a child process: instrumentation-http/express patch modules at load
// time, and vitest has already loaded `http` in this process. The child wires a
// MeterProvider with an InMemoryMetricExporter and the real Views from
// buildMetricViews(), requires the real app.js with pool.query mocked, sends
// requests over a real socket and prints the collected metrics as JSON.
const { spawnSync } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..');

const script = `
const path = require('path');
const { createRequire } = require('module');

// tracing.js starts the NodeSDK and constructs (and thereby enables) all
// auto-instrumentations at load time. Fake those modules so requiring it only
// yields its exports and nothing is patched twice.
const tracingPath = path.resolve('./tracing.js');
const rootRequire = createRequire(tracingPath);
const fake = (id, exports) => {
  const r = rootRequire.resolve(id);
  require.cache[r] = { id: r, filename: r, loaded: true, exports, children: [], paths: [] };
};
fake('@opentelemetry/sdk-node', { NodeSDK: class { start() {} shutdown() { return Promise.resolve(); } } });
fake('@opentelemetry/auto-instrumentations-node', { getNodeAutoInstrumentations: () => [] });
fake('@opentelemetry/exporter-trace-otlp-grpc', { OTLPTraceExporter: class {} });
fake('@opentelemetry/exporter-metrics-otlp-grpc', { OTLPMetricExporter: class {} });
const { buildMetricViews, HTTP_SERVER_DURATION_BUCKETS } = require(tracingPath);

const { NodeTracerProvider } = require('@opentelemetry/sdk-trace-node');
const { MeterProvider, PeriodicExportingMetricReader, InMemoryMetricExporter,
        AggregationTemporality } = require('@opentelemetry/sdk-metrics');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { ExpressInstrumentation } = require('@opentelemetry/instrumentation-express');

// Tracer provider supplies the async context manager so Express can attach
// http.route to the RPC metadata of the incoming request.
new NodeTracerProvider().register();

const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60000 });
const meterProvider = new MeterProvider({ readers: [reader], views: buildMetricViews() });

const httpInst = new HttpInstrumentation();   // enabled on construction
const expressInst = new ExpressInstrumentation();
httpInst.setMeterProvider(meterProvider);
expressInst.setMeterProvider(meterProvider);

const http = require('http');
const { app, pool } = require('./app');
const row = { id: 1, title: 'a', description: null, completed: false };
pool.query = async (sql) => (/WHERE id/.test(sql) ? { rows: [] } : { rows: [row] });

const get = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p }, (res) => {
    res.resume();
    res.on('end', () => resolve(res.statusCode));
  }).on('error', reject);
});

(async () => {
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = server.address().port;
  const requests = JSON.parse(process.env.REQUESTS);
  const statuses = [];
  for (const p of requests) statuses.push(await get(port, p));
  await new Promise((r) => server.close(r));
  await new Promise((r) => setImmediate(r));
  await reader.forceFlush();
  const all = exporter.getMetrics();
  const last = all[all.length - 1];
  const metrics = (last ? last.scopeMetrics : []).flatMap((sm) => sm.metrics.map((m) => ({
    name: m.descriptor.name,
    unit: m.descriptor.unit,
    dataPoints: m.dataPoints.map((dp) => ({ attributes: dp.attributes, value: dp.value })),
  })));
  console.log('RESULT:' + JSON.stringify({ statuses, metrics, buckets: HTTP_SERVER_DURATION_BUCKETS }));
  await meterProvider.shutdown();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
`;

const REQUESTS = ['/todos', '/todos', '/todos/42', '/todos/abc', '/todos/7', '/todos/42?x=1'];
const EXPECTED = [
  { route: '/todos', status: 200, count: 2 },
  { route: '/todos/:id', status: 404, count: 3 },
  { route: '/todos/:id', status: 400, count: 1 },
];
const ALLOWED_KEYS = new Set([
  'http.request.method', 'http.route', 'http.response.status_code', 'url.scheme', 'network.protocol.version',
]);

function run() {
  const res = spawnSync(process.execPath, ['-e', script], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      OTEL_SEMCONV_STABILITY_OPT_IN: 'http/dup',
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      REQUESTS: JSON.stringify(REQUESTS),
    },
  });
  if (res.status !== 0) throw new Error(`child failed (${res.status}): ${res.stderr}`);
  const line = res.stdout.split('\n').find((l) => l.startsWith('RESULT:'));
  if (!line) throw new Error(`no RESULT line: ${res.stdout}\n${res.stderr}`);
  return JSON.parse(line.slice('RESULT:'.length));
}

describe('http.server.request.duration (in-memory reader, real Views)', () => {
  let result;

  beforeAll(() => {
    result = run();
  }, 30000);

  const metric = (name) => result.metrics.find((m) => m.name === name);

  it('requests returned the expected statuses', () => {
    expect(result.statuses).toEqual([200, 200, 404, 400, 404, 404]);
  });

  it('exports http.server.request.duration with unit s', () => {
    const m = metric('http.server.request.duration');
    expect(m).toBeDefined();
    expect(m.unit).toBe('s');
  });

  // Property 12: http.route is a template, never a concrete path.
  it('uses route templates and GET method with matching status codes', () => {
    const m = metric('http.server.request.duration');
    for (const dp of m.dataPoints) {
      expect(['/todos', '/todos/:id']).toContain(dp.attributes['http.route']);
      expect(dp.attributes['http.route']).not.toMatch(/\d|\?/);
      expect(dp.attributes['http.request.method']).toBe('GET');
    }
    const keys = m.dataPoints.map((dp) => `${dp.attributes['http.route']} ${dp.attributes['http.response.status_code']}`);
    expect(keys.sort()).toEqual(EXPECTED.map((e) => `${e.route} ${e.status}`).sort());
  });

  it('count per (route, status) equals the number of requests; bucket counts sum to count', () => {
    const m = metric('http.server.request.duration');
    for (const e of EXPECTED) {
      const dp = m.dataPoints.find(
        (p) => p.attributes['http.route'] === e.route && p.attributes['http.response.status_code'] === e.status
      );
      expect(dp.value.count).toBe(e.count);
      expect(dp.value.buckets.counts.reduce((a, b) => a + b, 0)).toBe(dp.value.count);
      expect(dp.value.sum).toBeGreaterThanOrEqual(0);
    }
  });

  // Property 9: configured boundaries, not the instrument's advisory ones.
  it('buckets.boundaries equal HTTP_SERVER_DURATION_BUCKETS', () => {
    expect(result.buckets.length).toBeGreaterThan(0);
    for (const dp of metric('http.server.request.duration').dataPoints) {
      expect(dp.value.buckets.boundaries).toEqual(result.buckets);
    }
  });

  // Property 14: only the in-scope metric is exported.
  it('does not export http.server.duration, http.client.* or db.client.*', () => {
    const names = result.metrics.map((m) => m.name);
    expect(names).toEqual(['http.server.request.duration']);
    expect(names.some((n) => n === 'http.server.duration' || n.startsWith('db.client.') || n.startsWith('http.client.'))).toBe(false);
  });

  // Property 13: bounded attribute set.
  it('data point attribute keys are within the allowed set', () => {
    for (const dp of metric('http.server.request.duration').dataPoints) {
      for (const k of Object.keys(dp.attributes)) expect(ALLOWED_KEYS.has(k)).toBe(true);
    }
  });
});
