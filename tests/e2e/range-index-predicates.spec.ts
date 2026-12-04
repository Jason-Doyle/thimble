import { expect, test } from "@playwright/test";
import { caseId, nativeSpecs } from "../../benchmarks/type-faithful-range-candidates/fixtures.js";

for (const spec of nativeSpecs()) {
  test(`range predicate candidates ${caseId(spec)}`, async ({ page, browser }) => {
    await page.goto("/");
    const observation = JSON.parse(await page.evaluate(async (spec) => {
      // @ts-expect-error Vite serves source modules during browser qualification.
      const api = await import("/src/index.ts");
      // @ts-expect-error Vite serves source modules during browser qualification.
      const { runCase } = await import("/benchmarks/type-faithful-range-candidates/fixtures.ts");
      return JSON.stringify(await runCase(api, spec));
    }, spec));
    await test.info().attach("range-predicate-observation", {
      body: JSON.stringify({ browserVersion: browser.version(), observation }),
      contentType: "application/json",
    });
    expect(observation.correct, JSON.stringify(observation)).toBe(true);
    expect(observation.missingIds).toEqual([]);
  });
}
