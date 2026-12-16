// Property 15: span attributes unchanged by the semconv opt-in
// (Requirements 1.3, 8.1).
//
// With OTEL_SEMCONV_STABILITY_OPT_IN=http/dup the HTTP server span must keep the
// old attributes (http.method, http.status_code, http.route) and also carry the
// stable ones (http.request.method, http.response.status_code).
//
// Runs in a child process because instrumentation-http reads the env var and
// patches `http` at construction time, and vitest has already loaded `http`.
const { spawnSync } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..');

const script = `
const { NodeTracerProvider } = require('@opentelemetry/sdk-trace-node');
const { InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace-base');
const { SpanKind } = require('@opentelemetry/api');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { ExpressInstrumentation } = require('@opentelemetry/instrumentation-express');

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
provider.register();
const httpInst = new HttpInstrumentation();
const expressInst = new ExpressInstrumentation();
httpInst.setTracerProvider(provider);
expressInst.setTracerProvider(provider);

const http = require('http');
const { app, pool } = require('./app');
pool.query = async () => ({ rows: [{ id: 1, title: 'a', description: null, completed: false }] });

(async () => {
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = server.address().port;
  const status = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/todos' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  await new Promise((r) => server.close(r));
  await new Promise((r) => setImmediate(r));
  await provider.forceFlush();
  const servers = exporter.getFinishedSpans()
    .filter((s) => s.kind === SpanKind.SERVER)
    .map((s) => ({ name: s.name, attributes: s.attributes }));
  console.log('RESULT:' + JSON.stringify({ status, servers }));
  await provider.shutdown();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
`;

function run() {
  const res = spawnSync(process.execPath, ['-e', script], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      OTEL_SEMCONV_STABILITY_OPT_IN: 'http/dup',
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
    },
  });
  if (res.status !== 0) throw new Error(`child failed (${res.status}): ${res.stderr}`);
  const line = res.stdout.split('\n').find((l) => l.startsWith('RESULT:'));
  if (!line) throw new Error(`no RESULT line: ${res.stdout}\n${res.stderr}`);
  return JSON.parse(line.slice('RESULT:'.length));
}

describe('HTTP server span attributes under OTEL_SEMCONV_STABILITY_OPT_IN=http/dup', () => {
  let result;

  beforeAll(() => {
    result = run();
  }, 30000);

  it('GET /todos produces exactly one server span', () => {
    expect(result.status).toBe(200);
    expect(result.servers).toHaveLength(1);
  });

  it('keeps the old attributes http.method, http.status_code, http.route', () => {
    const a = result.servers[0].attributes;
    expect(a['http.method']).toBe('GET');
    expect(a['http.status_code']).toBe(200);
    expect(a['http.route']).toBe('/todos');
  });

  it('adds the stable attributes http.request.method, http.response.status_code', () => {
    const a = result.servers[0].attributes;
    expect(a['http.request.method']).toBe('GET');
    expect(a['http.response.status_code']).toBe(200);
  });
});
