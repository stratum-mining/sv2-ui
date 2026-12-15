import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.join(SERVER_DIR, '..');

async function startFakeDocker(): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if (req.url === '/_ping') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
      return;
    }
    // Every container is already gone, which stopStack treats as success.
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: `No such container: ${req.url}` }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}

async function startServer(dockerUrl: string): Promise<{
  base: string;
  configDir: string;
  stop: () => void;
}> {
  const configDir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-reset-'));
  const port = 4500 + Math.floor(Math.random() * 300);
  const child: ChildProcess = spawn(
    'node',
    ['--import', 'tsx', 'src/index.ts'],
    {
      cwd: SERVER_ROOT,
      env: {
        ...process.env,
        CONFIG_DIR: configDir,
        PORT: String(port),
        NODE_ENV: 'test',
        DOCKER_HOST: dockerUrl,
        DOCKER_SOCKET_PATH: '',
      },
      stdio: 'ignore',
    },
  );

  const base = `http://localhost:${port}`;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) break;
    } catch {
      // server not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  return { base, configDir, stop: () => child.kill('SIGKILL') };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test('reset requires the current password or recovery key before deleting anything', async () => {
  const docker = await startFakeDocker();
  const { base, configDir, stop } = await startServer(docker.url);
  const credentialFile = path.join(configDir, 'credential.json');
  const stateFile = path.join(configDir, 'state.json');
  const configFile = path.join(configDir, 'translator.toml');
  const post = (route: string, body?: Record<string, unknown>, cookie = '') =>
    fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
  const isAuthenticated = async (cookie: string) =>
    ((await (await fetch(`${base}/api/auth/state`, { headers: { Cookie: cookie } })).json()) as {
      authenticated: boolean;
      passwordSet: boolean;
    });

  try {
    const setup = await post('/api/auth/setup-password', { password: 'sup3rsecret' });
    assert.equal(setup.status, 200);
    const sessionCookie = setup.headers.getSetCookie()[0].split(';')[0];

    // Saved setup unreadable plus existing files: none may be touched by a
    // reset that does not prove the caller knows a current secret.
    await writeFile(stateFile, '{ not json');
    await writeFile(configFile, '# config');

    for (const body of [
      undefined,
      {},
      { currentPassword: '' },
      { recoveryKey: '' },
      { currentPassword: 12345678 },
    ]) {
      const refused = await post('/api/reset', body, sessionCookie);
      assert.equal(refused.status, 400, `body: ${JSON.stringify(body)}`);
      assert.deepEqual(await refused.json(), {
        error: 'A current password or recovery key is required.',
      });
    }
    for (const body of [
      { currentPassword: 'not-the-password' },
      { recoveryKey: 'not-the-recovery-key' },
    ]) {
      const refused = await post('/api/reset', body, sessionCookie);
      assert.equal(refused.status, 401, `body: ${JSON.stringify(body)}`);
      assert.deepEqual(await refused.json(), {
        error: 'Current password or recovery key is incorrect.',
      });
    }

    assert.equal(await exists(credentialFile), true);
    assert.equal(await exists(stateFile), true);
    assert.equal(await exists(configFile), true);
    assert.equal((await isAuthenticated(sessionCookie)).authenticated, true);
    assert.equal((await post('/api/auth/login', { password: 'sup3rsecret' })).status, 200);

    // The recovery key authorizes the reset without needing the password.
    const setupBody = (await setup.json()) as { recoveryKey: string };
    const reset = await post('/api/reset', { recoveryKey: setupBody.recoveryKey }, sessionCookie);
    assert.equal(reset.status, 200);
    assert.deepEqual(await reset.json(), { success: true });

    assert.equal(await exists(credentialFile), false);
    assert.equal(await exists(stateFile), false);
    assert.equal(await exists(configFile), false);
    const state = await isAuthenticated(sessionCookie);
    assert.equal(state.passwordSet, false);
    assert.equal(state.authenticated, false);

    // Setup can enroll a new password after the reset.
    assert.equal((await post('/api/auth/setup-password', { password: 'n3wpassword!' })).status, 200);
  } finally {
    stop();
    await docker.close();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('the current password authorizes a reset and exercises the saved-setup recovery path', async () => {
  const docker = await startFakeDocker();
  const { base, configDir, stop } = await startServer(docker.url);
  try {
    const setup = await fetch(`${base}/api/auth/setup-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'sup3rsecret' }),
    });
    assert.equal(setup.status, 200);
    const sessionCookie = setup.headers.getSetCookie()[0].split(';')[0];

    await writeFile(path.join(configDir, 'state.json'), '{ not json');
    await writeFile(path.join(configDir, 'jdc.toml'), '# config');

    const reset = await fetch(`${base}/api/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ currentPassword: 'sup3rsecret' }),
    });
    assert.equal(reset.status, 200);
    assert.equal(await exists(path.join(configDir, 'credential.json')), false);
    assert.equal(await exists(path.join(configDir, 'state.json')), false);
    assert.equal(await exists(path.join(configDir, 'jdc.toml')), false);
  } finally {
    stop();
    await docker.close();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('an unreadable credential refuses reset and leaves files and sessions alone', async () => {
  const docker = await startFakeDocker();
  const { base, configDir, stop } = await startServer(docker.url);
  const credentialFile = path.join(configDir, 'credential.json');
  const configFile = path.join(configDir, 'translator.toml');
  const post = (route: string, body: Record<string, unknown>, cookie = '') =>
    fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });
  try {
    const setup = await post('/api/auth/setup-password', { password: 'sup3rsecret' });
    assert.equal(setup.status, 200);
    const sessionCookie = setup.headers.getSetCookie()[0].split(';')[0];

    await writeFile(credentialFile, '{ not json');
    await writeFile(configFile, '# config');

    const refused = await post('/api/reset', { currentPassword: 'sup3rsecret' }, sessionCookie);
    assert.equal(refused.status, 500);
    assert.deepEqual(await refused.json(), {
      success: false,
      error: 'Stored credential could not be read.',
    });
    assert.equal(await exists(credentialFile), true);
    assert.equal(await exists(configFile), true);
    // The session middleware still accepts the cookie; reset did not clear it.
    assert.equal((await fetch(`${base}/api/env`, { headers: { Cookie: sessionCookie } })).status, 200);
  } finally {
    stop();
    await docker.close();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('reset with no credential needs no secret from an existing session', async () => {
  const docker = await startFakeDocker();
  const { base, configDir, stop } = await startServer(docker.url);
  const credentialFile = path.join(configDir, 'credential.json');
  const configFile = path.join(configDir, 'translator.toml');
  const post = (route: string, body: Record<string, unknown>, cookie = '') =>
    fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });
  try {
    const setup = await post('/api/auth/setup-password', { password: 'sup3rsecret' });
    assert.equal(setup.status, 200);
    const sessionCookie = setup.headers.getSetCookie()[0].split(';')[0];

    await rm(credentialFile);
    await writeFile(configFile, '# config');

    const reset = await fetch(`${base}/api/reset`, {
      method: 'POST',
      headers: { Cookie: sessionCookie },
    });
    assert.equal(reset.status, 200);
    assert.deepEqual(await reset.json(), { success: true });
    assert.equal(await exists(credentialFile), false);
    assert.equal(await exists(configFile), false);
    const state = (await (await fetch(`${base}/api/auth/state`, { headers: { Cookie: sessionCookie } })).json()) as {
      authenticated: boolean;
      passwordSet: boolean;
    };
    assert.equal(state.passwordSet, false);
    assert.equal(state.authenticated, false);
  } finally {
    stop();
    await docker.close();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('reset guesses are rate limited without locking out login', async () => {
  const docker = await startFakeDocker();
  const { base, configDir, stop } = await startServer(docker.url);
  const post = (route: string, body: Record<string, unknown>, cookie = '') =>
    fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });
  try {
    const setup = await post('/api/auth/setup-password', { password: 'sup3rsecret' });
    assert.equal(setup.status, 200);
    const sessionCookie = setup.headers.getSetCookie()[0].split(';')[0];

    for (let i = 0; i < 5; i += 1) {
      const refused = await post('/api/reset', { currentPassword: 'wrong-guess' }, sessionCookie);
      assert.equal(refused.status, 401);
    }

    // Once the reset budget is spent even the correct secret is refused.
    const limited = await post('/api/reset', { currentPassword: 'sup3rsecret' }, sessionCookie);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), String(15 * 60));

    // The reset budget is separate, so the administrator can still log in.
    assert.equal((await post('/api/auth/login', { password: 'sup3rsecret' })).status, 200);
    assert.equal(await exists(path.join(configDir, 'credential.json')), true);
  } finally {
    stop();
    await docker.close();
    await rm(configDir, { recursive: true, force: true });
  }
});
