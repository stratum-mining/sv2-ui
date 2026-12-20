import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import { test } from 'node:test';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.join(SERVER_DIR, '..');

async function startFakeDockerDaemon(): Promise<{
  dockerHost: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith('/_ping')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'No such container' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind fake Docker server');
  }
  return {
    dockerHost: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startManagedServer(
  extraEnv: Record<string, string>,
  existingConfigDir?: string,
): Promise<{
  base: string;
  configDir: string;
  stop: (keepConfigDir?: boolean) => Promise<void>;
}> {
  const configDir = existingConfigDir ?? await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-host-auth-'));
  const fakeDocker = await startFakeDockerDaemon();
  const child: ChildProcess = spawn(
    'node',
    ['--import', 'tsx', 'src/index.ts'],
    {
      cwd: SERVER_ROOT,
      env: {
        ...process.env,
        CONFIG_DIR: configDir,
        PORT: '0',
        NODE_ENV: 'test',
        DOCKER_HOST: fakeDocker.dockerHost,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  let boundPort: number | null = null;
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    const match = stdout.match(/sv2-ui server running on http:\/\/localhost:(\d+)/);
    if (match) boundPort = Number(match[1]);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await fakeDocker.close();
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
    await fakeDocker.close();
    throw new Error(`Timed out waiting for server to become ready. stderr=${stderr}`);
  }

  return {
    base: `http://127.0.0.1:${boundPort}`,
    configDir,
    stop: async (keepConfigDir = false) => {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      }
      await fakeDocker.close();
      if (!keepConfigDir) {
        await rm(configDir, { recursive: true, force: true });
      }
    },
  };
}

test('host-provisioned password blocks claim and UI mutations, survives reset, and rotates on restart', async () => {
  const sharedDir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-host-pw-'));
  const configDir = path.join(sharedDir, 'config');
  const passwordFile = path.join(sharedDir, 'admin-password');
  await writeFile(passwordFile, 'host-initial-secret\n', 'utf8');

  let server = await startManagedServer(
    { SV2_UI_ADMIN_PASSWORD_FILE: passwordFile },
    configDir,
  );

  try {
    const authState = await (await fetch(`${server.base}/api/auth/state`)).json() as {
      passwordSet: boolean;
      authenticated: boolean;
      recoveryKeySet: boolean;
      credentialManagedExternally: boolean;
    };
    assert.equal(authState.passwordSet, true);
    assert.equal(authState.authenticated, false);
    assert.equal(authState.recoveryKeySet, false);
    assert.equal(authState.credentialManagedExternally, true);

    const claim = await fetch(`${server.base}/api/auth/setup-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'attacker-password' }),
    });
    assert.equal(claim.status, 403);

    const login = await fetch(`${server.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'host-initial-secret' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];

    const change = await fetch(`${server.base}/api/auth/change-password`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'host-initial-secret', newPassword: 'ui-changed-pass' }),
    });
    assert.equal(change.status, 403);

    const regen = await fetch(`${server.base}/api/auth/recovery-key/regenerate`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    });
    assert.equal(regen.status, 403);

    const recover = await fetch(`${server.base}/api/auth/recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recoveryKey: 'anything', newPassword: 'ui-changed-pass' }),
    });
    assert.equal(recover.status, 403);

    // Seed saved setup files and verify POST /api/reset deletes setup files
    // while leaving the host-owned credential and caller's session intact.
    await writeFile(path.join(configDir, 'state.json'), JSON.stringify({ configured: true }), 'utf8');
    await writeFile(path.join(configDir, 'translator.toml'), '# config\n', 'utf8');

    const resetWith = (body: Record<string, string>) => fetch(`${server.base}/api/reset`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal((await resetWith({})).status, 400);
    assert.equal((await resetWith({ currentPassword: 'wrong-guess' })).status, 401);
    assert.equal((await resetWith({ recoveryKey: 'anything' })).status, 401);
    await access(path.join(configDir, 'state.json'));

    const reset = await resetWith({ currentPassword: 'host-initial-secret' });
    assert.equal(reset.status, 200);
    await assert.rejects(access(path.join(configDir, 'state.json')));
    await assert.rejects(access(path.join(configDir, 'translator.toml')));
    await access(path.join(configDir, 'credential.json'));

    const stateAfterReset = await (await fetch(`${server.base}/api/auth/state`, {
      headers: { Cookie: cookie },
    })).json() as { passwordSet: boolean; authenticated: boolean };
    assert.equal(stateAfterReset.passwordSet, true);
    assert.equal(stateAfterReset.authenticated, true);

    const reloginAfterReset = await fetch(`${server.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'host-initial-secret' }),
    });
    assert.equal(reloginAfterReset.status, 200);

    // Deleting credential.json at runtime must NOT allow an unauthenticated claim.
    await rm(path.join(configDir, 'credential.json'));
    const claimAfterDelete = await fetch(`${server.base}/api/auth/setup-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'attacker-takeover-pass' }),
    });
    assert.equal(claimAfterDelete.status, 403);

    // Nor may it let a session reset the setup without the host password.
    await writeFile(path.join(configDir, 'state.json'), JSON.stringify({ configured: true }), 'utf8');
    assert.equal((await resetWith({})).status, 409);
    await access(path.join(configDir, 'state.json'));

    // Corrupting credential.json + rotating the host password recovers cleanly on restart.
    await server.stop(true);
    await writeFile(path.join(configDir, 'credential.json'), '{ malformed', 'utf8');
    await writeFile(passwordFile, 'host-rotated-secret\n', 'utf8');
    server = await startManagedServer(
      { SV2_UI_ADMIN_PASSWORD_FILE: passwordFile },
      configDir,
    );

    const oldLogin = await fetch(`${server.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'host-initial-secret' }),
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await fetch(`${server.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'host-rotated-secret' }),
    });
    assert.equal(newLogin.status, 200);
  } finally {
    await server.stop(true);
    await rm(sharedDir, { recursive: true, force: true });
  }
});

test('server fails fast on startup when SV2_UI_ADMIN_PASSWORD is set to an empty string', async () => {
  const configDir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-empty-pw-'));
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
          SV2_UI_ADMIN_PASSWORD: '',
        },
        stdio: 'pipe',
      },
    );

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

    const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
    assert.equal(code, 1);
    assert.match(stderr, /SV2_UI_ADMIN_PASSWORD is set but empty/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
