export type CasRetryPolicy = {
  maxElapsedMs: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
};

export type CasRetryExhaustionReason = "attempt_limit" | "elapsed_budget";

export class CasRetryExhaustedError extends Error {
  constructor(
    readonly reason: CasRetryExhaustionReason,
    readonly attempts: number,
    readonly elapsedMs: number,
  ) {
    super("CAS retry policy exhausted; read current state before retrying");
    this.name = "CasRetryExhaustedError";
  }
}

export function validateCasRetryPolicy(
  policy: CasRetryPolicy | undefined,
): Readonly<Required<CasRetryPolicy>> | undefined {
  if (policy === undefined) return undefined;
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new TypeError("casRetryPolicy must be an object");
  }
  const result = {
    maxElapsedMs: policy.maxElapsedMs,
    baseDelayMs: policy.baseDelayMs === undefined ? 10 : policy.baseDelayMs,
    maxDelayMs: policy.maxDelayMs === undefined ? 250 : policy.maxDelayMs,
  };
  if (Object.values(result).some((value) =>
    !Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647,
  ) || result.baseDelayMs > result.maxDelayMs) {
    throw new TypeError(
      "casRetryPolicy requires positive integer milliseconds up to 2147483647 and baseDelayMs <= maxDelayMs",
    );
  }
  return Object.freeze(result);
}

export class CasRetryController {
  private readonly startedAt = performance.now();
  private attempts = 0;

  constructor(private readonly policy: Readonly<Required<CasRetryPolicy>>) {}

  async beforeAttempt(): Promise<void> {
    if (this.attempts > 0) {
      const remaining = this.policy.maxElapsedMs - this.elapsed();
      if (remaining <= 0) throw this.exhausted("elapsed_budget");
      const cap = Math.min(
        this.policy.maxDelayMs,
        this.policy.baseDelayMs * 2 ** (this.attempts - 1),
      );
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(remaining, Math.random() * cap)),
      );
      if (this.elapsed() >= this.policy.maxElapsedMs) {
        throw this.exhausted("elapsed_budget");
      }
    }
    this.attempts += 1;
  }

  exhausted(reason: CasRetryExhaustionReason = "attempt_limit"): CasRetryExhaustedError {
    return new CasRetryExhaustedError(reason, this.attempts, this.elapsed());
  }

  private elapsed(): number {
    return Math.max(0, performance.now() - this.startedAt);
  }
}
