import { formatSupportedVersions } from '@sv2-ui/shared';

export const BITCOIN_MESSAGES = {
  prereqHeading: 'Start Bitcoin Core',
  versionRequirement: `Run a fully synced Bitcoin Core ${formatSupportedVersions()} node with IPC enabled.`,
  platformInfo: 'Supported on Linux and macOS.',
  installStep: 'Install or update Bitcoin Core',
  upgradePrompt: 'Skip this step if you already have a supported release.',
  windowsSupport: 'Windows support is in progress',
  mainnetLabel: 'Mainnet',
  testnet4Label: 'Testnet4',
  detecting: 'Checking for Bitcoin Core...',
  unsupportedHeading: 'Update Bitcoin Core to continue',
  unsupportedDetected: (detected: string) => `Detected ${detected}. This setup supports Bitcoin Core ${formatSupportedVersions()}.`,
  upgradeNode: 'Install a supported release, then check again.',
  syncingHeading: 'Bitcoin Core is syncing',
  detectedHeading: 'Bitcoin Core detected',
  connectionHeading: 'Bitcoin Core Connection',
  connectionPrompt: 'Tell us how to connect to your running Bitcoin node',
  socketCheckUnanswered: 'SV2 UI did not answer while checking this socket. Try again in a moment.',
  windowsOmitted: 'Windows is intentionally omitted here because Bitcoin Core IPC support is still in progress.',
} as const;
