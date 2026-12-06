/**
 * sv2-ui Backend Server
 * 
 * Handles Docker orchestration for the SV2 mining stack.
 */

import express from 'express';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';

import type { PoolConfig, SetupData, StatusResponse, SetupResponse } from './types.js';
import { normalizeSetupData } from './config-generator.js';
import { ensureConfigDir } from './config-dir.js';
import {
  getServiceConfigDrift,
  getSetupValidationError,
  prepareServiceConfig,
  reconcileServiceConfigFiles,
  type PreparedServiceConfig,
} from './service-config.js';
import { DockerConnectionError, isMissingContainerError } from './docker-errors.js';
import {
  DEFAULT_BITCOIN_PATHS,
  TRANSLATOR_MONITORING_PORT,
  JDC_MONITORING_PORT,
  isValidBitcoinNetwork,
  minerTelemetryCidrForAddress,
  getSv2AppsVersions,
} from '@sv2-ui/shared';
import type { OperatingSystem, ServerCapabilities, VersionInfo } from '@sv2-ui/shared';
import {
  loadSavedState,
  saveSavedState,
  type SavedState,
  SavedStateError,
} from './state.js';
import {
  startStack,
  stopStack,
  restartTranslator,
  getStackStatus,
  isDockerAvailable,
  ensureDockerAvailable,
  getDockerConnectionInfo,
  expandHomePath,
  readContainerLogs,
  streamContainerLogText,
  probeBitcoinSocketWithDocker,
  probeBitcoinRpcWithDocker,
  autoDiscoverBitcoinRpc,
  detectHostLanAddress,
} from './docker.js';
import { checkBitcoinCoreVersion, toVersionCheckResponse } from './bitcoin-core-version.js';
import type { BitcoinCoreVersionCheck } from './bitcoin-core-version.js';
import { isRegtestEnabled } from './networks.js';
import { createMergedLogWriter } from './logs/merge.js';
import { CONTAINER_LOG_EXPORT_MAX_BYTES } from './logs/export.js';
import { getLogDiagnostics, getLogStreams, readCollatedLogLines } from './logs/diagnostics.js';
import { evaluateDiagnosisPolicy } from './logs/parsers.js';
import type { DiagnosisRetryDecision } from './logs/parsers.js';
import { ActivePoolTracker } from './active-pool.js';
import { AttemptLimiter } from './attempt-limiter.js';
import { isDegraded, isOnlyTranslatorStopped, isStackRunning } from './stack-health.js';
import { AutoStartReconciler } from './auto-start.js';
import { TranslatorRecovery } from './translator-recovery.js';
import {
  CredentialError,
  generateRecoveryKey,
  getPasswordValidationError,
  hashPassword,
  loadCredential,
  resolveHostAdminPassword,
  saveCredential,
  syncHostProvisionedCredential,
  verifyPassword,
  verifyRecoveryKey,
} from './auth-store.js';
import { isSameOriginRequest } from './request-origin.js';
import {
  SessionStore,
  SESSION_COOKIE_NAME,
  buildClearedSessionCookie,
  buildSessionCookie,
  parseCookies,
} from './sessions.js';
import { readJsonWithLimit } from './bounded-json.js';
import { readBuildInfo } from './build-info.js';
import {
  MAX_MONITORING_ITEMS,
  collectPaginatedMonitoringItems,
  getSingleMinerChannelIds,
  getTelegramActiveWorkers,
  getTelegramHashrate,
  getTelegramStackId,
  getTelegramWorkerCount,
  isTelegramTranslatorRestarting,
  mapWithConcurrency,
  TelegramApiError,
  TelegramConfigError,
  TelegramService,
  toTelegramMiningChannel,
} from './telegram.js';
import type {
  MonitoringBudget,
  TelegramActivitySnapshot,
  TelegramMiningChannel,
  TelegramSettingsUpdate,
} from './telegram.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.set('case sensitive routing', true);

// WARNING: Umbrel's app_proxy (and any reverse proxy) terminates the client connection;
// trust its forwarding headers so cookie Secure flags are decided correctly.
app.set('trust proxy', true);
const PORT = process.env.PORT || 3001;

// Config storage
const CONFIG_DIR = process.env.CONFIG_DIR || path.join(__dirname, '../../data/config');
const STATE_FILE = path.join(CONFIG_DIR, 'state.json');
const CREDENTIAL_FILE = path.join(CONFIG_DIR, 'credential.json');
const sessions = new SessionStore();

const AUTO_START_RETRY_INTERVAL_MS = 30_000;
const TRANSLATOR_RECOVERY_INTERVAL_MS = 5_000;
const TELEGRAM_SETTINGS_FILE = path.join(CONFIG_DIR, 'telegram.json');
// Bot commands and settings buttons are checked this often (one getUpdates call).
const TELEGRAM_POLL_INTERVAL_MS = 5_000;
// Mining activity for alerts (Docker inspect plus monitoring API reads). The
// monitoring APIs refresh every 5s, so checking more often finds nothing new.
const TELEGRAM_ACTIVITY_INTERVAL_MS = 5_000;
// Docker gives a container 10s to stop; leave most of it for the mining stack.
const TELEGRAM_SHUTDOWN_NOTICE_TIMEOUT_MS = 3_000;

type StackBusyReason = 'auto-start' | 'manual' | 'translator-restart';

const capabilities: ServerCapabilities = {
  lifecycle: true,
  logs: true,
  setup: true,
  settings: true,
  diagnostics: true,
};

let stackBusyReason: StackBusyReason | null = null;
const activePoolTracker = new ActivePoolTracker(readContainerLogs);
const translatorRecovery = new TranslatorRecovery();
let translatorRecoveryCheckRunning = false;
const telegramService = new TelegramService(TELEGRAM_SETTINGS_FILE, fetch, {
  activityIntervalMs: TELEGRAM_ACTIVITY_INTERVAL_MS,
  poolChangeAvailable: capabilities.diagnostics,
});
let telegramMonitorTimer: ReturnType<typeof setInterval> | null = null;

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Returns 404 when none of the capabilities a route needs are enabled. */
function requireAnyCapability(
  ...keys: ReadonlyArray<keyof ServerCapabilities>
): express.RequestHandler {
  return (_req, res, next) => {
    if (!keys.some((key) => capabilities[key])) {
      res.status(404).json({
        success: false,
        error: 'This endpoint is not available.',
      });
      return;
    }
    next();
  };
}

let credentialManagedExternally = false;

/**
 * Rejects in-UI password/recovery changes when the host owns credential rotation
 * via SV2_UI_ADMIN_PASSWORD_FILE or SV2_UI_ADMIN_PASSWORD, so UI edits cannot
 * silently drift out of sync and get overwritten on the next restart.
 */
