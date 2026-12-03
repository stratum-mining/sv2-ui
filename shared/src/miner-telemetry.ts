const MIN_IPV4_PREFIX = 24;
const DECIMAL_RE = /^(0|[1-9]\d{0,2})$/;

export function normalizeMinerTelemetryCidr(value: string | null | undefined): string {
  return value?.trim() ?? '';
}

function isPrivateIpv4(parts: number[]): boolean {
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function getMinerTelemetryCidrError(value: string | null | undefined): string | null {
  const cidr = normalizeMinerTelemetryCidr(value);
  if (!cidr) {
    return null;
  }

  const [address, prefix, extra] = cidr.split('/');
  if (!address || !prefix || extra !== undefined) {
    return 'Enter a private IPv4 CIDR such as 192.168.1.0/24';
  }

  const rawOctets = address.split('.');
  if (rawOctets.length !== 4 || !rawOctets.every((o) => DECIMAL_RE.test(o))) {
    return 'Enter a valid IPv4 address';
  }
  const octets = rawOctets.map(Number);

  if (octets.some((octet) => octet > 255)) {
    return 'Enter a valid IPv4 address';
  }

  if (!DECIMAL_RE.test(prefix)) {
    return `Use a /${MIN_IPV4_PREFIX} or narrower private IPv4 range`;
  }
  const prefixNumber = Number(prefix);

  if (prefixNumber < MIN_IPV4_PREFIX || prefixNumber > 32) {
    return `Use a /${MIN_IPV4_PREFIX} or narrower private IPv4 range`;
  }

  if (!isPrivateIpv4(octets)) {
    return 'Use the private LAN subnet where your miners expose their web/API interface';
  }

  return null;
}

export function isValidMinerTelemetryCidr(value: string | null | undefined): boolean {
  return getMinerTelemetryCidrError(value) === null;
}

export function minerTelemetryCidrForAddress(address: string | null | undefined): string {
  const ip = address?.trim() ?? '';
  if (!ip || getMinerTelemetryCidrError(`${ip}/32`) !== null) {
    return '';
  }

  return `${ip.split('.').slice(0, 3).join('.')}.0/24`;
}

export type HashrateSource = 'miner_telemetry' | 'estimated' | 'unavailable';

export interface ResolvedHashrate {
  hashrate: number | null;
  source: HashrateSource;
}

function isUsableHashrate(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Prefer miner-reported telemetry, falling back to the proxy's vardiff estimate.
 */
export function resolveMinerHashrate(
  minerTelemetry: { reported_hashrate_hs?: number | null } | null | undefined,
  fallbackHashrate: number | null | undefined
): ResolvedHashrate {
  if (isUsableHashrate(minerTelemetry?.reported_hashrate_hs)) {
    return {
      hashrate: minerTelemetry.reported_hashrate_hs,
      source: 'miner_telemetry',
    };
  }

  if (isUsableHashrate(fallbackHashrate)) {
    return {
      hashrate: fallbackHashrate,
      source: 'estimated',
    };
  }

  return {
    hashrate: null,
    source: 'unavailable',
  };
}

export type MinerState = 'mining' | 'idle';

/**
 * `is_mining` alone does not say whether a miner is hashing. It stays `true` at zero hashrate, and
 * firmwares that expose no such state always report `true`, so a zero reported hashrate is idle
 * too. `false` covers every reason a firmware gives for not mining (paused, sleeping, stopped,
 * failed), which is why there is no state narrower than idle.
 */
export function resolveMinerState(
  minerTelemetry: { is_mining?: boolean | null; reported_hashrate_hs?: number | null } | null | undefined
): MinerState | null {
  if (minerTelemetry?.is_mining === false || minerTelemetry?.reported_hashrate_hs === 0) return 'idle';
  return minerTelemetry?.is_mining ? 'mining' : null;
}
