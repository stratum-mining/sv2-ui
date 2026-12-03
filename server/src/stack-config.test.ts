import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildMonitoringProxyUrl,
  normalizeMonitoringUrl,
  resolveStackConfig,
  StackConfigError,
} from './stack-config.js';

test('resolveStackConfig defaults to docker mode with localhost endpoints outside production', () => {
  const config = resolveStackConfig({ NODE_ENV: 'development' });
  assert.deepEqual(config, {
    stackMode: 'docker',
    translatorMonitoringUrl: 'http://localhost:9092',
    jdcMonitoringUrl: 'http://localhost:9091',
    externalSetupMode: null,
  });
});

test('resolveStackConfig defaults to Docker DNS names in production docker mode', () => {
  const config = resolveStackConfig({ NODE_ENV: 'production' });
  assert.deepEqual(config, {
    stackMode: 'docker',
    translatorMonitoringUrl: 'http://sv2-translator:9092',
    jdcMonitoringUrl: 'http://sv2-jdc:9091',
    externalSetupMode: null,
  });
});

test('resolveStackConfig allows endpoint overrides in docker mode', () => {
  const config = resolveStackConfig({
    NODE_ENV: 'production',
    TRANSLATOR_MONITORING_URL: 'http://127.0.0.1:19092/',
    JDC_MONITORING_URL: 'http://127.0.0.1:19091/',
  });
  assert.equal(config.stackMode, 'docker');
  assert.equal(config.translatorMonitoringUrl, 'http://127.0.0.1:19092');
  assert.equal(config.jdcMonitoringUrl, 'http://127.0.0.1:19091');
});

test('resolveStackConfig configures no-jd external mode when only translator URL is provided', () => {
  const config = resolveStackConfig({
    SV2_UI_STACK: 'external',
    TRANSLATOR_MONITORING_URL: 'http://127.0.0.1:9092/',
  });
  assert.deepEqual(config, {
    stackMode: 'external',
    translatorMonitoringUrl: 'http://127.0.0.1:9092',
    jdcMonitoringUrl: null,
    externalSetupMode: 'no-jd',
  });
});

test('resolveStackConfig configures jd external mode when JDC URL is also provided', () => {
  const config = resolveStackConfig({
    SV2_UI_STACK: 'EXTERNAL',
    TRANSLATOR_MONITORING_URL: 'http://127.0.0.1:9092',
    JDC_MONITORING_URL: 'http://127.0.0.1:9091',
  });
  assert.deepEqual(config, {
    stackMode: 'external',
    translatorMonitoringUrl: 'http://127.0.0.1:9092',
    jdcMonitoringUrl: 'http://127.0.0.1:9091',
    externalSetupMode: 'jd',
  });
});

test('resolveStackConfig requires TRANSLATOR_MONITORING_URL in external mode', () => {
  assert.throws(
    () => resolveStackConfig({ SV2_UI_STACK: 'external' }),
    (err) => err instanceof StackConfigError && /TRANSLATOR_MONITORING_URL/.test(err.message),
  );
});

test('resolveStackConfig rejects unknown SV2_UI_STACK values', () => {
  assert.throws(
    () => resolveStackConfig({ SV2_UI_STACK: 'kubernetes' }),
    (err) => err instanceof StackConfigError && /Invalid SV2_UI_STACK/.test(err.message),
  );
});

test('normalizeMonitoringUrl strips trailing slashes and preserves path prefixes', () => {
  assert.equal(
    normalizeMonitoringUrl('https://node.local:8443/translator///', 'TRANSLATOR_MONITORING_URL'),
    'https://node.local:8443/translator',
  );
});

test('normalizeMonitoringUrl rejects unsafe or malformed URLs', () => {
  const invalid = [
    'not-a-url',
    'file:///etc/passwd',
    'http://user:pass@127.0.0.1:9092',
    'http://127.0.0.1:9092?foo=bar',
    'http://127.0.0.1:9092#section',
    'http://127.0.0.1:9092/a/../b',
    'http://127.0.0.1:9092/api',
    'http://127.0.0.1:9092/api/v1',
    'http://127.0.0.1:9092/translator/api/v1/',
  ];
  for (const url of invalid) {
    assert.throws(
      () => normalizeMonitoringUrl(url, 'TRANSLATOR_MONITORING_URL'),
      StackConfigError,
      `Expected ${url} to be rejected`,
    );
  }
});

test('buildMonitoringProxyUrl joins valid paths and blocks traversal outside /api/', () => {
  assert.equal(
    buildMonitoringProxyUrl('http://127.0.0.1:9092', '/v1/global'),
    'http://127.0.0.1:9092/api/v1/global',
  );
  assert.equal(
    buildMonitoringProxyUrl('http://proxy.local/translator', '/v1/sv1/clients?offset=0&limit=25'),
    'http://proxy.local/translator/api/v1/sv1/clients?offset=0&limit=25',
  );

  const attacks = [
    '/v1/../../../../metrics',
    '/v1/%2e%2e/%2e%2e/metrics',
    '/v1/%2E%2E/metrics',
    '/../metrics',
    '/./v1/global',
    '//evil.example/v1/global',
    '/v1\\..\\..\\metrics',
    '/%ZZ',
  ];
  for (const reqUrl of attacks) {
    assert.equal(
      buildMonitoringProxyUrl('http://proxy.local/translator', reqUrl),
      null,
      `Expected ${reqUrl} to be rejected`,
    );
  }
});