function requireMutableCredential(
  _req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void {
  if (credentialManagedExternally) {
    res.status(403).json({
      error: 'Admin password is managed by the host environment.',
    });
    return;
  }
  next();
}

app.use(express.json());

/**
 * WARNING: Public API surface. Everything else under /api requires a session.
 * These endpoints expose no configuration and no host details.
 */
const PUBLIC_API_PATHS = new Set([
  '/api/health',
  '/api/version',
  '/api/auth/state',
  '/api/auth/login',
  '/api/auth/setup-password',
  '/api/auth/recover',
]);

const RATE_MAX_FAILURES = 5;
const RATE_WINDOW_MS = 15 * 60 * 1000;

const loginAttempts = new AttemptLimiter(RATE_MAX_FAILURES, RATE_WINDOW_MS);
const recoverAttempts = new AttemptLimiter(RATE_MAX_FAILURES, RATE_WINDOW_MS);
const resetAttempts = new AttemptLimiter(RATE_MAX_FAILURES, RATE_WINDOW_MS);

/**
 * Takes an attempt from the budget, or answers 429 and returns null when it
 * is spent. The returned function gives the attempt back.
 *
 * Call it before the first await, so requests arriving together cannot all
 * be admitted.
 */
function admitOrReject(attempts: AttemptLimiter, res: express.Response): (() => void) | null {
  const giveAttemptBack = attempts.admit();
  if (!giveAttemptBack) {
    res.setHeader('Retry-After', String(Math.ceil(RATE_WINDOW_MS / 1000)));
    res.status(429).json({ error: 'Too many attempts. Try again later.' });
  }
  return giveAttemptBack;
}

function isSecureRequest(req: express.Request): boolean {
  return req.protocol === 'https' || req.get('x-forwarded-proto') === 'https';
}

function getSessionToken(req: express.Request): string | undefined {
  return parseCookies(req.get('cookie'))[SESSION_COOKIE_NAME];
}

// Reject cross-site state-changing requests before any handler runs.
app.use((req, res, next) => {
  const allowed = isSameOriginRequest({
    method: req.method,
    origin: req.get('origin'),
    host: req.get('host'),
    secFetchSite: req.get('sec-fetch-site'),
  });
  if (!allowed) {
    return res.status(403).json({ error: 'Cross-origin request rejected' });
  }
  next();
});

app.use((req, res, next) => {
  const isProtected =
    (req.path.startsWith('/api/') && !PUBLIC_API_PATHS.has(req.path)) ||
    req.path.startsWith('/translator-api') ||
    req.path.startsWith('/jdc-api');

  if (!isProtected) return next();
  if (sessions.isValid(getSessionToken(req))) return next();

  return res.status(401).json({ error: 'Authentication required' });
});

// Serve static files from the built UI
// In Docker (NODE_ENV=production): /app/public
// In development: ../../dist (relative to server/dist/)
const UI_DIR = process.env.NODE_ENV === 'production'
  ? path.join(__dirname, '../public')
  : path.join(__dirname, '../../dist');
app.use(express.static(UI_DIR));

async function loadState(): Promise<SavedState> {
  return loadSavedState(STATE_FILE);
}

async function saveState(data: SetupData, shouldBeRunning = true): Promise<void> {
  return saveSavedState(STATE_FILE, data, shouldBeRunning);
}

function configuredPools(data: SetupData): PoolConfig[] {
  if (data.miningMode === 'solo' && data.mode === 'jd') {
    return [];
  }

  return [
    data.pool,
    ...(data.fallbackPools ?? []),
  ].filter((pool): pool is PoolConfig => Boolean(pool));
}

/**
 * Stop the stack, reconcile generated service configuration from saved setup
 * data, persist that data, then start the stack. Every user-initiated start
 * path goes through this function so updates cannot retain stale TOML files.
 */
async function reconcileAndStartStack(prepared: Extract<PreparedServiceConfig, { kind: 'ready' }>): Promise<void> {
  // Preparation happens before disrupting an active stack. If saved input
  // needs review, callers return that guidance without causing downtime.
  await stopStack();

  const changedFiles = await reconcileServiceConfigFiles(prepared.files, CONFIG_DIR);
  if (changedFiles.length > 0) {
    console.log(`Reconciled generated configuration: ${changedFiles.join(', ')}`);
  }

  await saveState(prepared.data, true);
  await startStack(prepared.data, CONFIG_DIR);
  autoStart.resetRecoveryState();
}

function beginStackOperation(reason: StackBusyReason): boolean {
  if (stackBusyReason) return false;
  stackBusyReason = reason;
  return true;
}

function finishStackOperation(reason: StackBusyReason): void {
  if (stackBusyReason === reason) {
    stackBusyReason = null;
  }
}

function stackBusyResponse() {
  return {
    success: false,
    error: stackBusyReason === 'auto-start'
      ? 'Mining services are already starting. Please wait.'
      : 'Mining services are busy. Please wait.',
  };
}

const autoStart = new AutoStartReconciler({
  loadState,
  getStackStatus,
  prepareServiceConfig,
  getServiceConfigDrift,
  reconcileServiceConfigFiles,
  stopStack,
  startStack,
  saveState,
  getBitcoinSocketStartupError,
  checkBitcoinCoreVersion: checkNodeBitcoinCoreVersion,
  readStackLogs: (mode) => readCollatedLogLines(mode),
  tryAcquire: () => beginStackOperation('auto-start'),
  release: () => finishStackOperation('auto-start'),
  configDir: CONFIG_DIR,
});

/**
 * GET /api/auth/state - Whether a password exists and whether this client is
 * authenticated. Deliberately leaks nothing beyond these flags.
 */
app.get('/api/auth/state', async (req, res) => {
  try {
    const credential = await loadCredential(CREDENTIAL_FILE);
    res.json({
      passwordSet: credential !== null,
      authenticated: sessions.isValid(getSessionToken(req)),
      recoveryKeySet: credential?.recoveryKey !== undefined,
      credentialManagedExternally,
      // Only sent until a password exists. An unreadable state file reads as
      // false instead of failing the request.
      needsSetup: credential
        ? undefined
        : !capabilities.setup
          ? false
          : await loadState().then((state) => !state.configured, () => false),
    });
  } catch (error) {
    if (error instanceof CredentialError) {
      return res.status(500).json({ error: 'Stored credential could not be read.' });
    }
    console.error('Auth state error:', error);
    res.status(500).json({ error: 'Failed to read authentication state' });
  }
});

let passwordSetupQueue: Promise<void> = Promise.resolve();

/**
 * Runs first-password setups one at a time. The check that no credential
 * exists and the write that creates it are separated by two password hashes,
 * so requests arriving in between would each pass the check, replace the
 * credential and receive a session. Sessions and attempt counters already
 * assume a single process, so queueing within it is enough.
 */
function runPasswordSetup<T>(setup: () => Promise<T>): Promise<T> {
  const result = passwordSetupQueue.then(setup, setup);
  // The queue only orders setups: it carries neither a result nor a failure.
  passwordSetupQueue = result.then(() => undefined, () => undefined);
  return result;
}

/**
 * POST /api/auth/setup-password - Create the admin password.
 * Only permitted while no password exists; afterwards it always 409s so it
 * cannot be used to take over a configured instance.
 */
app.post('/api/auth/setup-password', requireMutableCredential, (req, res) => runPasswordSetup(async () => {
  try {
    const existing = await loadCredential(CREDENTIAL_FILE);
    if (existing) {
      return res.status(409).json({ error: 'A password has already been set.' });
    }

    const password = isJsonObject(req.body) ? req.body.password : undefined;
    const validationError = getPasswordValidationError(password);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    await ensureConfigDir(CONFIG_DIR);
    const recoveryKey = generateRecoveryKey();
    await saveCredential(CREDENTIAL_FILE, {
      ...(await hashPassword(password as string)),
      recoveryKey: await hashPassword(recoveryKey),
    });

    // Removing credential.json reopens first-run setup while the server keeps
    // running, so sessions issued under the deleted credential may still be in
    // memory. End them all before issuing the one session setup returns.
    sessions.destroyAll();

    const token = sessions.create();
    res.setHeader('Set-Cookie', buildSessionCookie(token, isSecureRequest(req)));
    // The recovery key is returned exactly once; the operator must save it.
    res.json({ success: true, recoveryKey });
  } catch (error) {
    console.error('Password setup error:', error);
    res.status(500).json({ error: 'Failed to set password' });
  }
}));

/**
 * POST /api/auth/login - Exchange the password for a session cookie.
 */
app.post('/api/auth/login', async (req, res) => {
  // Given back only where no wrong guess was made.
  const giveAttemptBack = admitOrReject(loginAttempts, res);
  if (!giveAttemptBack) return;

  try {
    const credential = await loadCredential(CREDENTIAL_FILE);
    if (!credential) {
      giveAttemptBack();
      return res.status(409).json({ error: 'No password has been set yet.' });
    }

    const password = isJsonObject(req.body) ? req.body.password : undefined;
    if (typeof password !== 'string' || !(await verifyPassword(password, credential))) {
      return res.status(401).json({ error: 'Incorrect password.' });
    }

    giveAttemptBack();
    const token = sessions.create();
    res.setHeader('Set-Cookie', buildSessionCookie(token, isSecureRequest(req)));
    res.json({ success: true });
  } catch (error) {
    if (error instanceof CredentialError) {
      return res.status(500).json({ error: 'Stored credential could not be read.' });
    }
    console.error('Login error:', error);
    res.status(500).json({ error: 'Failed to log in' });
  }
});

/**
 * POST /api/auth/logout - Invalidate the current session.
 */
app.post('/api/auth/logout', (req, res) => {
  sessions.destroy(getSessionToken(req));
  res.setHeader('Set-Cookie', buildClearedSessionCookie(isSecureRequest(req)));
  res.json({ success: true });
});

/**
 * POST /api/auth/recover - Reset a forgotten password using the recovery key
 * and immediately set a new one. This is atomic: the recovery key is verified
 * and the new credential is written in one step so there is no window where
 * the instance sits credentialless and claimable by a stranger.
 *
 * Unauthenticated by necessity (the operator is locked out), but still behind
 * the same-origin guard and rate-limited. The mining configuration is
 * preserved; only the credential file is rewritten.
 */
app.post('/api/auth/recover', requireMutableCredential, async (req, res) => {
  // Given back only where no wrong guess was made.
  const giveAttemptBack = admitOrReject(recoverAttempts, res);
  if (!giveAttemptBack) return;

  try {
    const recoveryKey = isJsonObject(req.body) ? req.body.recoveryKey : undefined;
    if (typeof recoveryKey !== 'string' || recoveryKey.length === 0) {
      giveAttemptBack();
      return res.status(400).json({ error: 'A recovery key is required.' });
    }

    const newPassword = isJsonObject(req.body) ? req.body.newPassword : undefined;
    const passwordError = getPasswordValidationError(newPassword);
    if (passwordError) {
      giveAttemptBack();
      return res.status(400).json({ error: passwordError });
    }

    const credential = await loadCredential(CREDENTIAL_FILE);
    if (!credential) {
      giveAttemptBack();
      return res.status(409).json({ error: 'No password has been set yet.' });
    }

    if (!(await verifyRecoveryKey(recoveryKey, credential))) {
      return res.status(401).json({ error: 'Invalid recovery key.' });
    }

    const newRecoveryKey = generateRecoveryKey();
    await saveCredential(CREDENTIAL_FILE, {
      ...(await hashPassword(newPassword as string)),
      recoveryKey: await hashPassword(newRecoveryKey),
    });
    sessions.destroyAll();
    giveAttemptBack();
    res.json({ success: true, recoveryKey: newRecoveryKey });
  } catch (error) {
    console.error('Recovery error:', error);
    res.status(500).json({ error: 'Failed to recover account' });
  }
});

/**
 * POST /api/auth/recovery-key/regenerate - Issue a new recovery key
 * (authenticated). The prior key is invalidated. The new key is returned once.
 *
 * Requires the current password: a recovery key resets the password without
 * a session, so a session alone must not be enough to obtain one.
 */
app.post('/api/auth/recovery-key/regenerate', requireMutableCredential, async (req, res) => {
  try {
    const credential = await loadCredential(CREDENTIAL_FILE);
    if (!credential) {
      return res.status(409).json({ error: 'No password has been set yet.' });
    }

    const currentPassword = isJsonObject(req.body) ? req.body.currentPassword : undefined;
    if (typeof currentPassword !== 'string' || !(await verifyPassword(currentPassword, credential))) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    const recoveryKey = generateRecoveryKey();
    await saveCredential(CREDENTIAL_FILE, {
      ...credential,
      recoveryKey: await hashPassword(recoveryKey),
    });
    res.json({ recoveryKey });
  } catch (error) {
    if (error instanceof CredentialError) {
      return res.status(500).json({ error: 'Stored credential could not be read.' });
    }
    console.error('Regenerate recovery key error:', error);
    res.status(500).json({ error: 'Failed to regenerate recovery key' });
  }
});

/**
 * POST /api/auth/change-password - Change the admin password (authenticated).
 * Requires the current password and a new password that meets the minimum
 * length requirement. The recovery key is preserved.
 */
app.post('/api/auth/change-password', requireMutableCredential, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body as {
      currentPassword?: string;
      newPassword?: string;
    };

    const credential = await loadCredential(CREDENTIAL_FILE);
    if (!credential) {
      return res.status(409).json({ error: 'No password has been set yet.' });
    }

    if (typeof currentPassword !== 'string' || !(await verifyPassword(currentPassword, credential))) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    if (typeof newPassword !== 'string') {
      return res.status(400).json({ error: 'A new password is required.' });
    }

    const validationError = getPasswordValidationError(newPassword);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const updatedCredential = await hashPassword(newPassword);
    await saveCredential(CREDENTIAL_FILE, {
      ...updatedCredential,
      recoveryKey: credential.recoveryKey,
    });

    res.json({ success: true });
  } catch (error) {
    if (error instanceof CredentialError) {
      return res.status(500).json({ error: 'Stored credential could not be read.' });
    }
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Failed to change password' });
  }
});

