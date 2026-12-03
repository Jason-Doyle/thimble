import { expect, test } from "@playwright/test";
import { encryptedScenarios } from "../../benchmarks/ordered-persistent-cache-mutations/native-fixtures.js";

for (const policy of ["content", "locations"] as const) {
  for (const scenario of encryptedScenarios) {
    test(`orders encrypted persistent ${scenario}/${policy}`, async ({ page }) => {
      await page.goto("/");
      const observed = JSON.parse(await page.evaluate(async ({ scenario, policy }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { runEncryptedScenario } = await import("/benchmarks/ordered-persistent-cache-mutations/native-fixtures.ts");
        return JSON.stringify(await runEncryptedScenario(scenario, policy));
      }, { scenario, policy }));
      expect(observed.correct, JSON.stringify(observed)).toBe(true);
    });
  }
  for (const later of ["set", "delete"] as const) {
    test(`orders ${later} after late WebCrypto/${policy}`, async ({ page }) => {
      await page.goto("/");
      const observed = JSON.parse(await page.evaluate(async ({ later, policy }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { runLateCrypto } = await import("/benchmarks/ordered-persistent-cache-mutations/native-fixtures.ts");
        return JSON.stringify(await runLateCrypto(later, policy));
      }, { later, policy }));
      expect(observed.correct, JSON.stringify(observed)).toBe(true);
    });
  }
}
