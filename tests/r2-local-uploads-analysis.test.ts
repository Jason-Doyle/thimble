import { describe, expect, it } from "vitest";
import { analyseRecords, percentile, ratioGate, type Evidence, type Sample } from "../benchmarks/r2-local-uploads/analyse.js";
import { assignment, cells, documentAt, emptyMetrics, type Arm, type Cell } from "../benchmarks/r2-local-uploads/scenario.js";
import { lifecycleGates } from "../benchmarks/r2-local-uploads/analyse-v2.js";

const runId = "synthetic-analysis-only";
const hash = "a".repeat(64);
function lifecycleFixture() {
  const control = {
    "/p7/claim": 1, "/p7/runner.mjs": 1, "/p7/begin-pair": 840, "/p7/result": 870, "/p7/command": 10,
  };
  const controller = {
    "GET /p7/results": 1, "POST /p7/results": 1, "POST /p7/command": 1,
    "POST /p7/asset": 1, "POST /p7/shakedown": 1,
  };
  const zero = { requests: 0, calls: 0, putBytes: 0 };
  const artifact = { records: 5133, uncompressedSha256: hash };
  const raw = {
    productionBaseline: "def9d1c1b34288770df80b42a01b320a9f984564", sourceCommit: "b".repeat(40),
    campaignVersion: 2, controllerPending: zero, cleanupPending: zero,
    controlTraffic: { A: controller, B: { ...controller } },
    outcomesArtifact: artifact, mirroredOutcomes: { A: artifact, B: { ...artifact } },
    callerLogs: ["eastus", "northeurope", "australiaeast"].map((region) => ({
      region, records: [
        { kind: "caller-drained", pending: zero },
        { kind: "caller-stopped", pending: zero, controlTraffic: { A: control, B: { ...control } } },
      ],
    })),
    shutdown: { complete: true, relayReleased: true },
    events: [
      { phase: "all-callers-drained" },
      { phase: "relay-released", allCallersDrained: true },
      { phase: "collection-shakedown-completed", recordsPerArm: 5201, valuePayloadBytes: 6144, realPagination: true,
        matchingCopies: true, prefixVerifiedEmpty: true, performanceMutations: 0 },
      { phase: "cloud-callers-qualified", fixtureArmChecks: 48, readChecks: 96, performanceMutations: 0 },
    ],
  };
  return { raw, manifest: { productionBaseline: raw.productionBaseline, sourceCommit: raw.sourceCommit, campaignVersion: 2 } };
}
function fixture() {
  const records: Evidence[] = [];
  const receipt = () => ({
    status: 200, ingressColo: "TEST", instance: "synthetic-instance",
    metrics: emptyMetrics(), diagnostics: null, bodyBytes: 1, headersElapsedMs: 1,
  });
  const verification = (cell: Cell, step: number) => ({
    ok: true, documentMatches: true, allDocumentsMatch: true,
    expectedRevision: step + 2, actualRevision: step + 2, actualDocument: documentAt(cell.count, 0, step),
    indexes: Array.from({ length: cell.indexCount }, (_, index) => ({ name: `index-${index}`, ok: true, hash })),
    freshStore: true, httpCache: false, applicationCache: false, documentCount: cell.count, documentsSha256: hash,
  });
  for (const cell of cells()) {
    const modes = assignment(cell.replicate);
    for (let step = 0; step < 35; step += 1) {
      const suffix = `${cell.region}/${cell.collection}/step-${String(step).padStart(2, "0")}.json`;
      records.push({ key: `p7-control/intents/${suffix}`, value: {
        kind: "pair-intent", collection: cell.collection, region: cell.region, step,
        prior: { A: { step: step - 1, revision: step + 1 }, B: { step: step - 1, revision: step + 1 } },
      } });
      const off = modes.A === "off" ? "A" : "B";
      const on = off === "A" ? "B" : "A";
      const order: Arm[] = step % 2 === 0 ? [off, on] : [on, off];
      records.push({ key: `p7-control/frames/${suffix}`, value: {
        kind: "pair", runId, cell, step, order,
        samples: order.map((arm) => ({
          arm, mode: modes[arm], step, warmup: step < 5,
          acknowledged: true, elapsedMs: modes[arm] === "on" && cell.region !== "eastus" ? 85 : 100,
          revision: step + 2, acknowledgementAt: "2026-12-02T00:00:00Z", resolution: "acknowledged",
          network: [{ ...receipt(), diagnostics: {
            route: "collections", method: "POST", status: 200,
            phases: Object.fromEntries(["stateLoad", "objectPreparation", "immutableUpload", "headPublication", "responsePreparation"]
              .map((phase) => [phase, { durationMs: 1 }])),
          } }],
          uploaderRead: { ok: true, elapsedMs: 10, body: verification(cell, step), receipt: receipt() },
          nearRead: { ok: true, elapsedMs: 10, body: verification(cell, step), receipt: receipt() },
        })),
      } });
    }
    records.push({ key: `p7-control/frames/${cell.region}/${cell.collection}/final.json`, value: {
      kind: "final", cell, finals: (["A", "B"] as const).map((arm) => ({
        arm, mode: modes[arm], expected: { step: 34, revision: 36 }, verification: verification(cell, 34),
      })),
    } });
  }
  for (const region of ["eastus", "northeurope", "australiaeast"]) {
    records.push({ key: `p7-control/claims/${region}.json`, value: {
      region, runId, runtime: { node: "v22.23.5", platform: "linux", architecture: "x64" },
    } }, { key: `p7-control/frames/${region}/ready.json`, value: { kind: "caller-ready", region } });
    for (const replicate of [1, 2, 3]) records.push({
      key: `p7-control/done/${region}/r${replicate}.json`, value: {
        kind: "replicate-done", region, replicate,
        probes: ["A", "B"].flatMap((arm) => ["snapshot", "trie"].map((layout) => ({
          arm, layout, result: { ok: true, winnerCount: 1, staleRejected: true, unchangedAfterStale: true,
            concurrentWrites: ["fulfilled", "fulfilled"], acknowledged: 2, retained: 2, documentCount: 2 },
        }))),
      },
    });
  }
  return records;
}

