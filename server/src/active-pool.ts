import type { PoolConfig } from './types.js';
import type { ContainerLogLine, LogContainerRole } from './logs/types.js';

export type ActivePool = {
  name: string;
  index: number;
};

export type ActivePoolLogOptions = {
  since?: number;
};

export type ActivePoolLogProvider = (
  container: LogContainerRole,
  options?: ActivePoolLogOptions
) => Promise<ContainerLogLine[]>;

type DetectionState = {
  activeIndex: number | null;
  pendingIndex: number | null;
  connectedIndex: number | null;
  // JDC tried every configured upstream and is mining solo to the
  // configured solo fallback address until one of them answers again.
  soloFallback: boolean;
};

type TrackerState = DetectionState & {
  configKey: string;
  since: number;
};

const TRYING_UPSTREAM_PATTERN = /\bTrying upstream\s+(\d+)\s+of\s+\d+:\s+(?:pool=)?(\[[^\]]+\]|[^:\s,]+):(\d{1,5})(?:[,\s]|$)/;
const CONNECTED_UPSTREAM_PATTERN = /\bConnected to upstream at\s+(\[[^\]]+\]|[^:\s]+):(\d{1,5})(?:\s|$)/;
const SETUP_CONNECTION_SUCCESS_PATTERN = /\bSetupConnectionSuccess(?:\(|\b)/;
const SOLO_MINING_PATTERN = /\bStarting in solo mining mode\b/;

function normalizeHost(host: string): string {
  return host.replace(/^\[|\]$/g, '').toLowerCase();
}

function poolMatchesEndpoint(pool: PoolConfig, host: string, port: number): boolean {
  return normalizeHost(pool.address) === normalizeHost(host) && pool.port === port;
}

function getMatchingPoolIndex(pools: PoolConfig[], host: string, port: number): number | null {
  const index = pools.findIndex((pool) => poolMatchesEndpoint(pool, host, port));

  return index >= 0 ? index : null;
}

function parsePort(value: string): number | null {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

export function detectActivePool(
  pools: PoolConfig[],
  lines: ContainerLogLine[],
  initialState: DetectionState = {
    activeIndex: null,
    pendingIndex: null,
    connectedIndex: null,
    soloFallback: false,
  }
): DetectionState {
  let activeIndex = initialState.activeIndex;
  let pendingIndex = initialState.pendingIndex;
  let connectedIndex = initialState.connectedIndex;
  let soloFallback = initialState.soloFallback;

  for (const line of lines) {
    const tryingMatch = line.message.match(TRYING_UPSTREAM_PATTERN);
    if (tryingMatch) {
      const reportedIndex = Number(tryingMatch[1]) - 1;
      const port = parsePort(tryingMatch[3]);
      const reportedPool = pools[reportedIndex];
      const isConfiguredEndpoint = port !== null &&
        reportedPool !== undefined &&
        poolMatchesEndpoint(reportedPool, tryingMatch[2], port);

      // Require the reported priority and endpoint to agree with the saved
      // configuration before using log content as application state.
      if (!isConfiguredEndpoint) continue;

      pendingIndex = reportedIndex;
      connectedIndex = null;
      // A new attempt means the previous upstream is no longer current.
      activeIndex = null;
      soloFallback = false;
      continue;
    }

    if (SOLO_MINING_PATTERN.test(line.message)) {
      activeIndex = null;
      pendingIndex = null;
      connectedIndex = null;
      soloFallback = true;
      continue;
    }

    const connectedMatch = line.message.match(CONNECTED_UPSTREAM_PATTERN);
    if (connectedMatch) {
      const port = parsePort(connectedMatch[2]);
      const directlyMatchedIndex = port === null
        ? null
        : getMatchingPoolIndex(pools, connectedMatch[1], port);
      connectedIndex = pendingIndex ?? directlyMatchedIndex;
      continue;
    }

    // A TCP connection alone is not enough: certificate validation or SV2
    // negotiation may still fail. Commit the candidate only after the pool
    // accepts SetupConnection.
    if (SETUP_CONNECTION_SUCCESS_PATTERN.test(line.message)) {
      if (connectedIndex !== null && pools[connectedIndex]) {
        activeIndex = connectedIndex;
        soloFallback = false;
      }
      pendingIndex = null;
      connectedIndex = null;
    }
  }

  return { activeIndex, pendingIndex, connectedIndex, soloFallback };
}

function getConfigKey(container: LogContainerRole, pools: PoolConfig[]): string {
  return JSON.stringify([
    container,
    ...pools.map((pool) => [
      pool.name,
      normalizeHost(pool.address),
      pool.port,
      pool.jds_port,
      pool.authority_public_key,
    ]),
  ]);
}

/**
 * Tracks the most recently connected configured pool without repeatedly
 * reading the container's complete log history on every status poll.
 */
export class ActivePoolTracker {
  private state: TrackerState | null = null;
  // Concurrent calls for the same configuration share one log read: the
  // first caller stores its promise here and later callers join it. This
  // prevents parallel full-history reads (no matching state yet) from
  // piling up Docker log work on every status poll.
  private readonly inFlight = new Map<string, Promise<ActivePool | null>>();
  // Bumped by every reset. A read that started before the reset must not
  // publish its result: it would describe the previous run's containers and
  // show a stale pool as active before the new one has connected.
  private generation = 0;

  constructor(private readonly readLogs: ActivePoolLogProvider) {}

  /**
   * Whether the last getActivePool read for this configuration saw JDC fall
   * back to solo mining after every configured upstream failed.
   */
  isSoloFallback(container: LogContainerRole, pools: PoolConfig[]): boolean {
    return this.state?.configKey === getConfigKey(container, pools) && this.state.soloFallback;
  }

  reset(): void {
    this.generation += 1;
    this.state = null;
    // Drop pending reads so the next poll starts its own instead of joining
    // one that began under the previous configuration.
    this.inFlight.clear();
  }

  async getActivePool(
    container: LogContainerRole,
    pools: PoolConfig[]
  ): Promise<ActivePool | null> {
    if (pools.length === 0) {
      this.reset();
      return null;
    }

    const configKey = getConfigKey(container, pools);
    const inFlight = this.inFlight.get(configKey);
    if (inFlight) return inFlight;

    const read = this.readActivePool(container, pools, configKey);
    this.inFlight.set(configKey, read);

    try {
      return await read;
    } finally {
      // Identity-checked so a completed read never removes a newer
      // in-flight entry; failures also clear the slot so the next poll
      // can retry.
      if (this.inFlight.get(configKey) === read) {
        this.inFlight.delete(configKey);
      }
    }
  }

  private async readActivePool(
    container: LogContainerRole,
    pools: PoolConfig[],
    configKey: string
  ): Promise<ActivePool | null> {
    const previous = this.state?.configKey === configKey ? this.state : null;
    const readStartedAt = Math.floor(Date.now() / 1000);
    const generation = this.generation;

    try {
      const lines = await this.readLogs(
        container,
        previous ? { since: previous.since } : undefined
      );

      if (generation !== this.generation) {
        // A reset landed while this read was in flight: its lines describe
        // the previous run, so publish neither state nor a pool.
        return null;
      }

      const detected = detectActivePool(pools, lines, previous ?? undefined);
      const activeIndex = detected.activeIndex !== null && pools[detected.activeIndex]
        ? detected.activeIndex
        : null;

      this.state = {
        configKey,
        activeIndex,
        pendingIndex: detected.pendingIndex,
        connectedIndex: detected.connectedIndex,
        soloFallback: detected.soloFallback,
        // Docker's `since` value is inclusive and has one-second precision.
        // Overlap one second so events at the polling boundary are not lost.
        since: Math.max(0, readStartedAt - 1),
      };

      return activeIndex === null
        ? null
        : { name: pools[activeIndex].name, index: activeIndex };
    } catch {
      if (generation !== this.generation) {
        return null;
      }

      const activeIndex = previous?.activeIndex !== null &&
        previous?.activeIndex !== undefined &&
        pools[previous.activeIndex]
        ? previous.activeIndex
        : null;
      return activeIndex === null
        ? null
        : { name: pools[activeIndex].name, index: activeIndex };
    }
  }
}
