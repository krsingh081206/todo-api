'use strict';

// Loaded via `node --require ./tracing.js ./app.js` so instrumentation
// patches libraries before application code requires them.
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-grpc');
const { OTLPMetricExporter } = require('@opentelemetry/exporter-metrics-otlp-grpc');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const { resourceFromAttributes } = require('@opentelemetry/resources');
const { BatchSpanProcessor } = require('@opentelemetry/sdk-trace-base');
const { AggregationType, PeriodicExportingMetricReader } = require('@opentelemetry/sdk-metrics');

// Histogram boundaries in seconds for http.server.request.duration.
const HTTP_SERVER_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.5, 0.75, 1, 2.5, 5, 10,
];

const METRIC_EXPORT_INTERVAL_MS = 60000;

// Instruments recorded by auto-instrumentations that are out of scope.
const DROPPED_INSTRUMENTS = [
  'http.server.duration', // legacy ms histogram emitted under http/dup
  'http.client.*', // legacy + stable client histograms
  'db.client.*', // instrumentation-pg
  'nodejs.*', // instrumentation-runtime-node
  'v8js.*', // instrumentation-runtime-node
];

/** @returns {import('@opentelemetry/sdk-metrics').ViewOptions[]} */
function buildMetricViews() {
  return [
    {
      instrumentName: 'http.server.request.duration',
      aggregation: {
        type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
        options: { boundaries: HTTP_SERVER_DURATION_BUCKETS, recordMinMax: true },
      },
    },
    ...DROPPED_INSTRUMENTS.map((instrumentName) => ({
      instrumentName,
      aggregation: { type: AggregationType.DROP },
    })),
  ];
}

/**
 * @param {string} url - OTLP gRPC endpoint (same as the trace exporter)
 * @returns {import('@opentelemetry/sdk-metrics').PeriodicExportingMetricReader}
 */
function createMetricReader(url) {
  // OTLPMetricExporter defaults to cumulative temporality.
  return new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter({ url }),
    exportIntervalMillis: METRIC_EXPORT_INTERVAL_MS,
    exportTimeoutMillis: 30000,
  });
}

function initializeTracing() {
  try {
    const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4317';
    const sdk = new NodeSDK({
      resource: resourceFromAttributes({
        'service.name': 'todo-api',
        'service.version': '1.0.0',
        'deployment.environment': process.env.NODE_ENV || 'development',
      }),
      spanProcessors: [
        new BatchSpanProcessor(
          new OTLPTraceExporter({ url: endpoint }),
          { scheduledDelayMillis: 5000, maxExportBatchSize: 512 }
        ),
      ],
      metricReader: createMetricReader(endpoint),
      views: buildMetricViews(),
      instrumentations: [
        getNodeAutoInstrumentations({
          '@opentelemetry/instrumentation-fs': { enabled: false },
        }),
      ],
    });

    sdk.start();

    // Flushes pending spans and metrics before exit.
    process.once('SIGTERM', () => {
      sdk.shutdown().catch(() => {});
    });

    return sdk;
  } catch (err) {
    // Telemetry failures must never affect application availability.
    console.error('OpenTelemetry initialization failed:', err.message);
    return undefined;
  }
}

initializeTracing();

module.exports = {
  initializeTracing,
  buildMetricViews,
  createMetricReader,
  HTTP_SERVER_DURATION_BUCKETS,
  METRIC_EXPORT_INTERVAL_MS,
};
