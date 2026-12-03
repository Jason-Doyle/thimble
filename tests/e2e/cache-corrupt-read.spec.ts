import { expect, test } from "@playwright/test";
import { encryptedScenarios } from "../../benchmarks/conditional-corrupt-cache-cleanup/native-fixtures.js";

for (const policy of ["content", "locations"] as const) {
  for (const scenario of encryptedScenarios) {
    test(`conditionally cleans encrypted ${scenario}/${policy}`, async ({ page }) => {
      await page.goto("/");
      const observed = JSON.parse(await page.evaluate(async ({ scenario, policy }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { runEncryptedScenario } = await import("/benchmarks/conditional-corrupt-cache-cleanup/native-fixtures.ts");
        return JSON.stringify(await runEncryptedScenario(scenario, policy));
      }, { scenario, policy }));
      expect(observed.correct, JSON.stringify(observed)).toBe(true);
    });
  }
  for (const limit of ["bounded", "unbounded"] as const) {
    test(`reopens encrypted cleanup connection/${policy}/${limit}`, async ({ page }) => {
      await page.goto("/");
      const observed = JSON.parse(await page.evaluate(async ({ policy, limit }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { runReopenedConnection } = await import("/benchmarks/conditional-corrupt-cache-cleanup/native-fixtures.ts");
        return JSON.stringify(await runReopenedConnection(policy, limit));
      }, { policy, limit }));
      expect(observed.correct, JSON.stringify(observed)).toBe(true);
    });
  }
  test(`keeps queued encrypted replacement atomic/${policy}`, async ({ page }) => {
    await page.goto("/");
    const observed = JSON.parse(await page.evaluate(async (policy) => {
      // @ts-expect-error Vite serves source modules during browser qualification.
      const { runAtomicCleanup } = await import("/benchmarks/conditional-corrupt-cache-cleanup/native-fixtures.ts");
      return JSON.stringify(await runAtomicCleanup(policy));
    }, policy));
    expect(observed.correct, JSON.stringify(observed)).toBe(true);
  });
}
