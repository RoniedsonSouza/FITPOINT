const pino = require('pino');

const APP_NAME = 'fitpoint';
const LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

const SENSITIVE_KEYS = new Set([
  'password',
  'senha',
  'passwd',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apitoken',
  'authorization',
  'cookie',
  'setcookie',
  'xsignature',
  'xhubsignature',
  'xhubsignature256',
  'secret',
  'clientsecret',
  'webhooksecret',
  'apisecret',
  'apikey',
  'privatekey',
  'dsn',
  'sentrydsn',
  'cpf',
  'document',
  'identificationnumber',
  'card',
  'cardnumber',
  'cardnum',
  'cvv',
  'cvc',
  'securitycode',
  'pan',
  'email',
  'buyeremail',
  'toemail',
  'mail',
  'body',
  'rawbody',
  'webhookbody',
  'payload',
  'phone',
  'buyerphone',
  'telefone'
]);

let initialized = false;
let logger = null;
let sentryEnabled = false;
let otlpEnabled = false;
let otelLogger = null;
let shutdownOtlp = null;

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function luhnOk(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const SECRET_ENV_KEYS = [
  'MP_ACCESS_TOKEN',
  'MP_WEBHOOK_SECRET',
  'JWT_SECRET',
  'ADMIN_PASSWORD',
  'DEFAULT_USER_PASSWORD',
  'DB_PASSWORD',
  'RESEND_API_KEY',
  'RESEND_UNSUBSCRIBE_SECRET',
  'WHATSAPP_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_MAPS_API_KEY',
  'SENTRY_DSN',
  'GRAFANA_OTLP_API_TOKEN'
];

function redactString(value) {
  let out = String(value);
  for (const key of SECRET_ENV_KEYS) {
    const secret = process.env[key];
    if (typeof secret === 'string' && secret.length >= 8 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]');
  out = out.replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '[cpf]');
  out = out.replace(/\b(?:\d[ -]*?){13,19}\b/g, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19) return match;
    if (!luhnOk(digits)) return match;
    return '[card]';
  });
  out = out.replace(/bearer\s+[a-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');
  out = out.replace(
    /\b(password|senha|passwd|token|authorization|x-signature|secret|api[_-]?key)\s*[:=]\s*\S+/gi,
    '$1=[REDACTED]'
  );
  return out;
}

function redact(value, depth = 0, seen = new WeakSet()) {
  if (value == null) return value;
  if (typeof value === 'string') {
    const redacted = redactString(value);
    return redacted.length > 2000 ? `${redacted.slice(0, 2000)}…` : redacted;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (depth > 6) return '[TRUNCATED]';
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message || '')
    };
  }
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, depth + 1, seen));
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEYS.has(normalizeKey(key))) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redact(item, depth + 1, seen);
    }
  }
  return out;
}

function environmentName(env) {
  const fromSentry = String(env.SENTRY_ENVIRONMENT || '').trim();
  if (fromSentry) return fromSentry;
  const nodeEnv = String(env.NODE_ENV || '').trim();
  return nodeEnv || 'development';
}

