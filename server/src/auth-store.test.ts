import assert from 'node:assert/strict';
import { constants, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  CredentialError,
  generateRecoveryKey,
  getPasswordValidationError,
  hashPassword,
  loadCredential,
  readPasswordFile,
  resolveHostAdminPassword,
  saveCredential,
  syncHostProvisionedCredential,
  verifyPassword,
  verifyRecoveryKey,
} from './auth-store.js';
import { assertRejectsOnPlantedFifo, createFifo } from './test-support.js';

test('accepts the correct password and rejects a wrong one', async () => {
  const credential = await hashPassword('correct horse battery');
  assert.equal(await verifyPassword('correct horse battery', credential), true);
  assert.equal(await verifyPassword('wrong password', credential), false);
});

test('never stores the plaintext password', async () => {
  const credential = await hashPassword('correct horse battery');
  assert.equal(JSON.stringify(credential).includes('correct horse battery'), false);
});

test('rejects short passwords', () => {
  assert.notEqual(getPasswordValidationError('short'), null);
  assert.equal(getPasswordValidationError('long enough password'), null);
});

test('returns null when no credential file exists', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-cred-'));
  try {
    assert.equal(await loadCredential(path.join(dir, 'credential.json')), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fails fast on a FIFO at the credential path instead of blocking', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-cred-'));
  const file = path.join(dir, 'credential.json');

  try {
    await createFifo(file);
    await assertRejectsOnPlantedFifo(file, () => loadCredential(file), CredentialError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rejects attacker data piped through a FIFO at the credential path', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-cred-'));
  const file = path.join(dir, 'credential.json');

  try {
    await createFifo(file);
    // O_RDWR attaches a writer without blocking or ENXIO, so the buffered
    // bytes would be accepted as the credential if the regular-file check
    // were missing.
    const writer = await open(file, constants.O_RDWR);
    try {
      await writer.writeFile(JSON.stringify({
        version: 1,
        algorithm: 'scrypt',
        salt: 'attacker-salt',
        hash: 'attacker-hash',
      }));
      await assert.rejects(loadCredential(file), CredentialError);
    } finally {
      await writer.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('wraps a symlinked credential file in CredentialError', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-cred-'));
  const file = path.join(dir, 'credential.json');

  try {
    await writeFile(path.join(dir, 'elsewhere'), '{}');
    await symlink(path.join(dir, 'elsewhere'), file);

    await assert.rejects(loadCredential(file), CredentialError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('round-trips a saved credential', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-cred-'));
  const file = path.join(dir, 'credential.json');
  try {
    await saveCredential(file, await hashPassword('a good long password'));
    const loaded = await loadCredential(file);
    assert.notEqual(loaded, null);
    assert.equal(await verifyPassword('a good long password', loaded!), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('generates high-entropy, unique recovery keys', () => {
  const a = generateRecoveryKey();
  const b = generateRecoveryKey();
  assert.match(a, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(a, b);
});

test('verifies a recovery key against a stored credential', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-cred-'));
  const file = path.join(dir, 'credential.json');
  try {
    const password = await hashPassword('a good long password');
    const recoveryKey = generateRecoveryKey();
    await saveCredential(file, { ...password, recoveryKey: await hashPassword(recoveryKey) });

    const loaded = await loadCredential(file);
    assert.equal(await verifyRecoveryKey(recoveryKey, loaded), true);
    assert.equal(await verifyRecoveryKey('wrong-key', loaded), false);
    assert.equal(await verifyRecoveryKey(recoveryKey, null), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadCredential tolerates an optional nested recovery key', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-cred-'));
  const file = path.join(dir, 'credential.json');
  try {
    const credential = {
      version: 1,
      algorithm: 'scrypt',
      salt: 'AAAA',
      hash: 'BBBB',
      recoveryKey: { version: 1, algorithm: 'scrypt', salt: 'CCCC', hash: 'DDDD' },
    };
    await saveCredential(file, credential);
    const loaded = await loadCredential(file);
    assert.notEqual(loaded, null);
    assert.equal(loaded!.recoveryKey !== undefined, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readPasswordFile strips a single trailing newline and follows secret symlinks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-pwfile-'));
  const target = path.join(dir, 'secret-target');
  const link = path.join(dir, 'secret-link');
  try {
    await writeFile(target, 'host-managed-secret\n', 'utf8');
    await symlink(target, link);
    assert.equal(await readPasswordFile(link), 'host-managed-secret');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readPasswordFile fails fast on a FIFO instead of blocking', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-pwfile-'));
  const file = path.join(dir, 'password.txt');
  try {
    await createFifo(file);
    await assertRejectsOnPlantedFifo(file, () => readPasswordFile(file), CredentialError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveHostAdminPassword rejects setting both variables, present-but-empty variables, or weak passwords', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-pwenv-'));
  const file = path.join(dir, 'password.txt');
  try {
    await writeFile(file, 'short\n', 'utf8');
    await assert.rejects(
      resolveHostAdminPassword({
        SV2_UI_ADMIN_PASSWORD_FILE: file,
        SV2_UI_ADMIN_PASSWORD: 'valid-password',
      }),
      CredentialError,
    );
    await assert.rejects(
      resolveHostAdminPassword({
        SV2_UI_ADMIN_PASSWORD_FILE: '',
        SV2_UI_ADMIN_PASSWORD: '',
      }),
      CredentialError,
    );
    await assert.rejects(
      resolveHostAdminPassword({ SV2_UI_ADMIN_PASSWORD: '' }),
      CredentialError,
    );
    await assert.rejects(
      resolveHostAdminPassword({ SV2_UI_ADMIN_PASSWORD_FILE: '' }),
      CredentialError,
    );
    await assert.rejects(
      resolveHostAdminPassword({ SV2_UI_ADMIN_PASSWORD_FILE: '   ' }),
      CredentialError,
    );
    await assert.rejects(
      resolveHostAdminPassword({ SV2_UI_ADMIN_PASSWORD_FILE: file }),
      CredentialError,
    );
    await assert.rejects(
      resolveHostAdminPassword({ SV2_UI_ADMIN_PASSWORD: 'short' }),
      CredentialError,
    );
    assert.equal(await resolveHostAdminPassword({}), null);
    assert.equal(
      await resolveHostAdminPassword({ SV2_UI_ADMIN_PASSWORD: 'strong-host-pass' }),
      'strong-host-pass',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('syncHostProvisionedCredential creates, skips unchanged, and rotates credentials', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-sync-'));
  const file = path.join(dir, 'credential.json');
  try {
    const first = await syncHostProvisionedCredential(file, 'initial-host-pass');
    assert.equal(first.updated, true);

    const second = await syncHostProvisionedCredential(file, 'initial-host-pass');
    assert.equal(second.updated, false);

    const rotated = await syncHostProvisionedCredential(file, 'rotated-host-pass');
    assert.equal(rotated.updated, true);

    const loaded = await loadCredential(file);
    assert.notEqual(loaded, null);
    assert.equal(loaded!.recoveryKey, undefined);
    assert.equal(await verifyPassword('rotated-host-pass', loaded!), true);
    assert.equal(await verifyPassword('initial-host-pass', loaded!), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('syncHostProvisionedCredential overwrites a malformed credential.json on boot', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sv2-ui-corrupt-sync-'));
  const file = path.join(dir, 'credential.json');
  try {
    await writeFile(file, '{ truncated json', 'utf8');
    const result = await syncHostProvisionedCredential(file, 'recovered-host-pass');
    assert.equal(result.updated, true);

    const loaded = await loadCredential(file);
    assert.notEqual(loaded, null);
    assert.equal(await verifyPassword('recovered-host-pass', loaded!), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
