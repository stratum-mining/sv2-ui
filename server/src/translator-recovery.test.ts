import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRANSLATOR_FAILING_AFTER_MS, TranslatorRecovery } from './translator-recovery.js';
import type { DiagnosisRetryDecision } from './logs/parsers.js';

const CHECK_MS = 5_000;
const up = { kind: 'up', containerId: 'translator-1' } as const;
/** The Translator container exited. */
const down = (upstreamReady = true) => ({ kind: 'down', stopped: true, upstreamReady }) as const;
/** The Translator runs without an upstream. */
const waiting = (upstreamReady = true) => ({ kind: 'down', stopped: false, upstreamReady }) as const;
const idle = { connectedContainerId: null, downForSecs: null, failing: false };

/** Run one check per 5s and return the checks (by index) that restarted. */
function runChecks(recovery: TranslatorRecovery, count: number): number[] {
  const restartedAt: number[] = [];
  for (let check = 0; check < count; check += 1) {
    recovery.observe(down(), check * CHECK_MS);
    if (recovery.restartDue()) {
      recovery.recordRestart();
      restartedAt.push(check);
    }
  }
  return restartedAt;
}

test('restarts on the first check, then backs off to 5, 10, and 15 seconds', () => {
  assert.deepEqual(runChecks(new TranslatorRecovery(), 13), [0, 1, 3, 6, 9, 12]);
});

test('ends recovery only after the Translator stays connected for two checks', () => {
  const recovery = new TranslatorRecovery();
  recovery.observe(down(), 0);
  recovery.recordRestart();

  recovery.observe(up, CHECK_MS);
  assert.equal(recovery.status(CHECK_MS).connectedContainerId, null);
  assert.equal(recovery.status(CHECK_MS).downForSecs, 5);
  assert.equal(recovery.restartDue(), false);

  recovery.observe(up, 2 * CHECK_MS);
  assert.deepEqual(recovery.status(2 * CHECK_MS), { ...idle, connectedContainerId: 'translator-1' });
});

test('a Translator is connected once it is seen up, and names its container', () => {
  const recovery = new TranslatorRecovery();
  assert.deepEqual(recovery.status(0), idle);

  recovery.observe(up, 0);
  assert.equal(recovery.status(0).connectedContainerId, 'translator-1');
});

test('a Translator running without an upstream is down but is never restarted', () => {
  const recovery = new TranslatorRecovery();
  recovery.observe(up, 0);

  const checks = 1 + TRANSLATOR_FAILING_AFTER_MS / CHECK_MS;
  for (let check = 1; check <= checks; check += 1) {
    recovery.observe(waiting(), check * CHECK_MS);
    assert.equal(recovery.restartDue(), false);
  }
  const status = recovery.status(checks * CHECK_MS);
  assert.equal(status.connectedContainerId, null);
  assert.equal(status.downForSecs, TRANSLATOR_FAILING_AFTER_MS / 1000);
  assert.equal(status.failing, true);
});

test('checks that find the Translator running do not use up its restart backoff', () => {
  const recovery = new TranslatorRecovery();
  recovery.observe(down(), 0);
  recovery.recordRestart();
  recovery.observe(down(), CHECK_MS);
  recovery.recordRestart();

  // Two checks must find it stopped before the third restart.
  recovery.observe(waiting(), 2 * CHECK_MS);
  recovery.observe(waiting(), 3 * CHECK_MS);
  recovery.observe(down(), 4 * CHECK_MS);
  assert.equal(recovery.restartDue(), false);
  recovery.observe(down(), 5 * CHECK_MS);
  assert.equal(recovery.restartDue(), true);
});

test('keeps counting downtime when a restarted Translator exits again', () => {
  const recovery = new TranslatorRecovery();
  recovery.observe(down(), 0);
  recovery.recordRestart();
  recovery.observe(up, CHECK_MS);
  recovery.observe(down(), 2 * CHECK_MS);

  assert.equal(recovery.status(2 * CHECK_MS).downForSecs, 10);
  assert.equal(recovery.restartDue(), true);
});

test('reports failing only after two minutes down while its upstream is ready', () => {
  const recovery = new TranslatorRecovery();
  // JDC spends two minutes working through its pools first.
  recovery.observe(down(false), 0);
  recovery.observe(down(false), 120_000);
  assert.equal(recovery.status(120_000).failing, false);

  recovery.observe(down(true), 125_000);
  assert.equal(recovery.status(125_000 + TRANSLATOR_FAILING_AFTER_MS - 1).failing, false);
  assert.equal(recovery.status(125_000 + TRANSLATOR_FAILING_AFTER_MS).failing, true);
  assert.equal(recovery.status(125_000).downForSecs, 125);
});

test('JDC losing its upstream restarts the failing clock', () => {
  const recovery = new TranslatorRecovery();
  recovery.observe(down(true), 0);
  recovery.observe(down(false), 30_000);
  recovery.observe(down(true), 35_000);

  assert.equal(recovery.status(35_000 + TRANSLATOR_FAILING_AFTER_MS - 1).failing, false);
});

