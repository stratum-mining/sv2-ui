import { formatSupportedVersions } from '@sv2-ui/shared';
import type { MiningAppState } from '@sv2-ui/shared';
import type { LogDiagnostic } from './types.js';

/**
 * How long JDC has to wait for its first block template before that is told
 * as a node that is syncing. JDC waits for one every time it connects to the
 * node, for about a second when the node is in sync.
 */
export const SYNCING_AFTER_WAITING_MS = 30_000;

// JDC reports one code, `template_provider_unreachable`, for a node that is
// down, for one whose version it does not support and for one that refuses
// the version request. It reports `starting` both while it connects and while
// it waits for its first template. Each of these has a banner of its own, so
// they are told apart by the message JDC gives with the code. sv2-apps does
// not promise to keep that wording: a message that none of these recognise
// gets what the code alone says, a node that cannot be reached.
const UNSUPPORTED_VERSION_MESSAGE = /Bitcoin Core v(\d+) is not supported/;
// From Bitcoin Core 32 on, JDC reads the version with the `getnetworkinfo` RPC,
// which it sends over IPC under an empty user name. A node whose `rpcwhitelist`
// does not allow that call to that user does not tell its version.
const VERSION_REFUSED_MESSAGE = /getnetworkinfo did not tell the version/;
// A node that is shutting down answers that same request with RPC error -31:
// its peer-to-peer side is already gone. JDC gets that answer right before the
// node stops answering at all, so it tells of a node that went away, not of
// one that refuses the request.
const NODE_SHUTTING_DOWN_MESSAGE = /"code":-31\b/;
const WAITING_FOR_TEMPLATE_MESSAGE = /Waiting for the first block template/;

function banner(
  since: number,
  fields: Pick<LogDiagnostic, 'code' | 'title' | 'message' | 'recommendation'>,
): LogDiagnostic {
  return {
    ...fields,
    severity: 'error',
    streamId: 'mining-services',
    containers: ['jdc'],
    detectedAt: new Date(since).toISOString(),
    // Read from what JDC answers, not from its log: there are no lines to show.
    evidence: [],
  };
}

/**
 * The banner for what keeps JDC from getting block templates from Bitcoin
 * Core, read from what JDC says about itself on `/api/v1/state`. Null when
 * JDC is ready, or when something other than the node keeps it from mining.
 *
 * `since` is when JDC was first seen in this state and `now` the current
 * time, both in milliseconds.
 */
export function bitcoinCoreDiagnostic(
  state: MiningAppState,
  since: number,
  now: number,
): LogDiagnostic | null {
  if (state.kind !== 'not-ready') return null;
  const message = state.message ?? '';

  if (state.reason === 'starting') {
    if (!WAITING_FOR_TEMPLATE_MESSAGE.test(message) || now - since < SYNCING_AFTER_WAITING_MS) {
      return null;
    }
    return banner(since, {
      code: 'jdc-bitcoin-core-initial-block-download',
      title: 'Bitcoin Core is still syncing',
      message:
        'Your Bitcoin Core node is in initial block download, so it cannot provide block templates yet.',
      recommendation:
        'Wait until Bitcoin Core finishes syncing; this warning will clear once JDC receives template data.',
    });
  }

  if (state.reason !== 'template_provider_unreachable') return null;

  const unsupportedMajor = UNSUPPORTED_VERSION_MESSAGE.exec(message)?.[1];
  if (unsupportedMajor) {
    return banner(since, {
      code: 'jdc-bitcoin-core-unsupported-version',
      title: 'Your Bitcoin Core version is not supported',
      message:
        `Your node runs Bitcoin Core ${unsupportedMajor}.x, and this version of SV2 UI supports ${formatSupportedVersions()}.`,
      recommendation:
        'Switch the node to a supported version, or check whether a newer SV2 UI supports this one. ' +
        'Mining then starts by itself within a few minutes.',
    });
  }

  if (VERSION_REFUSED_MESSAGE.test(message) && !NODE_SHUTTING_DOWN_MESSAGE.test(message)) {
    return banner(since, {
      code: 'jdc-bitcoin-core-version-refused',
      title: 'Bitcoin Core did not report its version',
      message:
        'JDC asks your node for its version before it starts mining, and the node refused the request.',
      recommendation:
        'If bitcoin.conf sets rpcwhitelist, add the line rpcwhitelist=:getnetworkinfo and restart Bitcoin Core. ' +
        'Mining then starts by itself within a few minutes.',
    });
  }

  return banner(since, {
    code: 'jdc-bitcoin-core-disconnected',
    title: 'Bitcoin Core stopped running',
    message: 'We lost connection with your Bitcoin Core node.',
    recommendation:
      "Make sure your Bitcoin Core node is up and running on the same computer where you're running the sv2-ui app.",
  });
}
