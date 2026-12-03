import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { IndexedDbObjectCache } from "../src/browser/cache.js";
import { runTrial, scenarios } from "../benchmarks/conditional-corrupt-cache-cleanup/fixtures.js";

describe("conditional failed-decryption cleanup", () => {
  for (const scenario of scenarios) for (const limit of ["unbounded", "bounded"] as const) {
    it(`preserves ${scenario}/${limit}`, async () => {
      const result = await runTrial(IndexedDbObjectCache, scenario, "content", limit);
      expect(result.correct, JSON.stringify(result)).toBe(true);
      if (scenario === "successful-read" || scenario === "cache-miss") {
        expect(result.events.filter((event) => event.phase === "work" && event.event === "transaction")
          .map(({ mode, stores }) => ({ mode, stores }))).toEqual([{ mode: "readonly", stores: ["objects"] }]);
        expect(result.events.filter((event) => event.phase === "work" && event.event === "request")
          .map(({ store, method, key }) => ({ store, method, key })))
          .toEqual([{ store: "objects", method: "get", key: "p15:notes/HEAD.json" }]);
      }
    });
  }
  for (const limit of ["unbounded", "bounded"] as const) {
    it(`keeps comparison and deletion atomic/${limit}`, async () => {
      const result = await runTrial(IndexedDbObjectCache, "unchanged-corrupt", "content", limit, "head", { atomic: true });
      expect(result.correct, JSON.stringify(result)).toBe(true);
    });
  }
  for (const deleteOverride of ["instance", "prototype"] as const) {
    it(`preserves delegated ${deleteOverride} delete hooks`, async () => {
      const result = await runTrial(IndexedDbObjectCache, "replaced-set", "content", "unbounded", "head", { deleteOverride });
      expect(result.correct, JSON.stringify(result)).toBe(true);
      expect(result.delegatedDeletes).toBe(1);
    });
  }
  for (const view of ["iv", "ciphertext"] as const) {
    it(`compares sliced binary ${view} views`, async () => {
      const result = await runTrial(IndexedDbObjectCache, "same-iv-new-ciphertext", "content", "unbounded", "head", { view });
      expect(result.correct, JSON.stringify(result)).toBe(true);
    });
  }
  it("uses the exact scoped special key", async () => {
    const result = await runTrial(IndexedDbObjectCache, "replaced-set", "locations", "bounded", "head",
      { key: "__proto__:\u03bb/HEAD.json" });
    expect(result.correct, JSON.stringify(result)).toBe(true);
  });
  it("preserves an incomparable changed current payload without disabling persistence", async () => {
    const result = await runTrial(IndexedDbObjectCache, "same-iv-new-ciphertext", "content", "bounded", "head",
      { incomparableCurrent: true });
    expect(result.correct, JSON.stringify(result)).toBe(true);
    expect(result.action.metrics.persistentErrors).toBe(0);
    expect(result.action.metrics.persistentAvailable).toBe(true);
  });
  it("uses the current connection after closing and reopening during decryption", async () => {
    const result = await runTrial(IndexedDbObjectCache, "replaced-set", "content", "bounded", "head",
      { closeDuringRead: true });
    expect(result.correct, JSON.stringify(result)).toBe(true);
    expect(result.action.metrics.persistentErrors).toBe(0);
    expect(result.action.metrics.persistentAvailable).toBe(true);
  });
  it("preserves fallback when the cleanup transaction aborts", async () => {
    const result = await runTrial(IndexedDbObjectCache, "unchanged-corrupt", "content", "bounded", "head", { abortCleanup: true });
    expect(result.correct, JSON.stringify(result)).toBe(true);
    expect(result.cleanupAborted).toBe(true);
    expect(result.action.metrics.persistentErrors).toBe(1);
    expect(result.action.metrics.persistentAvailable).toBe(false);
  });
});
