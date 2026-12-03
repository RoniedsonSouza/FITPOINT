// Observabilidade: app sobe sem as envs e o mascaramento não vaza segredos.
// Rodar: node scripts/test-observability.js

const http = require('http');
const { Writable } = require('stream');
const { spawnSync } = require('child_process');
const path = require('path');

const OBS_KEYS = [
  'SENTRY_DSN',
  'SENTRY_ENVIRONMENT',
  'SENTRY_TRACES_SAMPLE_RATE',
  'GRAFANA_OTLP_ENDPOINT',
  'GRAFANA_OTLP_INSTANCE_ID',
  'GRAFANA_OTLP_API_TOKEN',
  'LOG_LEVEL'
];

for (const key of OBS_KEYS) {
  process.env[key] = '';
}

const {
  redact,
  readObservabilityConfig,
  createSafeLogExporter,
  initObservability,
  logEvent,
  isSentryEnabled,
  isOtlpEnabled
} = require('../services/observability');

let failures = 0;

function eq(desc, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    failures += 1;
    console.log(`FAIL ${desc}: esperado ${JSON.stringify(expected)}, obtido ${JSON.stringify(actual)}`);
  } else {
    console.log(`ok   ${desc}`);
  }
}

function ok(desc, cond) {
  if (!cond) {
    failures += 1;
    console.log(`FAIL ${desc}`);
  } else {
    console.log(`ok   ${desc}`);
  }
}

const disabled = readObservabilityConfig({
  SENTRY_DSN: '  ',
  SENTRY_TRACES_SAMPLE_RATE: '',
  GRAFANA_OTLP_ENDPOINT: 'https://otlp.example/otlp',
  GRAFANA_OTLP_INSTANCE_ID: '',
  GRAFANA_OTLP_API_TOKEN: 'presente',
  LOG_LEVEL: '',
  NODE_ENV: 'test'
});
eq('sem DSN o Sentry fica desligado', disabled.sentryEnabled, false);
eq('falta uma env do Grafana e o OTLP fica desligado', disabled.otlpEnabled, false);
eq('amostragem padrão é 0.1', disabled.tracesSampleRate, 0.1);
eq('LOG_LEVEL vazio cai em info', disabled.logLevel, 'info');

const enabled = readObservabilityConfig({
  SENTRY_DSN: 'https://public@sentry.example/1',
  SENTRY_ENVIRONMENT: 'staging',
  SENTRY_TRACES_SAMPLE_RATE: '0.25',
  GRAFANA_OTLP_ENDPOINT: 'https://otlp.example/otlp/',
  GRAFANA_OTLP_INSTANCE_ID: '123',
  GRAFANA_OTLP_API_TOKEN: 'abc',
  LOG_LEVEL: 'debug'
});
eq('DSN liga o Sentry', enabled.sentryEnabled, true);
eq('as três envs ligam o OTLP', enabled.otlpEnabled, true);
eq('amostragem respeita a env', enabled.tracesSampleRate, 0.25);
eq('endpoint ganha /v1/logs', enabled.logsUrl, 'https://otlp.example/otlp/v1/logs');
eq('ambiente vem de SENTRY_ENVIRONMENT', enabled.environment, 'staging');
eq('amostragem inválida volta para 0.1', readObservabilityConfig({ SENTRY_TRACES_SAMPLE_RATE: 'nope' }).tracesSampleRate, 0.1);
eq('amostragem acima de 1 vira 1', readObservabilityConfig({ SENTRY_TRACES_SAMPLE_RATE: '2' }).tracesSampleRate, 1);

const sample = {
  password: 's3cret-pass',
  token: 'tok_live_abc123',
  authorization: 'Bearer eyJhbGciOi.secret.sig',
  headers: {
    Authorization: 'Bearer super-secret-token',
    'x-signature': 'ts=171000,v1=abcdef1234567890',
    'content-type': 'application/json'
  },
  email: 'maria.silva@gmail.com',
  buyer_email: 'joao@fitpoint.com',
  cpf: '123.456.789-09',
  card_number: '4111111111111111',
  cvv: '123',
  body: { action: 'payment.updated', card: { number: '5555555555554444' } },
  note: 'cliente maria.silva@gmail.com cpf 123.456.789-09 cartao 4111 1111 1111 1111 token=tok_live_abc123',
  order_id: 42,
  payment_id: '987654321'
};

const masked = redact(sample);
const serialized = JSON.stringify(masked);
const leaked = [
  's3cret-pass',
  'tok_live_abc123',
  'eyJhbGciOi',
  'super-secret-token',
  'abcdef1234567890',
  'maria.silva@gmail.com',
  'joao@fitpoint.com',
  '123.456.789-09',
  '4111111111111111',
  '5555555555554444',
  '4111 1111 1111 1111'
];
for (const secret of leaked) {
  ok(`mascara não contém ${secret.slice(0, 12)}…`, !serialized.includes(secret));
}
eq('id do pedido permanece', masked.order_id, 42);
eq('id do pagamento permanece', masked.payment_id, '987654321');
eq('content-type permanece', masked.headers['content-type'], 'application/json');
ok('e-mail mascarado no texto', serialized.includes('[email]'));
ok('cpf mascarado no texto', serialized.includes('[cpf]'));
ok('cartão mascarado no texto', serialized.includes('[card]'));

