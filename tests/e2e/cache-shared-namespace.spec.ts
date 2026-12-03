import { expect, test } from "@playwright/test";
import { encryptedScenarios } from "../../benchmarks/shared-persistent-namespace-ordering/native-fixtures.js";

for (const policy of ["content", "locations"] as const) {
  for (const scenario of encryptedScenarios) {
    test(`coordinates encrypted shared namespace ${scenario}/${policy}`, async ({ page }) => {
      await page.goto("/");
      const observed = JSON.parse(await page.evaluate(async ({ scenario, policy }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { runEncryptedScenario } = await import("/benchmarks/shared-persistent-namespace-ordering/native-fixtures.ts");
        return JSON.stringify(await runEncryptedScenario(scenario, policy));
      }, { scenario, policy }));
      await test.info().attach("namespace-observation", { body: JSON.stringify(observed), contentType: "application/json" });
      expect(observed.correct, JSON.stringify(observed)).toBe(true);
      expect(observed.encryption.encryptedRowsOnly).toBe(true);
      expect(observed.encryption.nonExtractableAesKey).toBe(true);
      expect(observed.encryption.rowsChecked).toBeGreaterThan(0);
    });
  }
  test(`coordinates connection-factory custom namespace/${policy}`, async ({ page }) => {
    await page.goto("/");
    const observed = JSON.parse(await page.evaluate(async policy => {
      // @ts-expect-error Vite serves source modules during browser qualification.
      const { runEncryptedFactory } = await import("/benchmarks/shared-persistent-namespace-ordering/native-fixtures.ts");
      return JSON.stringify(await runEncryptedFactory(policy));
    }, policy));
    await test.info().attach("factory-observation", { body: JSON.stringify(observed), contentType: "application/json" });
    expect(observed.correct, JSON.stringify(observed)).toBe(true);
    expect(observed.sequential.counts).toEqual({ get: 3, set: 3, delete: 1 });
    expect(observed.sequential.clones).toBe(2);
    expect(observed.encryption.encryptedRowsOnly).toBe(true);
    expect(observed.encryption.nonExtractableAesKey).toBe(true);
    expect(observed.encryption.rowsChecked).toBeGreaterThan(0);
  });
}
