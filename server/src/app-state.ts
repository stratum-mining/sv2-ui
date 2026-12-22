import type { MiningAppState } from '@sv2-ui/shared';
import { readMonitoringJson } from './monitoring-read.js';

const STATE_TIMEOUT_MS = 2_000;
const MAX_STATE_RESPONSE_BYTES = 64 * 1024;
// The reason is a code and the message a sentence. Both are passed on to the
// dashboard, so neither may grow with what the application sends.
const MAX_REASON_LENGTH = 64;
const MAX_MESSAGE_LENGTH = 300;

const READY: MiningAppState = { kind: 'ready', reason: null, message: null };
const UNSUPPORTED: MiningAppState = { kind: 'unsupported', reason: null, message: null };
const UNREACHABLE: MiningAppState = { kind: 'unreachable', reason: null, message: null };

function boundedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

/**
 * Asks the application at `baseUrl` whether it accepts miners and, when it
 * does not, why.
 *
 * JDC and the Translator say so on `/api/v1/state`. `/api/v1/health` cannot
 * tell: it answers `ok` for as long as the process runs, also while the
 * application is not mining.
 */
export async function readAppState(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MiningAppState> {
  const read = await readMonitoringJson(`${baseUrl}/api/v1/state`, {
    signal: AbortSignal.timeout(STATE_TIMEOUT_MS),
    maxBytes: MAX_STATE_RESPONSE_BYTES,
    fetchImpl,
  });
  if (!read) return UNREACHABLE;
  if (!read.ok) return read.status === 404 ? UNSUPPORTED : UNREACHABLE;

  const state = read.body as { ready?: unknown; reason?: unknown; message?: unknown } | null;
  if (state?.ready === true) return READY;
  // Anything that does not say whether it is ready is not a monitoring API.
  if (state?.ready !== false) return UNREACHABLE;
  return {
    kind: 'not-ready',
    reason: boundedText(state.reason, MAX_REASON_LENGTH),
    message: boundedText(state.message, MAX_MESSAGE_LENGTH),
  };
}