async function getCurrentStatus(): Promise<StatusResponse> {
  const state = await loadState();
  let containers: StatusResponse['containers'] = { translator: null, jdc: null };
  let dockerError: string | null = null;
  try {
    containers = await getStackStatus(state.mode);
  } catch (error) {
    if (error instanceof DockerConnectionError) {
      dockerError = error.message;
    } else {
      // Not a connectivity problem. Treat as not running rather than a 500,
      // which the client reads as "no backend".
      console.error('Status: container inspect failed:', error);
    }
  }
  const running = isStackRunning(state.mode, containers);
  const recovery = translatorRecovery.status(Date.now());
  const degraded = isDegraded(state.mode, containers, recovery.recovering);
  const prepared = state.configured ? prepareServiceConfig(state.data) : null;
  const bitcoinCoreVersionIssue = state.mode === 'jd' && state.shouldBeRunning
    ? autoStart.bitcoinCoreVersionIssue()
    : null;
  const configurationIssues = prepared?.kind === 'needs-setup-review'
    ? prepared.issues
    : bitcoinCoreVersionIssue ? [bitcoinCoreVersionIssue] : [];
  const isSovereignSolo = state.data?.miningMode === 'solo' && state.data?.mode === 'jd';
  const pools = state.data && !isSovereignSolo ? configuredPools(state.data) : [];

  // JDC keeps its upstream while the Translator restarts, so a degraded
  // stack still reports the pool JDC is connected to.
  const upstreamUp = running || degraded;
  if (!upstreamUp) {
    activePoolTracker.reset();
  }

  const activePool = upstreamUp && state.mode && pools.length > 0
    ? await activePoolTracker.getActivePool(
      state.mode === 'jd' ? 'jdc' : 'translator',
      pools
    )
    : null;
  const soloFallback = upstreamUp && state.mode === 'jd' && pools.length > 0 &&
    activePool === null && activePoolTracker.isSoloFallback('jdc', pools);
  const normalized = state.configured && state.data ? normalizeSetupData(state.data) : null;
  const translatorAggregatesChannels = normalized?.translator
    ? normalized.translator.aggregate_channels
    : null;

  return {
    capabilities,
    configured: state.configured,
    running,
    degraded,
    degradedForSecs: degraded ? (recovery.downForSecs ?? 0) : null,
    translatorFailing: degraded && recovery.failing,
    soloFallback,
    translatorAggregatesChannels,
    dockerError,
    autoStarting: stackBusyReason === 'auto-start',
    shouldBeRunning: state.shouldBeRunning,
    miningMode: state.miningMode,
    mode: state.mode,
    poolName: isSovereignSolo
      ? 'Sovereign Solo Mining'
      : (activePool?.name ?? null),
    activePoolIndex: activePool?.index ?? null,
    activePoolAddress: activePool ? pools[activePool.index]?.address ?? null : null,
    activePoolPort: activePool ? pools[activePool.index]?.port ?? null : null,
    activePoolAuthorityPublicKey: activePool ? pools[activePool.index]?.authority_public_key ?? null : null,
    configurationIssues,
    containers,
  };
}

/**
 * GET /api/health - Health check
 */
app.get('/api/health', async (_req, res) => {
  const dockerOk = await isDockerAvailable();
  res.json({
    status: 'ok',
    docker: dockerOk,
  });
});

/**
 * GET /api/status - Get current stack status
 */
app.get('/api/status', async (_req, res) => {
  try {
    res.json(await getCurrentStatus());
  } catch (error) {
    if (error instanceof SavedStateError) {
      console.error('Saved setup error:', error.message);
      const response: StatusResponse = {
        capabilities,
        // Treat unreadable saved data as configured to prevent the UI from
        // redirecting to a blank setup that could overwrite it.
        configured: true,
        running: false,
        degraded: false,
        degradedForSecs: null,
        translatorFailing: false,
        soloFallback: null,
        translatorAggregatesChannels: null,
        dockerError: null,
        autoStarting: false,
        shouldBeRunning: false,
        miningMode: null,
        mode: null,
        poolName: null,
        activePoolIndex: null,
        activePoolAddress: null,
        activePoolPort: null,
        activePoolAuthorityPublicKey: null,
        configurationIssues: [{
          code: 'saved-setup-unavailable',
          title: 'Your saved setup needs attention',
          message: 'Your saved setup could not be read. It may be incomplete or corrupted, so it has not been changed. Reset setup to start over, or restore a backup.',
        }],
        containers: { translator: null, jdc: null },
      };
      return res.json(response);
    }
    console.error('Status error:', error);
    res.status(500).json({ error: 'Failed to get status' });
  }
});

/**
 * GET /api/config - Get current configuration
 */
