/**
 * The attempt budget of a public authentication endpoint.
 *
 * An attempt is taken from the budget when the request is admitted, before
 * any asynchronous work, so requests arriving together cannot all pass the
 * check before the first failure is recorded.
 */

type Budget = { used: number; resetAt: number };

export class AttemptLimiter {
  private budget: Budget | null = null;

  constructor(
    private readonly maxAttempts: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Takes one attempt from the budget, or returns null when the budget is
   * spent. The returned function gives the attempt back: call it only when
   * the request turned out not to be a failed guess.
   */
  admit(): (() => void) | null {
    const now = this.now();
    if (this.budget && now > this.budget.resetAt) this.budget = null;
    if (!this.budget) this.budget = { used: 0, resetAt: now + this.windowMs };

    const admitted = this.budget;
    if (admitted.used >= this.maxAttempts) return null;
    admitted.used += 1;

    let givenBack = false;
    return () => {
      if (givenBack) return;
      givenBack = true;
      admitted.used -= 1;
      if (admitted.used === 0 && this.budget === admitted) this.budget = null;
    };
  }
}
