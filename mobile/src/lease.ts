export const leaseLifetimeMs = 1500;

type Lease = { counter: number; expiresAt: number };

export class InputLease {
  #counter = 0;
  #waitingSince?: number;
  #recoveryRequested = false;

  needsVideoRecovery(now: number): boolean {
    if (this.get(now) !== undefined || this.#recoveryRequested) return false;
    this.#waitingSince ??= now;
    if (now - this.#waitingSince < 4000) return false;
    this.#recoveryRequested = true;
    return true;
  }
  #current?: Lease;

  accept(counter: unknown, now: number): boolean {
    if (typeof counter !== 'number' || !Number.isSafeInteger(counter) || counter <= this.#counter) return false;
    this.#waitingSince = undefined;
    this.#recoveryRequested = false;
    this.#counter = counter;
    this.#current = { counter, expiresAt: now + leaseLifetimeMs };
    return true;
  }

  get(now: number): number | undefined {
    if (this.#current && this.#current.expiresAt > now) return this.#current.counter;
  }

  revoke(reset = false): void {
    this.#current = undefined;
    if (reset) {
      this.#counter = 0;
      this.#waitingSince = undefined;
      this.#recoveryRequested = false;
    }
  }
}
