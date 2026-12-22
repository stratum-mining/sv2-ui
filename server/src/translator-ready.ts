import { readAppState } from './app-state.js';

/**
 * Whether the Translator container at `baseUrl` accepts SV1 miners, which it
 * does only while it is connected to an upstream.
 *
 * An image without `/api/v1/state` answers 404 there, and serves its
 * monitoring API only while it is connected, so for a container that is up
 * a 404 means that it is.
 */
export async function isTranslatorReady(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const state = await readAppState(baseUrl, fetchImpl);
  return state.kind === 'ready' || state.kind === 'unsupported';
}
