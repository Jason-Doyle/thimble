import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Cloud, awaitReadiness, captureCallerLog, continuationUsage, saveState } from "../benchmarks/r2-local-uploads/cloud.mjs";
import { callersDrained, collectMirrored, pairedRead } from "../benchmarks/r2-local-uploads/control.js";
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

describe("Repaired R2 campaign control", () => {
  it("serialises concurrent atomic checkpoints without losing the last pessimistic ledger", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "thimble-p7-ledger-"));
    const state = { statePath: path.join(directory, "state.json"), outstanding: 0 };
    try {
      const writes = [];
      for (let index = 0; index < 24; index += 1) {
        state.outstanding = index;
        writes.push(saveState(state));
      }
      await Promise.all(writes);
      expect(JSON.parse(await readFile(state.statePath, "utf8")).outstanding).toBe(23);
    } finally {
      await unlink(state.statePath).catch((error) => { if (error.code !== "ENOENT") throw error; });
      await unlink(`${state.statePath}.next`).catch((error) => { if (error.code !== "ENOENT") throw error; });
      await rmdir(directory);
    }
  });

  it("retries both read-only arms after a storage failure without concealing the failed attempt", async () => {
    const attempts = { A: 0, B: 0 };
    const pending = vi.fn();
    const pause = vi.fn();
    const result = await pairedRead(async (arm) => {
      attempts[arm] += 1;
      if (arm === "A" && attempts.A === 1) throw { status: 500, classification: "storage" };
      return arm;
    }, pending, pause);
    expect(result).toEqual(["A", "B"]);
    expect(attempts).toEqual({ A: 2, B: 2 });
    expect(pending).toHaveBeenCalledWith(1, [{ status: 500, classification: "storage" }]);
    expect(pause).toHaveBeenCalledWith(500);
  });

  it("does not retry harness, authorisation or budget errors and bounds transient recovery", async () => {
    for (const failure of [
      { status: 500, classification: "harness" }, { status: 401 }, new Error("Execution budget exhausted"),
    ]) {
      const operation = vi.fn().mockRejectedValue(failure);
      const pending = vi.fn();
      await expect(pairedRead(operation, pending, vi.fn())).rejects.toBe(failure);
      expect(operation).toHaveBeenCalledTimes(2);
      expect(pending).not.toHaveBeenCalled();
    }
    const transient = vi.fn().mockRejectedValue({ status: 503 });
    await expect(pairedRead(transient, vi.fn(), vi.fn())).rejects.toEqual({ status: 503 });
    expect(transient).toHaveBeenCalledTimes(6);
  });

  it("retains one-sided records and uses each arm's own cursor while control writes drain", async () => {
    const journal = {
      A: new Map(Array.from({ length: 1005 }, (_, index) => [`p7-control/frames/${String(index).padStart(4, "0")}.json`, { index }])),
      B: new Map(Array.from({ length: 1002 }, (_, index) => [`p7-control/frames/${String(index).padStart(4, "0")}.json`, { index }])),
    };
    const calls = { A: 0, B: 0 };
    const captured = { A: new Map(), B: new Map() };
    const read = async (arm, route, input) => {
      calls[arm] += 1;
      if (input) return { values: input.keys.map((key) => ({ key, value: journal[arm].get(key) ?? null })) };
      const cursor = new URL(route, "https://example.test").searchParams.get("cursor");
      if (cursor) expect(cursor.startsWith(`${arm}:`)).toBe(true);
      const offset = cursor ? Number(cursor.split(":")[1]) : 0;
      const keys = [...journal[arm].keys()].sort();
      return {
        objects: keys.slice(offset, offset + 1000).map((key) => ({ key })),
        truncated: keys.length > offset + 1000,
        ...(keys.length > offset + 1000 ? { cursor: `${arm}:${offset + 1000}` } : {}),
      };
    };
    const first = await collectMirrored(read, captured, async () => {});
    expect(first.unmatched).toHaveLength(3);
    expect(captured.A.size).toBe(1005);
    expect(captured.B.size).toBe(1002);
    expect(calls.A).toBe(calls.B);
    for (const [key, value] of journal.A) journal.B.set(key, value);
    expect((await collectMirrored(read, captured, async () => {})).unmatched).toEqual([]);
    expect([...captured.A]).toEqual([...captured.B]);
    expect(calls.A).toBe(calls.B);
  });

  it("retains both conflicting copies before rejecting a mirrored journal", async () => {
    const captured = { A: new Map(), B: new Map() };
    const appended = [];
    await expect(collectMirrored(async (arm, route, input) => input
      ? { values: [{ key: "p7-control/frames/one.json", value: { source: arm } }] }
      : { objects: [{ key: "p7-control/frames/one.json" }], truncated: false },
    captured, async (arm, records) => { appended.push({ arm, records }); })).rejects.toThrow("Mirrored control records differ");
    expect(appended).toHaveLength(2);
    expect(captured.A.get("p7-control/frames/one.json")).toEqual({ source: "A" });
    expect(captured.B.get("p7-control/frames/one.json")).toEqual({ source: "B" });
  });

  it("does not release the near relay until every regional caller has a drained zero-reservation marker", () => {
    const regions = ["eastus", "northeurope", "australiaeast"];
    const logs = regions.map((region) => ({
      region, records: [{ kind: "caller-drained", pending: { requests: 0, calls: 0, putBytes: 0 } }],
    }));
    expect(callersDrained(logs, regions)).toBe(true);
    expect(callersDrained(logs.slice(0, 2), regions)).toBe(false);
    logs[2].records[0].pending.calls = 1;
    expect(callersDrained(logs, regions)).toBe(false);
    logs[2].records[0].pending = {};
    expect(callersDrained(logs, regions)).toBe(false);
  });

  it("distinguishes an absent setup caller from a running, drained peer without qualifying the full campaign", async () => {
    const drained = { kind: "caller-drained", pending: { requests: 0, calls: 0, putBytes: 0 } };
    const cloud = { state: { resources: { resourceGroup: "owned" } }, arm: vi.fn(async (_method, route) => {
      if (route.includes("owned-northeurope")) throw Object.assign(new Error("resource absent"), { status: 404 });
      if (route.includes("/logs?")) return { result: { content: JSON.stringify(drained) } };
      return { result: { properties: { containers: [{ properties: {
        instanceView: { currentState: { state: "Running" } },
      } }] } } };
    }) };
    const logs = await Promise.all(["eastus", "northeurope"].map((region) =>
      captureCallerLog(cloud, { region, name: `owned-${region}` }, new Set(["caller-drained"]))));
    expect(logs[1]).toMatchObject({ region: "northeurope", resourceAbsent: true, records: [] });
    const present = logs.filter((caller) => caller.resourceAbsent !== true);
    expect(callersDrained(present, ["eastus"])).toBe(true);
    expect(callersDrained(logs, ["eastus", "northeurope"])).toBe(false);
    expect(cloud.arm.mock.calls.filter(([, route]) => route.includes("owned-northeurope"))).toHaveLength(1);
  });

  it("does not treat missing logs or unsuccessful provider reads as proof of resource absence", async () => {
    for (const resourceFailure of [false, true]) {
      const cloud = { state: { resources: { resourceGroup: "owned" } }, arm: vi.fn(async (_method, route) => {
        if (resourceFailure) throw Object.assign(new Error("provider unavailable"), { status: 503 });
        if (route.includes("/logs?")) throw Object.assign(new Error("logs unavailable"), { status: 404 });
        return { result: { properties: { containers: [{ properties: {
          instanceView: { currentState: { state: "Running" } },
        } }] } } };
      }) };
      const log = await captureCallerLog(cloud, { region: "eastus", name: "owned-eastus" }, new Set());
      expect(log.resourceAbsent).not.toBe(true);
      expect(log.error).toBe(resourceFailure ? "provider unavailable" : "logs unavailable");
      if (!resourceFailure) expect(log.state.state).toBe("Running");
      expect(callersDrained([log], ["eastus"])).toBe(false);
    }
  });
});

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
