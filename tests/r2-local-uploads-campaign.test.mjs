import { describe, expect, it, vi } from "vitest";
import { Cloud, awaitReadiness, continuationUsage } from "../benchmarks/r2-local-uploads/cloud.mjs";
import { auditRun } from "../benchmarks/r2-local-uploads/post-run-audit.mjs";

const budget = (requests = 1) => ({ requests, mutations: 0, calls: 2, putBytes: 3 });
function previous(callers = false) {
  return {
    runId: "p7-synthetic",
    cleanup: { complete: true, removal: { credentialsRemoved: true } },
    executionError: { message: "Azure PUT failed (HTTP 409, code RegistryErrorResponse)" },
    created: { callers: callers ? ["owned-eastus", "owned-northeurope"] : [] },
    events: callers ? [{ phase: "caller-running", region: "eastus" }] : [],
    controllerUsed: budget(), cleanupUsed: budget(2), carryoverUsed: budget(3),
    callerLogs: callers ? [{
      region: "eastus", state: { state: "Terminated", exitCode: 0 },
      records: [{ kind: "caller-stopped", budget: budget(4) }],
    }] : [],
  };
}
const ready = () => [
  { key: "p7-control/claims/eastus.json", value: { region: "eastus", runId: "p7-synthetic" } },
  { key: "p7-control/frames/eastus/ready.json", value: { region: "eastus", kind: "caller-ready" } },
];

