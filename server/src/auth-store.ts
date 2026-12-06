/**
 * Persistence for the sv2-ui admin credential.
 *
 * Stores a scrypt hash of the operator password next to state.json in the
 * config volume. The plaintext password MUST NOT be written to disk.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { writeFileAtomically } from './atomic-write.js';
import { ensureConfigDir } from './config-dir.js';

const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const MAX_PASSWORD_FILE_BYTES = 4096;

export const MIN_PASSWORD_LENGTH = 8;

export type StoredCredential = {
  version: 1;
  algorithm: 'scrypt';
  salt: string;
  hash: string;
  recoveryKey?: StoredCredential;
};

export class CredentialError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CredentialError';
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoredCredentialShape(value: unknown): value is StoredCredential {
  if (!isJsonObject(value)) return false;
  return (
    value.version === 1 &&
    value.algorithm === 'scrypt' &&
    typeof value.salt === 'string' &&
    typeof value.hash === 'string'
  );
}

export function getPasswordValidationError(password: unknown): string | null {
  if (typeof password !== 'string' || password.length === 0) {
    return 'A password is required.';
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  return null;
}

export async function hashPassword(password: string): Promise<StoredCredential> {
  const salt = randomBytes(SALT_LENGTH);
  const hash = await scrypt(password, salt, KEY_LENGTH);
  return {
    version: 1,
    algorithm: 'scrypt',
    salt: salt.toString('base64'),
    hash: hash.toString('base64'),
  };
}

export async function verifyPassword(
  password: string,
  credential: StoredCredential,
): Promise<boolean> {
  const salt = Buffer.from(credential.salt, 'base64');
  const expected = Buffer.from(credential.hash, 'base64');
  if (expected.length === 0) return false;
  const actual = await scrypt(password, salt, expected.length);
  // Constant-time comparison avoids leaking the hash through timing.
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function generateRecoveryKey(): string {
  return randomBytes(24).toString('base64url');
}

export async function verifyRecoveryKey(
  recoveryKey: string,
  credential: StoredCredential | null,
): Promise<boolean> {
  if (!credential?.recoveryKey) return false;
  return verifyPassword(recoveryKey, credential.recoveryKey);
}

export async function loadCredential(filePath: string): Promise<StoredCredential | null> {
  let raw: string;
  let handle: fs.FileHandle | null = null;
  try {
    // Like state.ts: refuse to follow a symlinked credential file so a link
    // planted at the path cannot feed credentials from outside the volume.
    // O_NONBLOCK keeps a planted FIFO from wedging one threadpool worker per
    // auth request, and the fstat below rejects every non-regular file before
    // a single attacker-controlled byte is read.
    handle = await fs.open(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW,
    );
    const stat = await handle.stat();
    if (!stat.isFile()) {
      console.warn(`Stored credential at ${filePath} is not a regular file.`);
      throw new CredentialError('Stored credential is not a regular file.');
    }
    raw = await handle.readFile('utf8');
  } catch (error) {
    if (error instanceof CredentialError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    console.warn(`Could not read stored credential at ${filePath}:`, error);
    throw new CredentialError('Stored credential could not be read.', { cause: error });
  } finally {
    await handle?.close();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CredentialError('Stored credential could not be read.');
  }

  if (!isStoredCredentialShape(parsed)) {
    throw new CredentialError('Stored credential is malformed.');
  }

  if (parsed.recoveryKey !== undefined && !isStoredCredentialShape(parsed.recoveryKey)) {
    throw new CredentialError('Stored credential is malformed.');
  }

  return parsed as unknown as StoredCredential;
}

export async function saveCredential(
  filePath: string,
  credential: StoredCredential,
): Promise<void> {
  await writeFileAtomically(filePath, `${JSON.stringify(credential, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Read a host-provisioned admin password from a secret file.
 *
 * Unlike loadCredential(), symlinks are permitted because container secret
 * mounts (e.g. Docker / Kubernetes secrets) commonly expose a symlinked file.
 * O_NONBLOCK + regular-file + size checks still guard against FIFOs and
 * unbounded reads.
 */
export async function readPasswordFile(filePath: string): Promise<string> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new CredentialError('Admin password file is not a regular file.');
    }
    if (stat.size > MAX_PASSWORD_FILE_BYTES) {
      throw new CredentialError('Admin password file is too large.');
    }
    const raw = await handle.readFile('utf8');
    return raw.replace(/\r?\n$/, '');
  } catch (error) {
    if (error instanceof CredentialError) throw error;
    throw new CredentialError(`Could not read admin password file at ${filePath}.`, { cause: error });
  } finally {
    await handle?.close();
  }
}

/**
 * Resolve an optional host-provisioned admin password from the environment.
 * Supports `SV2_UI_ADMIN_PASSWORD_FILE` (preferred) or `SV2_UI_ADMIN_PASSWORD`.
 *
 * A variable that is present in `env` but empty fails fast rather than falling
 * back to interactive setup: e.g. `SV2_UI_ADMIN_PASSWORD=` from an unset Compose
 * variable must never start an unclaimed instance.
 */
export async function resolveHostAdminPassword(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const hasFileVar = env.SV2_UI_ADMIN_PASSWORD_FILE !== undefined;
  const hasEnvVar = env.SV2_UI_ADMIN_PASSWORD !== undefined;

  if (!hasFileVar && !hasEnvVar) {
    return null;
  }
  if (hasFileVar && hasEnvVar) {
    throw new CredentialError(
      'Set only one of SV2_UI_ADMIN_PASSWORD_FILE or SV2_UI_ADMIN_PASSWORD.',
    );
  }

  let password: string;
  if (hasFileVar) {
    const passwordFile = env.SV2_UI_ADMIN_PASSWORD_FILE!.trim();
    if (!passwordFile) {
      throw new CredentialError('SV2_UI_ADMIN_PASSWORD_FILE is set but empty.');
    }
    password = await readPasswordFile(passwordFile);
  } else {
    password = env.SV2_UI_ADMIN_PASSWORD!;
    if (password.length === 0) {
      throw new CredentialError('SV2_UI_ADMIN_PASSWORD is set but empty.');
    }
  }

  const validationError = getPasswordValidationError(password);
  if (validationError) {
    throw new CredentialError(
      `Invalid host-provisioned admin password: ${validationError}`,
    );
  }

  return password;
}

/**
 * Ensure `credential.json` matches a host-provisioned password.
 *
 * Hashing and persisting on startup lets hosts generate a password at install
 * time and rotate it on restart without leaving an unclaimed first-visit window.
 * Any prior in-UI recovery key is cleared because the host owns password rotation.
 */
export async function syncHostProvisionedCredential(
  credentialFile: string,
  password: string,
): Promise<{ updated: boolean }> {
  let existing: StoredCredential | null = null;
  try {
    existing = await loadCredential(credentialFile);
  } catch (error) {
    if (error instanceof CredentialError) {
      // A malformed or unreadable credential.json must not prevent the host
      // from recovering by restarting; writeFileAtomically replaces the file
      // safely (including planted symlinks or FIFOs).
      console.warn(
        `Stored credential at ${credentialFile} could not be read (${error.message}); overwriting from host password.`,
      );
    } else {
      throw error;
    }
  }

  if (
    existing &&
    existing.recoveryKey === undefined &&
    (await verifyPassword(password, existing))
  ) {
    return { updated: false };
  }

  await ensureConfigDir(path.dirname(credentialFile));
  await saveCredential(credentialFile, await hashPassword(password));
  return { updated: true };
}
