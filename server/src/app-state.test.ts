import assert from 'node:assert/strict';
import test from 'node:test';
import { readAppState } from './app-state.js';

const BASE_URL = 'http://127.0.0.1:9091';

/** Ask an application that answers every request with `answer`. */
async function ask(answer: () => Response | Promise<Response>) {
  const requests: { url: string; redirect: RequestRedirect | undefined }[] = [];
  const state = await readAppState(BASE_URL, (async (url: string, init?: RequestInit) => {
    requests.push({ url, redirect: init?.redirect });
    return answer();
  }) as typeof fetch);
  return { state, requests };
}

// The answers below are the ones JDC and the Translator built from
// stratum-mining/sv2-apps@d69152e3 gave on `/api/v1/state`.

test('an application that accepts miners is ready', async () => {
  const { state, requests } = await ask(() => Response.json({
    ready: true, reason: null, message: null, since: 1797953543,
  }));
  assert.deepEqual(state, { kind: 'ready', reason: null, message: null });
  assert.deepEqual(requests, [{ url: `${BASE_URL}/api/v1/state`, redirect: 'error' }]);
});

test('an application that runs without mining gives its reason and its own words for it', async () => {
  const answers = [
    { reason: 'starting', message: null },
    { reason: 'starting', message: 'Waiting for the first block template: the Bitcoin node may still be syncing' },
    { reason: 'not_configured', message: 'No upstream is configured' },
    { reason: 'not_configured', message: 'No payout script is configured' },
    {
      reason: 'template_provider_unreachable',
      message: 'cannot connect to the Bitcoin Core IPC socket at /root/.bitcoin/regtest/node.sock: Connection refused (os error 111)',
    },
    { reason: 'no_server_available', message: 'No configured upstream can be used for now, see the log' },
    { reason: 'listener_failed', message: 'Cannot accept miners on 0.0.0.0:34255: Address already in use (os error 98)' },
  ];
  for (const { reason, message } of answers) {
    const { state } = await ask(() => Response.json({ ready: false, reason, message, since: 1797953563 }));
    assert.deepEqual(state, { kind: 'not-ready', reason, message });
  }
});

test('a reason this version does not know is passed on as it came', async () => {
  const { state } = await ask(() => Response.json({
    ready: false, reason: 'a_code_added_later', message: 'something new', since: 1797953563,
  }));
  assert.deepEqual(state, { kind: 'not-ready', reason: 'a_code_added_later', message: 'something new' });
});

test('a reason or a message of the wrong type is left out', async () => {
  const { state } = await ask(() => Response.json({ ready: false, reason: 7, message: { text: 'x' }, since: 1 }));
  assert.deepEqual(state, { kind: 'not-ready', reason: null, message: null });
});

test('a long message is cut before it reaches the dashboard', async () => {
  const { state } = await ask(() => Response.json({
    ready: false, reason: 'internal_error', message: 'x'.repeat(5_000), since: 1,
  }));
  assert.equal(state.message?.length, 300);
  assert.ok(state.message?.endsWith('…'));
});

test('an application without the state endpoint is told apart from one that does not answer', async () => {
  assert.equal((await ask(() => new Response(null, { status: 404 }))).state.kind, 'unsupported');
  assert.equal((await ask(() => new Response(null, { status: 500 }))).state.kind, 'unreachable');
  assert.equal((await ask(() => Promise.reject(new TypeError('fetch failed')))).state.kind, 'unreachable');
});

test('an answer that does not say whether the application is ready is not a state', async () => {
  assert.equal((await ask(() => new Response('not json'))).state.kind, 'unreachable');
  assert.equal((await ask(() => Response.json(null))).state.kind, 'unreachable');
  assert.equal((await ask(() => Response.json({ status: 'ok', timestamp: 1 }))).state.kind, 'unreachable');
  assert.equal((await ask(() => Response.json({ ready: 'true' }))).state.kind, 'unreachable');
  assert.equal(
    (await ask(() => Response.json({ ready: true, message: 'x'.repeat(64 * 1024) }))).state.kind,
    'unreachable',
  );
});
