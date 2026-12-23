import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ExternalStackMonitor,
  JDC_UNUSED_AFTER_MS,
  externalMiningStack,
  readJdcClientCount,
} from './external-stack.js';
import { EXTERNAL_CAPABILITIES, type StackConfig } from './stack-config.js';
import { TRANSLATOR_FAILING_AFTER_MS, TranslatorRecovery } from './translator-recovery.js';

const TRANSLATOR_URL = 'http://translator.test:9092';
const JDC_URL = 'http://jdc.test:9091';

const READY = { ready: true, reason: null, message: null, since: 1797953543 };
const NO_SERVER = {
  ready: false,
  reason: 'no_server_available',
  message: 'No configured upstream can be used for now, see the log',
  since: 1797953563,
};
const NO_TEMPLATE_PROVIDER = {
  ready: false,
  reason: 'template_provider_unreachable',
  message: 'cannot connect to the Bitcoin Core IPC socket at /root/.bitcoin/node.sock: Connection refused (os error 111)',
  since: 1797953563,
};
const JDC_NOT_CONFIGURED = {
  ready: false, reason: 'not_configured', message: 'No payout script is configured', since: 1797953543,
};

/**
 * `/api/v1/global` of JDC, as JDC built from stratum-mining/sv2-apps@d69152e3
 * gave it: with the Translator connected, and while it could not mine.
 */
const JDC_GLOBAL_IN_USE = {
  server: { total_channels: 1, extended_channels: 1, standard_channels: 0, total_hashrate: 12919896.0 },
  sv2_clients: {
    total_clients: 1, total_channels: 1, extended_channels: 1, standard_channels: 0, total_hashrate: 12919896.0,
  },
  sv1_clients: null,
  uptime_secs: 77,
};
const JDC_GLOBAL_NO_CLIENT = {
  server: { total_channels: 0, extended_channels: 0, standard_channels: 0, total_hashrate: -0.0 },
  sv2_clients: {
    total_clients: 0, total_channels: 0, extended_channels: 0, standard_channels: 0, total_hashrate: -0.0,
  },
  sv1_clients: null,
  uptime_secs: 239,
};

/** What an application answers: a JSON body, a bare status code, or nothing at all. */
type Answer = object | number | 'down';

interface Apps {
  translator: Answer;
  jdc?: Answer;
  jdcGlobal?: Answer;
}

function stack(config: { jdc: boolean }, apps: Apps) {
  const requests: string[] = [];
  let now = 1_000_000;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    assert.equal(init?.redirect, 'error');
    const answer: Answer | undefined = {
      [`${TRANSLATOR_URL}/api/v1/state`]: apps.translator,
      [`${JDC_URL}/api/v1/state`]: apps.jdc,
      [`${JDC_URL}/api/v1/global`]: apps.jdcGlobal,
    }[url];
    if (answer === undefined || answer === 'down') throw new TypeError(`fetch failed: ${url}`);
    return typeof answer === 'number' ? new Response(null, { status: answer }) : Response.json(answer);
  }) as typeof fetch;
  const stackConfig: StackConfig = {
    docker: false,
    capabilities: EXTERNAL_CAPABILITIES,
    translatorMonitoringUrl: TRANSLATOR_URL,
    jdcMonitoringUrl: config.jdc ? JDC_URL : null,
  };
  const monitor = new ExternalStackMonitor(stackConfig, new TranslatorRecovery(), fetchImpl, () => now);
  return {
    apps,
    requests,
    /** Let `ms` pass, ask the applications again, and return the status. */
    async after(ms: number) {
      now += ms;
      await monitor.check();
      return monitor.status();
    },
    monitor,
  };
}

test('a Translator that is ready is mining, and nothing is said about what only Docker tells', async () => {
  const { monitor, requests } = stack({ jdc: false }, { translator: READY });
  const status = await monitor.status();

  assert.equal(status.running, true);
  assert.equal(status.degraded, false);
  assert.equal(status.mode, 'no-jd');
  assert.equal(status.configured, true);
  assert.deepEqual(status.capabilities, EXTERNAL_CAPABILITIES);
  assert.deepEqual(status.appStates, {
    translator: { kind: 'ready', reason: null, message: null },
    jdc: null,
  });
  assert.equal(status.soloFallback, null);
  assert.equal(status.translatorAggregatesChannels, null);
  assert.equal(status.poolName, null);
  assert.deepEqual(status.containers, { translator: null, jdc: null });
  // Without a JDC address, no JDC is asked.
  assert.deepEqual(requests, [`${TRANSLATOR_URL}/api/v1/state`]);
});

