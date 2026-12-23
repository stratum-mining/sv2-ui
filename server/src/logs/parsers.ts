import type { SetupMode } from '@sv2-ui/shared';
import type {
  AutoRetryPolicy,
  ContainerLogLine,
  DiagnosticEvidence,
  DiagnosticSeverity,
  LogDiagnostic,
  LogParser,
} from './types.js';

const UNKNOWN_USER_REGEX =
  /OpenMiningChannelError\(request_id: \d+, error_code: unknown-user\)/;

const JDC_BLOCK_SUBMISSION_FAILED_REGEX = /Failed to handle submit solution:/;

const INVALID_CERTIFICATE_REGEX =
  /(InvalidCertificate|Invalid Certificate).*SignatureNoiseMessage \{ version: \d+, valid_from: (\d+), not_valid_after: (\d+),/;

// The upstream finished the SV2 setup handshake...
const UPSTREAM_SETUP_SUCCESS_REGEX = /Received: SetupConnectionSuccess\(/;

// ...this connection then opened a mining channel, so it was productive...
// sv2-apps v0.7.0 and earlier log a miner's channel with the message's
// Display impl (parentheses); v0.8.0 and later use Debug (braces, since
// 790199d0), where the name of the message can end in `Owned`. A tProxy that
// opens a channel of its own right after the setup logs that one in its own
// words, and does so before any miner connects.
const UPSTREAM_CHANNEL_OPENED_REGEX =
  /Received: Open(?:Standard|Extended)MiningChannelSuccess(?:Owned)?[ ({]|tProxy's own channel is open/;

// ...or it was closed with no channel ever opened on it.
const UPSTREAM_SOCKET_CLOSED_REGEX = /io_task: Reader error error=SocketClosed/;

// `unknown-user` is an SV2 error code, so any pool can refuse a channel with it:
// Luxor does for a subaccount that does not exist. The Translator's log line
// does not say which pool answered, so the text names none.
export function unknownUserParser(lines: ContainerLogLine[]): LogDiagnostic | null {
  const matches = lines.filter(
    ({ container, message }) =>
      container === 'translator' && UNKNOWN_USER_REGEX.test(message)
  );

  if (matches.length === 0) {
    return null;
  }

  const evidence: DiagnosticEvidence[] = matches.map(
    ({ container, stream, timestamp, raw }) => ({
      container,
      stream,
      timestamp,
      line: raw,
    })
  );

  return {
    code: 'unknown-user',
    severity: 'warning' as DiagnosticSeverity,
    title: 'Invalid pool username',
    message: 'The pool does not recognize the username set for it.',
    recommendation:
      'Verify the pool username in your settings matches the pool account exactly, ' +
      'then start mining again.',
    streamId: 'mining-services',
    containers: ['translator'],
    detectedAt: matches[0].timestamp,
    evidence,
  };
}

/**
 * JDC keeps running after it fails to submit a solved block, and the miner still
 * reports the share as accepted, so this log line is the only sign that a block
 * may not have reached the network. JDC logs it once for every failure, including
 * those that never reach the node, such as a template it no longer holds, which
 * is why the message can't claim that the node refused the block.
 */
export function jdcBlockSubmissionFailedParser(
  lines: ContainerLogLine[]
): LogDiagnostic | null {
  const matches = lines.filter(
    ({ container, message }) =>
      container === 'jdc' && JDC_BLOCK_SUBMISSION_FAILED_REGEX.test(message)
  );

  if (matches.length === 0) {
    return null;
  }

  const evidence: DiagnosticEvidence[] = matches.map(
    ({ container, stream, timestamp, raw }) => ({
      container,
      stream,
      timestamp,
      line: raw,
    })
  );

  return {
    code: 'jdc-block-submission-failed',
    severity: 'error' as DiagnosticSeverity,
    title: 'A block you found may not have been published',
    message:
      'JDC found a block but could not submit it to your Bitcoin Core node, so the block may be lost.',
    recommendation:
      'Download the logs and check the lines around "Failed to handle submit solution" for the reason.',
    streamId: 'mining-services',
    containers: ['jdc'],
    detectedAt: matches[0].timestamp,
    evidence,
  };
}

function invalidCertificateParser(lines: ContainerLogLine[]): LogDiagnostic | null {
  const matches = lines.filter(
    ({ container, message }) =>
      (container === 'translator' || container === 'jdc') &&
      INVALID_CERTIFICATE_REGEX.test(message)
  );

  if (matches.length === 0) {
    return null;
  }

  const evidence: DiagnosticEvidence[] = matches.map(
    ({ container, stream, timestamp, raw }) => ({
      container,
      stream,
      timestamp,
      line: raw,
    })
  );

  return {
    code: 'invalid-certificate',
    severity: 'error' as DiagnosticSeverity,
    title: 'Invalid Server Certificate',
    message:
      'We were unable to stablish communication with the pool.',
    recommendation: 'Check that your system clock is set correctly and synchronized with an NTP server.',
    streamId: 'mining-services',
    containers: ['translator', 'jdc'],
    detectedAt: matches[0].timestamp,
    evidence,
  };
}

/**
 * A pool can drop an upstream connection that has completed the SV2 setup
 * handshake but never opened a mining channel on it: Braiins, for one,
 * closes such a connection about 15 seconds after SetupConnectionSuccess.
 * The Translator opens the upstream channel only when a downstream SV1
 * miner sends its first message, so with no SV1 miner connected it is
 * dropped again after every reconnect, which is invisible in the logs unless
 * you know to look for it.
 *
 * The signature in the logs is the pair itself: a setup handshake followed
 * by a reader SocketClosed, with no channel-opened success in between. A
 * handshake that is later followed by a successful channel means this
 * connection recovered, which clears the pair, so a transient close on
 * one attempt does not outlive the retry that worked.
 *
 * This pair only means "no miner connected" in no-JD mode. JDC does not
 * close an idle Translator connection, so in JD mode it only appears when
 * JDC itself goes away (a pool switch, a crash, or Bitcoin Core
 * restarting); there it is a symptom of that outage, not of a missing
 * downstream miner. The registry scopes this parser to `no-jd`.
 */
export function upstreamClosedBeforeChannelParser(
  lines: ContainerLogLine[]
): LogDiagnostic | null {
  // A completed handshake still waiting for its channel, and the most
  // recent handshake that was closed without one.
  let awaitingChannel: ContainerLogLine | null = null;
  let closedWithoutChannel:
    | { accepted: ContainerLogLine; closed: ContainerLogLine }
    | null = null;

  for (const line of lines) {
    if (line.container !== 'translator') {
      continue;
    }

    if (UPSTREAM_CHANNEL_OPENED_REGEX.test(line.message)) {
      awaitingChannel = null;
      closedWithoutChannel = null;
      continue;
    }

    if (UPSTREAM_SETUP_SUCCESS_REGEX.test(line.message)) {
      awaitingChannel = line;
      continue;
    }

    if (awaitingChannel !== null && UPSTREAM_SOCKET_CLOSED_REGEX.test(line.message)) {
      closedWithoutChannel = { accepted: awaitingChannel, closed: line };
      awaitingChannel = null;
    }
  }

  if (closedWithoutChannel === null) {
    return null;
  }

  const evidence: DiagnosticEvidence[] = [
    closedWithoutChannel.accepted,
    closedWithoutChannel.closed,
  ].map(({ container, stream, timestamp, raw }) => ({
    container,
    stream,
    timestamp,
    line: raw,
  }));

  return {
    code: 'upstream-closed-before-channel',
    severity: 'error' as DiagnosticSeverity,
    title: 'The pool closed the connection before a channel was opened',
    message:
      'The pool accepted the SV2 setup connection, then closed it before the Translator opened a mining channel.',
    recommendation:
      'Pools such as Braiins close a setup connection that does not open a channel within about 15 seconds. ' +
      'The Translator opens its channel for downstream miners and keeps reconnecting until one does, so connect an SV1 miner.',
    streamId: 'mining-services',
    containers: ['translator'],
    detectedAt: closedWithoutChannel.closed.timestamp,
    evidence,
  };
}

// Central registry for scenario-specific parsers. New log-derived diagnostics
// should be added here without changing the collection pipeline.
//
// What keeps JDC from getting templates from Bitcoin Core is not read from the
// logs: JDC says it on `/api/v1/state`, see `bitcoin-core.ts`.
//
// autoRetry encodes what the auto-start reconciler may do while the scenario
// is diagnosed on a stopped stack (see AutoRetryPolicy):
// - unknown-user: fatal and fixed only via a config change, which restarts the
//   stack itself. Never auto-restart.
// - invalid-certificate: caused by clock skew that NTP may fix on its own, so
//   retry; the quick-exit backoff paces repeated failures.
// - upstream-closed-before-channel: only reachable in no-JD mode. It is
//   caused by no downstream miner connecting in time, which resolves when
//   one does, so retry.
// - block-submission-failed: JDC keeps running after it, so a stack that is
//   stopped with it in its logs stopped for another reason. Retry.
export const logParsers: LogParser[] = [
  { code: 'unknown-user', match: unknownUserParser, autoRetry: 'never' },
  {
    code: 'jdc-block-submission-failed',
    match: jdcBlockSubmissionFailedParser,
    autoRetry: 'retry',
  },
  { code: 'invalid-certificate', match: invalidCertificateParser, autoRetry: 'retry' },
  {
    code: 'upstream-closed-before-channel',
    match: upstreamClosedBeforeChannelParser,
    autoRetry: 'retry',
    modes: ['no-jd'],
  },
];

/**
 * The auto-start policy for a diagnostic code, or null when the code is not
 * in the registry (a diagnostic produced by a parser registered under a
 * different code). Callers must treat null as 'never': an unknown scenario
 * is by definition one we cannot justify auto-restarting around.
 */
export function getAutoRetryPolicy(code: string): AutoRetryPolicy | null {
  return logParsers.find((parser) => parser.code === code)?.autoRetry ?? null;
}

export type DiagnosisRetryDecision = {
  /** What a restart loop may do with the stopped containers. */
  action: 'proceed' | 'pause';
  /** Diagnosed codes, sorted; empty when nothing was diagnosed. */
  codes: string[];
};

/**
 * Decide how a restart loop may treat a stopped set of mining containers
 * given their recent log lines. Shared by the auto-start reconciler and the
 * JD Translator recovery loop so both apply the policy table identically:
 *
 * - 'pause': a 'never' code or an unregistered code is present. Recreating
 *   the containers would remove them, Docker would delete their logs, and
 *   the diagnostic banner would lose the evidence it is showing.
 * - 'proceed': no diagnosis, or only 'retry' codes. The caller may restart;
 *   its own precondition checks (e.g. the Bitcoin Core socket probe) still
 *   gate the attempt.
 */
export function evaluateDiagnosisPolicy(
  lines: ContainerLogLine[],
  mode: SetupMode | null = null
): DiagnosisRetryDecision {
  const codes = collectDiagnostics(lines, mode)
    .map((diagnostic) => diagnostic.code)
    .sort();

  if (codes.length === 0) {
    return { action: 'proceed', codes };
  }

  const policies = codes.map(getAutoRetryPolicy);
  if (policies.some((policy) => policy === null || policy === 'never')) {
    return { action: 'pause', codes };
  }

  return { action: 'proceed', codes };
}

function toDiagnosticsArray(
  diagnostic: LogDiagnostic | LogDiagnostic[] | null
): LogDiagnostic[] {
  if (!diagnostic) {
    return [];
  }

  return Array.isArray(diagnostic) ? diagnostic : [diagnostic];
}

function getDiagnosticKey(diagnostic: LogDiagnostic): string {
  return [
    diagnostic.code,
    diagnostic.streamId,
    diagnostic.severity,
    diagnostic.title,
    diagnostic.message,
    diagnostic.recommendation,
    [...diagnostic.containers].sort().join(','),
  ].join('::');
}

function getLatestTimestamp(
  left: string | null,
  right: string | null
): string | null {
  if (!left) {
    return right;
  }

  if (!right) {
    return left;
  }

  return Date.parse(left) >= Date.parse(right) ? left : right;
}

function mergeDiagnostics(
  current: LogDiagnostic,
  incoming: LogDiagnostic
): LogDiagnostic {
  const evidence = [...current.evidence, ...incoming.evidence].filter(
    (item, index, items) =>
      items.findIndex((candidate) =>
        candidate.container === item.container &&
        candidate.stream === item.stream &&
        candidate.timestamp === item.timestamp &&
        candidate.line === item.line
      ) === index
  );

  return {
    ...current,
    containers: [...new Set([...current.containers, ...incoming.containers])],
    detectedAt: getLatestTimestamp(current.detectedAt, incoming.detectedAt),
    evidence,
  };
}

function deduplicateDiagnostics(diagnostics: LogDiagnostic[]): LogDiagnostic[] {
  const deduplicated = new Map<string, LogDiagnostic>();

  diagnostics.forEach((diagnostic) => {
    const key = getDiagnosticKey(diagnostic);
    const existing = deduplicated.get(key);

    deduplicated.set(
      key,
      existing ? mergeDiagnostics(existing, diagnostic) : diagnostic
    );
  });

  return [...deduplicated.values()];
}

// Parsers operate on the collated logical stream and can return one or many
// diagnostics each. We deduplicate equivalent diagnostics here so retry loops
// or repeated log emissions do not surface as duplicated user-facing errors.
//
// A null mode means the caller has no setup mode to scope by (tests, an
// unconfigured stack); every parser runs. Production callers pass the active
// mode so a scenario that only exists in one mode cannot leak into the other.
export function collectDiagnostics(
  lines: ContainerLogLine[],
  mode: SetupMode | null = null,
  parsers: LogParser[] = logParsers
): LogDiagnostic[] {
  const diagnostics = parsers
    .filter(
      (parser) =>
        mode === null || parser.modes === undefined || parser.modes.includes(mode)
    )
    .flatMap((parser) => toDiagnosticsArray(parser.match(lines)));

  return deduplicateDiagnostics(diagnostics);
}