describe("R2 Local Uploads campaign continuation", () => {
  it("carries every prior allocation forward without modifying the previous ledger", () => {
    const state = previous();
    const original = JSON.stringify(state);
    expect(continuationUsage(state)).toEqual({ requests: 6, mutations: 0, calls: 6, putBytes: 9 });
    expect(JSON.stringify(state)).toBe(original);
  });

  describe("R2 post-capture budget and shutdown integrity", () => {
    const budget = { requests: 1, mutations: 1, calls: 1, putBytes: 1 };
    const caps = { workerRequests: 100, measuredAndWarmupMutationRequests: 100, objectStoreCallsIncludingSetupAndCleanup: 100, storedBytes: 100, wallClockMinutes: 100 };
    function fixture() {
      const mutation = { region: "eastus", collection: "fixture", arm: "A", step: 0 };
      const raw = { events: [{ phase: "cleanup-started", at: "2026-12-02T00:00:00Z" }],
        callerLogs: [{ region: "eastus", state: { state: "Terminated", exitCode: 0 }, records: [
          { kind: "mutation-started", ...mutation }, { kind: "mutation-outcome", ...mutation },
          { kind: "caller-stopped", budget },
        ] }], controllerBudget: budget, cleanupBudget: budget };
      for (const region of ["northeurope", "australiaeast"]) raw.callerLogs.push({
        region, state: { state: "Terminated", exitCode: 0 },
        records: [{ kind: "caller-stopped", budget: { ...budget, mutations: 0 } }],
      });
      const manifest = { resources: { callers: raw.callerLogs.map(({ region }) => ({ region })) }, quotas: { eachRegionalCaller: budget } };
      const records = [{ value: { kind: "pair", cell: mutation, samples: [{
        ...mutation, acknowledged: true, warmup: true, acknowledgementAt: "2026-12-02T00:00:01Z",
        uploaderRead: { ok: true }, nearRead: { ok: true },
      }] } }];
      return { raw, manifest, records, analysis: { rows: [], qualified: false, elapsedMinutes: 1, consumption: budget } };
    }

    it("rejects a stopped marker followed by a late outcome and retains a conservative allocation bound", () => {
      const f = fixture();
      const logs = f.raw.callerLogs[0].records;
      logs.push(logs.splice(1, 1)[0]);
      const audit = auditRun(f.raw, f.manifest, f.records, f.analysis, caps);
      expect(audit.callers[0].recordsAfterStopped).toEqual(["mutation-outcome"]);
      expect(audit.finalBudgetsProven).toBe(false);
      expect(audit.conservativeConsumptionUpperBound.calls).toBe(5);
      expect(audit.reportedSnapshotConsumptionIsFullyFinal).toBe(false);
      expect(audit.qualified).toBe(false);
    });

    it("matches exact mutation identities rather than accepting equal aggregate counts", () => {
      const f = fixture();
      f.raw.callerLogs[0].records[1].step = 1;
      const audit = auditRun(f.raw, f.manifest, f.records, f.analysis, caps);
      expect(audit.mutationLedger.admissions).toBe(audit.mutationLedger.capturedSamples);
      expect(audit.mutationLedger.exactIdentitySetsMatch).toBe(false);
    });

    it("retains a failed warm-up read after cleanup without labelling it stale or missing data", () => {
      const f = fixture();
      f.records[0].value.samples[0].nearRead = { ok: false, error: "Error", body: null, receipt: null };
      const audit = auditRun(f.raw, f.manifest, f.records, f.analysis, caps);
      expect(audit.readFailures).toMatchObject([{
        warmup: true, mode: undefined, acknowledgementAfterCleanupStarted: true,
        workerReceiptCaptured: false, bodyCaptured: false,
      }]);
    });
  });

  it("includes clean stopped-caller consumption after a verified pre-trial registry failure", () => {
    expect(continuationUsage(previous(true), ready())).toEqual({ requests: 10, mutations: 0, calls: 8, putBytes: 12 });
  });

  it("rejects trial admission even when no performance outcome was captured", () => {
    const state = previous(true);
    state.events.push({ phase: "local-uploads-before", region: "eastus" });
    expect(() => continuationUsage(state, ready())).toThrow(/before trial admission/);
  });

  it("rejects performance or orphaned-intent records rather than silently resampling", () => {
    for (const directory of ["frames", "intents"]) {
      const records = [...ready(), { key: `p7-control/${directory}/eastus/fixture/step-00.json`, value: {} }];
      expect(() => continuationUsage(previous(true), records)).toThrow(/Performance, orphaned/);
    }
  });

  it("rejects absent stopped budgets, nonzero mutations and different provider failures", () => {
    const missing = previous(true);
    missing.callerLogs = [];
    expect(() => continuationUsage(missing, ready())).toThrow();
    const mutated = previous(true);
    mutated.callerLogs[0].records[0].budget.mutations = 1;
    expect(() => continuationUsage(mutated, ready())).toThrow(/zero-mutation/);
    const different = previous(true);
    different.executionError.message = "different failure";
    expect(() => continuationUsage(different, ready())).toThrow(/verified unmeasured/);
  });

  it("rejects mutation-admission logs even with a zero reported mutation counter", () => {
    const state = previous(true);
    state.callerLogs[0].records.unshift({ kind: "mutation-started" });
    expect(() => continuationUsage(state, ready())).toThrow(/zero-mutation/);
  });

  it("rejects incomplete cleanup and invalid or negative consumption", () => {
    const incomplete = previous();
    incomplete.cleanup.complete = false;
    expect(() => continuationUsage(incomplete)).toThrow(/cleaned setup failure/);
    for (const calls of [-1, Number.NaN]) {
      const invalid = previous();
      invalid.controllerUsed.calls = calls;
      expect(() => continuationUsage(invalid)).toThrow(/Invalid previous/);
    }
  });

  it("retains provider diagnostics privately without including them in the public error", async () => {
    const body = JSON.stringify({ error: { code: "RegistryErrorResponse", message: "synthetic registry detail" } });
    const cloud = new Cloud({ resources: { resourceGroup: "owned" } });
    cloud.refreshedAt = Date.now();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 409 })));
    try {
      const error = await cloud.arm("PUT", "/resourceGroups/owned?api-version=2024-03-01", {}).catch((error) => error);
      expect(error.message).toBe("Azure PUT failed (HTTP 409, code RegistryErrorResponse)");
      expect(error.providerResponse).toBe(body);
      expect(JSON.stringify(error)).not.toContain("synthetic registry detail");
    } finally { vi.unstubAllGlobals(); }
  });

  it("rechecks the complete non-mutating readiness batch after transient route failures", async () => {
    vi.useFakeTimers();
    try {
      const check = vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error("route pending"), { status: 404 }))
        .mockRejectedValueOnce(Object.assign(new Error("route unavailable"), { status: 503 }))
        .mockResolvedValue(undefined);
      const pending = vi.fn();
      const ready = awaitReadiness(check, pending);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await ready).toBe(3);
      expect(pending).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("stops a persistently unavailable readiness batch within its bounded window", async () => {
    vi.useFakeTimers();
    try {
      const check = vi.fn().mockRejectedValue(Object.assign(new Error("route pending"), { status: 404 }));
      const rejected = expect(awaitReadiness(check, vi.fn())).rejects.toThrow("route pending");
      await vi.advanceTimersByTimeAsync(120_000);
      await rejected;
    } finally { vi.useRealTimers(); }
  });

  it("does not retry authorisation, identity or budget failures as route propagation", async () => {
    for (const error of [Object.assign(new Error("authorisation"), { status: 403 }), new Error("identity"), new Error("budget")]) {
      const check = vi.fn().mockRejectedValue(error);
      const pending = vi.fn();
      await expect(awaitReadiness(check, pending)).rejects.toBe(error);
      expect(check).toHaveBeenCalledTimes(1);
      expect(pending).not.toHaveBeenCalled();
    }
  });
});
