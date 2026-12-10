/**
 * Status probing for externally managed SV2 stacks.
 *
 * When `SV2_UI_STACK=external`, sv2-ui never talks to Docker; it derives stack
 * health directly from the configured Translator (and optional JDC) monitoring
 * `/api/v1/health` endpoints and tracks how long the Translator has been
 * unreachable while JDC remains up.
 */

import type { StackConfig } from './stack-config.js';
import { TRANSLATOR_FAILING_AFTER_MS } from './translator-recovery.js';
import type { StatusResponse } from './types.js';

const HEALTH_PROBE_TIMEOUT_MS = 3_000;

export async function probeMonitoringHealth(
  baseUrl: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = HEALTH_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    // Monitoring servers never redirect; refusing redirects prevents a
    // compromised peer from steering probes to arbitrary internal hosts (#403).
    const response = await fetchFn(`${baseUrl}/api/v1/health`, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Tracks external-stack monitoring probes across polls so a JD stack whose
 * Translator goes down reports `degradedForSecs` accurately rather than hiding
 * the outage.
 */
export class ExternalStackStatusTracker {
  private translatorDownSinceMs: number | null = null;

  constructor(
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = () => Date.now(),
    private readonly timeoutMs: number = HEALTH_PROBE_TIMEOUT_MS,
  ) {}

  async getStatus(config: StackConfig): Promise<StatusResponse> {
    const mode = config.externalSetupMode ?? (config.jdcMonitoringUrl ? 'jd' : 'no-jd');
    const [translatorHealthy, jdcHealthy] = await Promise.all([
      probeMonitoringHealth(config.translatorMonitoringUrl, this.fetchFn, this.timeoutMs),
      config.jdcMonitoringUrl
        ? probeMonitoringHealth(config.jdcMonitoringUrl, this.fetchFn, this.timeoutMs)
        : Promise.resolve(null),
    ]);

    const isJd = mode === 'jd';
    const running = isJd ? (translatorHealthy && jdcHealthy === true) : translatorHealthy;
    const degraded = isJd && jdcHealthy === true && !translatorHealthy;

    let degradedForSecs: number | null = null;
    let translatorFailing = false;
    if (degraded) {
      const currentMs = this.now();
      if (this.translatorDownSinceMs === null) {
        this.translatorDownSinceMs = currentMs;
      }
      const downMs = Math.max(0, currentMs - this.translatorDownSinceMs);
      degradedForSecs = Math.floor(downMs / 1000);
      // Match managed mode's 60s grace period: the Translator exits briefly when
      // JDC fails over to another pool and the host supervisor restarts it.
      translatorFailing = downMs >= TRANSLATOR_FAILING_AFTER_MS;
    } else {
      this.translatorDownSinceMs = null;
    }

    return {
      capabilities: { ...config.capabilities },
      configured: true,
      running,
      degraded,
      degradedForSecs,
      translatorFailing,
      soloFallback: null,
      translatorAggregatesChannels: null,
      dockerError: null,
      autoStarting: false,
      shouldBeRunning: true,
      miningMode: null,
      mode,
      poolName: null,
      activePoolIndex: null,
      activePoolAddress: null,
      activePoolPort: null,
      activePoolAuthorityPublicKey: null,
      configurationIssues: [],
      containers: { translator: null, jdc: null },
    };
  }
}

export async function getExternalStackStatus(
  config: StackConfig,
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = HEALTH_PROBE_TIMEOUT_MS,
): Promise<StatusResponse> {
  return new ExternalStackStatusTracker(fetchFn, () => Date.now(), timeoutMs).getStatus(config);
}
