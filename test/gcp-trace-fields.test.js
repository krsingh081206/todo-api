import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { trace } = require('@opentelemetry/api');
const { gcpTraceMixin } = require('../logger');

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const SPAN_ID = 'b7ad6b7169203331';

function mockSpan(traceFlags) {
  vi.spyOn(trace, 'getActiveSpan').mockReturnValue({
    spanContext: () => ({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags }),
  });
}

describe('gcpTraceMixin', () => {
  const original = process.env.GOOGLE_CLOUD_PROJECT;

  afterEach(() => {
    vi.restoreAllMocks();
    if (original === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
    else process.env.GOOGLE_CLOUD_PROJECT = original;
  });

  it('adds GCP trace fields inside a sampled span', () => {
    process.env.GOOGLE_CLOUD_PROJECT = 'my-project';
    mockSpan(1);
    expect(gcpTraceMixin()).toEqual({
      'logging.googleapis.com/trace': `projects/my-project/traces/${TRACE_ID}`,
      'logging.googleapis.com/spanId': SPAN_ID,
      'logging.googleapis.com/trace_sampled': true,
    });
  });

  it('reports trace_sampled false for an unsampled span', () => {
    process.env.GOOGLE_CLOUD_PROJECT = 'my-project';
    mockSpan(0);
    expect(gcpTraceMixin()['logging.googleapis.com/trace_sampled']).toBe(false);
  });

  it('adds nothing when there is no active span', () => {
    process.env.GOOGLE_CLOUD_PROJECT = 'my-project';
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(undefined);
    expect(gcpTraceMixin()).toEqual({});
  });

  it('adds nothing when GOOGLE_CLOUD_PROJECT is not set', () => {
    delete process.env.GOOGLE_CLOUD_PROJECT;
    mockSpan(1);
    expect(gcpTraceMixin()).toEqual({});
  });
});
