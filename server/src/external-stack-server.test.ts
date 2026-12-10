import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import { test } from 'node:test';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EXTERNAL_CAPABILITIES } from './stack-config.js';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.join(SERVER_DIR, '..');

interface MockMonitoringServer {
  url: string;
  metricsHits: () => number;
  setHealthy: (healthy: boolean) => void;
  close: () => Promise<void>;
}

async function startMockMonitoringServer(role: 'translator' | 'jdc'): Promise<MockMonitoringServer> {
  let healthy = true;
  let metricsCount = 0;

  const server = http.createServer((req, res) => {
    if (req.url === '/metrics') {
      metricsCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('# HELP sv2_up\nsv2_up 1\n');
      return;
    }

    if (req.url === '/api/v1/health') {
      res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: healthy ? 'ok' : 'error', timestamp: 1700000000 }));
      return;
    }

    if (req.url === '/api/v1/global') {
      const payload = role === 'translator'
        ? {
            server: { total_channels: 1, extended_channels: 1, standard_channels: 0, total_hashrate: 120 },
            sv2_clients: null,
            sv1_clients: { total_clients: 2, total_hashrate: 120 },
            uptime_secs: 42,
          }
        : {
            server: { total_channels: 1, extended_channels: 1, standard_channels: 0, total_hashrate: 250 },
            sv2_clients: { total_clients: 1, total_channels: 1, extended_channels: 1, standard_channels: 0, total_hashrate: 250 },
            sv1_clients: null,
            uptime_secs: 84,
          };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind mock monitoring server');
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    metricsHits: () => metricsCount,
    setHealthy: (next) => { healthy = next; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Spy server mounted as DOCKER_HOST so tests can prove external mode never
 * makes a single Docker daemon request during boot, operation, or shutdown.
 */
async function startDockerSpy(): Promise<{
  dockerHost: string;
  requests: () => number;
  close: () => Promise<void>;
}> {
  let count = 0;
  const server = http.createServer((_req, res) => {
    count += 1;
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Docker should never be called in external mode' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind Docker spy server');
  }
  return {
    dockerHost: `http://127.0.0.1:${address.port}`,
    requests: () => count,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startExternalServer(
  extraEnv: Record<string, string>,
): Promise<{
  base: string;
  configDir: string;
  child: ChildProcess;
  dockerRequests: () => number;
  stop: () => Promise<void>;
}> {
  const configDir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-ext-'));
  const dockerSpy = await startDockerSpy();
  const child = spawn(
    'node',
    ['--import', 'tsx', 'src/index.ts'],
    {
      cwd: SERVER_ROOT,
      env: {
        ...process.env,
        CONFIG_DIR: configDir,
        PORT: '0',
        NODE_ENV: 'production',
        DOCKER_HOST: dockerSpy.dockerHost,
        SV2_UI_STACK: 'external',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  let boundPort: number | null = null;
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    const match = stdout.match(/sv2-ui server running on http:\/\/localhost:(\d+)/);
    if (match) boundPort = Number(match[1]);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await dockerSpy.close();
      throw new Error(`Server exited prematurely with code ${child.exitCode}: ${stderr}`);
    }
    if (boundPort !== null) {
      try {
        const res = await fetch(`http://127.0.0.1:${boundPort}/api/health`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // Server still binding
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  if (!ready || boundPort === null) {
    child.kill('SIGKILL');
    await dockerSpy.close();
    throw new Error(`Timed out waiting for external server to become ready. stderr=${stderr}`);
  }

  return {
    base: `http://127.0.0.1:${boundPort}`,
    configDir,
    child,
    dockerRequests: dockerSpy.requests,
    stop: async () => {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 5000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      await dockerSpy.close();
      await rm(configDir, { recursive: true, force: true });
    },
  };
}

async function createSessionCookie(base: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/setup-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'external-test-pass' }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie);
  return setCookie.split(';')[0];
}

test('external no-jd stack never contacts Docker, proxies translator read-only, and gates disabled capabilities', async () => {
  const translator = await startMockMonitoringServer('translator');
  const server = await startExternalServer({
    TRANSLATOR_MONITORING_URL: translator.url,
  });

  try {
    const health = await (await fetch(`${server.base}/api/health`)).json() as {
      status: string;
      docker: boolean | null;
    };
    assert.deepEqual(health, { status: 'ok', docker: null });

    const version = await (await fetch(`${server.base}/api/version`)).json() as {
      version: string;
      sv2AppsVersions: string[];
    };
    assert.deepEqual(version.sv2AppsVersions, []);

    const authState = await (await fetch(`${server.base}/api/auth/state`)).json() as {
      passwordSet: boolean;
      needsSetup?: boolean;
    };
    assert.equal(authState.passwordSet, false);
    assert.equal(authState.needsSetup, false);

    const cookie = await createSessionCookie(server.base);
    const headers = { Cookie: cookie };

    const status = await (await fetch(`${server.base}/api/status`, { headers })).json() as {
      capabilities: typeof EXTERNAL_CAPABILITIES;
      configured: boolean;
      running: boolean;
      degraded: boolean;
      soloFallback: boolean | null;
      translatorAggregatesChannels: boolean | null;
      mode: string | null;
      dockerError: string | null;
    };
    assert.deepEqual(status.capabilities, EXTERNAL_CAPABILITIES);
    assert.equal(status.configured, true);
    assert.equal(status.running, true);
    assert.equal(status.degraded, false);
    assert.equal(status.soloFallback, null);
    assert.equal(status.translatorAggregatesChannels, null);
    assert.equal(status.mode, 'no-jd');
    assert.equal(status.dockerError, null);

    // Translator proxy reaches the configured URL for GET and rejects non-read methods.
    const tGlobalRes = await fetch(`${server.base}/translator-api/v1/global`, { headers });
    assert.equal(tGlobalRes.status, 200);
    const tGlobal = await tGlobalRes.json() as { uptime_secs: number };
    assert.equal(tGlobal.uptime_secs, 42);

    const postProxyRes = await fetch(`${server.base}/translator-api/v1/stop`, {
      method: 'POST',
      headers,
    });
    assert.equal(postProxyRes.status, 405);

    // Proxy blocks path traversal outside /api/ (sent raw via http.request so
    // the client does not normalize dot-segments before the server sees them).
    const traversalStatus = await new Promise<number>((resolve, reject) => {
      const target = new URL(server.base);
      const req = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: '/translator-api/v1/../../../../metrics',
          method: 'GET',
          headers,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(traversalStatus, 400);
    assert.equal(translator.metricsHits(), 0);

    // JDC proxy returns 404 when JDC_MONITORING_URL is not configured.
    const jdcRes = await fetch(`${server.base}/jdc-api/v1/global`, { headers });
    assert.equal(jdcRes.status, 404);

    // Capability-gated routes return 404 and /api/reset cannot delete credential.json.
    const gatedRoutes: Array<[string, string]> = [
      ['GET', '/api/config'],
      ['PUT', '/api/config'],
      ['GET', '/api/env'],
      ['POST', '/api/setup'],
      ['POST', '/api/stop'],
      ['POST', '/api/restart'],
      ['POST', '/api/reset'],
      ['GET', '/api/logs/diagnostics'],
      ['GET', '/api/logs/raw'],
      ['GET', '/api/logs/download'],
      ['POST', '/api/validate/bitcoin-socket'],
      ['GET', '/api/validate/bitcoin-rpc'],
      ['POST', '/api/validate/bitcoin-version'],
      ['GET', '/api/miner-telemetry/suggestion'],
    ];
    for (const [method, route] of gatedRoutes) {
      const res = await fetch(`${server.base}${route}`, {
        method,
        headers: method === 'GET' ? headers : { ...headers, 'Content-Type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
      });
      assert.equal(res.status, 404, `Expected ${method} ${route} to return 404 when capabilities are off`);
    }

    await access(path.join(server.configDir, 'credential.json'));

    // Reflects monitoring API outages directly without touching Docker.
    translator.setHealthy(false);
    const downStatus = await (await fetch(`${server.base}/api/status`, { headers })).json() as {
      running: boolean;
      degraded: boolean;
    };
    assert.equal(downStatus.running, false);
    assert.equal(downStatus.degraded, false);
  } finally {
    await server.stop();
    await translator.close();
  }

  assert.equal(server.dockerRequests(), 0, 'External mode must never send requests to Docker');
});

test('external jd stack proxies both services and reports degraded translator outages', async () => {
  const translator = await startMockMonitoringServer('translator');
  const jdc = await startMockMonitoringServer('jdc');
  const server = await startExternalServer({
    TRANSLATOR_MONITORING_URL: translator.url,
    JDC_MONITORING_URL: jdc.url,
  });

  try {
    const cookie = await createSessionCookie(server.base);
    const headers = { Cookie: cookie };

    const status = await (await fetch(`${server.base}/api/status`, { headers })).json() as {
      mode: string;
      running: boolean;
      degraded: boolean;
      translatorFailing: boolean;
    };
    assert.equal(status.mode, 'jd');
    assert.equal(status.running, true);
    assert.equal(status.degraded, false);
    assert.equal(status.translatorFailing, false);

    const jdcGlobal = await (await fetch(`${server.base}/jdc-api/v1/global`, { headers })).json() as {
      uptime_secs: number;
    };
    assert.equal(jdcGlobal.uptime_secs, 84);

    translator.setHealthy(false);
    const degradedStatus = await (await fetch(`${server.base}/api/status`, { headers })).json() as {
      running: boolean;
      degraded: boolean;
      degradedForSecs: number | null;
      translatorFailing: boolean;
    };
    assert.equal(degradedStatus.running, false);
    assert.equal(degradedStatus.degraded, true);
    assert.equal(degradedStatus.translatorFailing, false);
    assert.equal(typeof degradedStatus.degradedForSecs, 'number');
  } finally {
    await server.stop();
    await translator.close();
    await jdc.close();
  }

  assert.equal(server.dockerRequests(), 0, 'External mode must never send requests to Docker');
});

test('server fails fast on startup for invalid monitoring URL combinations', async () => {
  const invalidEnvs: Array<[Record<string, string>, RegExp]> = [
    [{ SV2_UI_STACK: 'external', TRANSLATOR_MONITORING_URL: '' }, /TRANSLATOR_MONITORING_URL/],
    [{ SV2_UI_STACK: 'docker', TRANSLATOR_MONITORING_URL: 'http://127.0.0.1:9092' }, /SV2_UI_STACK=external/],
  ];

  for (const [extraEnv, expectedError] of invalidEnvs) {
    const configDir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-ext-invalid-'));
    try {
      const child = spawn(
        'node',
        ['--import', 'tsx', 'src/index.ts'],
        {
          cwd: SERVER_ROOT,
          env: {
            ...process.env,
            CONFIG_DIR: configDir,
            PORT: '0',
            ...extraEnv,
          },
          stdio: 'pipe',
        },
      );

      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

      const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
      assert.equal(code, 1);
      assert.match(stderr, expectedError);
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  }
});