app.get('/api/config', requireAnyCapability('settings'), async (_req, res) => {
  try {
    const state = await loadState();
    res.json({
      configured: state.configured,
      config: state.data,
    });
  } catch (error) {
    if (error instanceof SavedStateError) {
      return res.status(409).json({
        error: 'Saved setup could not be read. It has not been changed.',
      });
    }
    console.error('Config error:', error);
    res.status(500).json({ error: 'Failed to get config' });
  }
});


/**
 * GET /api/env - Host environment variables relevant to the UI
 */
app.get('/api/env', requireAnyCapability('setup', 'settings'), (_req, res) => {
  res.json({
    HOST_OS: process.env.HOST_OS || null,
    STRATUM_HOST: process.env.STRATUM_HOST || null,
    ENABLE_REGTEST: isRegtestEnabled(),
  });
});

// Read once at startup: /api/version is public, so it must not start a git
// process per request.
const BUILD_INFO = readBuildInfo(process.env, __dirname);

/**
 * GET /api/version - The sv2-ui build and the sv2-apps images it selects.
 * Public, so an operator who cannot log in can still report the version. The
 * public index.html names the content-hashed bundle, which identifies the
 * build without a session anyway.
 */
app.get('/api/version', (_req, res) => {
  const info: VersionInfo = {
    ...BUILD_INFO,
    sv2AppsVersions: getSv2AppsVersions(),
  };
  res.json(info);
});

function sendTelegramError(res: express.Response, error: unknown): void {
  if (error instanceof TelegramConfigError) {
    res.status(400).json({ success: false, error: error.message });
    return;
  }

  if (error instanceof TelegramApiError) {
    res.status(error.statusCode).json({ success: false, error: error.message });
    return;
  }

  console.error(
    'Telegram settings error:',
    error instanceof Error ? error.message : 'Unknown error'
  );
  res.status(500).json({ success: false, error: 'Telegram settings could not be updated' });
}

/**
 * Telegram notifications.
 *
 * The bot token and chat ID are stored only in CONFIG_DIR/telegram.json and
 * are never included in an API response.
 */
app.get('/api/telegram', async (_req, res) => {
  try {
    res.json(await telegramService.getSettings());
  } catch (error) {
    sendTelegramError(res, error);
  }
});

app.post('/api/telegram/connect', async (req, res) => {
  try {
    if (!isJsonObject(req.body) || typeof req.body.botToken !== 'string') {
      throw new TelegramConfigError('A Telegram bot token is required');
    }

    res.json(await telegramService.connectBot(req.body.botToken));
  } catch (error) {
    sendTelegramError(res, error);
  }
});

app.post('/api/telegram/pair', async (_req, res) => {
  try {
    res.json(await telegramService.pairChat());
  } catch (error) {
    sendTelegramError(res, error);
  }
});

app.patch('/api/telegram', async (req, res) => {
  try {
    if (!isJsonObject(req.body)) {
      throw new TelegramConfigError('Telegram settings must be a JSON object');
    }

    res.json(await telegramService.updateSettings(req.body as TelegramSettingsUpdate));
  } catch (error) {
    sendTelegramError(res, error);
  }
});

app.post('/api/telegram/test', async (_req, res) => {
  try {
    await telegramService.sendTestMessage();
    res.json({ success: true });
  } catch (error) {
    sendTelegramError(res, error);
  }
});

app.delete('/api/telegram', async (_req, res) => {
  try {
    res.json(await telegramService.disconnect());
  } catch (error) {
    sendTelegramError(res, error);
  }
});

/**
 * GET /api/miner-telemetry/suggestion - LAN subnet to prefill for miner telemetry
 */
app.get('/api/miner-telemetry/suggestion', requireAnyCapability('setup', 'settings'), async (_req, res) => {
  const address = await detectHostLanAddress();
  res.json({ cidr: minerTelemetryCidrForAddress(address) || null });
});

/**
 * POST /api/validate/bitcoin-socket - Check if a Bitcoin Core IPC socket is listening
 */
app.post('/api/validate/bitcoin-socket', requireAnyCapability('setup', 'settings'), async (req, res) => {
  const { socket_path } = req.body;
  if (!socket_path || typeof socket_path !== 'string') {
    return res.status(400).json({ valid: false, error: 'socket_path is required' });
  }

  const resolved = expandHomePath(socket_path);
  const result = await probeBitcoinSocketWithDocker(resolved);
  return res.json(result);
});

/**
 * POST /api/validate/bitcoin-rpc - Auto-discover Bitcoin Core RPC nodes
 */
app.get('/api/validate/bitcoin-rpc', requireAnyCapability('setup', 'settings'), async (_req, res) => {
  const results = await autoDiscoverBitcoinRpc();
  return res.json(results);
});

/**
 * POST /api/validate/bitcoin-version - Read a node's version for the wizard,
 * through the same check every start runs, so the two can't disagree. Discovery
 * above only looks in the default data directories, which isn't enough here.
 */
app.post('/api/validate/bitcoin-version', requireAnyCapability('setup', 'settings'), async (req, res) => {
  const { os, network, customDataDir, socket_path } = isJsonObject(req.body) ? req.body : {} as Record<string, unknown>;

  if (
    typeof os !== 'string' || !Object.hasOwn(DEFAULT_BITCOIN_PATHS, os) ||
    !isValidBitcoinNetwork(network) ||
    typeof socket_path !== 'string' || socket_path.length === 0 ||
    (customDataDir !== undefined && typeof customDataDir !== 'string')
  ) {
    return res.status(400).json({ error: 'os, network and socket_path are required' });
  }

  const check = await checkNodeBitcoinCoreVersion({
    mode: 'jd',
    bitcoin: {
      core_version: null,
      os: os as OperatingSystem,
      network,
      customDataDir: customDataDir ?? '',
      socket_path,
    },
  } as SetupData);

  if (check.kind === 'refused') {
    console.warn(check.detail);
  }

  return res.json(toVersionCheckResponse(check));
});

async function getBitcoinSocketStartupError(data: SetupData): Promise<string | null> {
  if (data.mode !== 'jd' || !data.bitcoin) {
    return null;
  }

  const resolved = expandHomePath(data.bitcoin.socket_path);
  const result = await probeBitcoinSocketWithDocker(resolved);
  return result.valid ? null : result.error;
}

function checkNodeBitcoinCoreVersion(data: SetupData): Promise<BitcoinCoreVersionCheck> {
  return checkBitcoinCoreVersion(data, {
    readNodeVersion: (dataDir, network) => probeBitcoinRpcWithDocker(expandHomePath(dataDir), network),
    getSocketError: getBitcoinSocketStartupError,
  });
}

type ReadyServiceConfig = Extract<PreparedServiceConfig, { kind: 'ready' }>;

/**
 * Apply the node's Bitcoin Core version to a manual start, or say why mining
 * cannot start. Generated files are built from the saved version, so a
 * corrected version has to be prepared again before the stack starts.
 */
async function applyNodeBitcoinCoreVersion(
  prepared: ReadyServiceConfig,
): Promise<{ kind: 'ready'; prepared: ReadyServiceConfig } | { kind: 'refused'; error: string }> {
  const check = await checkNodeBitcoinCoreVersion(prepared.data);

  switch (check.kind) {
    case 'confirmed':
      return { kind: 'ready', prepared };
    case 'corrected': {
      console.log(`Bitcoin Core version changed from ${check.from ?? 'unset'} to ${check.to}.`);
      const corrected = prepareServiceConfig(check.data, { logFailure: true });
      return corrected.kind === 'ready'
        ? { kind: 'ready', prepared: corrected }
        : {
          kind: 'refused',
          error: corrected.issues[0]?.message ?? 'Review your setup before starting mining.',
        };
    }
    case 'node-starting':
      return { kind: 'refused', error: 'Bitcoin Core is still starting. Try again in a moment.' };
    case 'node-unavailable':
      return { kind: 'refused', error: check.error };
    case 'refused':
      console.warn(check.detail);
      return { kind: 'refused', error: check.issue.message };
  }
}

/**
 * PUT /api/config - Update configuration and restart with new values
 */
