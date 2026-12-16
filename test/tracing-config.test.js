// Unit tests for tracing configuration parsing from environment variables
// (Requirements 3.1, 3.2). The OTel modules are replaced in require.cache with
// fakes so no real SDK starts and no network connection is made.
const path = require('path');
const { createRequire } = require('module');

const root = path.join(__dirname, '..');
const tracingPath = path.join(root, 'tracing.js');
const rootRequire = createRequire(tracingPath);

const MODULES = [
  '@opentelemetry/sdk-node',
  '@opentelemetry/exporter-trace-otlp-grpc',
  '@opentelemetry/auto-instrumentations-node',
  '@opentelemetry/resources',
  '@opentelemetry/sdk-trace-base',
  '@opentelemetry/sdk-metrics',
  '@opentelemetry/exporter-metrics-otlp-grpc',
];

const ENV_KEYS = ['NODE_ENV', 'OTEL_EXPORTER_OTLP_ENDPOINT'];

let saved;
let savedCache;
let calls;

function fake(id, exports) {
  const resolved = rootRequire.resolve(id);
  // Keep the original entry when a test re-fakes a module already faked in beforeEach.
  if (!(resolved in savedCache)) savedCache[resolved] = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports, children: [], paths: [] };
}

function loadTracing() {
  delete require.cache[tracingPath];
  const mod = require(tracingPath);
  return mod;
}

beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  savedCache = {};
  calls = {
    sdk: [], exporter: [], resource: [], autoInst: [], processor: [],
    metricExporter: [], reader: [], start: 0,
  };

  fake('@opentelemetry/sdk-node', {
    NodeSDK: class {
      constructor(cfg) { calls.sdk.push(cfg); }
      start() { calls.start += 1; }
      shutdown() { return Promise.resolve(); }
    },
  });
  fake('@opentelemetry/exporter-trace-otlp-grpc', {
    OTLPTraceExporter: class { constructor(cfg) { calls.exporter.push(cfg); } },
  });
  fake('@opentelemetry/auto-instrumentations-node', {
    getNodeAutoInstrumentations: (cfg) => { calls.autoInst.push(cfg); return ['auto']; },
  });
  fake('@opentelemetry/resources', {
    resourceFromAttributes: (attrs) => { calls.resource.push(attrs); return { attributes: attrs }; },
  });
  fake('@opentelemetry/sdk-trace-base', {
    BatchSpanProcessor: class { constructor(exp, opts) { this.exporter = exp; this.opts = opts; calls.processor.push(this); } },
  });
  fake('@opentelemetry/sdk-metrics', {
    PeriodicExportingMetricReader: class { constructor(o) { this.opts = o; calls.reader.push(o); } },
    AggregationType: { DEFAULT: 0, DROP: 1, SUM: 2, LAST_VALUE: 3, EXPLICIT_BUCKET_HISTOGRAM: 4, EXPONENTIAL_HISTOGRAM: 5 },
  });
  fake('@opentelemetry/exporter-metrics-otlp-grpc', {
    OTLPMetricExporter: class { constructor(cfg) { calls.metricExporter.push(cfg); } },
  });
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const [resolved, orig] of Object.entries(savedCache)) {
    if (orig) require.cache[resolved] = orig;
    else delete require.cache[resolved];
  }
  delete require.cache[tracingPath];
  process.removeAllListeners('SIGTERM');
});

