import { useTranslatorHealth, useJdcHealth, usePoolData } from './usePoolData';
import { useSetupStatus } from './useSetupStatus';

export interface ConnectionStatus {
  status: 'connected' | 'fallback' | 'degraded' | 'connecting' | 'disconnected';
  statusLabel: string | null;
  activePoolAddress: string | null;
  activePoolPort: number | null;
  activePoolAuthorityPublicKey: string | null;
  /** 0 for the primary pool, 1+ for a fallback pool; null when unknown. */
  activePoolIndex: number | null;
  uptime: number;
  /** The Translator has stayed down for a minute while JDC was connected upstream. */
  translatorFailing: boolean;
}

type ResolveConnectionStatusOptions = {
  isHealthLoading: boolean;
  servicesHealthy: boolean;
  /** JD mode: JDC is healthy while the Translator is not. */
  translatorOnlyDown: boolean;
  /** Whether the backend tracks active pool / solo-fallback state. */
  hasDiagnostics: boolean;
  isRunning: boolean;
  /** Server-side: JDC is up while the Translator is down or restarting. */
  isDegraded: boolean;
  /** Sovereign solo, or JDC's solo fallback: there is no pool to confirm. */
  isSoloMining: boolean;
  /** JDC fell back to solo mining after every configured pool failed. */
  isSoloFallback?: boolean;
  activePoolIndex: number | null;
};

export function resolveConnectionStatus({
  isHealthLoading,
  servicesHealthy,
  translatorOnlyDown,
  hasDiagnostics,
  isRunning,
  isDegraded,
  isSoloMining,
  isSoloFallback = false,
  activePoolIndex,
}: ResolveConnectionStatusOptions): ConnectionStatus['status'] {
  const hasConfirmedPool = !hasDiagnostics || isSoloMining || activePoolIndex !== null;
  const isAwaitingPool = hasDiagnostics && (isRunning || isDegraded) && !isSoloMining && activePoolIndex === null;

  if (isHealthLoading || isAwaitingPool) return 'connecting';
  if (!hasConfirmedPool) return 'disconnected';
  // Mining works, but not on the pool the user put first: a fallback pool,
  // or solo after every pool failed.
  if (servicesHealthy) {
    return isSoloFallback || (activePoolIndex ?? 0) > 0 ? 'fallback' : 'connected';
  }
  // JDC stays on its upstream and keeps mining for SV2 firmware; SV1
  // firmware reconnects once the Translator is back.
  return translatorOnlyDown ? 'degraded' : 'disconnected';
}

/**
 * Single source of truth for header connection status.
 * Use this in any page that renders <Shell> to keep the indicator consistent.
 */
export function useConnectionStatus(): ConnectionStatus {
  const {
    capabilities,
    isRunning,
    isDegraded,
    translatorFailing,
    soloFallback,
    miningMode,
    mode: templateMode,
    activePoolIndex,
    activePoolAddress,
    activePoolPort,
    activePoolAuthorityPublicKey,
    containers,
  } = useSetupStatus();
  const { isJdMode, global: poolGlobal, isError: poolGlobalError } = usePoolData(templateMode);

  const { data: translatorOk, isLoading: translatorHealthLoading, isError: translatorHealthError } =
    useTranslatorHealth();
  const { data: jdcOk, isLoading: jdcHealthLoading, isError: jdcHealthError } =
    useJdcHealth(isJdMode);

  const translatorHealthy = translatorOk === true && !translatorHealthError;
  const jdcHealthy        = jdcOk === true && !jdcHealthError;
  const isHealthLoading   = translatorHealthLoading || (isJdMode && jdcHealthLoading);
  const isSovereignSolo   = miningMode === 'solo' && templateMode === 'jd';
  const isSoloFallback    = soloFallback === true;
  // When container state is reported, the status poll can see the Translator
  // container stop before its health check fails, e.g. on the same poll that
  // reports JDC's new pool.
  const translatorStopped = isDegraded && containers.translator !== null &&
    containers.translator.status !== 'healthy' && containers.translator.status !== 'starting';
  const translatorUp      = translatorHealthy && !translatorStopped;
  const servicesHealthy   = isJdMode ? (translatorUp && jdcHealthy) : translatorHealthy;
  const translatorOnlyDown = isJdMode && jdcHealthy && !translatorUp;
  const status = resolveConnectionStatus({
    isHealthLoading,
    servicesHealthy,
    translatorOnlyDown,
    hasDiagnostics: capabilities.diagnostics,
    isRunning,
    isDegraded,
    isSoloMining: isSovereignSolo || isSoloFallback,
    isSoloFallback,
    activePoolIndex,
  });
  const hasUpstream = status === 'connected' || status === 'fallback' || status === 'degraded';
  // The uptime is the service's own (JDC in JD mode), so it keeps counting
  // while that service is still connecting to or switching pools.
  const showUptime = status !== 'disconnected' && !poolGlobalError;

  return {
    status,
    // Without active-pool diagnostics, health probes succeed during solo mining
    // or solo fallback too, so avoid implying a pool connection.
    statusLabel: !capabilities.diagnostics
      ? 'Services online'
      : isSovereignSolo
        ? 'Sovereign Solo'
        : isSoloFallback ? 'Solo Mining (fallback)' : null,
    activePoolAddress: hasUpstream ? activePoolAddress : null,
    activePoolPort: hasUpstream ? activePoolPort : null,
    activePoolAuthorityPublicKey: hasUpstream ? activePoolAuthorityPublicKey : null,
    activePoolIndex: hasUpstream ? activePoolIndex : null,
    uptime:   showUptime ? (poolGlobal?.uptime_secs ?? 0) : 0,
    translatorFailing: status === 'degraded' && translatorFailing,
  };
}
