import { readJsonWithLimit } from './bounded-json.js';

const READY_TIMEOUT_MS = 2_000;
const MAX_STATE_RESPONSE_BYTES = 64 * 1024;

/**
 * Whether the Translator at `baseUrl` accepts SV1 miners, which it does only
 * while it is connected to an upstream.
 *
 * tProxy says so on `/api/v1/state`. An image without that endpoint answers
 * 404 there, and serves its monitoring API only while it is connected, so a
 * 404 means that it is. `/api/v1/health` cannot tell: a tProxy that has
 * `/api/v1/state` answers `ok` there for as long as it runs.
 */
export async function isTranslatorReady(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(`${baseUrl}/api/v1/state`, {
      signal: AbortSignal.timeout(READY_TIMEOUT_MS),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return response.status === 404;
    }
    const state = await readJsonWithLimit(response, MAX_STATE_RESPONSE_BYTES) as { ready?: unknown } | null;
    return state?.ready === true;
  } catch {
    return false;
  }
}
