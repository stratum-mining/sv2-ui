import type { MiningMode, SetupMode, HealthStatus, PoolConfig, BitcoinConfig, JdcConfig, TranslatorConfig, SetupData, ServerCapabilities, MiningAppStates } from '@sv2-ui/shared';
import type { ServiceConfigIssue } from './service-config.js';

export type { PoolConfig, BitcoinConfig, JdcConfig, TranslatorConfig, SetupData, ServerCapabilities };

export interface ContainerStatus {
  id: string;
  name: string;
  status: HealthStatus;
  ports: Record<string, string>;
}

export interface StatusResponse {
  /** Features the backend can serve in its current runtime configuration. */
  capabilities: ServerCapabilities;
  configured: boolean;
  /** Every service the configured mode needs is up, and the Translator has an upstream. */
  running: boolean;
  /**
   * The stack is up but SV1 miners cannot mine through it: the Translator has
   * no upstream, or in JD mode it stopped while JDC keeps running. In JD mode
   * JDC keeps its upstream and SV2 firmware keeps mining.
   */
  degraded: boolean;
  /** Seconds since the Translator went down; null unless degraded. */
  degradedForSecs: number | null;
  /** The Translator has stayed down for two minutes while its upstream was ready for it. */
  translatorFailing: boolean;
  /**
   * JD pool mining only: every configured pool failed, so JDC is mining solo
   * to the solo fallback address until one of them answers again. Null when unknown.
   */
  soloFallback: boolean | null;
  /**
   * Whether the Translator aggregates downstream SV1 miners onto one shared
   * upstream channel. Null when the server does not know the Translator config.
   */
  translatorAggregatesChannels: boolean | null;
  dockerError: string | null;
  autoStarting?: boolean;
  shouldBeRunning?: boolean;
  miningMode: MiningMode | null;
  mode: SetupMode | null;
  poolName: string | null;
  activePoolIndex: number | null;
  activePoolAddress: string | null;
  activePoolPort: number | null;
  activePoolAuthorityPublicKey: string | null;
  configurationIssues: ServiceConfigIssue[];
  containers: {
    translator: ContainerStatus | null;
    jdc: ContainerStatus | null;
  };
  /**
   * What the Translator and JDC say about themselves, when sv2-ui does not
   * run them. Null with Docker, where the banners say why mining stopped.
   */
  appStates: MiningAppStates | null;
}

export interface SetupResponse {
  success: boolean;
  error?: string;
}
