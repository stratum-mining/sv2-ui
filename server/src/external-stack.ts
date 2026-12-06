/**
 * Status of a Translator and a JDC that something else runs.
 *
 * With `SV2_UI_STACK=external` sv2-ui never talks to Docker. What it reports
 * about mining comes from what the two applications say about themselves on
 * their monitoring APIs.
 */

import type { MiningAppState, SetupMode } from '@sv2-ui/shared';
import { readAppState } from './app-state.js';
import type { MiningStack } from './mining-stack.js';
import { readMonitoringJson } from './monitoring-read.js';
import type { StackConfig } from './stack-config.js';
import type { TranslatorRecovery } from './translator-recovery.js';
import type { StatusResponse } from './types.js';

const GLOBAL_TIMEOUT_MS = 2_000;
const MAX_GLOBAL_RESPONSE_BYTES = 64 * 1024;

/**
 * How long JDC has to report no client, while the Translator is ready, before
 * it counts as unused. JDC serves `/api/v1/global` from a cache it refreshes
 * every few seconds, so for that long after the Translator reconnects to it
 * JDC still reports the clients it had while the Translator was away, which
 * can be none.
 */
export const JDC_UNUSED_AFTER_MS = 60_000;

/**
 * How often the two applications are asked how they are doing: as often as
 * the Translator is checked with Docker, so that a lost upstream and its
 * return show within seconds here too.
 */
const CHECK_INTERVAL_MS = 5_000;

/**
 * Stands in for the container id `TranslatorRecovery` tells Translators apart
 * by: here there is one Translator, the one at the configured address.
 */
const EXTERNAL_TRANSLATOR = 'external';

