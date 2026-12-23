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

/** What `/api/v1/state` answers, as JDC and the Translator of sv2-apps@d69152e3 gave it. */
const READY = { ready: true, reason: null, message: null, since: 1797953543 };
const NO_SERVER = {
  ready: false,
  reason: 'no_server_available',
  message: 'No configured upstream can be used for now, see the log',
  since: 1797953563,
};
const JDC_NOT_CONFIGURED = {
  ready: false, reason: 'not_configured', message: 'No payout script is configured', since: 1797953543,
};

interface MockMonitoringServer {
  url: string;
  metricsHits: () => number;
  setState: (state: object) => void;
  close: () => Promise<void>;
}

async function startMockMonitoringServer(
  role: 'translator' | 'jdc',
  options: { state?: object; clients?: number; redirectTo?: string } = {},
): Promise<MockMonitoringServer> {
  let state = options.state ?? READY;
  const clients = options.clients ?? 1;
  let metricsCount = 0;

  const server = http.createServer((req, res) => {
    if (req.url === '/metrics') {
      metricsCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('# HELP sv2_up\nsv2_up 1\n');
      return;
    }

    // An application that runs answers here whether it is mining or not.
    if (req.url === '/api/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', timestamp: 1700000000 }));
      return;
    }

    if (req.url === '/api/v1/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state));
      return;
    }

    // What a monitoring API never does, and a service in its place could.
    if (req.url === '/api/v1/elsewhere' && options.redirectTo) {
      res.writeHead(302, { Location: options.redirectTo });
      res.end();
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
            server: { total_channels: clients, extended_channels: clients, standard_channels: 0, total_hashrate: 250 },
            sv2_clients: {
              total_clients: clients,
              total_channels: clients,
              extended_channels: clients,
              standard_channels: 0,
              total_hashrate: 250,
            },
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
    setState: (next) => { state = next; },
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

interface ExternalStatus {
  capabilities: typeof EXTERNAL_CAPABILITIES;
  configured: boolean;
  running: boolean;
  degraded: boolean;
  degradedForSecs: number | null;
  translatorFailing: boolean;
  soloFallback: boolean | null;
  translatorAggregatesChannels: boolean | null;
  mode: string | null;
  dockerError: string | null;
  appStates: {
    translator: { kind: string; reason: string | null; message: string | null };
    jdc: { kind: string; reason: string | null; message: string | null } | null;
  } | null;
}

async function readStatus(base: string, headers: Record<string, string>): Promise<ExternalStatus> {
  return await (await fetch(`${base}/api/status`, { headers })).json() as ExternalStatus;
}

/**
 * The backend asks the applications every few seconds, so a change in what
 * they answer shows in `/api/status` only after its next round.
 */
async function waitForStatus(
  base: string,
  headers: Record<string, string>,
  matches: (status: ExternalStatus) => boolean,
): Promise<ExternalStatus> {
  const deadline = Date.now() + 15_000;
  let status = await readStatus(base, headers);
  while (!matches(status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    status = await readStatus(base, headers);
  }
  return status;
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

    const status = await readStatus(server.base, headers);
    assert.deepEqual(status.capabilities, EXTERNAL_CAPABILITIES);
    assert.equal(status.configured, true);
    assert.equal(status.running, true);
    assert.equal(status.degraded, false);
    assert.equal(status.soloFallback, null);
    assert.equal(status.translatorAggregatesChannels, null);
    assert.equal(status.mode, 'no-jd');
    assert.equal(status.dockerError, null);
    assert.deepEqual(status.appStates, {
      translator: { kind: 'ready', reason: null, message: null },
      jdc: null,
    });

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

    // A Translator that loses its pool keeps running, and `/api/v1/health`
    // keeps answering: only what it says about itself tells.
    translator.setState(NO_SERVER);
    const downStatus = await waitForStatus(server.base, headers, (s) => !s.running);
    assert.equal(downStatus.running, false);
    assert.equal(downStatus.degraded, true);
    assert.equal(downStatus.translatorFailing, false);
    assert.deepEqual(downStatus.appStates?.translator, {
      kind: 'not-ready',
      reason: 'no_server_available',
      message: 'No configured upstream can be used for now, see the log',
    });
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

    const status = await readStatus(server.base, headers);
    assert.equal(status.mode, 'jd');
    assert.equal(status.running, true);
    assert.equal(status.degraded, false);
    assert.equal(status.translatorFailing, false);

    const jdcGlobal = await (await fetch(`${server.base}/jdc-api/v1/global`, { headers })).json() as {
      uptime_secs: number;
    };
    assert.equal(jdcGlobal.uptime_secs, 84);

    translator.setState(NO_SERVER);
    const degradedStatus = await waitForStatus(server.base, headers, (s) => !s.running);
    assert.equal(degradedStatus.mode, 'jd');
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

test('the monitoring proxy does not follow a redirect to another address', async () => {
  const elsewhere = await startMockMonitoringServer('jdc');
  const translator = await startMockMonitoringServer('translator', { redirectTo: `${elsewhere.url}/metrics` });
  const server = await startExternalServer({ TRANSLATOR_MONITORING_URL: translator.url });

  try {
    const cookie = await createSessionCookie(server.base);
    const res = await fetch(`${server.base}/translator-api/v1/elsewhere`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 502);
    assert.equal(elsewhere.metricsHits(), 0);
  } finally {
    await server.stop();
    await translator.close();
    await elsewhere.close();
  }
});

test('a JDC that serves miners makes an external stack a JD one while the Translator is not ready', async () => {
  const translator = await startMockMonitoringServer('translator', { state: NO_SERVER });
  const jdc = await startMockMonitoringServer('jdc');
  const server = await startExternalServer({
    TRANSLATOR_MONITORING_URL: translator.url,
    JDC_MONITORING_URL: jdc.url,
  });

  try {
    const cookie = await createSessionCookie(server.base);
    const status = await readStatus(server.base, { Cookie: cookie });
    assert.equal(status.mode, 'jd');
    assert.equal(status.running, false);
    assert.equal(status.degraded, true);
  } finally {
    await server.stop();
    await translator.close();
    await jdc.close();
  }
});

test('a JDC address alone does not make an external stack a JD one', async () => {
  const translator = await startMockMonitoringServer('translator');
  // What a host that installs JDC before it is set up runs: up, with no client.
  const jdc = await startMockMonitoringServer('jdc', { state: JDC_NOT_CONFIGURED, clients: 0 });
  const server = await startExternalServer({
    TRANSLATOR_MONITORING_URL: translator.url,
    JDC_MONITORING_URL: jdc.url,
  });

  try {
    const cookie = await createSessionCookie(server.base);
    const status = await readStatus(server.base, { Cookie: cookie });
    assert.equal(status.mode, 'no-jd');
    assert.equal(status.running, true);
    assert.deepEqual(status.appStates?.jdc, {
      kind: 'not-ready', reason: 'not_configured', message: 'No payout script is configured',
    });
  } finally {
    await server.stop();
    await translator.close();
    await jdc.close();
  }
});

test('server fails fast on startup for invalid monitoring URL combinations', async () => {
  const invalidEnvs: Array<[Record<string, string>, RegExp]> = [
    [{ SV2_UI_STACK: 'external', TRANSLATOR_MONITORING_URL: '' }, /TRANSLATOR_MONITORING_URL/],
    [{ SV2_UI_STACK: 'docker', TRANSLATOR_MONITORING_URL: 'http://127.0.0.1:9092' }, /SV2_UI_STACK=external/],
    [
      { SV2_UI_STACK: 'external', TRANSLATOR_MONITORING_URL: 'http://127.0.0.1:9092/api/v1/health' },
      /without any \/api path/,
    ],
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