function tracesSampleRate(env) {
  const raw = String(env.SENTRY_TRACES_SAMPLE_RATE || '').trim();
  if (!raw) return 0.1;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0.1;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function logLevel(env) {
  const raw = String(env.LOG_LEVEL || '').trim().toLowerCase();
  if (!raw || !LOG_LEVELS.has(raw)) return 'info';
  return raw;
}

function logsUrl(endpoint) {
  const base = String(endpoint || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (/\/v1\/logs$/i.test(base)) return base;
  return `${base}/v1/logs`;
}

function readObservabilityConfig(env = process.env) {
  const dsn = String(env.SENTRY_DSN || '').trim();
  const endpoint = String(env.GRAFANA_OTLP_ENDPOINT || '').trim();
  const instanceId = String(env.GRAFANA_OTLP_INSTANCE_ID || '').trim();
  const apiToken = String(env.GRAFANA_OTLP_API_TOKEN || '').trim();
  return {
    dsn,
    endpoint,
    instanceId,
    apiToken,
    environment: environmentName(env),
    tracesSampleRate: tracesSampleRate(env),
    logLevel: logLevel(env),
    sentryEnabled: dsn.length > 0,
    otlpEnabled: Boolean(endpoint && instanceId && apiToken),
    logsUrl: logsUrl(endpoint)
  };
}

function createLogger(destination, config) {
  const options = {
    level: config.logLevel,
    messageKey: 'message',
    base: {
      app: APP_NAME,
      environment: config.environment
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level(label) {
        return { level: label };
      }
    }
  };
  if (destination) return pino(options, destination);
  return pino(options, pino.destination({ dest: 1, sync: true }));
}

function scrubSentryEvent(event) {
  if (!event || typeof event !== 'object') return event;
  try {
    if (event.request) {
      delete event.request.cookies;
      delete event.request.data;
      delete event.request.env;
      if (typeof event.request.query_string === 'string') {
        event.request.query_string = redactString(event.request.query_string);
      }
      if (event.request.headers && typeof event.request.headers === 'object') {
        for (const key of Object.keys(event.request.headers)) {
          if (SENSITIVE_KEYS.has(normalizeKey(key))) {
            delete event.request.headers[key];
          }
        }
      }
    }
    if (event.user) {
      delete event.user.email;
      delete event.user.ip_address;
      delete event.user.username;
    }
    if (event.extra) event.extra = redact(event.extra);
    if (event.contexts) event.contexts = redact(event.contexts);
    if (Array.isArray(event.breadcrumbs)) {
      event.breadcrumbs = event.breadcrumbs.map((crumb) => ({
        ...crumb,
        message: typeof crumb.message === 'string' ? redactString(crumb.message) : crumb.message,
        data: crumb.data ? redact(crumb.data) : crumb.data
      }));
    }
    if (event.message) event.message = redactString(String(event.message));
    return event;
  } catch (_) {
    if (event.request) {
      delete event.request.headers;
      delete event.request.cookies;
      delete event.request.data;
    }
    delete event.extra;
    return event;
  }
}

function toSentryError(err) {
  const wrapped = new Error(redactString(err && err.message ? err.message : 'erro'));
  wrapped.name = err && err.name ? err.name : 'Error';
  if (err && typeof err.stack === 'string') {
    wrapped.stack = redactString(err.stack).slice(0, 4000);
  }
  return wrapped;
}

function scrubSentrySpan(span) {
  if (!span || typeof span !== 'object') return span;
  try {
    if (span.data) span.data = redact(span.data);
    if (span.attributes) span.attributes = redact(span.attributes);
    if (typeof span.description === 'string') span.description = redactString(span.description);
    if (typeof span.name === 'string') span.name = redactString(span.name);
    return span;
  } catch (_) {
    return span;
  }
}

function initSentry(config) {
  if (!config.sentryEnabled) return;
  const Sentry = require('@sentry/node');
  Sentry.init({
    dsn: config.dsn,
    environment: config.environment,
    tracesSampleRate: config.tracesSampleRate,
    sendDefaultPii: false,
    includeLocalVariables: false,
    enableOpenTelemetrySetup: false,
    beforeSend: scrubSentryEvent,
    beforeSendSpan: scrubSentrySpan
  });
  sentryEnabled = true;
}

function createSafeLogExporter(exporter) {
  return {
    export(logs, resultCallback) {
      const done = (result) => {
        try {
          resultCallback(result || { code: 1 });
        } catch (_) {
          /* falha do callback não pode derrubar o processo */
        }
      };
      try {
        exporter.export(logs, (result) => done(result));
      } catch (_) {
        done({ code: 1 });
      }
    },
    shutdown() {
      try {
        if (typeof exporter.shutdown !== 'function') return Promise.resolve();
        return Promise.resolve()
          .then(() => exporter.shutdown())
          .catch(() => {});
      } catch (_) {
        return Promise.resolve();
      }
    },
    forceFlush() {
      try {
        if (typeof exporter.forceFlush !== 'function') return Promise.resolve();
        return Promise.resolve()
          .then(() => exporter.forceFlush())
          .catch(() => {});
      } catch (_) {
        return Promise.resolve();
      }
    }
  };
}

function initOtlp(config) {
  if (!config.otlpEnabled) return;
  const { NodeSDK } = require('@opentelemetry/sdk-node');
  const { BatchLogRecordProcessor } = require('@opentelemetry/sdk-logs');
  const { OTLPLogExporter } = require('@opentelemetry/exporter-logs-otlp-http');
  const { resourceFromAttributes } = require('@opentelemetry/resources');

  const auth = Buffer.from(`${config.instanceId}:${config.apiToken}`, 'utf8').toString('base64');
  const exporter = new OTLPLogExporter({
    url: config.logsUrl,
    headers: { Authorization: `Basic ${auth}` },
    timeoutMillis: 5000
  });
  const processor = new BatchLogRecordProcessor({
    exporter: createSafeLogExporter(exporter),
    scheduledDelayMillis: 1000,
    maxExportBatchSize: 64,
    exportTimeoutMillis: 5000
  });
  const sdk = new NodeSDK({
    autoDetectResources: false,
    resource: resourceFromAttributes({
      'service.name': APP_NAME,
      'deployment.environment.name': config.environment
    }),
    serviceName: APP_NAME,
    instrumentations: [],
    spanProcessors: [],
    metricReaders: [],
    contextManager: null,
    textMapPropagator: null,
    logRecordProcessors: [processor]
  });
  sdk.start();
  const { logs } = require('@opentelemetry/api');
  const provider = logs.getLoggerProvider();
  if (!provider || provider.constructor.name === 'ProxyLoggerProvider' || typeof provider.getLogger !== 'function') {
    throw new Error('LoggerProvider OTLP indisponível');
  }
  otelLogger = provider.getLogger(APP_NAME);
  shutdownOtlp = () => Promise.resolve(sdk.shutdown()).catch(() => {});
  otlpEnabled = true;
}

function severityFor(level) {
  const { SeverityNumber } = require('@opentelemetry/api');
  switch (level) {
    case 'trace':
      return SeverityNumber.TRACE;
    case 'debug':
      return SeverityNumber.DEBUG;
    case 'warn':
      return SeverityNumber.WARN;
    case 'error':
      return SeverityNumber.ERROR;
    case 'fatal':
      return SeverityNumber.FATAL;
    default:
      return SeverityNumber.INFO;
  }
}

function toAttributes(fields) {
  const attrs = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (value == null) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      attrs[key] = typeof value === 'string' ? value.slice(0, 500) : value;
    } else {
      try {
        attrs[key] = JSON.stringify(value).slice(0, 500);
      } catch (_) {
        attrs[key] = '[unserializable]';
      }
    }
  }
  return attrs;
}

