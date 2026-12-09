import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AttemptLimiter } from './attempt-limiter.js';

const WINDOW_MS = 15 * 60 * 1000;

function limiterAt(clock: { now: number }): AttemptLimiter {
  return new AttemptLimiter(5, WINDOW_MS, () => clock.now);
}

function admitted(limiter: AttemptLimiter, requests: number): number {
  return Array.from({ length: requests }, () => limiter.admit()).filter(Boolean).length;
}

test('an attempt counts from admission, before its outcome is known', () => {
  const limiter = limiterAt({ now: 0 });

  // Twelve requests admitted before any of them has failed: a counter that
  // only moved on failure would let all twelve through.
  const attempts = Array.from({ length: 12 }, () => limiter.admit());
  assert.equal(attempts.filter(Boolean).length, 5);
});

test('an attempt that is given back can be used again, once', () => {
  const limiter = limiterAt({ now: 0 });
  const giveBack = limiter.admit();
  assert.ok(giveBack);
  assert.equal(admitted(limiter, 4), 4);
  assert.equal(limiter.admit(), null);

  giveBack();
  giveBack();
  assert.equal(admitted(limiter, 3), 1);
});

test('the budget is restored when its window has passed', () => {
  const clock = { now: 0 };
  const limiter = limiterAt(clock);
  const stale = limiter.admit();
  assert.ok(stale);
  assert.equal(admitted(limiter, 4), 4);

  clock.now = WINDOW_MS;
  assert.equal(limiter.admit(), null);

  clock.now = WINDOW_MS + 1;
  assert.equal(admitted(limiter, 5), 5);
  // An attempt from the previous window cannot be returned to this one.
  stale();
  assert.equal(limiter.admit(), null);
});

test('a window starts with the first attempt after an idle period', () => {
  const clock = { now: 0 };
  const limiter = limiterAt(clock);
  const giveBack = limiter.admit();
  assert.ok(giveBack);
  giveBack();

  // Nothing was outstanding, so a later attempt opens a fresh window rather
  // than inheriting one that is about to close.
  clock.now = WINDOW_MS - 1;
  assert.equal(admitted(limiter, 5), 5);
  clock.now = WINDOW_MS + 1;
  assert.equal(limiter.admit(), null);
});
