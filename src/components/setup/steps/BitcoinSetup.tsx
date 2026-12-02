import { useState, useEffect, useRef } from 'react';
import {
  DEFAULT_BITCOIN_PATHS,
  computeDefaultSocketPath,
  formatBitcoinCoreVersion,
  inferOsFromDataDir,
  ALL_NETWORKS,
  SUPPORTED_NETWORKS,
} from '@sv2-ui/shared';
import type { OperatingSystem, BitcoinNetwork } from '@sv2-ui/shared';
import { BITCOIN_MESSAGES } from '@/lib/messages';
import { StepProps, BitcoinConfig } from '../types';
import { Apple, Terminal, Pencil, Check, Loader2, RotateCw } from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { UmbrelIcon } from '../icons/UmbrelIcon';
import { useBitcoinCoreVersionCheck, usableCoreVersion } from '@/hooks/useBitcoinCoreVersionCheck';
import { useBitcoinSocketValidation } from '@/hooks/useBitcoinSocketValidation';
import { useHostEnv } from '@/hooks/useHostEnv';
import type { BitcoinRpcDiscoveryResult } from '@/hooks/useBitcoinRpcDiscovery';
import { BitcoinNetworkSelector } from '../BitcoinNetworkSelector';

interface BitcoinSetupProps extends StepProps {
  notice?: string | null;
  onDismissNotice?: () => void;
  discoveredNodes?: BitcoinRpcDiscoveryResult[];
}

function RetryCheckButton({ onClick, isRefreshing }: { onClick: () => void; isRefreshing: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={isRefreshing}
      className="inline-flex h-8 items-center gap-2 rounded-md border border-red-500/30 bg-background px-3 text-xs font-medium text-red-600 dark:text-red-500 transition-colors hover:bg-red-500/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/30 disabled:cursor-not-allowed disabled:opacity-60"
    >
      {isRefreshing ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
      ) : (
        <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
      )}
      {isRefreshing ? 'Checking...' : 'Retry'}
    </button>
  );
}

/**
 * The discovered node the step should prefill from. A network the operator
 * already chose wins unchanged: discovery only scans default data directories,
 * so a node under a custom `-datadir` must not replace the selection.
 */
export function discoveryPrefillNode(
  discoveredNodes: BitcoinRpcDiscoveryResult[],
  chosenNetwork: BitcoinNetwork | null,
): BitcoinRpcDiscoveryResult | null {
  if (discoveredNodes.length === 0) return null;
  if (chosenNetwork) {
    return discoveredNodes.find(node => node.network === chosenNetwork) ?? null;
  }
  return discoveredNodes.find(node => node.network === 'mainnet') ?? discoveredNodes[0];
}