function emitOtel(level, event, fields) {
  if (!otelLogger) return;
  try {
    otelLogger.emit({
      eventName: event,
      severityNumber: severityFor(level),
      severityText: String(level || 'info').toUpperCase(),
      body: event,
      attributes: toAttributes(fields)
    });
  } catch (_) {
    /* exportação nunca derruba o app */
  }
}

function initObservability(options = {}) {
  if (initialized) return status();
  initialized = true;
  const config = readObservabilityConfig(process.env);
  try {
    logger = createLogger(options.destination, config);
  } catch (_) {
    logger = null;
  }
  try {
    initSentry(config);
  } catch (err) {
    sentryEnabled = false;
    logEvent('sentry.init_failed', { error: err && err.message ? err.message : 'erro' }, 'error');
  }
  try {
    initOtlp(config);
  } catch (err) {
    otlpEnabled = false;
    otelLogger = null;
    logEvent('otlp.init_failed', { error: err && err.message ? err.message : 'erro' }, 'error');
  }
  return status();
}

function status() {
  return {
    sentryEnabled,
    otlpEnabled
  };
}

function logEvent(event, fields = {}, level = 'info') {
  try {
    if (!initialized) initObservability();
  } catch (_) {
    /* segue só com o que der */
  }
  const lvl = LOG_LEVELS.has(level) ? level : 'info';
  let payload;
  try {
    payload = redact({ ...fields });
  } catch (_) {
    payload = {};
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};
  delete payload.app;
  delete payload.environment;
  payload.event = typeof event === 'string' && event ? event : 'app.log';
  try {
    if (logger && typeof logger[lvl] === 'function') {
      logger[lvl](payload, payload.event);
    }
  } catch (_) {
    /* stdout indisponível não pode derrubar o processo */
  }
  emitOtel(lvl, payload.event, payload);
  return payload;
}

function captureException(err, fields = {}) {
  const event = fields.event || 'app.exception';
  logEvent(event, {
    ...fields,
    error: err && err.message ? err.message : 'erro'
  }, 'error');
  if (!sentryEnabled) return;
  try {
    const Sentry = require('@sentry/node');
    Sentry.captureException(toSentryError(err), {
      extra: redact({ ...fields, event })
    });
  } catch (_) {
    /* Sentry fora do ar não pode derrubar o processo */
  }
}

function setupExpressErrorHandler(app) {
  if (!sentryEnabled) return;
  try {
    const Sentry = require('@sentry/node');
    if (typeof Sentry.setupExpressErrorHandler === 'function') {
      Sentry.setupExpressErrorHandler(app);
    }
  } catch (_) {
    /* handler do Sentry é opcional */
  }
}

function isSentryEnabled() {
  return sentryEnabled;
}

function isOtlpEnabled() {
  return otlpEnabled;
}

module.exports = {
  redact,
  redactString,
  readObservabilityConfig,
  createSafeLogExporter,
  initObservability,
  logEvent,
  captureException,
  setupExpressErrorHandler,
  isSentryEnabled,
  isOtlpEnabled,
  shutdownObservability: () => (shutdownOtlp ? shutdownOtlp() : Promise.resolve())
};