app.put('/api/config', requireAnyCapability('settings'), async (req, res) => {
  if (!beginStackOperation('manual')) {
    return res.status(409).json(stackBusyResponse());
  }

  try {
    if (!isJsonObject(req.body)) {
      return res.status(400).json({ success: false, error: 'Configuration update must be a JSON object' });
    }

    const state = await loadState();

    if (!state.configured || !state.data) {
      return res.status(400).json({ success: false, error: 'No configuration to update' });
    }

    const updates = req.body as Partial<SetupData>;
    const currentData = state.data;
    const newData: SetupData = normalizeSetupData({
      ...currentData,
      ...updates,
      mode: updates.mode ?? currentData.mode,
      miningMode: updates.miningMode ?? currentData.miningMode,
      pool: updates.pool ?? currentData.pool,
      bitcoin: updates.bitcoin ?? currentData.bitcoin,
      jdc: updates.jdc ?? currentData.jdc,
      translator: updates.translator ?? currentData.translator,
    });

    const setupValidationError = getSetupValidationError(newData);
    if (setupValidationError) {
      return res.status(400).json({ success: false, error: setupValidationError });
    }

    const prepared = prepareServiceConfig(newData, { logFailure: true });
    if (prepared.kind !== 'ready') {
      return res.status(400).json({
        success: false,
        error: prepared.issues[0]?.message ?? 'Review your setup before starting mining.',
      });
    }

    await ensureDockerAvailable();

    const bitcoinSocketError = await getBitcoinSocketStartupError(prepared.data);
    if (bitcoinSocketError) {
      return res.status(400).json({ success: false, error: bitcoinSocketError });
    }

    const versioned = await applyNodeBitcoinCoreVersion(prepared);
    if (versioned.kind !== 'ready') {
      return res.status(400).json({ success: false, error: versioned.error });
    }

    await reconcileAndStartStack(versioned.prepared);

    const response: SetupResponse = { success: true };
    res.json(response);
  } catch (error) {
    if (error instanceof SavedStateError) {
      return res.status(409).json({ success: false, error: 'Saved setup could not be read. It has not been changed.' });
    }
    console.error('Config update error:', error);
    const response: SetupResponse = {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to update config',
    };
    res.status(500).json(response);
  } finally {
    finishStackOperation('manual');
  }
});

/**
 * GET /api/logs/diagnostics - Get collated log diagnostics for the deployed stack
 */
app.get('/api/logs/diagnostics', requireAnyCapability('diagnostics'), async (_req, res) => {
  try {
    const state = await loadState();
    const response = await getLogDiagnostics(state.mode, state.configured);
    res.json(response);
  } catch (error) {
    console.error('Log diagnostics error:', error);
    res.status(500).json({ error: 'Failed to get log diagnostics' });
  }
});

/**
 * GET /api/logs/raw - Get raw collated log lines for the deployed stack
 * Query params:
 *   ?tail=N  max lines per container (default 200, capped at 500)
 */
app.get('/api/logs/raw', requireAnyCapability('logs'), async (req, res) => {
  try {
    const state = await loadState();
    const tailParam = parseInt(req.query.tail as string, 10);
    const tail = Number.isFinite(tailParam) ? Math.min(Math.max(tailParam, 1), 500) : 200;
    // Pass the tail as a value, never wrapped in a fresh closure: snapshot
    // coalescing keys on (provider, mode, tail), so a per-request wrapper
    // would give this most-polled route its own Docker read every time.
    const lines = await readCollatedLogLines(state.mode, readContainerLogs, tail);

    res.json({
      configured: state.configured,
      mode: state.mode,
      generatedAt: new Date().toISOString(),
      streams: getLogStreams(state.mode),
      lines,
    });
  } catch (error) {
    console.error('Raw logs error:', error);
    res.status(500).json({ error: 'Failed to get container logs' });
  }
});

/**
 * GET /api/logs/download - Stream the retained container log history as a
 * plain-text attachment. Unlike the JSON routes this never materializes the
 * full history: lines are demuxed as each docker stream produces them, the
 * response is capped per container (CONTAINER_LOG_EXPORT_MAX_BYTES) with a
 * truncation marker, and the client saves the streamed body as a single file.
 *
 * Every container is read concurrently and the results are interleaved by
 * timestamp, so the export preserves the order of events across containers.
 * The previous client-side download sorted lines from all containers together
 * and lost that; here each container is already in time order, so only one
 * line per container is held back while merging. Every line carries its own
 * `[container]` tag, so the file needs no per-container section headers.
 */
