import assert from 'node:assert/strict';
import test from 'node:test';
import type { MiningAppState } from '@sv2-ui/shared';
import { bitcoinCoreDiagnostic, SYNCING_AFTER_WAITING_MS } from './bitcoin-core.js';

// What JDC built from stratum-mining/sv2-apps@d69152e3 answered on
// `/api/v1/state` against Bitcoin Core 32.1: with the node stopped, right
// after it lost the node, against a node whose `rpcwhitelist` keeps
// `getnetworkinfo` from the empty user, and while it waited for a template.
const NODE_DOWN =
  'cannot connect to the Bitcoin Core IPC socket at /root/.bitcoin/regtest/node.sock: Connection refused (os error 111)';
const NODE_LOST = 'Lost the connection to Bitcoin Core';
const VERSION_REFUSED =
  'failed to detect the Bitcoin Core version: Failed: getnetworkinfo did not tell the version (does -rpcwhitelist allow it to the empty user name?): null';
const WAITING_FOR_TEMPLATE =
  'Waiting for the first block template: the Bitcoin node may still be syncing';
// The same error with the reply of a node that was shutting down, as JDC
// logged it: the state had moved on before the whole message could be read.
const NODE_SHUTTING_DOWN =
  'failed to detect the Bitcoin Core version: Failed: getnetworkinfo did not tell the version (does -rpcwhitelist allow it to the empty user name?): {"jsonrpc":"2.0","error":{"code":-31,"message":"Error: Peer-to-peer functionality missing or disabled"},"id":0}';
// How sv2-apps words a node newer than any it supports. Not captured: there
// is no such node to run against yet.
const UNSUPPORTED_VERSION = 'Bitcoin Core v33 is not supported';

const SINCE = Date.parse('2026-12-22T18:25:53Z');
const withoutNode = (message: string | null): MiningAppState =>
  ({ kind: 'not-ready', reason: 'template_provider_unreachable', message });
const starting = (message: string | null): MiningAppState =>
  ({ kind: 'not-ready', reason: 'starting', message });
const codeFor = (state: MiningAppState, waitedMs = 0) =>
  bitcoinCoreDiagnostic(state, SINCE, SINCE + waitedMs)?.code ?? null;

test('a node that cannot be reached, or that went away, stopped running', () => {
  for (const message of [NODE_DOWN, NODE_LOST]) {
    assert.equal(codeFor(withoutNode(message)), 'jdc-bitcoin-core-disconnected', message);
  }
  assert.deepEqual(bitcoinCoreDiagnostic(withoutNode(NODE_DOWN), SINCE, SINCE), {
    code: 'jdc-bitcoin-core-disconnected',
    severity: 'error',
    title: 'Bitcoin Core stopped running',
    message: 'We lost connection with your Bitcoin Core node.',
    recommendation:
      "Make sure your Bitcoin Core node is up and running on the same computer where you're running the sv2-ui app.",
    streamId: 'mining-services',
    containers: ['jdc'],
    detectedAt: '2026-12-22T18:25:53.000Z',
    evidence: [],
  });
});

test('a node that refuses the version request is told how to allow it', () => {
  const diagnostic = bitcoinCoreDiagnostic(withoutNode(VERSION_REFUSED), SINCE, SINCE);
  assert.equal(diagnostic?.code, 'jdc-bitcoin-core-version-refused');
  assert.match(diagnostic?.recommendation ?? '', /rpcwhitelist=:getnetworkinfo/);
});

test('a node that refuses the version request while it shuts down is a node that went away', () => {
  assert.equal(codeFor(withoutNode(NODE_SHUTTING_DOWN)), 'jdc-bitcoin-core-disconnected');
});

test('a version JDC does not support is named', () => {
  const diagnostic = bitcoinCoreDiagnostic(withoutNode(UNSUPPORTED_VERSION), SINCE, SINCE);
  assert.equal(diagnostic?.code, 'jdc-bitcoin-core-unsupported-version');
  assert.match(diagnostic?.message ?? '', /Your node runs Bitcoin Core 33\.x/);
});

test('a message sv2-apps words differently is still a node that cannot be reached', () => {
  assert.equal(codeFor(withoutNode('the node is gone, in other words')), 'jdc-bitcoin-core-disconnected');
  assert.equal(codeFor(withoutNode(null)), 'jdc-bitcoin-core-disconnected');
});

test('JDC waiting for its first template is a node that is syncing once it has waited a while', () => {
  // It waits for about a second every time it connects to a node in sync.
  assert.equal(codeFor(starting(WAITING_FOR_TEMPLATE), 5_000), null);
  assert.equal(codeFor(starting(WAITING_FOR_TEMPLATE), SYNCING_AFTER_WAITING_MS - 1), null);
  assert.equal(
    codeFor(starting(WAITING_FOR_TEMPLATE), SYNCING_AFTER_WAITING_MS),
    'jdc-bitcoin-core-initial-block-download',
  );
});

test('JDC that is only connecting says nothing about the node', () => {
  assert.equal(codeFor(starting(null), 10 * SYNCING_AFTER_WAITING_MS), null);
});

test('nothing is said about the node when it is not what keeps JDC from mining', () => {
  const states: MiningAppState[] = [
    { kind: 'ready', reason: null, message: null },
    { kind: 'not-ready', reason: 'no_server_available', message: 'No configured upstream can be used for now, see the log' },
    { kind: 'not-ready', reason: 'a_code_added_later', message: NODE_DOWN },
    { kind: 'not-ready', reason: null, message: null },
    { kind: 'unsupported', reason: null, message: null },
    { kind: 'unreachable', reason: null, message: null },
  ];
  for (const state of states) {
    assert.equal(codeFor(state, 10 * SYNCING_AFTER_WAITING_MS), null, state.reason ?? state.kind);
  }
});
