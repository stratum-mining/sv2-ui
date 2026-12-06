import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ExternalStackStatusTracker,
  getExternalStackStatus,
  probeMonitoringHealth,
} from './external-stack.js';
import { EXTERNAL_CAPABILITIES, type StackConfig } from './stack-config.js';
import { TRANSLATOR_FAILING_AFTER_MS } from './translator-recovery.js';

function fakeFetch(responses: Record<string, number | 'throw'>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.redirect, 'error');
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const outcome = responses[url];
    if (outcome === undefined || outcome === 'throw') {
      throw new Error(`unreachable: ${url}`);
    }
    return new Response(JSON.stringify({ status: outcome === 200 ? 'ok' : 'error', timestamp: 0 }), {
      status: outcome,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
}

const noJdConfig: StackConfig = {
  docker: false,
  capabilities: EXTERNAL_CAPABILITIES,
  translatorMonitoringUrl: 'http://127.0.0.1:9092',
  jdcMonitoringUrl: null,
  externalSetupMode: 'no-jd',
};

const jdConfig: StackConfig = {
  docker: false,
  capabilities: EXTERNAL_CAPABILITIES,
  translatorMonitoringUrl: 'http://127.0.0.1:9092',
  jdcMonitoringUrl: 'http://127.0.0.1:9091',
  externalSetupMode: 'jd',
};

test('probeMonitoringHealth refuses redirects via redirect: error', async () => {
  let receivedRedirectMode: RequestRedirect | undefined;
  const ok = await probeMonitoringHealth(
    'http://127.0.0.1:9092',
    (async (_input: string | URL | Request, init?: RequestInit) => {
      receivedRedirectMode = init?.redirect;
      throw new TypeError('fetch failed: unexpected redirect');
    }) as typeof fetch,
  );
  assert.equal(receivedRedirectMode, 'error');
  assert.equal(ok, false);
});

test('external no-jd stack reports running, disabled capabilities, and null unknown fields', async () => {
  const status = await getExternalStackStatus(
    noJdConfig,
    fakeFetch({ 'http://127.0.0.1:9092/api/v1/health': 200 }),
  );
  assert.deepEqual(status.capabilities, EXTERNAL_CAPABILITIES);
  assert.equal(status.mode, 'no-jd');
  assert.equal(status.configured, true);
  assert.equal(status.running, true);
  assert.equal(status.degraded, false);
  assert.equal(status.degradedForSecs, null);
  assert.equal(status.translatorFailing, false);
  assert.equal(status.soloFallback, null);
  assert.equal(status.translatorAggregatesChannels, null);
  assert.equal(status.dockerError, null);
  assert.deepEqual(status.containers, { translator: null, jdc: null });
});

test('external no-jd stack reports stopped when translator health fails', async () => {
  const status = await getExternalStackStatus(
    noJdConfig,
    fakeFetch({ 'http://127.0.0.1:9092/api/v1/health': 503 }),
  );
  assert.equal(status.running, false);
  assert.equal(status.degraded, false);
});

test('external jd stack reports running only when both translator and JDC are healthy', async () => {
  const status = await getExternalStackStatus(
    jdConfig,
    fakeFetch({
      'http://127.0.0.1:9092/api/v1/health': 200,
      'http://127.0.0.1:9091/api/v1/health': 200,
    }),
  );
  assert.equal(status.mode, 'jd');
  assert.equal(status.running, true);
  assert.equal(status.degraded, false);
  assert.equal(status.translatorFailing, false);
});

test('external jd tracker tracks degraded duration and clears it on recovery', async () => {
  let clock = 10_000;
  let translatorOutcome: number | 'throw' = 'throw';
  const tracker = new ExternalStackStatusTracker(
    (async (input: string | URL | Request, init?: RequestInit) => {
      assert.equal(init?.redirect, 'error');
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(':9092/api/v1/health')) {
        if (translatorOutcome === 'throw') throw new Error('down');
        return new Response('{"status":"ok","timestamp":0}', { status: translatorOutcome });
      }
      return new Response('{"status":"ok","timestamp":0}', { status: 200 });
    }) as typeof fetch,
    () => clock,
  );

  const first = await tracker.getStatus(jdConfig);
  assert.equal(first.running, false);
  assert.equal(first.degraded, true);
  assert.equal(first.translatorFailing, false);
  assert.equal(first.degradedForSecs, 0);

  clock += 25_000;
  const second = await tracker.getStatus(jdConfig);
  assert.equal(second.degraded, true);
  assert.equal(second.translatorFailing, false);
  assert.equal(second.degradedForSecs, 25);

  clock = 10_000 + TRANSLATOR_FAILING_AFTER_MS;
  const failing = await tracker.getStatus(jdConfig);
  assert.equal(failing.degraded, true);
  assert.equal(failing.translatorFailing, true);
  assert.equal(failing.degradedForSecs, TRANSLATOR_FAILING_AFTER_MS / 1000);

  translatorOutcome = 200;
  clock += 5_000;
  const recovered = await tracker.getStatus(jdConfig);
  assert.equal(recovered.running, true);
  assert.equal(recovered.degraded, false);
  assert.equal(recovered.translatorFailing, false);
  assert.equal(recovered.degradedForSecs, null);
});

test('external jd stack reports stopped (not degraded) when JDC is unreachable', async () => {
  const status = await getExternalStackStatus(
    jdConfig,
    fakeFetch({
      'http://127.0.0.1:9092/api/v1/health': 200,
      'http://127.0.0.1:9091/api/v1/health': 'throw',
    }),
  );
  assert.equal(status.running, false);
  assert.equal(status.degraded, false);
  assert.equal(status.translatorFailing, false);
});