app.get('/api/logs/download', requireAnyCapability('logs'), async (_req, res) => {
  try {
    const state = await loadState();
    const containers = getLogStreams(state.mode).flatMap((stream) => stream.containers);
    if (containers.length === 0) {
      return res.status(404).json({ error: 'No log streams configured' });
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="sv2-logs-${stamp}.txt"`);
    res.write(`# sv2-logs exported ${new Date().toISOString()}\n`);

    const writer = createMergedLogWriter(
      {
        write: (text) => res.write(text),
        onDrain: (resume) => res.on('drain', resume),
        onClose: (stop) => res.once('close', stop),
      },
      containers
    );

    // Started together, not one after another: a container's history can be
    // far longer than the other's, and reading them in sequence would put all
    // of one before any of the other.
    await Promise.all(
      containers.map(async (container) => {
        try {
          await streamContainerLogText(container, {
            maxBytes: CONTAINER_LOG_EXPORT_MAX_BYTES,
            sink: writer.sinkFor(container),
          });
          writer.finish(container);
        } catch (error) {
          // Downloads are best-effort: report what could not be read and keep
          // the export going for the remaining containers.
          const missing = isMissingContainerError(error);
          if (!missing) {
            console.error('Log download error:', error);
          }
          writer.fail(container, missing ? 'container is not running' : 'log read failed');
        }
      })
    );

    // Resolves once every container has finished and everything queued behind
    // them has been written.
    await writer.completed();

    if (!res.writableEnded) {
      res.end();
    }
  } catch (error) {
    console.error('Log download error:', error);
    if (res.headersSent) {
      res.end();
    } else {
      res.status(500).json({ error: 'Failed to export container logs' });
    }
  }
});

/**
 * POST /api/setup - Configure and start the stack
 */
app.post('/api/setup', requireAnyCapability('setup', 'settings'), async (req, res) => {
  if (!beginStackOperation('manual')) {
    return res.status(409).json(stackBusyResponse());
  }

  try {
    if (!isJsonObject(req.body)) {
      return res.status(400).json({ success: false, error: 'Setup configuration must be a JSON object' });
    }

    // Never allow a new setup submission to silently replace unreadable saved
    // data. Reset is an explicit, intentional recovery action.
    await loadState();

    const data = normalizeSetupData(req.body as unknown as SetupData);

    const setupValidationError = getSetupValidationError(data);
    if (setupValidationError) {
      return res.status(400).json({ success: false, error: setupValidationError });
    }

    const prepared = prepareServiceConfig(data, { logFailure: true });
    if (prepared.kind !== 'ready') {
      return res.status(400).json({
        success: false,
        error: prepared.issues[0]?.message ?? 'Review your setup before starting mining.',
      });
    }

    await ensureDockerAvailable();

    const bitcoinSocketError = await getBitcoinSocketStartupError(prepared.data);
    if (bitcoinSocketError) {
      return res.status(400).json({ success: false, error: bitcoinSocketError });
    }

    const versioned = await applyNodeBitcoinCoreVersion(prepared);
    if (versioned.kind !== 'ready') {
      return res.status(400).json({ success: false, error: versioned.error });
    }

    await reconcileAndStartStack(versioned.prepared);

    const response: SetupResponse = { success: true };
    res.json(response);
  } catch (error) {
    if (error instanceof SavedStateError) {
      return res.status(409).json({ success: false, error: 'Saved setup could not be read. It has not been changed.' });
    }
    console.error('Setup error:', error);
    const response: SetupResponse = {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
    res.status(500).json(response);
  } finally {
    finishStackOperation('manual');
  }
});

/**
 * POST /api/stop - Stop the stack
 */
app.post('/api/stop', requireAnyCapability('lifecycle'), async (_req, res) => {
  if (!beginStackOperation('manual')) {
    return res.status(409).json(stackBusyResponse());
  }

  try {
    try {
      const state = await loadState();
      if (state.configured && state.data) await saveState(state.data, false);
    } catch (error) {
      if (!(error instanceof SavedStateError)) throw error;
      console.error('Saved setup error while stopping services:', error.message);
    }

    await stopStack();
    res.json({ success: true });
  } catch (error) {
    console.error('Stop error:', error);
    res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Failed to stop stack' });
  } finally {
    finishStackOperation('manual');
  }
});

/**
 * POST /api/restart - Restart the stack
 */
app.post('/api/restart', requireAnyCapability('lifecycle'), async (_req, res) => {
  if (!beginStackOperation('manual')) {
    return res.status(409).json(stackBusyResponse());
  }

  try {
    const state = await loadState();
    if (!state.configured || !state.data) {
      return res.status(400).json({ success: false, error: 'Not configured' });
    }

    const data = normalizeSetupData(state.data);

    const setupValidationError = getSetupValidationError(data);
    if (setupValidationError) {
      return res.status(400).json({ success: false, error: setupValidationError });
    }

    const prepared = prepareServiceConfig(data, { logFailure: true });
    if (prepared.kind !== 'ready') {
      return res.status(400).json({
        success: false,
        error: prepared.issues[0]?.message ?? 'Review your setup before starting mining.',
      });
    }

    await ensureDockerAvailable();

    const bitcoinSocketError = await getBitcoinSocketStartupError(prepared.data);
    if (bitcoinSocketError) {
      return res.status(400).json({ success: false, error: bitcoinSocketError });
    }

    const versioned = await applyNodeBitcoinCoreVersion(prepared);
    if (versioned.kind !== 'ready') {
      return res.status(400).json({ success: false, error: versioned.error });
    }

    await reconcileAndStartStack(versioned.prepared);

    res.json({ success: true });
  } catch (error) {
    if (error instanceof SavedStateError) {
      return res.status(409).json({ success: false, error: 'Saved setup could not be read. It has not been changed.' });
    }
    console.error('Restart error:', error);
    res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Failed to restart stack' });
  } finally {
    finishStackOperation('manual');
  }
});

/**
 * POST /api/reset - Reset configuration (stop containers and delete config).
 *
 * Reset deletes the administrator credential, after which first-run setup
 * accepts a new password from anyone. A session alone must therefore not
 * authorize it: when a credential exists the caller has to supply the current
 * password or the recovery key. Both are checked against one bounded attempt
 * budget so a session cannot be used to grind the password through this route.
 *
 * A credential managed by the host survives the reset, and the caller still has
 * to supply its password.
 */
app.post('/api/reset', requireAnyCapability('setup'), async (req, res) => {
  const giveAttemptBack = admitOrReject(resetAttempts, res);
  if (!giveAttemptBack) return;

  if (!beginStackOperation('manual')) {
    giveAttemptBack();
    return res.status(409).json(stackBusyResponse());
  }

  try {
    const credential = await loadCredential(CREDENTIAL_FILE);
    if (!credential && credentialManagedExternally) {
      // First-run setup stays closed here, so a missing file does not mean there
      // is no owner secret: it only means the secret cannot be checked.
      giveAttemptBack();
      return res.status(409).json({
        error: 'The admin credential is missing. Restart sv2-ui from your host platform to restore it.',
      });
    }
    // With no credential there is no owner secret to check, and first-run setup
    // already accepts a password from anyone who can reach the UI.
    if (credential) {
      const body = isJsonObject(req.body) ? req.body : {};
      const currentPassword = typeof body.currentPassword === 'string' && body.currentPassword.length > 0
        ? body.currentPassword
        : undefined;
      const recoveryKey = typeof body.recoveryKey === 'string' && body.recoveryKey.length > 0
        ? body.recoveryKey
        : undefined;
      if (currentPassword === undefined && recoveryKey === undefined) {
        giveAttemptBack();
        return res.status(400).json({ error: 'A current password or recovery key is required.' });
      }
      const authorized = currentPassword !== undefined
        ? await verifyPassword(currentPassword, credential)
        : recoveryKey !== undefined && await verifyRecoveryKey(recoveryKey, credential);
      if (!authorized) {
        return res.status(401).json({ error: 'Current password or recovery key is incorrect.' });
      }
    }
    giveAttemptBack();

    // Stop containers first
    await stopStack();
    // Reset is the explicit recovery action, including for unreadable setup.
    // A host-provisioned credential is owned by the host and only rewritten on
    // startup, so deleting it here would lock the operator out until restart.
    await Promise.all([
      fs.rm(STATE_FILE, { recursive: true, force: true }),
      ...(credentialManagedExternally
        ? []
        : [fs.rm(CREDENTIAL_FILE, { recursive: true, force: true })]),
      fs.rm(path.join(CONFIG_DIR, 'translator.toml'), { recursive: true, force: true }),
      fs.rm(path.join(CONFIG_DIR, 'jdc.toml'), { recursive: true, force: true }),
      // The bot token and paired chat belong to whoever set this up. Left
      // behind, that chat would keep receiving alerts about the next setup.
      telegramService.disconnect(),
    ]);

    if (!credentialManagedExternally) {
      // The credential is gone, so every existing session is now unbacked.
      sessions.destroyAll();
    }

    res.json({ success: true });
  } catch (error) {
    giveAttemptBack();
    if (error instanceof CredentialError) {
      return res.status(500).json({ success: false, error: 'Stored credential could not be read.' });
    }
    console.error('Reset error:', error);
    res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Failed to reset configuration' });
  } finally {
    finishStackOperation('manual');
  }
});

/**
 * Get the URL for connecting to a container's API.
 * Uses container name on sv2-network (Docker) or localhost (development).
 */
function getContainerUrl(containerName: string, port: number): string {
  // In Docker, containers are on sv2-network and can be reached by name
  // In development, containers expose ports on localhost
  // Try container name first (works when sv2-ui is on sv2-network)
  // The container name is the hostname on the Docker network
  return process.env.NODE_ENV === 'production'
    ? `http://${containerName}:${port}`
    : `http://localhost:${port}`;
}

type MonitoringGlobal = {
  sv1_clients?: { total_clients: number; total_hashrate: number } | null;
  sv2_clients?: {
    total_clients: number;
    total_channels: number;
    total_hashrate: number;
  } | null;
};

type MonitoringServerChannel = {
  channel_id: number;
  user_identity: string;
  best_diff: number;
  blocks_found: number;
  shares_submitted: number;
  shares_rejected: number;
};

type MonitoringChannelsPage<T> = {
  total_extended: number;
  total_standard: number;
  extended_channels: T[];
  standard_channels: T[];
};

type MonitoringClient = {
  client_id: number;
  client_kind?: string;
};

type MonitoringSv1Client = {
  channel_id?: number | null;
  sv1_username?: string;
};

type MonitoringItemsPage<T> = {
  total: number;
  items: T[];
};

type TaggedMonitoringChannel<T> = {
  kind: 'extended' | 'standard';
  channel: T;
};

type MonitoringMiningChannel = {
  channel_id: number;
  user_identity: string;
  best_diff: number;
  blocks_found: number;
};

// Same cap as the Bitcoin RPC probe: monitoring responses are untrusted input.
const MAX_MONITORING_RESPONSE_BYTES = 1024 * 1024;
// JD mode reads channels per downstream client. Anyone who can reach the JDC
// can open connections, so bound both the fan-out and the parallelism.
const MAX_TELEGRAM_MONITORED_CLIENTS = 200;
let warnedAboutTelegramClientLimit = false;
// Bounds for one whole activity snapshot, across every monitoring request it
// makes: total items read, and total time. Hitting either skips the round.
const TELEGRAM_SNAPSHOT_MAX_ITEMS = MAX_MONITORING_ITEMS;
const TELEGRAM_SNAPSHOT_TIMEOUT_MS = 20_000;
const TELEGRAM_MONITORING_CONCURRENCY = 4;

/** Shared limits for every monitoring request made by one snapshot. */
type MonitoringReadContext = {
  signal: AbortSignal;
  budget: MonitoringBudget;
};

async function fetchMonitoringJson<T>(
  url: string,
  context: MonitoringReadContext,
): Promise<T | null> {
  if (context.signal.aborted || context.budget.remainingItems < 0) return null;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.any([AbortSignal.timeout(5000), context.signal]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    return await readJsonWithLimit(response, MAX_MONITORING_RESPONSE_BYTES) as T;
  } catch {
    return null;
  }
}

function combineMonitoringChannelPage<T>(
  page: MonitoringChannelsPage<T>,
): {
  items: TaggedMonitoringChannel<T>[];
  total: number;
} | null {
  if (
    !isJsonObject(page) ||
    !Array.isArray(page.extended_channels) ||
    !Array.isArray(page.standard_channels)
  ) {
    return null;
  }

  return {
    items: [
      ...page.extended_channels.map((channel) => ({
        kind: 'extended' as const,
        channel,
      })),
      ...page.standard_channels.map((channel) => ({
        kind: 'standard' as const,
        channel,
      })),
    ],
    total: Math.max(page.total_extended, page.total_standard),
  };
}

async function fetchAllMonitoringChannels<T>(
  endpoint: string,
  context: MonitoringReadContext,
): Promise<TaggedMonitoringChannel<T>[] | null> {
  return collectPaginatedMonitoringItems(async (offset, limit) => {
    const page = await fetchMonitoringJson<MonitoringChannelsPage<T>>(
      `${endpoint}?offset=${offset}&limit=${limit}`,
      context,
    );
    return page ? combineMonitoringChannelPage(page) : null;
  }, undefined, undefined, context.budget);
}

async function fetchAllMonitoringItems<T>(
  endpoint: string,
  context: MonitoringReadContext,
): Promise<T[] | null> {
  return collectPaginatedMonitoringItems(async (offset, limit) => {
    const page = await fetchMonitoringJson<MonitoringItemsPage<T>>(
      `${endpoint}?offset=${offset}&limit=${limit}`,
      context,
    );
    return isJsonObject(page) ? { items: page.items, total: page.total } : null;
  }, undefined, undefined, context.budget);
}

function sumShareCounter(
  channels: TaggedMonitoringChannel<MonitoringServerChannel>[] | null,
  field: 'shares_submitted' | 'shares_rejected',
): number | null {
  if (!channels) return null;
  let total = 0;
  for (const { channel } of channels) {
    const value = isJsonObject(channel) ? channel[field] : undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    total += value;
  }
  return total;
}

async function getTelegramActivitySnapshot(): Promise<TelegramActivitySnapshot> {
  const status = await getCurrentStatus();
  const translatorRestarting = isTelegramTranslatorRestarting(status);

  if (translatorRestarting || !status.running || !status.mode) {
    return {
      unavailable: translatorRestarting || status.dockerError !== null,
      dockerUnreachable: status.dockerError !== null,
      running: false,
      poolName: status.poolName,
      activePoolIndex: status.activePoolIndex,
      hashrate: null,
      workers: null,
      sharesSubmitted: null,
      sharesRejected: null,
      channels: null,
    };
  }

  const isJdMode = status.mode === 'jd';
  const translatorUrl = `${getContainerUrl('sv2-translator', TRANSLATOR_MONITORING_PORT)}/api/v1`;
  const jdcUrl = `${getContainerUrl('sv2-jdc', JDC_MONITORING_PORT)}/api/v1`;
  const context: MonitoringReadContext = {
    signal: AbortSignal.timeout(TELEGRAM_SNAPSHOT_TIMEOUT_MS),
    budget: { remainingItems: TELEGRAM_SNAPSHOT_MAX_ITEMS },
  };
  // SV1 miners always go through the translator, in JD mode too: its upstream
  // channels hold their blocks and best difficulty. Reading them there rather
  // than from JDC's translator_proxy client keeps each block counted once.
  const [
    translatorGlobal,
    translatorChannels,
    sv1Clients,
    jdcGlobal,
    jdcServerChannels,
    jdcClients,
  ] = await Promise.all([
    fetchMonitoringJson<MonitoringGlobal>(`${translatorUrl}/global`, context),
    fetchAllMonitoringChannels<MonitoringServerChannel>(`${translatorUrl}/server/channels`, context),
    fetchAllMonitoringItems<MonitoringSv1Client>(`${translatorUrl}/sv1/clients`, context),
    isJdMode
      ? fetchMonitoringJson<MonitoringGlobal>(`${jdcUrl}/global`, context)
      : Promise.resolve(null),
    isJdMode
      ? fetchAllMonitoringChannels<MonitoringServerChannel>(`${jdcUrl}/server/channels`, context)
      : Promise.resolve(null),
    isJdMode
      ? fetchAllMonitoringItems<MonitoringClient>(`${jdcUrl}/clients`, context)
      : Promise.resolve(null),
  ]);

  const global = isJdMode ? jdcGlobal : translatorGlobal;
  const clients = isJdMode ? global?.sv2_clients : global?.sv1_clients;
  const serverChannels = isJdMode ? jdcServerChannels : translatorChannels;

  let sv1Channels: TelegramMiningChannel[] | null = null;
  if (translatorChannels && sv1Clients) {
    const singleMinerChannelIds = getSingleMinerChannelIds(sv1Clients);
    sv1Channels = translatorChannels.flatMap(({ kind, channel }) => (
      toTelegramMiningChannel(
        'translator:server',
        kind,
        channel,
        status.translatorAggregatesChannels === false &&
          singleMinerChannelIds.has(channel.channel_id),
      ) ?? []
    ));
  }

  // SV2 miners connected straight to JDC. The translator_proxy client is the
  // translator itself, already covered above.
  let directSv2Channels: TelegramMiningChannel[] | null = isJdMode ? null : [];
  const clientIdsAreValid = jdcClients?.every((client) =>
    isJsonObject(client) && Number.isSafeInteger(client.client_id) && client.client_id >= 0
  ) ?? false;

  // Above the limit, block-found and best-difficulty alerts pause; say so
  // once instead of every check.
  const overClientLimit = (jdcClients?.length ?? 0) > MAX_TELEGRAM_MONITORED_CLIENTS;
  if (overClientLimit && !warnedAboutTelegramClientLimit) {
    console.warn(
      `Telegram alerts: more than ${MAX_TELEGRAM_MONITORED_CLIENTS} SV2 clients are connected to JDC; block-found and best-difficulty alerts are paused.`,
    );
  }
  warnedAboutTelegramClientLimit = overClientLimit;

  const minerClients = jdcClients && clientIdsAreValid
    ? jdcClients.filter((client) => client.client_kind !== 'translator_proxy')
    : null;

  if (minerClients && !overClientLimit) {
    const downstreamResponses = await mapWithConcurrency(
      minerClients,
      TELEGRAM_MONITORING_CONCURRENCY,
      async (client) => ({
        clientId: client.client_id,
        channels: await fetchAllMonitoringChannels<MonitoringMiningChannel>(
          `${jdcUrl}/clients/${client.client_id}/channels`,
          context,
        ),
      }),
    );

    // All or nothing. The fetches never throw (a failure comes back as null),
    // and a partial list would drop the missing clients' channels from the
    // previous state, so a block found on them next round would be missed.
    // Skipping one round is the safer trade.
    if (downstreamResponses.every((response) => response.channels !== null)) {
      directSv2Channels = downstreamResponses.flatMap(({ clientId, channels }) => {
        if (!channels) return [];
        return channels.flatMap(({ kind, channel }) => (
          toTelegramMiningChannel(`jdc:${clientId}`, kind, channel, true) ?? []
        ));
      });
    }
  }

  const miningChannels = sv1Channels && directSv2Channels
    ? [...directSv2Channels, ...sv1Channels]
    : null;

  // Named like the dashboard's worker table: SV1 username, SV2 channel identity.
  const workerNames = sv1Clients && directSv2Channels
    ? [
        ...directSv2Channels.map((channel) => channel.userIdentity ?? ''),
        ...sv1Clients.map((client) => (
          isJsonObject(client) && typeof client.sv1_username === 'string' ? client.sv1_username : ''
        )),
      ]
    : null;

  // A snapshot that ran out of time or items is incomplete. Report it as
  // unknown so the round is skipped instead of comparing partial data.
  if (context.signal.aborted || context.budget.remainingItems < 0) {
    console.warn('Telegram activity check skipped: monitoring data exceeded the time or size limit.');
    return {
      unavailable: true,
      running: true,
      poolName: status.poolName,
      activePoolIndex: status.activePoolIndex,
      hashrate: null,
      workers: null,
      sharesSubmitted: null,
      sharesRejected: null,
      channels: null,
    };
  }

  return {
    running: true,
    mode: status.mode,
    poolName: status.poolName,
    soloFallback: status.soloFallback,
    // Same key as the dashboard's Best Difficulty tile (mode + active pool,
    // or mode alone when active-pool diagnostics are unavailable).
    recordKey: status.poolName
      ? `${status.mode}:${status.poolName}`
      : !status.capabilities.diagnostics
        ? status.mode
        : null,
    stackId: getTelegramStackId(isJdMode, status.containers),
    activePoolIndex: status.activePoolIndex,
    hashrate: getTelegramHashrate(
      sv1Clients,
      isJdMode ? minerClients : [],
      clients?.total_hashrate,
    ),
    workers: getTelegramWorkerCount(
      isJdMode,
      translatorGlobal?.sv1_clients?.total_clients,
      directSv2Channels?.length ?? null,
    ),
    activeWorkers: getTelegramActiveWorkers(sv1Clients, directSv2Channels?.length ?? null),
    workerNames,
    sharesSubmitted: sumShareCounter(serverChannels, 'shares_submitted'),
    sharesRejected: sumShareCounter(serverChannels, 'shares_rejected'),
    channels: miningChannels,
  };
}

/**
 * Proxy requests to Translator monitoring API
 * This avoids CORS issues when the frontend is served from a different port
 * /translator-api/v1/global -> http://sv2-translator:9092/api/v1/global
 */
app.use('/translator-api', async (req, res) => {
  const targetUrl = `${getContainerUrl('sv2-translator', TRANSLATOR_MONITORING_PORT)}/api${req.url}`;
  try {
    const response = await fetch(targetUrl, {
      method: req.method,
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    const data = await response.text();
    res.status(response.status).set('Content-Type', response.headers.get('Content-Type') || 'application/json').send(data);
  } catch {
    res.status(502).json({ error: 'Cannot connect to Translator monitoring API' });
  }
});

/**
 * Proxy requests to JDC monitoring API
 * /jdc-api/v1/global -> http://sv2-jdc:9091/api/v1/global
 */
app.use('/jdc-api', async (req, res) => {
  const targetUrl = `${getContainerUrl('sv2-jdc', JDC_MONITORING_PORT)}/api${req.url}`;
  try {
    const response = await fetch(targetUrl, {
      method: req.method,
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    const data = await response.text();
    res.status(response.status).set('Content-Type', response.headers.get('Content-Type') || 'application/json').send(data);
  } catch {
    res.status(502).json({ error: 'Cannot connect to JDC monitoring API' });
  }
});

/**
 * SPA fallback - serve index.html for client-side routing
 */
app.get('*', (_req, res) => {
  res.sendFile(path.join(UI_DIR, 'index.html'));
});

/**
 * JD mode only: restart a Translator that stopped while JDC keeps running,
 * without touching JDC. Runs more often than the auto-start reconciler so
 * SV1 firmware reconnects within seconds after JDC switches pools, and only
 * takes the stack lock when it actually restarts the Translator.
 */
async function recoverTranslator(): Promise<void> {
  if (translatorRecoveryCheckRunning || stackBusyReason || isShuttingDown) return;
  translatorRecoveryCheckRunning = true;

  try {
    const state = await loadState();
    if (!state.configured || !state.data || !state.shouldBeRunning || state.mode !== 'jd') {
      translatorRecovery.observe({ kind: 'not-applicable' }, Date.now());
      return;
    }

    const containers = await getStackStatus('jd');
    if (isStackRunning('jd', containers)) {
      translatorRecovery.observe({ kind: 'up' }, Date.now());
      return;
    }
    if (!isOnlyTranslatorStopped('jd', containers)) {
      // JDC is down too: the auto-start reconciler restarts the whole stack.
      translatorRecovery.observe({ kind: 'not-applicable' }, Date.now());
      return;
    }

    // JDC listens for downstreams once it has an upstream or mines solo.
    const pools = configuredPools(state.data);
    const jdcHasUpstream = state.data.miningMode === 'solo' || (pools.length > 0 && (
      await activePoolTracker.getActivePool('jdc', pools) !== null ||
      activePoolTracker.isSoloFallback('jdc', pools)
    ));
    translatorRecovery.observe({ kind: 'down', jdcHasUpstream }, Date.now());
    if (!translatorRecovery.restartDue()) return;

    // Setup review and configuration drift need the full restart path.
    const prepared = prepareServiceConfig(state.data, { logFailure: false });
    if (prepared.kind !== 'ready') return;
    if ((await getServiceConfigDrift(prepared.files, CONFIG_DIR)).length > 0) return;

    // The Translator's logs decide whether another restart helps: a diagnosed
    // failure would exit again with the same error, and each attempt removes
    // the container, so Docker deletes the logs that explain it — blinking
    // the banner while the evidence disappears. Only the Translator is
    // removed here, so JDC's diagnoses must not pace this restart. Read
    // failures are not a diagnosis; restarting on them matches the
    // auto-start reconciler.
    let decision: DiagnosisRetryDecision;
    try {
      const translatorLines = (await readCollatedLogLines('jd')).filter(
        (line) => line.container === 'translator'
      );
      decision = evaluateDiagnosisPolicy(translatorLines, 'jd');
    } catch {
      decision = { action: 'proceed', codes: [] };
    }
    const gate = translatorRecovery.gateRestart(decision);
    if (gate.message) console.log(gate.message);
    if (!gate.allowed) return;

    if (!beginStackOperation('translator-restart')) return;
    try {
      // A manual stop or restart may have finished since the check above.
      if (!isOnlyTranslatorStopped('jd', await getStackStatus('jd'))) return;

      translatorRecovery.recordRestart();
      console.log('Translator recovery: Translator stopped while JDC is running. Restarting Translator only...');
      await restartTranslator(prepared.data, CONFIG_DIR);
      console.log('Translator recovery: Translator restarted');
    } catch (error) {
      console.error('Translator recovery: restart failed:', error);
    } finally {
      finishStackOperation('translator-restart');
    }
  } catch {
    // Docker or saved-state problems are reported by the auto-start reconciler.
  } finally {
    translatorRecoveryCheckRunning = false;
  }
}

async function pollTelegramNotifications(): Promise<void> {
  try {
    await telegramService.poll(getTelegramActivitySnapshot);
  } catch (error) {
    console.warn(
      'Telegram notification check failed:',
      error instanceof Error ? error.message : 'Unknown error'
    );
  }
}

async function startServer(): Promise<void> {
  // Provision/sync any host-supplied admin password before opening the HTTP
  // socket so there is never an unclaimed first-visit window.
  try {
    const hostPassword = await resolveHostAdminPassword(process.env);
    if (hostPassword !== null) {
      credentialManagedExternally = true;
      const { updated } = await syncHostProvisionedCredential(CREDENTIAL_FILE, hostPassword);
      // Clear the plaintext env var after hashing so it is not retained in process.env.
      delete process.env.SV2_UI_ADMIN_PASSWORD;
      console.log(
        updated
          ? 'Admin credential provisioned from host environment.'
          : 'Admin credential verified against host environment.',
      );
    }
  } catch (error) {
    if (error instanceof CredentialError) {
      console.error(`Admin credential error: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }

  const httpServer = app.listen(PORT, () => {
    const addr = httpServer.address();
    const listenPort = typeof addr === 'object' && addr ? addr.port : PORT;
    const dockerConnection = getDockerConnectionInfo();

    console.log(`sv2-ui server running on http://localhost:${listenPort}`);
    console.log(`Config directory: ${CONFIG_DIR}`);
    console.log(`Docker: ${dockerConnection.endpoint} (${dockerConnection.source})`);

    if (process.env.NODE_ENV === 'production') {
      console.log('');
      console.log('┌─────────────────────────────────────────────────────┐');
      console.log('│                                                     │');
      console.log('│   ⛏️  SV2 UI is ready!                               │');
      console.log('│                                                     │');
      console.log(`│   Open in browser: http://localhost:${listenPort}             │`);
      console.log('│                                                     │');
      console.log('└─────────────────────────────────────────────────────┘');
      console.log('');
    }

    // Tighten the config directory on every boot. On an upgraded install whose
    // stack is already running and drift-free, the auto-start reconciler returns
    // before reaching any other ensureConfigDir call site, leaving an old
    // permissive directory in place until the next mining restart.
    void ensureConfigDir(CONFIG_DIR).catch((error) => {
      console.warn('Could not restrict config directory permissions:', error);
    });

    // Keep configured mining services running across app/system restarts.
    void autoStart.reconcile();
    setInterval(() => {
      void autoStart.reconcile();
    }, AUTO_START_RETRY_INTERVAL_MS);
    setInterval(() => {
      void recoverTranslator();
    }, TRANSLATOR_RECOVERY_INTERVAL_MS);

    // Telegram notifications run in the local backend, so they keep working
    // while the browser UI is closed.
    void pollTelegramNotifications();
    telegramMonitorTimer = setInterval(() => {
      void pollTelegramNotifications();
    }, TELEGRAM_POLL_INTERVAL_MS);
  });
}

void startServer().catch((error) => {
  console.error('Failed to start sv2-ui server:', error);
  process.exit(1);
});

// Graceful shutdown: stop mining containers when sv2-ui exits
let isShuttingDown = false;

async function shutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  if (telegramMonitorTimer) {
    clearInterval(telegramMonitorTimer);
    telegramMonitorTimer = null;
  }

  // Mining stops below. Tell Telegram first, but don't hold up the shutdown.
  await Promise.race([
    telegramService.notifyShutdown().catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, TELEGRAM_SHUTDOWN_NOTICE_TIMEOUT_MS)),
  ]);

  console.log(`\n${signal} received. Stopping mining containers...`);
  try {
    await stopStack();
    console.log('Mining containers stopped.');
  } catch {
    // Docker may not be available, that's fine
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
