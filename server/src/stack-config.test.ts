import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildMonitoringProxyUrl,
  DOCKER_CAPABILITIES,
  EXTERNAL_CAPABILITIES,
  normalizeMonitoringUrl,
  resolveStackConfig,
  StackConfigError,
} from './stack-config.js';

test('resolveStackConfig defaults to Docker mode with localhost endpoints outside production', () => {
  const config = resolveStackConfig({ NODE_ENV: 'development' });
  assert.deepEqual(config, {
    docker: true,
    capabilities: DOCKER_CAPABILITIES,
    translatorMonitoringUrl: 'http://localhost:9092',
    jdcMonitoringUrl: 'http://localhost:9091',
  });
});

test('resolveStackConfig defaults to Docker DNS names in production Docker mode', () => {
  const config = resolveStackConfig({ NODE_ENV: 'production' });
  assert.deepEqual(config, {
    docker: true,
    capabilities: DOCKER_CAPABILITIES,
    translatorMonitoringUrl: 'http://sv2-translator:9092',
    jdcMonitoringUrl: 'http://sv2-jdc:9091',
  });
});

test('resolveStackConfig rejects monitoring URL variables when Docker is enabled', () => {
  assert.throws(
    () => resolveStackConfig({ TRANSLATOR_MONITORING_URL: 'http://127.0.0.1:9092' }),
    (err) => err instanceof StackConfigError && /SV2_UI_STACK=external/.test(err.message),
  );
  assert.throws(
    () => resolveStackConfig({ SV2_UI_STACK: 'docker', JDC_MONITORING_URL: 'http://127.0.0.1:9091' }),
    (err) => err instanceof StackConfigError && /SV2_UI_STACK=external/.test(err.message),
  );
});

test('resolveStackConfig turns Docker off with only a Translator address', () => {
  const config = resolveStackConfig({
    SV2_UI_STACK: 'external',
    TRANSLATOR_MONITORING_URL: 'http://127.0.0.1:9092/',
  });
  assert.deepEqual(config, {
    docker: false,
    capabilities: EXTERNAL_CAPABILITIES,
    translatorMonitoringUrl: 'http://127.0.0.1:9092',
    jdcMonitoringUrl: null,
  });
});

test('resolveStackConfig takes a JDC address next to the Translator one', () => {
  const config = resolveStackConfig({
    SV2_UI_STACK: 'EXTERNAL',
    TRANSLATOR_MONITORING_URL: 'http://127.0.0.1:9092',
    JDC_MONITORING_URL: 'http://127.0.0.1:9091',
  });
  assert.deepEqual(config, {
    docker: false,
    capabilities: EXTERNAL_CAPABILITIES,
    translatorMonitoringUrl: 'http://127.0.0.1:9092',
    jdcMonitoringUrl: 'http://127.0.0.1:9091',
  });
});

test('resolveStackConfig requires TRANSLATOR_MONITORING_URL and rejects blank JDC_MONITORING_URL in external mode', () => {
  assert.throws(
    () => resolveStackConfig({ SV2_UI_STACK: 'external' }),
    (err) => err instanceof StackConfigError && /TRANSLATOR_MONITORING_URL/.test(err.message),
  );
  assert.throws(
    () => resolveStackConfig({
      SV2_UI_STACK: 'external',
      TRANSLATOR_MONITORING_URL: 'http://127.0.0.1:9092',
      JDC_MONITORING_URL: '   ',
    }),
    (err) => err instanceof StackConfigError && /JDC_MONITORING_URL/.test(err.message),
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
    // An address copied from a browser: every read would go to
    // `.../api/v1/health/api/v1/...`.
    'http://127.0.0.1:9092/api/v1/health',
    'http://127.0.0.1:9092/API/v1/state',
  ];
  for (const url of invalid) {
    assert.throws(
      () => normalizeMonitoringUrl(url, 'TRANSLATOR_MONITORING_URL'),
      StackConfigError,
      `Expected ${url} to be rejected`,
    );
  }
});

test('normalizeMonitoringUrl keeps a path that only resembles the API one', () => {
  assert.equal(
    normalizeMonitoringUrl('http://proxy.local/mining-api/translator', 'TRANSLATOR_MONITORING_URL'),
    'http://proxy.local/mining-api/translator',
  );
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