test('an outage is not declared while a first connected check awaits its confirmation', () => {
  const recovery = new TranslatorRecovery();
  recovery.observe(waiting(), 0);
  // Connected again five seconds before the two minutes are up.
  recovery.observe(up, TRANSLATOR_FAILING_AFTER_MS - CHECK_MS);
  assert.equal(recovery.status(TRANSLATOR_FAILING_AFTER_MS + 1_000).failing, false);

  recovery.observe(up, TRANSLATOR_FAILING_AFTER_MS);
  assert.equal(recovery.status(TRANSLATOR_FAILING_AFTER_MS + 1_000).failing, false);
});

test('a Translator that loses its upstream right after each time it connects is still reported', () => {
  const recovery = new TranslatorRecovery();
  recovery.observe(waiting(), 0);
  recovery.observe(up, TRANSLATOR_FAILING_AFTER_MS - CHECK_MS);
  // The time it was seen connected for is not given back.
  recovery.observe(waiting(), TRANSLATOR_FAILING_AFTER_MS);
  assert.equal(recovery.status(TRANSLATOR_FAILING_AFTER_MS).failing, true);
});

test('an outage that was declared stays one until the Translator is confirmed connected', () => {
  const recovery = new TranslatorRecovery();
  recovery.observe(waiting(), 0);
  recovery.observe(waiting(), TRANSLATOR_FAILING_AFTER_MS);
  recovery.observe(up, TRANSLATOR_FAILING_AFTER_MS + CHECK_MS);
  assert.equal(recovery.status(TRANSLATOR_FAILING_AFTER_MS + CHECK_MS).failing, true);
});

test('a full-stack restart path clears recovery state', () => {
  const recovery = new TranslatorRecovery();
  recovery.observe(down(), 0);
  recovery.recordRestart();
  recovery.observe({ kind: 'not-applicable' }, CHECK_MS);

  assert.deepEqual(recovery.status(CHECK_MS), idle);
  recovery.observe(down(), 2 * CHECK_MS);
  assert.equal(recovery.restartDue(), true);
});

const pause: DiagnosisRetryDecision = { action: 'pause', codes: ['unknown-user'] };
const clean: DiagnosisRetryDecision = { action: 'proceed', codes: [] };

test('gateRestart: a never diagnosis blocks the restart and logs once', () => {
  const recovery = new TranslatorRecovery();

  const first = recovery.gateRestart(pause);
  assert.equal(first.allowed, false, 'unknown-user must not restart blind');
  assert.ok(first.message?.includes('unknown-user'));

  const second = recovery.gateRestart(pause);
  assert.deepEqual(second, { allowed: false, message: null }, 'same occurrence stays quiet');

  const other: DiagnosisRetryDecision = { action: 'pause', codes: ['future-code'] };
  const third = recovery.gateRestart(other);
  assert.ok(third.message, 'a different diagnosed failure logs again');
});

test('gateRestart: a clean log set allows and clears the logged pause', () => {
  const recovery = new TranslatorRecovery();
  recovery.gateRestart(pause);

  assert.deepEqual(recovery.gateRestart(clean), { allowed: true, message: null });

  const again = recovery.gateRestart(pause);
  assert.ok(again.message, 'a recurrence after recovery logs once more');
});

test('gateRestart: a retry diagnosis allows the restart', () => {
  const recovery = new TranslatorRecovery();
  const retry: DiagnosisRetryDecision = {
    action: 'proceed',
    codes: ['invalid-certificate'],
  };

  assert.deepEqual(recovery.gateRestart(retry), { allowed: true, message: null });
});

test('gateRestart: gating leaves the observation state for the UI alone', () => {
  const recovery = new TranslatorRecovery();
  recovery.observe(down(true), 0);
  recovery.observe(down(true), CHECK_MS);

  const gate = recovery.gateRestart(pause);
  assert.equal(gate.allowed, false);

  // The dashboard keeps counting: down time grows and the failing clock runs.
  const at = 2 * CHECK_MS + TRANSLATOR_FAILING_AFTER_MS;
  recovery.observe(down(true), at);
  const status = recovery.status(at);
  assert.equal(status.connectedContainerId, null);
  assert.ok((status.downForSecs ?? 0) > 0);
  assert.equal(status.failing, true);
});

test('gateRestart: a recovery cycle clears the gate so the next pause logs', () => {
  const recovery = new TranslatorRecovery();
  recovery.observe(down(), 0);
  recovery.gateRestart(pause);

  // JDC down too: the full stack path takes over and resets recovery.
  recovery.observe({ kind: 'not-applicable' }, CHECK_MS);
  recovery.observe(down(), 2 * CHECK_MS);

  const again = recovery.gateRestart(pause);
  assert.ok(again.message, 'state reset wipes the log-once key');
});
