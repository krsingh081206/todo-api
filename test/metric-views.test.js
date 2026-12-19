// Unit tests for buildMetricViews() (Requirements 8.2, 8.3; Properties 9, 14).
// tracing.js starts the NodeSDK at load time, so the SDK, auto-instrumentations
// and OTLP exporters are replaced in require.cache with fakes. The real
// @opentelemetry/sdk-metrics is kept so AggregationType values are genuine.
const path = require('path');
const { createRequire } = require('module');
const { AggregationType } = require('@opentelemetry/sdk-metrics');

const root = path.join(__dirname, '..');
const tracingPath = path.join(root, 'tracing.js');
const rootRequire = createRequire(tracingPath);

const FAKES = {
  '@opentelemetry/sdk-node': {
    NodeSDK: class { start() {} shutdown() { return Promise.resolve(); } },
  },
  '@opentelemetry/auto-instrumentations-node': { getNodeAutoInstrumentations: () => [] },
  '@opentelemetry/exporter-trace-otlp-grpc': { OTLPTraceExporter: class {} },
  '@opentelemetry/exporter-metrics-otlp-grpc': { OTLPMetricExporter: class {} },
};

const DROPPED = ['http.server.duration', 'http.client.*', 'db.client.*', 'nodejs.*', 'v8js.*'];

// Same wildcard semantics as the SDK's instrument name selector ('*' matches any run).
function matches(pattern, name) {
  const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(name);
}

let tracing;
const savedCache = {};

beforeAll(() => {
  for (const [id, exports] of Object.entries(FAKES)) {
    const resolved = rootRequire.resolve(id);
    savedCache[resolved] = require.cache[resolved];
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports, children: [], paths: [] };
  }
  delete require.cache[tracingPath];
  tracing = require(tracingPath);
});

afterAll(() => {
  for (const [resolved, orig] of Object.entries(savedCache)) {
    if (orig) require.cache[resolved] = orig;
    else delete require.cache[resolved];
  }
  delete require.cache[tracingPath];
  process.removeAllListeners('SIGTERM');
});

describe('buildMetricViews()', () => {
  it('has exactly one explicit-bucket View for http.server.request.duration with the configured boundaries', () => {
    const views = tracing.buildMetricViews();
    const bucketViews = views.filter((v) => v.instrumentName === 'http.server.request.duration');
    expect(bucketViews).toHaveLength(1);
    expect(bucketViews[0].aggregation.type).toBe(AggregationType.EXPLICIT_BUCKET_HISTOGRAM);
    expect(bucketViews[0].aggregation.options.boundaries).toEqual(tracing.HTTP_SERVER_DURATION_BUCKETS);
  });

  // Property 9: boundaries strictly increasing, all > 0.
  it('HTTP_SERVER_DURATION_BUCKETS is strictly increasing and positive', () => {
    const b = tracing.HTTP_SERVER_DURATION_BUCKETS;
    expect(b.length).toBeGreaterThan(0);
    b.forEach((v, i) => {
      expect(v).toBeGreaterThan(0);
      if (i > 0) expect(v).toBeGreaterThan(b[i - 1]);
    });
  });

  // Property 14: every out-of-scope instrument is dropped, the in-scope one is not.
  it('has a Drop View for every out-of-scope metric, none matching http.server.request.duration', () => {
    const views = tracing.buildMetricViews();
    const dropNames = views
      .filter((v) => v.aggregation.type === AggregationType.DROP)
      .map((v) => v.instrumentName);
    expect(dropNames.sort()).toEqual([...DROPPED].sort());
    for (const p of dropNames) {
      expect(matches(p, 'http.server.request.duration')).toBe(false);
    }
    expect(matches('http.client.*', 'http.client.request.duration')).toBe(true);
    expect(matches('db.client.*', 'db.client.operation.duration')).toBe(true);
  });

  it('no View sets an attribute processor', () => {
    for (const v of tracing.buildMetricViews()) {
      expect(v).not.toHaveProperty('attributesProcessors');
      expect(v).not.toHaveProperty('attributeKeys');
    }
  });

  it('returns a new array on each call', () => {
    expect(tracing.buildMetricViews()).not.toBe(tracing.buildMetricViews());
  });
});
