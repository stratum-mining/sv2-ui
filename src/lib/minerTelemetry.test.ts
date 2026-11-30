import assert from 'node:assert/strict';
import test from 'node:test';

import type { MinerTelemetry } from '../types/api';
import { resolveMinerHashrate, resolveMinerState } from './minerTelemetry';

test('resolveMinerHashrate: prefers miner-reported hashrate over estimated fallback', () => {
  assert.deepEqual(
    resolveMinerHashrate({ reported_hashrate_hs: 883_045_410_200 }, 735_294_100_000),
    {
      hashrate: 883_045_410_200,
      source: 'miner_telemetry',
    }
  );
});

test('resolveMinerHashrate: treats zero miner-reported hashrate as a valid value', () => {
  assert.deepEqual(resolveMinerHashrate({ reported_hashrate_hs: 0 }, 735_294_100_000), {
    hashrate: 0,
    source: 'miner_telemetry',
  });
});

test('resolveMinerHashrate: falls back when miner telemetry is null', () => {
  assert.deepEqual(resolveMinerHashrate(null, 735_294_100_000), {
    hashrate: 735_294_100_000,
    source: 'estimated',
  });
});

test('resolveMinerHashrate: falls back when reported hashrate is null or missing', () => {
  assert.deepEqual(resolveMinerHashrate({ reported_hashrate_hs: null }, 735_294_100_000), {
    hashrate: 735_294_100_000,
    source: 'estimated',
  });
  assert.deepEqual(resolveMinerHashrate({}, 735_294_100_000), {
    hashrate: 735_294_100_000,
    source: 'estimated',
  });
});

test('resolveMinerHashrate: ignores non-finite values', () => {
  assert.deepEqual(resolveMinerHashrate({ reported_hashrate_hs: Number.NaN }, Number.POSITIVE_INFINITY), {
    hashrate: null,
    source: 'unavailable',
  });
});

// `miner_telemetry` as JDC and tProxy serve it for a Bitaxe on asic-rs 0.8.11. `satisfies` ties the
// fixtures to the generated type, so a field renamed in the schema fails the type check here.
const BITAXE_HASHING = {
  make: 'Bitaxe',
  model: 'Supra',
  firmware_version: 'v2.15.3',
  reported_hashrate_hs: 1_000_000_000_000,
  power_consumption_w: 17.2,
  efficiency_j_per_th: 17.2,
  average_temperature_c: 78,
  uptime_secs: 3800,
  is_mining: true,
} satisfies MinerTelemetry;
// The same miner with its ASIC stopped: `is_mining` stays true.
const BITAXE_NOT_HASHING = {
  ...BITAXE_HASHING,
  reported_hashrate_hs: 0,
  power_consumption_w: 1.9,
  efficiency_j_per_th: null,
} satisfies MinerTelemetry;

test('resolveMinerState: a miner reporting hashrate is mining', () => {
  assert.equal(resolveMinerState(BITAXE_HASHING), 'mining');
});

test('resolveMinerState: a miner at zero hashrate is idle, even if its firmware says mining', () => {
  assert.equal(resolveMinerState(BITAXE_NOT_HASHING), 'idle');
});

test('resolveMinerState: a miner whose firmware reports it as not mining is idle', () => {
  assert.equal(resolveMinerState({ ...BITAXE_NOT_HASHING, is_mining: false }), 'idle');
  assert.equal(resolveMinerState({ ...BITAXE_HASHING, is_mining: false }), 'idle');
});

test('resolveMinerState: no state without telemetry', () => {
  assert.equal(resolveMinerState(null), null);
  assert.equal(resolveMinerState({}), null);
});
