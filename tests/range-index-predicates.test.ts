import { describe, expect, it } from "vitest";
import * as api from "../src/index.js";
import {
  recipes,
  runCase,
} from "../benchmarks/type-faithful-range-candidates/fixtures.js";

describe("type-faithful range-index candidates", () => {
  it.each(recipes)("matches indexed scalar predicates for %s", async (recipe) => {
    const row = await runCase(api, { recipe, path: "ids", budget: "wide", payload: "multibyte", replicate: 0 });
    expect(row.missingIds).toEqual([]);
    expect(row.falsePositiveIds).toEqual([]);
    expect(row.correct, JSON.stringify(row.outcome)).toBe(true);
  });

  it.each(["snapshot-full", "snapshot-covered"] as const)(
    "keeps genuine candidate bounds before residual filtering and limit through %s",
    async (path) => {
      const row = await runCase(api, { recipe: "residual-budget", path, budget: "tight", payload: "ascii", replicate: 0 });
      expect(row.kind).toBe("legitimate-rejection");
      expect(row.candidateIds).toHaveLength(3);
      expect(row.calls.filter((call) => (call as { kind: string }).kind === "remote")).toHaveLength(2);
      expect(row.correct).toBe(true);
    },
  );
});