export function BitcoinSetup({ data, updateData, onNext, notice, onDismissNotice, discoveredNodes }: BitcoinSetupProps) {
  const { regtestEnabled } = useHostEnv();
  const availableNetworks = regtestEnabled ? ALL_NETWORKS : SUPPORTED_NETWORKS;
  const [os, setOs] = useState<OperatingSystem>(data.bitcoin?.os || 'linux');
  const [network, setNetwork] = useState<BitcoinNetwork>(data.bitcoin?.network || 'mainnet');
  const [customDataDir, setCustomDataDir] = useState(data.bitcoin?.customDataDir || '');
  const [manualSocketPath, setManualSocketPath] = useState(data.bitcoin?.socket_path || '');
  const [isEditingPath, setIsEditingPath] = useState(false);
  const [discoveryApplied, setDiscoveryApplied] = useState(false);
  const osPrefilled = useRef(Boolean(data.bitcoin?.os));
  const savedNetworkRef = useRef<BitcoinNetwork | null>(data.bitcoin?.network ?? null);
  const [showAllOsOptions, setShowAllOsOptions] = useState(false);
  const dataDir = customDataDir.trim() || DEFAULT_BITCOIN_PATHS[os];
  const computedSocketPath = computeDefaultSocketPath(dataDir, network);
  const socketPath = manualSocketPath || computedSocketPath;

  useEffect(() => {
    if (!discoveredNodes || discoveredNodes.length === 0 || discoveryApplied) return;

    const savedNetwork = savedNetworkRef.current;
    const primary = discoveryPrefillNode(discoveredNodes, savedNetwork);

    if (primary && !osPrefilled.current) {
      setOs(inferOsFromDataDir(primary.dataDir));
    }
    if (!savedNetwork && primary) {
      setNetwork(primary.network);
    }
    setDiscoveryApplied(true);
  }, [discoveredNodes, discoveryApplied]);

  const {
    isChecking,
    isRefreshing,
    isValid,
    error: socketError,
    isRetryable,
    skipped: socketCheckUnanswered,
    retry: retrySocketValidation,
  } = useBitcoinSocketValidation(socketPath, network);

  const socketIsUp = isValid && !isChecking;
  const versionCheck = useBitcoinCoreVersionCheck(
    { os, network, customDataDir, socketPath },
    socketIsUp,
  );
  const coreVersion = usableCoreVersion(versionCheck.state, socketIsUp);

  useEffect(() => {
    updateData({
      bitcoin: {
        core_version: coreVersion,
        os,
        network,
        customDataDir,
        socket_path: socketPath,
      } as BitcoinConfig,
    });
  }, [coreVersion, os, network, customDataDir, socketPath, updateData, discoveryApplied, discoveredNodes]);

  useEffect(() => {
    if (coreVersion) onDismissNotice?.();
  }, [coreVersion, onDismissNotice]);

  const resetPath = () => { setManualSocketPath(''); setIsEditingPath(false); };

  const selBtn = (active: boolean) =>
    `relative p-4 rounded-xl border transition-all flex flex-col items-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${active ? 'border-primary bg-primary/[0.04]' : 'border-border bg-card hover:border-primary/45 hover:bg-primary/[0.02]'
    }`;

  return (
    <div className="space-y-8">
      <div className="text-center">
        <h2 className="text-2xl md:text-3xl font-semibold tracking-tight mb-3">
          Bitcoin Core Connection
        </h2>
        <p className="text-lg text-muted-foreground">
          Tell us how to connect to your running Bitcoin node
        </p>
        <p className="text-sm text-muted-foreground mt-3">
          {BITCOIN_MESSAGES.platformInfo}
        </p>
      </div>

      {discoveryApplied && discoveredNodes?.some(node => node.network === network) && (
        <Alert variant="success">
          <div>
            <span className="font-medium">Pre-filled from detected node</span>
            <p className="text-xs mt-1 opacity-80">
              Network: {network}
            </p>
          </div>
        </Alert>
      )}

      <div role="group" aria-labelledby="os-label">
        <p id="os-label" className="block text-sm font-medium mb-3">Operating System</p>
        <div className={`grid gap-3 ${osPrefilled.current && !showAllOsOptions ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-3'}`}>
          {(osPrefilled.current && !showAllOsOptions ? os === 'linux' : true) && (
            <button
              type="button"
              onClick={() => { setOs('linux'); resetPath(); }}
              className={selBtn(os === 'linux')}
              aria-pressed={os === 'linux'}
            >
              {os === 'linux' && <div className="absolute top-3 right-3 w-5 h-5 rounded-full bg-primary flex items-center justify-center" aria-hidden="true"><Check className="w-3 h-3 text-background" /></div>}
              <Terminal className="h-5 w-5" aria-hidden="true" />
              <span className={`font-medium text-sm ${os === 'linux' ? 'text-primary' : ''}`}>Linux</span>
            </button>
          )}
          {(osPrefilled.current && !showAllOsOptions ? os === 'macos' : true) && (
            <button
              type="button"
              onClick={() => { setOs('macos'); resetPath(); }}
              className={selBtn(os === 'macos')}
              aria-pressed={os === 'macos'}
            >
              {os === 'macos' && <div className="absolute top-3 right-3 w-5 h-5 rounded-full bg-primary flex items-center justify-center" aria-hidden="true"><Check className="w-3 h-3 text-background" /></div>}
              <Apple className="h-5 w-5" aria-hidden="true" />
              <span className={`font-medium text-sm ${os === 'macos' ? 'text-primary' : ''}`}>macOS</span>
            </button>
          )}
          {(osPrefilled.current && !showAllOsOptions ? os === 'umbrel' : true) && (
            <button
              type="button"
              onClick={() => { setOs('umbrel'); resetPath(); }}
              className={selBtn(os === 'umbrel')}
              aria-pressed={os === 'umbrel'}
            >
              {os === 'umbrel' && <div className="absolute top-3 right-3 w-5 h-5 rounded-full bg-primary flex items-center justify-center" aria-hidden="true"><Check className="w-3 h-3 text-background" /></div>}
              <UmbrelIcon />
              <span className={`font-medium text-sm ${os === 'umbrel' ? 'text-primary' : ''}`}>Umbrel</span>
            </button>
          )}
        </div>
        {osPrefilled.current && !showAllOsOptions ? (
          <p className="text-xs text-muted-foreground mt-2">
            Operating system detected from your environment.{' '}
            <button
              type="button"
              onClick={() => setShowAllOsOptions(true)}
              className="underline hover:text-foreground cursor-pointer"
            >
              Wrong OS? Choose another.
            </button>
          </p>
        ) : (
          <p className="text-xs text-muted-foreground mt-2">
            {BITCOIN_MESSAGES.windowsOmitted}
          </p>
        )}
      </div>

      {notice && (
        <Alert variant="warning">
          <span>{notice}</span>
        </Alert>
      )}

      {os === 'umbrel' && !isChecking && socketError && (
        <Alert variant="warning">
          <div className="space-y-1">
            <p className="font-medium">Umbrel Setup Instructions</p>
            <ul className="list-disc list-inside space-y-0.5">
              <li>Make sure your Bitcoin Umbrel app is at version <strong>1.3.0</strong> or higher</li>
              <li>To activate the IPC in your Umbrel node go to <strong>Settings → Interfaces</strong> tab</li>
              <li>Enable <strong>IPC Mining Interface</strong></li>
            </ul>
          </div>
        </Alert>
      )}

      <BitcoinNetworkSelector
        value={network}
        onChange={(nextNetwork) => {
          setNetwork(nextNetwork);
          resetPath();
        }}
        networks={availableNetworks}
      />

      <div>
        <label htmlFor="data-dir" className="block text-sm font-medium mb-2">
          Custom Data Directory <span className="text-muted-foreground">(optional)</span>
        </label>
        <input
          id="data-dir"
          type="text"
          value={customDataDir}
          onChange={(e) => { setCustomDataDir(e.target.value); resetPath(); }}
          placeholder={DEFAULT_BITCOIN_PATHS[os]}
          autoComplete="off"
          className="w-full h-10 px-3 rounded-lg border border-input bg-background font-mono text-sm focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/15 outline-none transition-all"
        />
        <p className="text-xs text-muted-foreground mt-2">
          Leave empty to use the default. Only set if you used a custom <code className="bg-muted px-1 py-0.5 rounded">-datadir</code>.
        </p>
      </div>

      <div className="p-4 rounded-xl bg-muted/40">
        <label htmlFor="socket-path" className="block text-sm font-medium mb-2">IPC Socket Path</label>
        {isEditingPath ? (
          <input
            id="socket-path"
            type="text"
            value={manualSocketPath}
            onChange={(e) => setManualSocketPath(e.target.value)}
            onBlur={() => { if (!manualSocketPath.trim()) resetPath(); }}
            autoFocus
            autoComplete="off"
            aria-describedby="socket-path-hint"
            className="w-full h-10 px-3 rounded-lg border border-input bg-background font-mono text-sm focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/15 outline-none transition-all"
          />
        ) : (
          <button
            type="button"
            id="socket-path"
            onClick={() => { setIsEditingPath(true); setManualSocketPath(socketPath); }}
            aria-label={`IPC socket path: ${socketPath}. Click to edit.`}
            className="w-full bg-background/60 p-3 rounded-lg hover:bg-background/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 transition-colors text-left group"
          >
            <div className="flex items-center justify-between">
              <code className="text-sm font-mono break-all">{socketPath}</code>
              <Pencil className="h-4 w-4 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0 ml-2" aria-hidden="true" />
            </div>
          </button>
        )}
        <p id="socket-path-hint" className="text-xs text-muted-foreground mt-2">Click to edit if your socket is in a different location.</p>

        {isChecking && (
          <Alert variant="neutral" className="mt-3 items-center" icon={<Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}>
            <span>Checking socket path...</span>
          </Alert>
        )}
        {!isChecking && isValid && (
          <Alert variant="success" className="mt-3 items-center">
            <span>Socket is listening</span>
          </Alert>
        )}
        {!isChecking && socketError && (
          <Alert variant="destructive" className="mt-3">
            <div className="flex-1 min-w-0 space-y-3">
              <span className="block">{socketError}</span>
              <RetryCheckButton onClick={() => retrySocketValidation()} isRefreshing={isRefreshing} />
              {isRetryable && (
                <p className="text-xs text-red-600/80 dark:text-red-500/80">Rechecking automatically while Bitcoin Core starts.</p>
              )}
            </div>
          </Alert>
        )}
        {!isChecking && socketCheckUnanswered && (
          <Alert variant="destructive" className="mt-3">
            <div className="flex-1 min-w-0 space-y-3">
              <span className="block">{BITCOIN_MESSAGES.socketCheckUnanswered}</span>
              <RetryCheckButton onClick={() => retrySocketValidation()} isRefreshing={isRefreshing} />
            </div>
          </Alert>
        )}
      </div>

      {socketIsUp && (
        <div>
          <p className="block text-sm font-medium mb-3">{BITCOIN_MESSAGES.versionLabel}</p>
          {versionCheck.state.phase === 'checking' && (
            <Alert variant="neutral" className="items-center" icon={<Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}>
              <span>{BITCOIN_MESSAGES.versionChecking}</span>
            </Alert>
          )}
          {versionCheck.state.phase === 'ready' && (
            <Alert variant="success" className="items-center">
              <span>Bitcoin Core {formatBitcoinCoreVersion(versionCheck.state.version)}</span>
            </Alert>
          )}
          {versionCheck.state.phase === 'starting' && (
            <Alert variant="neutral" className="items-center" icon={<Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}>
              <span>{BITCOIN_MESSAGES.versionNodeStarting}</span>
            </Alert>
          )}
          {versionCheck.state.phase === 'failed' && (
            <Alert variant="destructive">
              <div className="flex-1 min-w-0 space-y-3">
                <div className="space-y-1">
                  <span className="block font-medium">{versionCheck.state.title}</span>
                  <span className="block">{versionCheck.state.message}</span>
                </div>
                <RetryCheckButton onClick={() => versionCheck.retry()} isRefreshing={versionCheck.isRefreshing} />
              </div>
            </Alert>
          )}
        </div>
      )}

      <div className="flex justify-center">
        <button
          type="button"
          onClick={onNext}
          disabled={!coreVersion || isChecking || !!socketError}
          className="h-11 px-10 rounded-full bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 transition-colors font-medium disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Continue
        </button>
      </div>
    </div>
  );
}
