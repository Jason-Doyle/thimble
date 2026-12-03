import { expect, test } from "@playwright/test";
import { nativeScenarios } from "../../benchmarks/empty-key-memory-eviction/native-fixtures.js";

for (const scenario of nativeScenarios) for (const pressure of ["entries", "bytes"] as const) {
  test(`bounds empty-key memory ${scenario}/${pressure}`, async ({ page, browser }) => {
    await page.goto("/");
    const observed = JSON.parse(await page.evaluate(async ({ scenario, pressure }) => {
      // @ts-expect-error Vite serves source modules during browser qualification.
      const { runNativeMemory } = await import("/benchmarks/empty-key-memory-eviction/native-fixtures.ts");
      return JSON.stringify(runNativeMemory(scenario, pressure));
    }, { scenario, pressure }));
    await test.info().attach("memory-observation", { body: JSON.stringify({ browserVersion: browser.version(), observation: observed }), contentType: "application/json" });
    expect(observed.correct, JSON.stringify(observed)).toBe(true);
    expect(observed.work.budgetPass).toBe(true);
  });
}
for (const policy of ["content", "locations"] as const) for (const rawEmptySeed of [true, false]) {
  test(`bounds connection-factory shared memory/${policy}/empty-${rawEmptySeed}`, async ({ page, browser }) => {
    await page.goto("/");
    const observed = JSON.parse(await page.evaluate(async ({ policy, rawEmptySeed }) => {
      // @ts-expect-error Vite serves source modules during browser qualification.
      const { runFactoryCase } = await import("/benchmarks/empty-key-memory-eviction/native-fixtures.ts");
      return JSON.stringify(await runFactoryCase(policy, rawEmptySeed));
    }, { policy, rawEmptySeed }));
    await test.info().attach("factory-observation", { body: JSON.stringify({ browserVersion: browser.version(), observation: observed }), contentType: "application/json" });
    expect(observed.correct, JSON.stringify(observed)).toBe(true);
    expect(observed.metrics.every((value: { persistentAvailable: boolean }) => !value.persistentAvailable)).toBe(true);
  });
}
