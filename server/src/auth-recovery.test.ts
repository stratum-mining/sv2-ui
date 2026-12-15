import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.join(SERVER_DIR, '..');

async function startServer(): Promise<{
  base: string;
  configDir: string;
  stop: () => void;
}> {
  const configDir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-auth-'));
  const port = 4200 + Math.floor(Math.random() * 300);
  const child: ChildProcess = spawn(
    'node',
    ['--import', 'tsx', 'src/index.ts'],
    {
      cwd: SERVER_ROOT,
      env: { ...process.env, CONFIG_DIR: configDir, PORT: String(port), NODE_ENV: 'test' },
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

test('recover resets the password but keeps the mining configuration', async () => {
  const { base, configDir, stop } = await startServer();
  try {
    const setup = await fetch(`${base}/api/auth/setup-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'sup3rsecret' }),
    });
    assert.equal(setup.status, 200);
    const setupBody = (await setup.json()) as { recoveryKey?: string };
    assert.equal(typeof setupBody.recoveryKey, 'string');

    const state = (await (await fetch(`${base}/api/auth/state`)).json()) as {
      passwordSet: boolean;
      recoveryKeySet: boolean;
    };
    assert.equal(state.passwordSet, true);
    assert.equal(state.recoveryKeySet, true);

    // Simulate an existing mining configuration that must survive recovery.
    await writeFile(path.join(configDir, 'translator.toml'), '# config');

    const wrong = await fetch(`${base}/api/auth/recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recoveryKey: 'not-the-right-key', newPassword: 'n3wpassword!' }),
    });
    assert.equal(wrong.status, 401);

    const recover = await fetch(`${base}/api/auth/recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recoveryKey: setupBody.recoveryKey, newPassword: 'n3wpassword!' }),
    });
    assert.equal(recover.status, 200);
    assert.equal((await recover.json()).success, true);

    const stateAfter = (await (await fetch(`${base}/api/auth/state`)).json()) as {
      passwordSet: boolean;
    };
    assert.equal(stateAfter.passwordSet, true);

    // Config volume preserved across the password reset.
    await access(path.join(configDir, 'translator.toml'));
  } finally {
    stop();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('recover is rate limited after repeated failures', async () => {
  const { base, configDir, stop } = await startServer();
  try {
    const setup = await fetch(`${base}/api/auth/setup-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'sup3rsecret' }),
    });
    assert.equal(setup.status, 200);

    let lastStatus = 0;
    for (let i = 0; i < 6; i += 1) {
      const res = await fetch(`${base}/api/auth/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recoveryKey: 'wrong', newPassword: 'n3wpassword!' }),
      });
      lastStatus = res.status;
    }
    assert.equal(lastStatus, 429);
  } finally {
    stop();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('wrong attempts sent at once cannot exceed the attempt limit', async () => {
  const { base, configDir, stop } = await startServer();
  try {
    const setup = await fetch(`${base}/api/auth/setup-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'sup3rsecret' }),
    });
    assert.equal(setup.status, 200);

    const guesses: Array<[string, Record<string, string>]> = [
      ['/api/auth/login', { password: 'wrong-guess' }],
      ['/api/auth/recover', { recoveryKey: 'wrong-guess', newPassword: 'n3wpassword!' }],
    ];
    // One loopback address for every request: `localhost` can resolve to
    // either, and the exact counts below assume a single client.
    const client = `http://127.0.0.1:${new URL(base).port}`;
    for (const [route, body] of guesses) {
      const statuses = await Promise.all(
        Array.from({ length: 12 }, async () => {
          const res = await fetch(`${client}${route}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          return res.status;
        }),
      );
      // 401 means the guess was verified, 429 that it was refused unverified.
      assert.equal(statuses.filter((status) => status === 401).length, 5, `${route}: ${statuses.join(' ')}`);
      assert.equal(statuses.filter((status) => status === 429).length, 7, `${route}: ${statuses.join(' ')}`);
    }
  } finally {
    stop();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('recover rejects a missing newPassword', async () => {
  const { base, configDir, stop } = await startServer();
  try {
    const setup = await fetch(`${base}/api/auth/setup-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'sup3rsecret' }),
    });
    assert.equal(setup.status, 200);
    const setupBody = (await setup.json()) as { recoveryKey?: string };

    const res = await fetch(`${base}/api/auth/recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recoveryKey: setupBody.recoveryKey }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error?: string };
    assert.match(body.error ?? '', /password/i);
  } finally {
    stop();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('recover rejects a weak newPassword', async () => {
  const { base, configDir, stop } = await startServer();
  try {
    const setup = await fetch(`${base}/api/auth/setup-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'sup3rsecret' }),
    });
    assert.equal(setup.status, 200);
    const setupBody = (await setup.json()) as { recoveryKey?: string };

    const res = await fetch(`${base}/api/auth/recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recoveryKey: setupBody.recoveryKey, newPassword: 'short' }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error?: string };
    assert.match(body.error ?? '', /at least/i);
  } finally {
    stop();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('login is rate limited after repeated failures', async () => {
  const { base, configDir, stop } = await startServer();
  try {
    const setup = await fetch(`${base}/api/auth/setup-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'sup3rsecret' }),
    });
    assert.equal(setup.status, 200);

    let lastStatus = 0;
    for (let i = 0; i < 6; i += 1) {
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      lastStatus = res.status;
    }
    assert.equal(lastStatus, 429);
  } finally {
    stop();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('a new recovery key requires the current password, not only a session', async () => {
  const { base, configDir, stop } = await startServer();
  try {
    const setup = await fetch(`${base}/api/auth/setup-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'sup3rsecret' }),
    });
    assert.equal(setup.status, 200);
    const sessionCookie = setup.headers.getSetCookie()[0].split(';')[0];

    const storedRecoveryKey = async () =>
      JSON.parse(await readFile(path.join(configDir, 'credential.json'), 'utf8')).recoveryKey;
    const regenerate = (body?: Record<string, unknown>) =>
      fetch(`${base}/api/auth/recovery-key/regenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: body && JSON.stringify(body),
      });

    const original = await storedRecoveryKey();
    for (const body of [undefined, {}, { currentPassword: 'not-the-password' }, { currentPassword: 12345678 }]) {
      const rejected = await regenerate(body);
      assert.equal(rejected.status, 401);
      // This exact body shows that the session was accepted, that the
      // password check is what refused, and that no key was returned.
      assert.deepEqual(await rejected.json(), { error: 'Current password is incorrect.' });
    }
    assert.deepEqual(await storedRecoveryKey(), original);

    const issued = await regenerate({ currentPassword: 'sup3rsecret' });
    assert.equal(issued.status, 200);
    assert.equal(typeof ((await issued.json()) as { recoveryKey?: string }).recoveryKey, 'string');
    assert.notDeepEqual(await storedRecoveryKey(), original);
  } finally {
    stop();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('auth state reports needsSetup only until a password exists', async () => {
  const { base, configDir, stop } = await startServer();
  const stateFile = path.join(configDir, 'state.json');
  const needsSetup = async () =>
    ((await (await fetch(`${base}/api/auth/state`)).json()) as { needsSetup?: boolean }).needsSetup;
  try {
    assert.equal(await needsSetup(), true);

    await writeFile(stateFile, JSON.stringify({ configured: false }));
    assert.equal(await needsSetup(), true);

    await writeFile(stateFile, JSON.stringify({
      configured: true,
      shouldBeRunning: false,
      data: { miningMode: 'pool', mode: 'no-jd', pool: null, fallbackPools: [], bitcoin: null, jdc: null, translator: null },
    }));
    assert.equal(await needsSetup(), false);

    await writeFile(stateFile, '{ not json');
    assert.equal(await needsSetup(), false);

    const setup = await fetch(`${base}/api/auth/setup-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'sup3rsecret' }),
    });
    assert.equal(setup.status, 200);
    assert.equal(await needsSetup(), undefined);
  } finally {
    stop();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('first-password setup succeeds for exactly one of several concurrent requests', async () => {
  const { base, configDir, stop } = await startServer();
  const credentialFile = path.join(configDir, 'credential.json');
  const post = (route: string, body: Record<string, unknown>) =>
    fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  // Sends one setup per password at once, and returns the password that won.
  const raceSetups = async (passwords: string[]): Promise<string> => {
    const responses = await Promise.all(
      passwords.map((password) => post('/api/auth/setup-password', { password })),
    );
    const bodies = (await Promise.all(responses.map((response) => response.json()))) as Array<{
      recoveryKey?: string;
      error?: string;
    }>;

    const winners = responses.flatMap((response, index) => (response.status === 200 ? [index] : []));
    assert.equal(winners.length, 1, `statuses: ${responses.map((response) => response.status).join(' ')}`);
    const [winner] = winners;

    responses.forEach((response, index) => {
      if (index === winner) return;
      assert.equal(response.status, 409);
      assert.deepEqual(bodies[index], { error: 'A password has already been set.' });
      assert.deepEqual(response.headers.getSetCookie(), [], 'a refused setup holds no session');
    });

    // The one session issued is valid, and what is stored is the winner's.
    const [sessionCookie] = responses[winner].headers.getSetCookie();
    const state = await fetch(`${base}/api/auth/state`, { headers: { Cookie: sessionCookie.split(';')[0] } });
    assert.equal(((await state.json()) as { authenticated: boolean }).authenticated, true);
    assert.equal((await post('/api/auth/login', { password: passwords[winner] })).status, 200);
    const recovered = await post('/api/auth/recover', {
      recoveryKey: bodies[winner].recoveryKey,
      newPassword: `${passwords[winner]}-recovered`,
    });
    assert.equal(recovered.status, 200);

    return passwords[winner];
  };

  try {
    const first = await raceSetups(Array.from({ length: 6 }, (_, index) => `first-password-${index}`));

    // Removing the credential file reopens setup, again for a single request.
    await rm(credentialFile);
    const second = await raceSetups(Array.from({ length: 6 }, (_, index) => `second-password-${index}`));

    assert.equal((await post('/api/auth/login', { password: `${first}-recovered` })).status, 401);
    assert.equal((await post('/api/auth/login', { password: `${second}-recovered` })).status, 200);
  } finally {
    stop();
    await rm(configDir, { recursive: true, force: true });
  }
});

test('first-password setup after deleting the credential ends earlier sessions', async () => {
  const { base, configDir, stop } = await startServer();
  const post = (route: string, body: Record<string, unknown>, cookie = '') =>
    fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });
  const sessionCookie = (response: Response) => response.headers.getSetCookie()[0].split(';')[0];
  const authState = async (cookie: string) =>
    ((await (await fetch(`${base}/api/auth/state`, { headers: { Cookie: cookie } })).json()) as {
      authenticated: boolean;
    }).authenticated;
  const protectedStatus = (cookie: string) =>
    fetch(`${base}/api/env`, { headers: { Cookie: cookie } }).then((response) => response.status);

  try {
    const setup = await post('/api/auth/setup-password', { password: 'sup3rsecret' });
    assert.equal(setup.status, 200);
    const oldCookie = sessionCookie(setup);
    assert.equal(await authState(oldCookie), true);
    assert.equal(await protectedStatus(oldCookie), 200);

    // The documented path for a lost recovery key removes the credential file
    // and re-enrolls through first-run setup without restarting the server.
    await rm(path.join(configDir, 'credential.json'));
    const reenrolled = await post('/api/auth/setup-password', { password: 'n3wpassword!' });
    assert.equal(reenrolled.status, 200);
    const newCookie = sessionCookie(reenrolled);

    assert.equal(await authState(oldCookie), false);
    assert.equal(await protectedStatus(oldCookie), 401);
    assert.equal(await authState(newCookie), true);
    assert.equal(await protectedStatus(newCookie), 200);

    // The route is public: a refused setup must leave sessions alone, or any
    // client could log the operator out.
    assert.equal((await post('/api/auth/setup-password', { password: 'an0therpassword' })).status, 409);
    assert.equal(await authState(newCookie), true);

    assert.equal((await post('/api/auth/login', { password: 'sup3rsecret' })).status, 401);
    assert.equal((await post('/api/auth/login', { password: 'n3wpassword!' })).status, 200);
  } finally {
    stop();
    await rm(configDir, { recursive: true, force: true });
  }
});
