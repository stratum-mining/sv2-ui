import type { HealthStatus, MiningAppState } from '@sv2-ui/shared';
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

/** What a JDC container said about itself the last time it was asked. */
export interface JdcObservation {
  containerId: string;
  state: MiningAppState;
  /** When this container was first seen in this state, in milliseconds. */
  since: number;
}

/**
 * Asks the JDC of a JD stack what it says about itself. Null when JDC is not
 * up or not part of the stack: it is not asked then.
 *
 * `previous` is what the last call returned. A container that still gives the
 * same reason keeps the time it was first seen with it, whatever the words it
 * now has for it.
 */
export async function observeJdc(
  mode: StackMode,
  containers: StackContainers,
  readJdcState: () => Promise<MiningAppState>,
  previous: JdcObservation | null,
  now: number,
): Promise<JdcObservation | null> {
  if (mode !== 'jd' || !containers.jdc || !isUp(containers.jdc.status)) return null;
  const state = await readJdcState();
  const unchanged = previous !== null && previous.containerId === containers.jdc.id &&
    previous.state.kind === state.kind && previous.state.reason === state.reason;
  return { containerId: containers.jdc.id, state, since: unchanged ? previous.since : now };
}

/**
 * Reports a JDC container that cannot reach Bitcoin Core as stopped.
 *
 * JDC stays up when it cannot reach Bitcoin Core, and keeps trying. But its
 * container sees the node through the socket file it was given when it was
 * created, and a node that restarts listens on a new file, which that
 * container never sees. So this JDC can only reconnect from a new container.
 * A stopped JDC gets one: the auto-start reconciler starts the stack again
 * once the node answers on its socket. Counting this JDC as stopped takes it
 * down the same path, and reports mining as stopped meanwhile.
 *
 * Only the lost node counts. Another reason for which JDC is not mining, such
 * as a node that is still syncing, is one JDC gets over by itself.
 *
 * The container id keeps what one container said from being held against the
 * one that replaced it.
 */
export function withJdcWithoutNodeStopped(
  containers: StackContainers,
  observation: JdcObservation | null,
): StackContainers {
  const lostNode = observation?.state.kind === 'not-ready' &&
    observation.state.reason === 'template_provider_unreachable';
  if (!lostNode || containers.jdc?.id !== observation.containerId) return containers;
  return { ...containers, jdc: { ...containers.jdc, status: 'stopped' } };
}
