export type MiningMode = 'solo' | 'pool';
export type SetupMode = 'jd' | 'no-jd';

export type OperatingSystem = 'linux' | 'macos' | 'umbrel';
export type BitcoinCoreVersion = '30' | '31' | '32';
export type BitcoinNetwork = 'mainnet' | 'testnet4' | 'regtest';

export type HealthStatus = 'healthy' | 'unhealthy' | 'starting' | 'stopped';

export interface PoolConfig {
  name: string;
  address: string;
  port: number;
  jds_port?: number;
  authority_public_key: string;
  user_identity: string;
  /** UI-only marker: true when the user explicitly customized this pool's identity. Never emitted to the generated miner config. */
  user_identity_customized?: boolean;
}

export interface BitcoinConfig {
  core_version: BitcoinCoreVersion | null;
  network: BitcoinNetwork;
  os: OperatingSystem;
  customDataDir: string;
  socket_path: string;
}

/** What the setup wizard learns from POST /api/validate/bitcoin-version. */
export type BitcoinCoreVersionCheckResponse =
  | { status: 'ready'; version: BitcoinCoreVersion }
  | { status: 'starting' }
  | { status: 'failed'; title: string; message: string };

export interface JdcConfig {
  jdc_signature: string;
  coinbase_reward_address: string;
}

export interface TranslatorConfig {
  enable_vardiff: boolean;
  aggregate_channels: boolean;
  verify_payout?: boolean;
  min_hashrate: number;
  shares_per_minute: number;
  downstream_extranonce2_size: number;
}

export interface SetupData {
  miningMode: MiningMode | null;
  mode: SetupMode | null;
  miner_telemetry_cidr: string;
  pool: PoolConfig | null;
  fallbackPools: PoolConfig[];
  bitcoin: BitcoinConfig | null;
  jdc: JdcConfig | null;
  translator: TranslatorConfig | null;
}

export type LogContainerRole = 'translator' | 'jdc';
export type LogOutputStream = 'stdout' | 'stderr';
export type LogSourceKind = 'docker-container-logs' | 'container-log-file';
export type LogStreamId = 'mining-services';
export type DiagnosticSeverity = 'warning' | 'error';

export interface ContainerLogLine {
  container: LogContainerRole;
  stream: LogOutputStream;
  timestamp: string | null;
  message: string;
  raw: string;
}

export interface DiagnosticEvidence {
  container: LogContainerRole;
  stream: LogOutputStream;
  timestamp: string | null;
  line: string;
}

export interface LogDiagnostic {
  code: string;
  severity: DiagnosticSeverity;
  title: string;
  message: string;
  recommendation: string;
  streamId: LogStreamId;
  containers: LogContainerRole[];
  detectedAt: string | null;
  evidence: DiagnosticEvidence[];
}

export interface LogStreamDefinition {
  id: LogStreamId;
  label: string;
  containers: LogContainerRole[];
  collated: boolean;
  source: LogSourceKind;
}

export interface LogDiagnosticsResponse {
  configured: boolean;
  mode: SetupMode | null;
  generatedAt: string;
  streams: LogStreamDefinition[];
  diagnostics: LogDiagnostic[];
  /**
   * True when some containers in the stream could not be read — for example
   * while one is removed and recreated by a restart — so `diagnostics` was
   * produced from an incomplete set of logs. Clients hold their previous
   * snapshot rather than reading it as proof that a diagnostic has cleared.
   */
  partial: boolean;
}

export interface ContainerLogsResponse {
  configured: boolean;
  mode: SetupMode | null;
  generatedAt: string;
  streams: LogStreamDefinition[];
  lines: ContainerLogLine[];
}

export interface ServerCapabilities {
  lifecycle: boolean;
  logs: boolean;
  setup: boolean;
  settings: boolean;
  diagnostics: boolean;
}

export interface VersionInfo {
  /**
   * The sv2-ui release tag the image was built from, `main` for development
   * images, the checked-out branch under `npm run dev`, or `dev` for an image
   * built without the build args.
   */
  version: string;
  /** The git commit the build comes from, or null when it is unknown. */
  commit: string | null;
  /** The distinct tags of the sv2-apps images this build selects. */
  sv2AppsVersions: string[];
}
