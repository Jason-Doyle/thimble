import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { test, expect } from "@playwright/test";
import { caseId, nativeSpecs } from "../../benchmarks/persistent-read-coalescing/fixtures.js";
import { verifyObservation } from "../../benchmarks/persistent-read-coalescing/verify.mjs";

const retained = JSON.parse(readFileSync(new URL("../../benchmarks/persistent-read-coalescing/results/local-2026-12-04.json", import.meta.url), "utf8")) as {
  sourceCommit: string; baseline: string;
  executables: Record<"baseline" | "candidate", { code: string; sha256: string }>;
};
for (const [index, spec] of nativeSpecs().entries()) test(caseId(spec), async ({ page, browser }, testInfo) => {
  await page.route("**/__p21__/fixture.html", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>P21 persistent reads</title>" }));
  for (const arm of ["baseline", "candidate"] as const) {
    const executable = retained.executables[arm];
    expect(createHash("sha256").update(executable.code).digest("hex")).toBe(executable.sha256);
    await page.route(`**/__p21__/${arm}.mjs`, (route) => route.fulfill({ contentType: "text/javascript", body: executable.code }));
  }
  await page.goto("/__p21__/fixture.html");
  const observations = [];
  for (const arm of index % 2 ? ["candidate", "baseline"] as const : ["baseline", "candidate"] as const) {
    const { observation, webLocks } = await page.evaluate(async ({ spec, arm }) => {
      const fixture = await import(`${location.origin}/benchmarks/persistent-read-coalescing/fixtures.ts`);
      const api = await import(`${location.origin}/__p21__/${arm}.mjs`);
      return { observation: await fixture.runCase(api, spec, "indexeddb"), webLocks: Boolean(navigator.locks) };
    }, { spec, arm });
    await testInfo.attach(`persistent-read-${arm}`, {
      body: JSON.stringify({ browserVersion: browser.version(), webLocks, arm,
        sourceCommit: arm === "baseline" ? retained.baseline : retained.sourceCommit,
        executableSha256: retained.executables[arm].sha256, observation }),
      contentType: "application/json",
    });
    observations.push({ arm, observation, webLocks });
  }
  for (const { arm, observation, webLocks } of observations) {
    expect(webLocks).toBe(true);
    expect(verifyObservation(observation, arm)).toBe(true);
  }
});