describe('tracing config from environment', () => {
  it('uses default OTLP endpoint http://localhost:4317 when env var is unset', () => {
    loadTracing();
    expect(calls.exporter).toEqual([{ url: 'http://localhost:4317' }]);
  });

  it('uses OTEL_EXPORTER_OTLP_ENDPOINT when set', () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://collector:4317';
    loadTracing();
    expect(calls.exporter).toEqual([{ url: 'http://collector:4317' }]);
  });

  it('falls back to default endpoint when env var is empty', () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = '';
    loadTracing();
    expect(calls.exporter[0].url).toBe('http://localhost:4317');
  });

  it('sets deployment.environment from NODE_ENV', () => {
    process.env.NODE_ENV = 'production';
    loadTracing();
    expect(calls.resource[0]['deployment.environment']).toBe('production');
  });

  it('defaults deployment.environment to development', () => {
    loadTracing();
    expect(calls.resource[0]['deployment.environment']).toBe('development');
  });

  it('sets service.name todo-api and service.version 1.0.0', () => {
    loadTracing();
    expect(calls.resource[0]['service.name']).toBe('todo-api');
    expect(calls.resource[0]['service.version']).toBe('1.0.0');
  });

  it('disables fs instrumentation in auto-instrumentations', () => {
    loadTracing();
    expect(calls.autoInst[0]).toEqual({ '@opentelemetry/instrumentation-fs': { enabled: false } });
  });

  it('wires exporter into a BatchSpanProcessor and starts the SDK once', () => {
    loadTracing();
    expect(calls.processor).toHaveLength(1);
    expect(calls.processor[0].exporter).toBeDefined();
    expect(calls.sdk[0].spanProcessors).toEqual(calls.processor);
    expect(calls.start).toBe(1);
  });

  it('returns undefined instead of throwing when SDK construction fails', () => {
    fake('@opentelemetry/sdk-node', {
      NodeSDK: class { constructor() { throw new Error('boom'); } },
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mod = loadTracing();
    expect(mod.initializeTracing()).toBeUndefined();
    errSpy.mockRestore();
  });
});

describe('metrics config (Requirements 8.2, 8.4, 8.5)', () => {
  it('metric exporter uses the OTEL_EXPORTER_OTLP_ENDPOINT override, same as traces', () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://collector:4317';
    loadTracing();
    expect(calls.metricExporter).toEqual([{ url: 'http://collector:4317' }]);
    expect(calls.metricExporter[0].url).toBe(calls.exporter[0].url);
  });

  it('metric exporter uses the default endpoint http://localhost:4317, same as traces', () => {
    loadTracing();
    expect(calls.metricExporter).toEqual([{ url: 'http://localhost:4317' }]);
    expect(calls.metricExporter[0].url).toBe(calls.exporter[0].url);
  });

  // Property 17: export interval is 60 s and timeout does not exceed it.
  it('reader exports every 60000 ms with exportTimeoutMillis <= exportIntervalMillis', () => {
    const { METRIC_EXPORT_INTERVAL_MS } = loadTracing();
    expect(calls.reader).toHaveLength(1);
    expect(METRIC_EXPORT_INTERVAL_MS).toBe(60000);
    expect(calls.reader[0].exportIntervalMillis).toBe(60000);
    expect(calls.reader[0].exportTimeoutMillis).toBeLessThanOrEqual(calls.reader[0].exportIntervalMillis);
  });

  it('passes metricReader and views (with the bucket View) to NodeSDK', () => {
    const { HTTP_SERVER_DURATION_BUCKETS } = loadTracing();
    const cfg = calls.sdk[0];
    expect(cfg.metricReader).toBeDefined();
    expect(cfg.metricReader.opts).toBe(calls.reader[0]);
    const bucketView = cfg.views.find((v) => v.instrumentName === 'http.server.request.duration');
    expect(bucketView.aggregation.type).toBe(4);
    expect(bucketView.aggregation.options.boundaries).toEqual(HTTP_SERVER_DURATION_BUCKETS);
  });

  // Property 16: metric setup failure is isolated.
  it('returns undefined without throwing when PeriodicExportingMetricReader throws', () => {
    fake('@opentelemetry/sdk-metrics', {
      PeriodicExportingMetricReader: class { constructor() { throw new Error('reader boom'); } },
      AggregationType: { DROP: 1, EXPLICIT_BUCKET_HISTOGRAM: 4 },
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let mod;
    expect(() => { mod = loadTracing(); }).not.toThrow();
    expect(mod.initializeTracing()).toBeUndefined();
    expect(calls.start).toBe(0);
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
});
