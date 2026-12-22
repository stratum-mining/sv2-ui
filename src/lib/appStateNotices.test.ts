import assert from 'node:assert/strict';
import test from 'node:test';
import type { MiningAppState } from '@sv2-ui/shared';
import { describeAppStates } from './appStateNotices';

const READY: MiningAppState = { kind: 'ready', reason: null, message: null };
const notReady = (reason: string | null, message: string | null): MiningAppState =>
  ({ kind: 'not-ready', reason, message });

test('says nothing with Docker, or while both applications mine', () => {
  assert.deepEqual(describeAppStates(null, false), []);
  assert.deepEqual(describeAppStates({ translator: READY, jdc: READY }, true), []);
  assert.deepEqual(describeAppStates({ translator: READY, jdc: null }, true), []);
});

test('gives the reason in the words of the application', () => {
  const [notice] = describeAppStates({
    translator: notReady('no_server_available', 'No configured upstream can be used for now, see the log'),
    jdc: null,
  }, false);
  assert.deepEqual(notice, {
    app: 'translator',
    variant: 'destructive',
    title: 'The Translator has no server it can mine on',
    detail: 'No configured upstream can be used for now, see the log',
  });
});

test('an application that is not set up yet is a warning, not an error', () => {
  const [notice] = describeAppStates({
    translator: notReady('not_configured', 'No upstream is configured'),
    jdc: null,
  }, false);
  assert.equal(notice.variant, 'warning');
  assert.equal(notice.title, 'The Translator is not set up yet');
  assert.equal(notice.detail, 'No upstream is configured');
});

test('a reason without a message is still explained', () => {
  const [notice] = describeAppStates({ translator: notReady('starting', null), jdc: null }, false);
  assert.equal(notice.title, 'The Translator is starting');
  assert.equal(notice.detail, 'It is connecting, or waiting for its first block template.');
});

test('a reason added to sv2-apps later is shown as it came', () => {
  const states = { translator: notReady('a_code_added_later', null), jdc: null };
  assert.deepEqual(describeAppStates(states, false), [{
    app: 'translator',
    variant: 'destructive',
    title: 'The Translator is not mining',
    detail: 'Reason given: a_code_added_later.',
  }]);
  states.translator = notReady('a_code_added_later', 'something new');
  assert.equal(describeAppStates(states, false)[0].detail, 'something new');
  states.translator = notReady(null, null);
  assert.equal(describeAppStates(states, false)[0].detail, 'It gave no reason.');
});

test('a JDC that is not ready is only mentioned while nothing is mining', () => {
  const states = {
    translator: READY,
    jdc: notReady('not_configured', 'No payout script is configured'),
  };
  assert.deepEqual(describeAppStates(states, true), []);

  const notices = describeAppStates({
    translator: notReady('no_server_available', 'No configured upstream can be used for now, see the log'),
    jdc: notReady(
      'template_provider_unreachable',
      'cannot connect to the Bitcoin Core IPC socket at /root/.bitcoin/node.sock: Connection refused (os error 111)',
    ),
  }, false);
  assert.deepEqual(notices.map((notice) => notice.title), [
    'The Translator has no server it can mine on',
    'JD Client cannot reach its Template Provider',
  ]);
});

test('an application that does not answer, or is too old, is told apart from one that is not mining', () => {
  const unreachable: MiningAppState = { kind: 'unreachable', reason: null, message: null };
  const unsupported: MiningAppState = { kind: 'unsupported', reason: null, message: null };
  const notices = describeAppStates({ translator: unreachable, jdc: unsupported }, false);
  assert.equal(notices[0].title, 'The Translator does not answer');
  assert.equal(notices[1].title, 'JD Client is too old for SV2 UI');
  assert.match(notices[1].detail, /sv2-apps v0\.10\.0 or newer/);
});