/** How many clients JDC serves, null when it does not say. */
export async function readJdcClientCount(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number | null> {
  const read = await readMonitoringJson(`${baseUrl}/api/v1/global`, {
    signal: AbortSignal.timeout(GLOBAL_TIMEOUT_MS),
    maxBytes: MAX_GLOBAL_RESPONSE_BYTES,
    fetchImpl,
  });
  if (!read?.ok) return null;
  const global = read.body as { sv2_clients?: { total_clients?: unknown } | null } | null;
  const count = global?.sv2_clients?.total_clients;
  return typeof count === 'number' && Number.isFinite(count) ? count : null;
}

/**
 * Follows the two applications by asking them, and turns their answers into
 * the status the dashboard and the Telegram alerts read.
 *
 * `recovery` keeps the time: it tells a Translator that has just lost its
 * upstream from one that has been without it for a while, the same way it
 * does for a Translator that sv2-ui runs.
 */
export class ExternalStackMonitor {
  private translator: MiningAppState | null = null;
  private jdc: MiningAppState | null = null;
  // Until JDC is seen serving clients, nothing says that miners go through it.
  private mode: SetupMode = 'no-jd';
  /** When JDC was first seen without a client while the Translator was ready. */
  private jdcUnusedSince: number | null = null;
  private checking: Promise<void> | null = null;

  constructor(
    private readonly config: StackConfig,
    private readonly recovery: TranslatorRecovery,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Asks both applications once and records what they said. */
  check(): Promise<void> {
    this.checking ??= this.checkOnce().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async checkOnce(): Promise<void> {
    const { translatorMonitoringUrl, jdcMonitoringUrl } = this.config;
    const [translator, jdc, jdcClients] = await Promise.all([
      readAppState(translatorMonitoringUrl, this.fetchImpl),
      jdcMonitoringUrl ? readAppState(jdcMonitoringUrl, this.fetchImpl) : null,
      jdcMonitoringUrl ? readJdcClientCount(jdcMonitoringUrl, this.fetchImpl) : null,
    ]);

    // A JDC address does not say that miners go through JDC: the host can run
    // one that nothing uses. JDC serving a client does, whenever it is seen,
    // be it the Translator or a miner connected to JDC directly. JDC serving
    // none says less: one in use serves none while the Translator is away
    // from it and nothing else mines on it. So that only counts while the
    // Translator is ready, and once it has lasted.
    if (jdcClients !== null && jdcClients > 0) {
      this.mode = 'jd';
      this.jdcUnusedSince = null;
    } else if (jdcClients === 0 && translator.kind === 'ready') {
      this.jdcUnusedSince ??= this.now();
      if (this.now() - this.jdcUnusedSince >= JDC_UNUSED_AFTER_MS) this.mode = 'no-jd';
    } else {
      this.jdcUnusedSince = null;
    }

    this.translator = translator;
    this.jdc = jdc;
    if (translator.kind === 'ready') {
      this.recovery.observe({ kind: 'up', containerId: EXTERNAL_TRANSLATOR }, this.now());
    } else {
      this.recovery.observe({
        kind: 'down',
        // Whoever runs the Translator restarts it. sv2-ui never does.
        stopped: false,
        // Nothing here restarts JDC either, so the time counts whatever
        // keeps the Translator away: an outage JDC causes is one too.
        upstreamReady: true,
      }, this.now());
    }
  }

  /** The status as of the last check. Checks first if there has been none. */
  async status(): Promise<StatusResponse> {
    if (this.translator === null) await this.check();
    const translator: MiningAppState =
      this.translator ?? { kind: 'unreachable', reason: null, message: null };
    const recovery = this.recovery.status(this.now());
    const running = recovery.connectedContainerId === EXTERNAL_TRANSLATOR;
    // Miners cannot mine, but the application the outage depends on answers,
    // so it may end by itself: JDC in a JD setup, the Translator otherwise.
    // One that does not answer at all is not running, or cannot be read.
    const answers = (state: MiningAppState | null) =>
      state?.kind === 'ready' || state?.kind === 'not-ready';
    const degraded = !running && answers(this.mode === 'jd' ? this.jdc : translator);

    return {
      capabilities: { ...this.config.capabilities },
      configured: true,
      running,
      degraded,
      degradedForSecs: degraded ? (recovery.downForSecs ?? 0) : null,
      translatorFailing: degraded && recovery.failing,
      // The pool in use, the solo fallback and the Translator's settings are
      // read from the containers' logs and from the configuration sv2-ui
      // writes. Here it has neither.
      soloFallback: null,
      translatorAggregatesChannels: null,
      dockerError: null,
      autoStarting: false,
      shouldBeRunning: true,
      miningMode: null,
      mode: this.mode,
      poolName: null,
      activePoolIndex: null,
      activePoolAddress: null,
      activePoolPort: null,
      activePoolAuthorityPublicKey: null,
      configurationIssues: [],
      containers: { translator: null, jdc: null },
      appStates: { translator, jdc: this.jdc },
    };
  }
}

/**
 * A Translator and a JDC that something else runs: sv2-ui only reads what
 * they report, and leaves them as they are.
 */
export function externalMiningStack(config: StackConfig, recovery: TranslatorRecovery): MiningStack {
  const monitor = new ExternalStackMonitor(config, recovery);
  return {
    status: () => monitor.status(),
    dockerAvailable: async () => null,
    // sv2-ui neither selects nor runs the sv2-apps images here.
    sv2AppsVersions: () => [],
    describe: () => [
      'Docker: not used (SV2_UI_STACK=external)',
      `Translator monitoring API: ${config.translatorMonitoringUrl}`,
      `JDC monitoring API: ${config.jdcMonitoringUrl ?? 'not configured'}`,
    ],
    follow: () => {
      void monitor.check();
      setInterval(() => {
        void monitor.check();
      }, CHECK_INTERVAL_MS);
    },
    // Mining does not depend on sv2-ui: there is nothing to stop, and telling
    // Telegram that mining stopped would be wrong.
    shutdown: async (signal) => {
      console.log(`\n${signal} received. Exiting. The Translator and JDC are left as they are.`);
    },
  };
}
