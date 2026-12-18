import type { HealthStatus } from '@sv2-ui/shared';
import type { SavedState } from './state.js';
import type { StatusResponse } from './types.js';

type StackMode = SavedState['mode'];
type StackContainers = StatusResponse['containers'];

function isUp(status: HealthStatus | undefined): boolean {
  return status === 'healthy' || status === 'starting';
}

export function isStackRunning(mode: StackMode, containers: StackContainers): boolean {
  return mode === 'jd'
    ? isUp(containers.translator?.status) && isUp(containers.jdc?.status)
    : isUp(containers.translator?.status);
}

/**
 * In JD mode JDC keeps mining for SV2 devices connected to it directly while
 * the Translator is stopped, so only the Translator needs to come back.
 * Recreating JDC would disconnect those devices and make it go through its
 * pools from the top again.
 */
export function isOnlyTranslatorStopped(mode: StackMode, containers: StackContainers): boolean {
  return mode === 'jd' && isUp(containers.jdc?.status) && !isUp(containers.translator?.status);
}

/**
 * The stack is up but SV1 miners cannot mine through it: the Translator runs
 * without an upstream, or in JD mode it stopped while JDC keeps running.
 * A Translator that has no upstream stays up and keeps its SV1 port closed,
 * so its container state alone does not tell.
 */
export function isDegraded(
  mode: StackMode,
  containers: StackContainers,
  translatorConnected: boolean
): boolean {
  if (isStackRunning(mode, containers) && translatorConnected) return false;
  return isUp((mode === 'jd' ? containers.jdc : containers.translator)?.status);
}
