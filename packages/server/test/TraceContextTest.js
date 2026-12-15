require('./init');

const assert  = require('assert');
const otel    = require('@opentelemetry/api');
const winston = require('winston');
const { Writable } = require('stream');

const { config, logger } = require('@igojs/server');
const middleware = require('../src/connect/requestlogger');

// Drives the middleware and returns what it settled on.
const run = (headers = {}, next = () => {}) => {
  const sent = {};
  const req = { method: 'GET', originalUrl: '/', headers };
  const res = {
    statusCode: 200,
    setHeader: (name, value) => { sent[name] = value; },
    on: () => {},
  };
  middleware(req, res, next);
  return { traceId: req.traceId, sent };
};

// The OpenTelemetry API ships without a context manager: its `with()` runs the
// callback but `active()` keeps answering the root context. This one is just
// enough to make a span active for the duration of a callback.
class StackContextManager {
  constructor() { this.stack = [otel.ROOT_CONTEXT]; }
  active() { return this.stack[this.stack.length - 1]; }
  with(context, fn, thisArg, ...args) {
    this.stack.push(context);
    try {
      return fn.call(thisArg, ...args);
    } finally {
      this.stack.pop();
    }
  }
  bind(context, target) { return target; }
  enable() { return this; }
  disable() { return this; }
}

const SPAN = { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', traceFlags: 1 };

// The metric value the middleware settled on, without its `trace;desc=` prefix.
const desc = (sent) => sent['server-timing'].replace('trace;desc=', '');

// Runs fn with a span carrying SPAN active, the way a registered SDK would.
const withActiveSpan = (fn) => {
  otel.context.setGlobalContextManager(new StackContextManager());
  try {
    const span = otel.trace.wrapSpanContext(SPAN);
    return otel.context.with(otel.trace.setSpan(otel.context.active(), span), fn);
  } finally {
    otel.context.disable();
  }
};

// Captures the JSON lines the logger writes while fn runs.
const captureLogs = (fn) => {
  const lines      = [];
  const transports = logger.transports.slice();
  const saved      = { format: logger.format, level: logger.level, logformat: config.logformat };

  // silenced, not removed: a transport only attaches to its logger once
  transports.forEach(t => t.silent = true);
  const capture = new winston.transports.Stream({
    stream: new Writable({
      write(chunk, encoding, callback) { lines.push(JSON.parse(chunk.toString())); callback(); },
    }),
  });
  logger.add(capture);
  config.logformat = 'json';
  logger.init();
  lines.length = 0;
  logger.level = 'info';
  try {
    fn();
  } finally {
    logger.remove(capture);
    transports.forEach(t => t.silent = false);
    config.logformat = saved.logformat;
    logger.format    = saved.format;
    logger.level     = saved.level;
  }
  return lines;
};

const TRACE_ID = /^[0-9a-f]{32}$/;

describe('trace context', function() {

  // Without a registered SDK there is no active span, so igo produces a value
  // of its own — with the shape of a trace id, so that the day instrumentation
  // arrives it is replaced by a real one with no code change.
  it('should generate a trace-id-shaped value when nothing provides one', () => {
    assert.match(run().traceId, TRACE_ID);
  });

  // The case that gets forgotten: an instrumented service calling an igo
  // service that is not. Its traceparent must not be discarded.
  it('should adopt the trace id of an inbound traceparent', () => {
    const { traceId } = run({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });
    assert.strictEqual(traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  });

  it('should adopt it even when the caller did not sample', () => {
    const { traceId } = run({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00',
    });
    assert.strictEqual(traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  });

  // Trace Context Level 2 exists: refusing an unknown version would lose
  // correlation the day a caller moves up.
  it('should accept an unknown version whose remainder is well formed', () => {
    const { traceId } = run({
      traceparent: '01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });
    assert.strictEqual(traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  });

  // The header comes from the client, so it is validated: it can be malformed,
  // duplicated, or carry an attempt at injecting into the logs.
  it('should reject a malformed traceparent and fall back', () => {
    const refuses = [
      '00-00000000000000000000000000000000-00f067aa0ba902b7-01',  // all zeroes
      '00-4bf92f3577b34da6-00f067aa0ba902b7-01',                  // too short
      '00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01',  // uppercase
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7',     // truncated
      'garbage',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\n{"level":"info"}',
    ];
    for (const traceparent of refuses) {
      const { traceId } = run({ traceparent });
      assert.match(traceId, TRACE_ID, `rejected: ${traceparent}`);
      assert.notStrictEqual(traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
    }
  });

  // A duplicated header reaches express as an array.
  it('should reject a duplicated header', () => {
    const { traceId } = run({
      traceparent: [
        '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-00f067aa0ba902b7-01',
      ],
    });
    assert.match(traceId, TRACE_ID);
    assert.notStrictEqual(traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  });

  // A registered SDK has already reconciled the inbound header into the active
  // span: that span is the identity, even when the header says otherwise.
  it('should adopt the trace id of the active span over the inbound header', () => {
    const { traceId } = withActiveSpan(() => run({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    }));
    assert.strictEqual(traceId, SPAN.traceId);
  });

  // The trace Server-Timing metric is the way back: it carries the server span
  // id, which is what lets a browser attach its own span to it.
  it('should send the trace metric with the active span when instrumented', () => {
    const { sent } = withActiveSpan(() => run());
    assert.strictEqual(sent['server-timing'], `trace;desc=00-${SPAN.traceId}-${SPAN.spanId}-01`);
  });

  it('should stamp every log emitted during the request with its trace id', () => {
    let traceId;
    const lines = captureLogs(() => {
      ({ traceId } = run({}, () => logger.info('inside the request', { step: 1 })));
    });
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(lines[0].message, 'inside the request');
    assert.strictEqual(lines[0].trace_id, traceId);
  });

  it('should stamp a log emitted outside a request with the active span', () => {
    const lines = captureLogs(() => withActiveSpan(() => logger.info('inside a job')));
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(lines[0].trace_id, SPAN.traceId);
  });

  it('should leave a log outside a request and outside a span without trace_id', () => {
    const lines = captureLogs(() => logger.info('nothing active'));
    assert.strictEqual(lines[0].trace_id, undefined);
  });

  it('should expose no id outside of a request', () => {
    assert.strictEqual(middleware.traceId(), undefined);
  });

  // igo minted the trace id, so it mints the span id too, and says the trace
  // was not recorded: the client still gets the id support will look for.
  it('should send the trace metric with a generated span id when not instrumented', () => {
    const { traceId, sent } = run();
    const spanId = desc(sent).split('-')[2];
    assert.strictEqual(desc(sent), `00-${traceId}-${spanId}-00`);
    assert.match(spanId, /^[0-9a-f]{16}$/);
  });

  // The spec requires the inbound randomness to be carried over when the trace
  // is continued, and it is the only flag we take from the caller.
  it('should carry the random-trace-id flag of a continued trace over', () => {
    const { sent } = run({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-03' });
    assert.strictEqual(desc(sent), `00-4bf92f3577b34da6a3ce929d0e0e4736-${desc(sent).split('-')[2]}-02`);
  });

  // Sampling is the server's own decision: an untrusted caller does not get to
  // claim the trace was recorded.
  it('should not carry the sampled flag of an inbound traceparent over', () => {
    const { sent } = run({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' });
    assert.strictEqual(desc(sent).slice(-2), '00');
  });

  // A trace that is not the inbound one answers for its own randomness.
  it('should not carry inbound flags over when the active span wins', () => {
    const { sent } = withActiveSpan(() => run({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-03',
    }));
    assert.strictEqual(desc(sent).slice(-2), '01');
  });

});
