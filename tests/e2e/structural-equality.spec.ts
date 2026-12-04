import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { test, expect } from "@playwright/test";
import { caseId, nativeSpecs } from "../../benchmarks/structural-query-equality/fixtures.js";
import { verifyObservation } from "../../benchmarks/structural-query-equality/verify.mjs";

test.use({ locale: "en-US" });
const retained = JSON.parse(readFileSync(new URL("../../benchmarks/structural-query-equality/results/local-2026-12-04.json", import.meta.url), "utf8")) as {
  baseline: string; sourceCommit: string;
  executables: Record<"baseline" | "candidate", { code: string; sha256: string }>;
};
for (const [index, spec] of nativeSpecs().entries()) test(caseId(spec), async ({ page, browser }, testInfo) => {
  await page.route("**/__p22__/fixture.html", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>P22 structural equality</title>" }));
  for (const arm of ["baseline", "candidate"] as const) {
    const executable = retained.executables[arm];
    expect(createHash("sha256").update(executable.code).digest("hex")).toBe(executable.sha256);
    await page.route(`**/__p22__/${arm}.mjs`, (route) => route.fulfill({ contentType: "text/javascript", body: executable.code }));
  }
  await page.goto("/__p22__/fixture.html");
  const observations = [];
  for (const arm of index % 2 ? ["candidate", "baseline"] as const : ["baseline", "candidate"] as const) {
    const observation = await page.evaluate(async ({ spec, arm }) => {
      const fixture = await import(`${location.origin}/benchmarks/structural-query-equality/fixtures.ts`);
      const api = await import(`${location.origin}/__p22__/${arm}.mjs`);
      return fixture.runCase(api, spec);
    }, { spec, arm });
    await testInfo.attach(`structural-equality-${arm}`, {
      body: JSON.stringify({ browserVersion: browser.version(), requestedLocale: "en-US", arm,
        sourceCommit: arm === "baseline" ? retained.baseline : retained.sourceCommit,
        executableSha256: retained.executables[arm].sha256, observation }),
      contentType: "application/json",
    });
    observations.push({ arm, observation });
  }
  for (const { arm, observation } of observations) expect(verifyObservation(observation, arm)).toBe(true);
});