test('a Translator without a pool is reconnecting first, and offline after two minutes', async () => {
  const s = stack({ jdc: false }, { translator: READY });
  assert.equal((await s.after(0)).running, true);

  s.apps.translator = NO_SERVER;
  let status = await s.after(5_000);
  assert.equal(status.running, false);
  assert.equal(status.degraded, true);
  assert.equal(status.translatorFailing, false);
  assert.deepEqual(status.appStates?.translator, {
    kind: 'not-ready',
    reason: 'no_server_available',
    message: 'No configured upstream can be used for now, see the log',
  });

  status = await s.after(TRANSLATOR_FAILING_AFTER_MS);
  assert.equal(status.degraded, true);
  assert.equal(status.translatorFailing, true);
  assert.equal(status.degradedForSecs, TRANSLATOR_FAILING_AFTER_MS / 1000);

  // One ready answer could be a Translator that loses its pool again at once.
  s.apps.translator = READY;
  status = await s.after(5_000);
  assert.equal(status.running, false);
  assert.equal(status.degraded, true);
  status = await s.after(5_000);
  assert.equal(status.running, true);
  assert.equal(status.degraded, false);
  assert.equal(status.translatorFailing, false);
});

test('a Translator that does not answer is not mining, and not reconnecting either', async () => {
  const status = await stack({ jdc: false }, { translator: 'down' }).monitor.status();
  assert.equal(status.running, false);
  assert.equal(status.degraded, false);
  assert.equal(status.appStates?.translator.kind, 'unreachable');
});

test('a Translator too old to report its state is not taken for one that is mining', async () => {
  const status = await stack({ jdc: false }, { translator: 404 }).monitor.status();
  assert.equal(status.running, false);
  assert.equal(status.appStates?.translator.kind, 'unsupported');
});

test('miners go through JDC when JDC serves clients', async () => {
  const s = stack({ jdc: true }, { translator: READY, jdc: READY, jdcGlobal: JDC_GLOBAL_IN_USE });
  const status = await s.after(0);
  assert.equal(status.mode, 'jd');
  assert.equal(status.running, true);
  assert.deepEqual(status.appStates?.jdc, { kind: 'ready', reason: null, message: null });
});

test('a JDC that nothing uses does not make it a JD setup', async () => {
  const s = stack({ jdc: true }, { translator: READY, jdc: JDC_NOT_CONFIGURED, jdcGlobal: JDC_GLOBAL_NO_CLIENT });
  const status = await s.after(0);
  assert.equal(status.mode, 'no-jd');
  assert.equal(status.running, true);
  assert.deepEqual(status.appStates?.jdc, {
    kind: 'not-ready', reason: 'not_configured', message: 'No payout script is configured',
  });
});

test('a JD setup stays one while JDC still reports the clients it had before the Translator came back', async () => {
  const s = stack({ jdc: true }, { translator: READY, jdc: READY, jdcGlobal: JDC_GLOBAL_IN_USE });
  assert.equal((await s.after(0)).mode, 'jd');

  // The Translator is back on JDC, whose cached numbers are from a moment ago.
  s.apps.jdcGlobal = JDC_GLOBAL_NO_CLIENT;
  assert.equal((await s.after(5_000)).mode, 'jd');
  s.apps.jdcGlobal = JDC_GLOBAL_IN_USE;
  assert.equal((await s.after(5_000)).mode, 'jd');
});

test('a JDC that stays without a client while the Translator mines is no longer part of the setup', async () => {
  const s = stack({ jdc: true }, { translator: READY, jdc: READY, jdcGlobal: JDC_GLOBAL_IN_USE });
  assert.equal((await s.after(0)).mode, 'jd');

  // The Translator was pointed at a pool directly.
  s.apps.jdcGlobal = JDC_GLOBAL_NO_CLIENT;
  assert.equal((await s.after(5_000)).mode, 'jd');
  assert.equal((await s.after(JDC_UNUSED_AFTER_MS - 5_000)).mode, 'jd');
  const status = await s.after(5_000);
  assert.equal(status.mode, 'no-jd');
  assert.equal(status.running, true);
});

test('a JD setup stays one while the Translator is away from JDC', async () => {
  const s = stack({ jdc: true }, { translator: READY, jdc: READY, jdcGlobal: JDC_GLOBAL_IN_USE });
  assert.equal((await s.after(0)).mode, 'jd');

  // The Translator lost JDC, so JDC serves nobody: not a sign that it is unused,
  // however long that lasts.
  s.apps.translator = NO_SERVER;
  s.apps.jdcGlobal = JDC_GLOBAL_NO_CLIENT;
  let status = await s.after(5_000);
  assert.equal(status.mode, 'jd');
  // JDC is ready for it, so SV1 miners are the only ones that cannot mine.
  assert.equal(status.running, false);
  assert.equal(status.degraded, true);
  status = await s.after(TRANSLATOR_FAILING_AFTER_MS);
  assert.equal(status.mode, 'jd');
  assert.equal(status.translatorFailing, true);
});

test('a JDC that serves miners is part of the setup before the Translator is ready', async () => {
  // sv2-ui starts while the Translator has no upstream, and miners with SV2
  // firmware mine on JDC directly.
  const s = stack({ jdc: true }, { translator: NO_SERVER, jdc: READY, jdcGlobal: JDC_GLOBAL_IN_USE });
  const status = await s.after(0);
  assert.equal(status.mode, 'jd');
  assert.equal(status.running, false);
  // Those miners keep mining through JDC: only SV1 miners cannot.
  assert.equal(status.degraded, true);
});

