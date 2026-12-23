import type { DiagnosisRetryDecision } from './logs/parsers.js';

/**
 * Checks to wait before each further Translator restart: the first restart
 * happens on the check that finds it stopped, later ones after 1, 2, then 3
 * checks. A Translator that stops again right after a restart has a problem a
 * restart does not fix, and each restart removes the container and its logs.
 */
const RESTART_BACKOFF_CHECKS = [1, 2, 3];

/**
 * Consecutive checks the Translator must be seen connected before recovery
 * ends, so that one failing again right after it connects keeps its backoff.
 */
const CONFIRM_UP_CHECKS = 2;

/**
 * How long the Translator may stay without an upstream that is ready for it.
 * tProxy waits up to a minute before it tries its upstreams again, so a shorter
 * time would report an outage for a Translator that is about to reconnect.
 */
export const TRANSLATOR_FAILING_AFTER_MS = 2 * 60_000;

export type TranslatorObservation =
  // Running and connected to its upstream.
  | { kind: 'up'; containerId: string }
  | {
      kind: 'down';
      /** The container exited; false when it runs without an upstream. */
      stopped: boolean;
      /** JD mode: JDC has an upstream, so it accepts the Translator. Always true without JDC. */
      upstreamReady: boolean;
    }
  // Not meant to be running, or JDC is down in JD mode: the full stack
  // restart owns recovery then.
  | { kind: 'not-applicable' };

export type TranslatorRecoveryStatus = {
  /**
   * The Translator container last confirmed connected to its upstream, null
   * while it is not. An id rather than a flag, so that a container created
   * since the last check is not taken for the one that was connected.
   */
  connectedContainerId: string | null;
  downForSecs: number | null;
  failing: boolean;
};

/** What the diagnosis gate decided for a due Translator restart. */
export type TranslatorGateDecision = {
  /** Whether the restart may proceed. */
  allowed: boolean;
  /** Caller-loggable explanation; null when nothing needs saying. */
  message: string | null;
};

/**
 * Tracks a Translator that cannot serve SV1 miners, either stopped while JDC
 * keeps running or running without an upstream, so the dashboard can tell a
 * short reconnect from an outage. It also paces the restarts of a stopped one.
 */
export class TranslatorRecovery {
  private connectedContainerId: string | null = null;
  private downSince: number | null = null;
  private failingSince: number | null = null;
  /** The last check that found the Translator down. */
  private lastDownAt: number | null = null;
  private stopped = false;
  private restarts = 0;
  private checksUntilRestart = 0;
  private upChecks = 0;
  /** The paused-diagnosis code already logged, to log the pause only once. */
  private pauseLoggedFor: string | null = null;

  /** Record one recovery check. */
  observe(observation: TranslatorObservation, now: number): void {
    if (observation.kind === 'not-applicable') {
      this.reset();
      return;
    }

    if (observation.kind === 'up') {
      if (this.downSince !== null) {
        this.upChecks += 1;
        if (this.upChecks < CONFIRM_UP_CHECKS) return;
        this.reset();
      }
      this.connectedContainerId = observation.containerId;
      return;
    }

    this.connectedContainerId = null;
    this.upChecks = 0;
    this.downSince ??= now;
    this.lastDownAt = now;
    this.stopped = observation.stopped;
    // A Translator failing to reach JDC is expected while JDC has no
    // upstream; only time spent down while its upstream is ready counts as
    // failing.
    this.failingSince = observation.upstreamReady ? (this.failingSince ?? now) : null;
    // Only checks that find it stopped count: one that runs without an
    // upstream reconnects by itself, and restarting it would not help.
    if (this.stopped && this.checksUntilRestart > 0) this.checksUntilRestart -= 1;
  }

  restartDue(): boolean {
    return this.stopped && this.upChecks === 0 && this.checksUntilRestart === 0;
  }

  recordRestart(): void {
    this.restarts += 1;
    this.checksUntilRestart =
      RESTART_BACKOFF_CHECKS[Math.min(this.restarts, RESTART_BACKOFF_CHECKS.length) - 1];
  }

  status(now: number): TranslatorRecoveryStatus {
    return {
      connectedContainerId: this.connectedContainerId,
      downForSecs: this.downSince === null ? null : Math.floor((now - this.downSince) / 1000),
      failing: this.failingSince !== null &&
        this.failingUntil(now) - this.failingSince >= TRANSLATOR_FAILING_AFTER_MS,
    };
  }

  /**
   * Consult the diagnoses in the stopped containers' logs before a restart
   * that is otherwise due, and decide whether it may proceed.
   *
   * Same policy as the auto-start reconciler (shared evaluateDiagnosisPolicy)
   * but its own log-once state, because these are two independent loops:
   *
   * - 'pause': a fatal, user-actionable diagnosis (unknown-user) or an
   *   unrecognized one. The restart removes the Translator container, Docker
   *   deletes its logs, and the banner would blink while the evidence the
   *   user needs disappears. Logged once per occurrence; the observation
   *   keeps ticking so downForSecs/failing still count.
   * - 'proceed': no diagnosis or only 'retry' codes; the restart proceeds
   *   with the existing 1-2-3 check backoff.
   *
   * Returns whether to restart plus a message to log once per occurrence.
   */
  gateRestart(decision: DiagnosisRetryDecision): TranslatorGateDecision {
    if (decision.action === 'pause') {
      const key = decision.codes.join(', ');
      const message =
        this.pauseLoggedFor === key
          ? null
          : `Translator recovery: Translator stopped with a diagnosed failure (${key}). ` +
            'Not restarting: the fix requires user action, and the diagnostic banner ' +
            'needs the container logs to stay on screen.';
      this.pauseLoggedFor = key;
      return { allowed: false, message };
    }

    this.pauseLoggedFor = null;
    return { allowed: true, message: null };
  }

  /**
   * Up to when the time without an upstream counts. While a first check has
   * found the Translator connected and the next one has yet to confirm it,
   * that is the last check that found it down: an outage must not be declared
   * in the seconds it takes to confirm that it is over. The time is not given
   * back either, so a Translator that loses its upstream again right after
   * each time it connects is still reported.
   */
  private failingUntil(now: number): number {
    return this.upChecks > 0 && this.lastDownAt !== null ? this.lastDownAt : now;
  }

  private reset(): void {
    this.connectedContainerId = null;
    this.downSince = null;
    this.failingSince = null;
    this.lastDownAt = null;
    this.stopped = false;
    this.restarts = 0;
    this.checksUntilRestart = 0;
    this.upChecks = 0;
    this.pauseLoggedFor = null;
  }
}
