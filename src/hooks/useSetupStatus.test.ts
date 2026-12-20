import test from 'node:test';
import assert from 'node:assert';
import type { ServerCapabilities } from '@sv2-ui/shared';
import { deriveSetupStatus, BackendError, NO_CAPABILITIES, type SetupStatus } from './useSetupStatus';
import { AuthError } from '../lib/auth-fetch';

const ALL_CAPABILITIES: ServerCapabilities = {
  lifecycle: true,
  logs: true,
  setup: true,
  settings: true,
  diagnostics: true,
};

test('deriveSetupStatus with fresh 500 error', () => {
  const result = deriveSetupStatus(undefined, new BackendError(), false);

  assert.strictEqual(result.hasLastKnownStatus, false);
  assert.deepStrictEqual(result.capabilities, NO_CAPABILITIES);
  assert.strictEqual(result.isBackendError, true);
  assert.strictEqual(result.isConfigured, false);
  assert.strictEqual(result.isRunning, false);
  assert.strictEqual(result.needsSetup, false);
});

test('deriveSetupStatus with stale data and 500 error', () => {
  const staleData: SetupStatus = {
    capabilities: ALL_CAPABILITIES,
    configured: true,
    running: true,
    dockerError: null,
    autoStarting: false,
    shouldBeRunning: true,
    miningMode: 'solo',
    mode: 'jd',
    poolName: null,
    activePoolIndex: null,
    activePoolAddress: null,
    activePoolPort: null,
    activePoolAuthorityPublicKey: null,
    configurationIssues: [],
    containers: { translator: null, jdc: null },
  };

  const result = deriveSetupStatus(staleData, new BackendError(), false);

  assert.strictEqual(result.hasLastKnownStatus, true);
  assert.deepStrictEqual(result.capabilities, ALL_CAPABILITIES);
  assert.strictEqual(result.isBackendError, true);
  assert.strictEqual(result.isConfigured, true);
  assert.strictEqual(result.isRunning, true);
});

test('deriveSetupStatus with success data', () => {
  const data: SetupStatus = {
    capabilities: ALL_CAPABILITIES,
    configured: true,
    running: true,
    soloFallback: false,
    translatorAggregatesChannels: false,
    dockerError: null,
    autoStarting: false,
    shouldBeRunning: true,
    miningMode: 'pool',
    mode: 'no-jd',
    poolName: 'Foundry USA',
    activePoolIndex: 0,
    activePoolAddress: 'stratum.foundry.com',
    activePoolPort: 3333,
    activePoolAuthorityPublicKey: 'abc',
    configurationIssues: [],
    containers: { translator: null, jdc: null },
  };

  const result = deriveSetupStatus(data, null, false);

  assert.strictEqual(result.hasLastKnownStatus, true);
  assert.deepStrictEqual(result.capabilities, ALL_CAPABILITIES);
  assert.strictEqual(result.isBackendError, false);
  assert.strictEqual(result.isConfigured, true);
  assert.strictEqual(result.isRunning, true);
  assert.strictEqual(result.soloFallback, false);
  assert.strictEqual(result.translatorAggregatesChannels, false);
});

test('deriveSetupStatus with authentication error', () => {
  const result = deriveSetupStatus(undefined, new AuthError(), false);

  assert.strictEqual(result.isUnauthenticated, true);
  assert.strictEqual(result.hasLastKnownStatus, false);
  assert.deepStrictEqual(result.capabilities, NO_CAPABILITIES);
});

test('deriveSetupStatus reports a degraded JD stack as not running', () => {
  const data: SetupStatus = {
    capabilities: ALL_CAPABILITIES,
    configured: true,
    running: false,
    degraded: true,
    dockerError: null,
    autoStarting: false,
    shouldBeRunning: true,
    miningMode: 'pool',
    mode: 'jd',
    poolName: 'Blitzpool',
    activePoolIndex: 1,
    activePoolAddress: 'blitzpool.yourdevice.ch',
    activePoolPort: 3333,
    activePoolAuthorityPublicKey: 'abc',
    configurationIssues: [],
    containers: { translator: null, jdc: null },
  };

  const result = deriveSetupStatus(data, null, false);

  assert.strictEqual(result.isRunning, false);
  assert.strictEqual(result.isDegraded, true);
});

test('deriveSetupStatus treats a missing degraded flag as not degraded', () => {
  const result = deriveSetupStatus(undefined, null, false);

  assert.strictEqual(result.isDegraded, false);
});

test('deriveSetupStatus reads disabled capabilities and unknown nullable fields', () => {
  const data: SetupStatus = {
    capabilities: NO_CAPABILITIES,
    configured: true,
    running: true,
    degraded: false,
    soloFallback: null,
    translatorAggregatesChannels: null,
    dockerError: null,
    miningMode: null,
    mode: 'jd',
    poolName: null,
    activePoolIndex: null,
    activePoolAddress: null,
    activePoolPort: null,
    activePoolAuthorityPublicKey: null,
    configurationIssues: [],
    containers: { translator: null, jdc: null },
  };

  const result = deriveSetupStatus(data, null, false);

  assert.strictEqual(result.hasLastKnownStatus, true);
  assert.deepStrictEqual(result.capabilities, NO_CAPABILITIES);
  assert.strictEqual(result.needsSetup, false);
  assert.strictEqual(result.soloFallback, null);
  assert.strictEqual(result.translatorAggregatesChannels, null);
  assert.strictEqual(result.mode, 'jd');
  assert.strictEqual(result.isRunning, true);
});