test('a JDC without a client is not taken out of the setup while the Translator is not ready', async () => {
  const s = stack({ jdc: true }, { translator: READY, jdc: READY, jdcGlobal: JDC_GLOBAL_IN_USE });
  await s.after(0);

  // The time JDC spends without a client only counts while the Translator is ready.
  s.apps.jdcGlobal = JDC_GLOBAL_NO_CLIENT;
  assert.equal((await s.after(JDC_UNUSED_AFTER_MS - 5_000)).mode, 'jd');
  s.apps.translator = NO_SERVER;
  assert.equal((await s.after(JDC_UNUSED_AFTER_MS)).mode, 'jd');
  s.apps.translator = READY;
  assert.equal((await s.after(5_000)).mode, 'jd');
  assert.equal((await s.after(JDC_UNUSED_AFTER_MS)).mode, 'no-jd');
});

test('a JD setup whose JDC cannot mine is reconnecting first, and offline after two minutes', async () => {
  const s = stack({ jdc: true }, { translator: READY, jdc: READY, jdcGlobal: JDC_GLOBAL_IN_USE });
  await s.after(0);

  s.apps.translator = NO_SERVER;
  s.apps.jdc = NO_TEMPLATE_PROVIDER;
  s.apps.jdcGlobal = JDC_GLOBAL_NO_CLIENT;
  let status = await s.after(5_000);
  assert.equal(status.mode, 'jd');
  assert.equal(status.running, false);
  // JDC answers, so it may be back by itself: a pool switch looks like this
  // for a few seconds.
  assert.equal(status.degraded, true);
  assert.equal(status.translatorFailing, false);
  assert.equal(status.appStates?.jdc?.reason, 'template_provider_unreachable');
  assert.equal(status.appStates?.translator.reason, 'no_server_available');

  // The time counts whatever keeps the Translator away, JDC included.
  status = await s.after(TRANSLATOR_FAILING_AFTER_MS);
  assert.equal(status.translatorFailing, true);
});

test('a JD setup whose JDC does not answer is not mining, and not reconnecting either', async () => {
  const s = stack({ jdc: true }, { translator: READY, jdc: READY, jdcGlobal: JDC_GLOBAL_IN_USE });
  await s.after(0);

  s.apps.translator = NO_SERVER;
  s.apps.jdc = 'down';
  s.apps.jdcGlobal = 'down';
  const status = await s.after(5_000);
  assert.equal(status.mode, 'jd');
  assert.equal(status.running, false);
  assert.equal(status.degraded, false);
  assert.equal(status.appStates?.jdc?.kind, 'unreachable');
});

test('a JDC that does not say how many clients it serves leaves the mode as it was', async () => {
  const s = stack({ jdc: true }, { translator: READY, jdc: READY, jdcGlobal: JDC_GLOBAL_IN_USE });
  assert.equal((await s.after(0)).mode, 'jd');
  s.apps.jdcGlobal = 'down';
  assert.equal((await s.after(5_000)).mode, 'jd');
  s.apps.jdcGlobal = { ...JDC_GLOBAL_IN_USE, sv2_clients: null };
  assert.equal((await s.after(5_000)).mode, 'jd');
});

test('checks that overlap ask the applications once', async () => {
  const s = stack({ jdc: false }, { translator: READY });
  await Promise.all([s.monitor.check(), s.monitor.check(), s.monitor.status()]);
  assert.equal(s.requests.length, 1);
});

test('readJdcClientCount only takes a number for a count', async () => {
  const read = (answer: Answer) => readJdcClientCount(JDC_URL, (async () => {
    if (answer === 'down') throw new TypeError('fetch failed');
    return typeof answer === 'number' ? new Response(null, { status: answer }) : Response.json(answer);
  }) as typeof fetch);

  assert.equal(await read(JDC_GLOBAL_IN_USE), 1);
  assert.equal(await read(JDC_GLOBAL_NO_CLIENT), 0);
  assert.equal(await read({ ...JDC_GLOBAL_IN_USE, sv2_clients: null }), null);
  assert.equal(await read({ sv2_clients: { total_clients: '3' } }), null);
  assert.equal(await read({ uptime_secs: 5 }), null);
  assert.equal(await read(500), null);
  assert.equal(await read('down'), null);
});

test('a stack that something else runs has no Docker and no sv2-apps versions to report', async () => {
  const config: StackConfig = {
    docker: false,
    capabilities: EXTERNAL_CAPABILITIES,
    translatorMonitoringUrl: TRANSLATOR_URL,
    jdcMonitoringUrl: null,
  };
  const external = externalMiningStack(config, new TranslatorRecovery());

  assert.equal(await external.dockerAvailable(), null);
  assert.deepEqual(external.sv2AppsVersions(), []);
  assert.deepEqual(external.describe(), [
    'Docker: not used (SV2_UI_STACK=external)',
    `Translator monitoring API: ${TRANSLATOR_URL}`,
    'JDC monitoring API: not configured',
  ]);
});