let callbackCalled = false;
const safe = createSafeLogExporter({
  export() {
    throw new Error('network down token=super-secret-value');
  },
  shutdown() {
    return Promise.reject(new Error('shutdown failed'));
  },
  forceFlush() {
    throw new Error('flush failed');
  }
});
safe.export([], () => {
  callbackCalled = true;
});
ok('exporter que lança ainda chama o callback', callbackCalled);

const lines = [];
const dest = new Writable({
  write(chunk, _enc, cb) {
    lines.push(chunk.toString());
    cb();
  }
});

initObservability({ destination: dest });
eq('app sem DSN não liga o Sentry', isSentryEnabled(), false);
eq('app sem Grafana não liga o OTLP', isOtlpEnabled(), false);

logEvent('auth.login_failed', {
  user_id: 7,
  password: 's3cret-pass',
  email: 'maria.silva@gmail.com',
  authorization: 'Bearer super-secret-token',
  'x-signature': 'ts=1,v1=abcdef1234567890'
}, 'warn');

const logLine = lines.join('');
let parsed;
try {
  parsed = JSON.parse(logLine);
} catch (err) {
  parsed = null;
}
ok('log de evento é JSON', Boolean(parsed));
eq('evento nomeado no JSON', parsed && parsed.event, 'auth.login_failed');
eq('app no JSON', parsed && parsed.app, 'fitpoint');
eq('user id permanece no log', parsed && parsed.user_id, 7);
ok('log JSON não tem a senha', !logLine.includes('s3cret-pass'));
ok('log JSON não tem o e-mail', !logLine.includes('maria.silva@gmail.com'));
ok('log JSON não tem o bearer', !logLine.includes('super-secret-token'));
ok('log JSON não tem a assinatura', !logLine.includes('abcdef1234567890'));

function bootAndCheck() {
  return new Promise((resolve) => {
    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = 'observability-test-jwt';
    }
    const { createApp } = require('../server');
    const app = createApp();
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      http.get({ hostname: '127.0.0.1', port, path: '/api/health' }, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          ok('health sem envs de observabilidade responde 200', res.statusCode === 200);
          let health;
          try {
            health = JSON.parse(body);
          } catch (_) {
            health = null;
          }
          eq('health status ok', health && health.status, 'ok');

          const bad = http.request({
            hostname: '127.0.0.1',
            port,
            path: '/api/auth/login',
            method: 'POST',
            headers: { 'content-type': 'application/json' }
          }, (errRes) => {
            errRes.resume();
            errRes.on('end', () => {
              ok('handler global responde 500', errRes.statusCode === 500);
              const joined = lines.join('');
              ok('handler global registra http.unhandled_error', joined.includes('http.unhandled_error'));
              server.close(() => resolve());
            });
          });
          bad.write('{"password":');
          bad.end();
        });
      }).on('error', (err) => {
        ok(`health acessível (${err.message})`, false);
        server.close(() => resolve());
      });
    });
    server.on('error', (err) => {
      ok(`servidor sobe (${err.message})`, false);
      resolve();
    });
  });
}

bootAndCheck()
  .then(() => Promise.all([safe.shutdown(), safe.forceFlush()]))
  .then(() => {
    const child = spawnSync(process.execPath, ['-e', `
      process.env.SENTRY_DSN = '';
      process.env.GRAFANA_OTLP_ENDPOINT = 'http://127.0.0.1:9';
      process.env.GRAFANA_OTLP_INSTANCE_ID = '12345';
      process.env.GRAFANA_OTLP_API_TOKEN = 'grafana-token-should-not-appear';
      process.env.LOG_LEVEL = 'info';
      const { initObservability, logEvent } = require('./services/observability');
      const status = initObservability();
      if (!status.otlpEnabled || status.sentryEnabled) {
        console.error('flags inesperadas');
        process.exit(2);
      }
      logEvent('mp.webhook_invalid', {
        reason: 'test',
        authorization: 'Bearer grafana-token-should-not-appear',
        password: 's3cret-pass',
        email: 'maria.silva@gmail.com',
        body: { raw: true }
      });
      setTimeout(() => process.exit(0), 2200);
    `], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      timeout: 15000,
      env: {
        ...process.env,
        SENTRY_DSN: '',
        SENTRY_ENVIRONMENT: '',
        SENTRY_TRACES_SAMPLE_RATE: '',
        GRAFANA_OTLP_ENDPOINT: 'http://127.0.0.1:9',
        GRAFANA_OTLP_INSTANCE_ID: '12345',
        GRAFANA_OTLP_API_TOKEN: 'grafana-token-should-not-appear',
        LOG_LEVEL: 'info'
      }
    });
    ok('falha do exporter OTLP não derruba o processo', child.status === 0);
    const output = `${child.stdout || ''}\n${child.stderr || ''}`;
    ok('stdout do exporter não vaza o token', !output.includes('grafana-token-should-not-appear'));
    ok('stdout do exporter não vaza a senha', !output.includes('s3cret-pass'));
    ok('stdout do exporter não vaza o e-mail', !output.includes('maria.silva@gmail.com'));
    if (child.status !== 0) {
      console.log(output.slice(0, 2000));
    }

    console.log(failures === 0 ? '\nTODOS OS TESTES PASSARAM' : `\n${failures} TESTE(S) FALHARAM`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.log(`FAIL inesperado: ${err && err.message ? err.message : err}`);
    process.exit(1);
  });