describe("R2 Local Uploads frozen-gate analysis", () => {
  it("requires complete mirrored control and drained lifecycle evidence before qualification", () => {
    const { raw, manifest } = lifecycleFixture();
    expect(Object.values(lifecycleGates(raw, manifest)).every(Boolean)).toBe(true);
    raw.callerLogs[2]!.records.push({ kind: "mutation-outcome", pending: { requests: 1, calls: 1, putBytes: 0 } });
    expect(lifecycleGates(raw, manifest).finalReservationsZero).toBe(false);
    raw.mirroredOutcomes.B.uncompressedSha256 = "c".repeat(64);
    expect(lifecycleGates(raw, manifest).matchingJournalCopies).toBe(false);
  });

  it("rejects asymmetric control, missing shakedowns and relay release before remote drain", () => {
    const { raw, manifest } = lifecycleFixture();
    raw.callerLogs[1]!.records[1]!.controlTraffic!.B["/p7/begin-pair"] += 1;
    expect(lifecycleGates(raw, manifest).symmetricControlRequests).toBe(false);
    raw.events.reverse();
    expect(lifecycleGates(raw, manifest).relayReleasedAfterDrain).toBe(false);
    raw.events = raw.events.filter((event) => event.phase !== "collection-shakedown-completed");
    expect(lifecycleGates(raw, manifest).cloudCollectionQualified).toBe(false);
  });

  it("uses nearest-rank p95 and rejects incomplete or single-regressed replicate ratios", () => {
    expect(percentile(Array.from({ length: 30 }, (_, index) => index + 1))).toBe(29);
    expect(percentile([])).toBeNull();
    expect(ratioGate([0.8, 0.85, 1.01], 0.9, 1).passed).toBe(false);
    expect(ratioGate([0.8, 0.85, null], 0.9, 1).passed).toBe(false);
    expect(ratioGate([0.8, 0.85, 0.9], 0.9, 1).passed).toBe(true);
  });

  it("qualifies a complete synthetic matrix without counting warmups in measured quantiles", () => {
    const records = fixture();
    for (const record of records) {
      const value = record.value as { kind?: string; samples?: Sample[] };
      if (value.kind === "pair") for (const sample of value.samples!) if (sample.warmup) sample.elapsedMs = 9999;
    }
    const result = analyseRecords(records, runId);
    expect(result.issues).toEqual([]);
    expect(result.qualified).toBe(true);
    expect(result.counts).toMatchObject({ pairs: 2520, samples: 5040, measured: 4320, warmups: 720, probeCount: 36 });
    expect(result.rows[0]!.off.writeP95Ms).toBe(100);
  });

  it("does not pool away one failing cell or use relay elapsed time as East US read latency", () => {
    const records = fixture();
    for (const record of records) {
      const value = record.value as { kind?: string; cell?: Cell; samples?: Sample[] };
      if (value.kind !== "pair") continue;
      for (const sample of value.samples!) {
        sample.nearRead.relayElapsedMs = 9999;
        if (value.cell?.region === "northeurope" && value.cell.layout === "trie" &&
            value.cell.count === 5000 && value.cell.indexCount === 2) {
          if (sample.mode === "on") sample.elapsedMs = 120;
        }
      }
    }
    const result = analyseRecords(records, runId);
    expect(result.gates.writeLatency).toBe(false);
    expect(result.gates.nearReadLatency).toBe(true);
    expect(result.summaries.filter((row) => !row.write.passed)).toHaveLength(1);
    expect(result.qualified).toBe(false);
  });

  it("retains a missing outcome as an orphaned intent and rejects duplicate evidence", () => {
    const records = fixture();
    const index = records.findIndex((record) => record.key.endsWith("/step-34.json") && record.key.includes("/frames/"));
    records.splice(index, 1);
    records.push(records[0]!);
    const result = analyseRecords(records, runId);
    expect(result.gates.completeCoverage).toBe(false);
    expect(result.gates.correctness).toBe(false);
    expect(result.counts.unresolved).toBe(2);
    expect(result.issues.some((issue) => issue.detail === "duplicate-or-invalid-evidence-key")).toBe(true);
  });

  it("rejects a single-replicate read regression even with improved writes and an acceptable median", () => {
    const records = fixture();
    for (const record of records) {
      const value = record.value as { kind?: string; cell?: Cell; samples?: Sample[] };
      if (value.kind !== "pair" || value.cell?.replicate !== 1 || value.cell.region !== "australiaeast" ||
          value.cell.layout !== "trie" || value.cell.count !== 5000 || value.cell.indexCount !== 2) continue;
      for (const sample of value.samples!) if (sample.mode === "on") sample.nearRead.elapsedMs = 12;
    }
    const result = analyseRecords(records, runId);
    expect(result.gates.writeLatency).toBe(true);
    expect(result.gates.nearReadLatency).toBe(false);
    const failed = result.summaries.find((row) => !row.nearRead.passed)!;
    expect(failed.nearRead.median).toBe(1);
    expect(failed.nearRead.maximum).toBe(1.2);
    expect(result.qualified).toBe(false);
  });

  it("rejects a stale acknowledged read, missing native capture and an index-corrupt final", () => {
    const records = fixture();
    const pair = records.find((record) => record.key.includes("/frames/") && record.key.endsWith("/step-34.json"))!
      .value as { samples: Sample[] };
    pair.samples[0]!.nearRead.ok = false;
    pair.samples[0]!.network[0]!.metrics = null;
    const final = records.find((record) => record.key.endsWith("i2/final.json"))!
      .value as { finals: Array<{ verification: { indexes: Array<{ ok: boolean }> } }> };
    final.finals[0]!.verification.indexes[0]!.ok = false;
    const result = analyseRecords(records, runId);
    expect(result.gates.correctness).toBe(false);
    expect(result.gates.completeCapture).toBe(false);
    expect(result.counts.acknowledgedReadFailures).toBe(1);
    expect(result.counts.finalFailures).toBe(1);
  });

  it("counts a response-lost but reconciled candidate commit as a failure without calling it unresolved", () => {
    const records = fixture();
    const pair = records.find((record) => record.key.includes("/frames/") && record.key.endsWith("/step-34.json"))!
      .value as { samples: Sample[] };
    const sample = pair.samples.find((value) => value.mode === "on")!;
    sample.acknowledged = false;
    sample.revision = null;
    sample.resolution = "committed-after-failure";
    sample.error = "TypeError";
    const result = analyseRecords(records, runId);
    expect(result.counts.unresolved).toBe(0);
    expect(result.gates.correctness).toBe(true);
    expect(result.gates.noAdditionalCandidateFailures).toBe(false);
    expect(result.qualified).toBe(false);
  });
});
