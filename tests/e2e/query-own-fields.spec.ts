import { expect, test } from "@playwright/test";
import { caseId, nativeSpecs } from "../../benchmarks/own-field-query-projections/fixtures.js";

for (const spec of nativeSpecs()) {
  test(`owns query fields ${caseId(spec)}`, async ({ page, browser }) => {
    await page.goto("/");
    const observation = JSON.parse(await page.evaluate(async (spec) => {
      // @ts-expect-error Vite serves source modules during browser qualification.
      const api = await import("/src/index.ts");
      // @ts-expect-error Vite serves source modules during browser qualification.
      const { runCase } = await import("/benchmarks/own-field-query-projections/fixtures.ts");
      return JSON.stringify(await runCase(api, spec));
    }, spec));
    await test.info().attach("own-field-observation", {
      body: JSON.stringify({ browserVersion: browser.version(), observation }),
      contentType: "application/json",
    });
    expect(observation.correct, JSON.stringify(observation)).toBe(true);
    expect(observation.clones.some((event: { input: { type: string } }) => event.input.type === "function")).toBe(false);
  });
}
