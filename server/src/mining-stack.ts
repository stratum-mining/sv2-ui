import type { StatusResponse } from './types.js';

/**
 * What differs between a stack that sv2-ui runs itself, as Docker containers,
 * and one that something else runs. One of the two is chosen at startup, so
 * that nothing else in the server has to ask which it is.
 */
export interface MiningStack {
  /** The status the dashboard and the Telegram alerts read. */
  status(): Promise<StatusResponse>;
  /** Whether Docker answers. Null for a stack that does not use it. */
  dockerAvailable(): Promise<boolean | null>;
  /** The sv2-apps versions sv2-ui runs, none when it runs none. */
  sv2AppsVersions(): string[];
  /** What the startup log says about the stack, a line each. */
  describe(): string[];
  /** Starts what follows the stack for as long as sv2-ui runs. */
  follow(): void;
  /** What sv2-ui exiting means for the stack. */
  shutdown(signal: string): Promise<void>;
}
