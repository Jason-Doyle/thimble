export function auditRun(
  raw: unknown,
  manifest: unknown,
  records: unknown[],
  analysis: unknown,
  caps: unknown,
): {
  finalBudgetsProven: boolean;
  mutationLedger: { exactIdentitySetsMatch: boolean; [key: string]: unknown };
  conservativeCapsSatisfied: boolean;
  [key: string]: unknown;
};
