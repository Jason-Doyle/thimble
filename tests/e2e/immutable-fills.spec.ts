import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { test, expect } from "@playwright/test";
import { caseId, nativeSpecs } from "../../benchmarks/immutable-fill-coalescing/fixtures.js";
import { assertLogoutContract } from "../../benchmarks/lifecycle-logout-regression/assert-logout.js";

const retained = JSON.parse(readFileSync(new URL("../../benchmarks/immutable-fill-coalescing/results/local-2026-12-04.json", import.meta.url), "utf8")) as {
  sourceCommit: string; baseline: string;
  executables: Record<"baseline" | "candidate", { code: string; sha256: string }>;
};
const protocol = JSON.parse(readFileSync(new URL("../../benchmarks/immutable-fill-coalescing/protocol.json", import.meta.url), "utf8")) as {
  expectedExerciseWork: Record<string, Record<"baseline" | "candidate", Array<number | "fanout">>>;
};
for (const [index, spec] of nativeSpecs().entries()) test(caseId(spec), async ({ page, browser }, testInfo) => {
  await page.route("**/__p20__/fixture.html", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>P20 immutable fills</title>" }));
  for (const arm of ["baseline", "candidate"] as const) {
    const executable = retained.executables[arm];
    expect(createHash("sha256").update(executable.code).digest("hex")).toBe(executable.sha256);
    await page.route(`**/__p20__/${arm}.mjs`, (route) => route.fulfill({ contentType: "text/javascript", body: executable.code }));
  }
  await page.goto("/__p20__/fixture.html");
  const arms = index % 2 ? ["candidate", "baseline"] as const : ["baseline", "candidate"] as const;
  for (const arm of arms) {
    const observation = await page.evaluate(async ({ spec, arm }) => {
      const fixture = await import(`${location.origin}/benchmarks/immutable-fill-coalescing/fixtures.ts`);
      const api = await import(`${location.origin}/__p20__/${arm}.mjs`);
      return fixture.runCase(api, spec);
    }, { spec, arm });
    await testInfo.attach(`immutable-fill-${arm}`, {
      body: JSON.stringify({
        browserVersion: browser.version(), arm,
        sourceCommit: arm === "baseline" ? retained.baseline : retained.sourceCommit,
        executableSha256: retained.executables[arm].sha256, observation,
      }),
      contentType: "application/json",
    });
    expect(observation.fatal).toBeNull();
    expect(observation.cleanup).toEqual({ empty: true, restored: true });
    expect(observation.inputsUnchanged).toBe(true);
    expect(observation.ownership.detached).toBe(true);
    if (spec.recipe === "logout-during-fill") {
      assertLogoutContract(observation, spec.fanout, arm === "baseline" ? "historical-p20" : "qualified-p20");
      continue;
    }
    const counts = protocol.expectedExerciseWork[spec.recipe]![arm]!.map((value) => value === "fanout" ? spec.fanout : value);
    expect([observation.work.exercise.remoteAttempts, observation.work.exercise.publications]).toEqual(counts);
    expect(observation.work.exercise.persistentSets).toBe(counts[1]);
  }
});
