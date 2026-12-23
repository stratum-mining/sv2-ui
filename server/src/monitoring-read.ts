import { readJsonWithLimit } from './bounded-json.js';

export interface MonitoringJsonRead {
  status: number;
  /** Whether the status is a 2xx one. */
  ok: boolean;
  /** The parsed body of a 2xx answer, null for any other status. */
  body: unknown;
}

/**
 * Reads JSON from the monitoring API of JDC or the Translator. Null when
 * there is nothing to read: the service cannot be reached or takes too long,
 * or it answers with more than `maxBytes` or with something that is not JSON.
 *
 * A monitoring API never redirects, so a redirect is a failed read. Following
 * one would send the request to an address nobody configured, and hand what
 * answers there to whoever reads the dashboard or the Telegram chat.
 */
export async function readMonitoringJson(
  url: string,
  options: { signal: AbortSignal; maxBytes: number; fetchImpl?: typeof fetch },
): Promise<MonitoringJsonRead | null> {
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      signal: options.signal,
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, ok: false, body: null };
    }
    return {
      status: response.status,
      ok: true,
      body: await readJsonWithLimit(response, options.maxBytes),
    };
  } catch {
    return null;
  }
}
