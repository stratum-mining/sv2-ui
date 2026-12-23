import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HealthStatus } from '@sv2-ui/shared';
import type { ContainerStatus } from './types.js';
import type { MiningAppState } from '@sv2-ui/shared';
import {
  isDegraded,
  isOnlyTranslatorStopped,
  isStackRunning,
  observeJdc,
  withJdcWithoutNodeStopped,
} from './stack-health.js';

function container(name: string, status: HealthStatus): ContainerStatus {
  return { id: name, name, status, ports: {} };
}

const up = {
  translator: container('sv2-translator', 'starting'),
  jdc: container('sv2-jdc', 'healthy'),
};

test('JD stack runs only while both JDC and the Translator are up', () => {
  assert.equal(isStackRunning('jd', up), true);
  assert.equal(isStackRunning('jd', { ...up, translator: container('sv2-translator', 'stopped') }), false);
  assert.equal(isStackRunning('jd', { ...up, jdc: null }), false);
});

test('no-JD stack runs while the Translator is up', () => {
  assert.equal(isStackRunning('no-jd', { translator: up.translator, jdc: null }), true);
  assert.equal(isStackRunning('no-jd', { translator: container('sv2-translator', 'stopped'), jdc: null }), false);
});

test('a stopped or removed Translator next to a running JDC needs only a Translator restart', () => {
  assert.equal(isOnlyTranslatorStopped('jd', { ...up, translator: container('sv2-translator', 'stopped') }), true);
  assert.equal(isOnlyTranslatorStopped('jd', { ...up, translator: null }), true);
});

test('a stopped JDC needs the whole stack restarted', () => {
  assert.equal(isOnlyTranslatorStopped('jd', { translator: null, jdc: container('sv2-jdc', 'stopped') }), false);
  assert.equal(isOnlyTranslatorStopped('jd', { translator: up.translator, jdc: null }), false);
  assert.equal(isOnlyTranslatorStopped('jd', { translator: null, jdc: null }), false);
});

test('a fully running stack and no-JD mode never take the Translator-only path', () => {
  assert.equal(isOnlyTranslatorStopped('jd', up), false);
  assert.equal(isOnlyTranslatorStopped('no-jd', { translator: container('sv2-translator', 'stopped'), jdc: null }), false);
  assert.equal(isOnlyTranslatorStopped(null, { translator: null, jdc: up.jdc }), false);
});

test('a stack is degraded while its Translator is stopped or not connected', () => {
  assert.equal(isDegraded('jd', up, true), false);
  assert.equal(isDegraded('jd', up, false), true);
  assert.equal(isDegraded('jd', { ...up, translator: null }, false), true);
});

test('a Translator running without an upstream degrades a no-JD stack too', () => {
  const noJd = { translator: up.translator, jdc: null };
  assert.equal(isDegraded('no-jd', noJd, true), false);
  assert.equal(isDegraded('no-jd', noJd, false), true);
});

test('a stack whose services are down is stopped, not degraded', () => {
  assert.equal(isDegraded('jd', { translator: up.translator, jdc: container('sv2-jdc', 'stopped') }, false), false);
  assert.equal(isDegraded('no-jd', { translator: container('sv2-translator', 'stopped'), jdc: null }, false), false);
  assert.equal(isDegraded('no-jd', { translator: null, jdc: null }, false), false);
});

// What JDC built from sv2-apps d69152e3 answered on `/api/v1/state`, with the
// node up and after it was stopped.
const JDC_READY: MiningAppState = { kind: 'ready', reason: null, message: null };
const JDC_WITHOUT_NODE: MiningAppState = {
  kind: 'not-ready',
  reason: 'template_provider_unreachable',
  message: 'cannot connect to the Bitcoin Core IPC socket at /root/.bitcoin/regtest/node.sock: Connection refused (os error 111)',
};

test('the JDC of a JD stack is asked what it says about itself', async () => {
  assert.deepEqual(
    await observeJdc('jd', up, async () => JDC_WITHOUT_NODE, null, 1_000),
    { containerId: 'sv2-jdc', state: JDC_WITHOUT_NODE, since: 1_000 },
  );
  assert.deepEqual(
    await observeJdc('jd', up, async () => JDC_READY, null, 1_000),
    { containerId: 'sv2-jdc', state: JDC_READY, since: 1_000 },
  );
});

test('a JDC that still gives the same reason keeps the time it was first seen with it', async () => {
  const first = await observeJdc('jd', up, async () => JDC_WITHOUT_NODE, null, 1_000);
  // JDC words each failed attempt at the node on its own.
  const reworded = { ...JDC_WITHOUT_NODE, message: 'Lost the connection to Bitcoin Core' };
  const second = await observeJdc('jd', up, async () => reworded, first, 6_000);
  assert.deepEqual(second, { containerId: 'sv2-jdc', state: reworded, since: 1_000 });

  // Another reason, or another container, starts the time again.
  assert.equal((await observeJdc('jd', up, async () => JDC_READY, second, 11_000))?.since, 11_000);
  const recreated = { ...up, jdc: container('the-next-jdc', 'starting') };
  assert.equal((await observeJdc('jd', recreated, async () => reworded, second, 11_000))?.since, 11_000);
});

test('JDC is not asked when it is not up or not part of the stack', async () => {
  const neverAsked = async (): Promise<MiningAppState> => {
    throw new Error('JDC must not be asked');
  };
  assert.equal(await observeJdc('no-jd', { translator: up.translator, jdc: null }, neverAsked, null, 0), null);
  assert.equal(await observeJdc('jd', { ...up, jdc: container('sv2-jdc', 'stopped') }, neverAsked, null, 0), null);
  assert.equal(await observeJdc('jd', { ...up, jdc: null }, neverAsked, null, 0), null);
});

test('a JDC that cannot reach Bitcoin Core is treated like one that stopped', () => {
  const seen = withJdcWithoutNodeStopped(up, { containerId: 'sv2-jdc', state: JDC_WITHOUT_NODE, since: 0 });
  assert.equal(seen.jdc?.status, 'stopped');
  assert.equal(seen.translator, up.translator);
  // Mining is not running, not just waiting for the Translator, and the whole
  // stack is restarted, not the Translator alone.
  assert.equal(isStackRunning('jd', seen), false);
  assert.equal(isDegraded('jd', seen, false), false);
  assert.equal(isOnlyTranslatorStopped('jd', seen), false);
});

test('only the lost node counts, not another reason for which JDC is not mining', () => {
  const states: MiningAppState[] = [
    JDC_READY,
    // Waiting for the first template: the node is there, and may be syncing for days.
    { kind: 'not-ready', reason: 'starting', message: 'Waiting for the first block template: the Bitcoin node may still be syncing' },
    { kind: 'not-ready', reason: 'no_server_available', message: null },
    { kind: 'not-ready', reason: 'a_code_added_later', message: null },
    // An image without the state endpoint exits when it loses the node.
    { kind: 'unsupported', reason: null, message: null },
    { kind: 'unreachable', reason: null, message: null },
  ];
  for (const state of states) {
    assert.equal(withJdcWithoutNodeStopped(up, { containerId: 'sv2-jdc', state, since: 0 }), up, state.reason ?? state.kind);
  }
});

test('what one JDC container said is not held against the next one', () => {
  const before = { containerId: 'the-jdc-before-the-restart', state: JDC_WITHOUT_NODE, since: 0 };
  assert.equal(withJdcWithoutNodeStopped(up, before), up);
  assert.equal(withJdcWithoutNodeStopped(up, null), up);
});
