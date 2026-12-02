import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import type { AuthorityRequestDiagnostics } from "../../src/request-diagnostics.js";
import {
  assignment, canonical, cells, documentAt, MUTATIONS, REGIONS, WARMUPS,
  type Arm, type Cell, type NativeMetrics,
} from "./scenario.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const protocol = JSON.parse(readFileSync(path.join(here, "protocol.json"), "utf8")) as {
  productionBaseline: string;
  promotionGates: {
    additionalCandidateFailuresPerCell: number;
    remoteMedianPairedWriteP95RatioMaximum: number;
    remoteEachReplicateWriteP95RatioMaximum: number;
    nearBucketMedianPairedWriteP95RatioMaximum: number;
    nearBucketEachReplicateWriteP95RatioMaximum: number;
    immediateReadMedianPairedP95RatioMaximum: number;
    immediateReadEachReplicateP95RatioMaximum: number;
  };
  proposedStopLimits: {
    workerRequests: number; measuredAndWarmupMutationRequests: number;
    objectStoreCallsIncludingSetupAndCleanup: number; storedBytes: number; wallClockMinutes: number;
  };
};
const phases = [
  "stateLoad", "objectPreparation", "immutableUpload", "headPublication", "responsePreparation",
] as const;
type State = { step: number; revision: number };
type Verification = {
  ok: boolean; documentMatches: boolean; allDocumentsMatch: boolean;
  expectedRevision: number; actualRevision: number | null; actualDocument: unknown;
  indexes: Array<{ name: string; ok: boolean; hash: string }>;
  freshStore: boolean; httpCache: boolean; applicationCache: boolean;
  documentCount?: number; documentsSha256?: string;
};
type Receipt = {
  status: number; ingressColo: string; instance: string;
  metrics: NativeMetrics | null; diagnostics: AuthorityRequestDiagnostics | null;
  bodyBytes: number; headersElapsedMs: number;
};
type Check = {
  ok: boolean; elapsedMs: number; body: Verification | null; receipt: Receipt | null;
  startedAt?: string; relayElapsedMs?: number;
};
export type Sample = {
  arm: Arm; mode: "off" | "on"; step: number; warmup: boolean;
  acknowledged: boolean; elapsedMs: number; revision: number | null; error?: string;
  acknowledgementAt: string; network: Receipt[];
  uploaderRead: Check; nearRead: Check;
  resolution: "acknowledged" | "committed-after-failure" | "not-committed" | "unresolved";
};
export type Evidence = { key: string; value: unknown };
type Pair = {
  kind: "pair"; runId: string; cell: Cell; step: number; order: Arm[]; samples: Sample[];
};
type Final = {
  kind: "final"; cell: Cell;
  finals: Array<{ arm: Arm; mode: "off" | "on"; expected: State; verification: Verification }>;
};
type Probe = {
  arm: Arm; layout: "snapshot" | "trie";
  result: {
    ok: boolean; winnerCount: number; staleRejected: boolean; unchangedAfterStale: boolean;
    concurrentWrites: string[]; acknowledged: number; retained: number; documentCount: number;
  };
};
type Done = { kind: "replicate-done"; region: string; replicate: number; probes: Probe[] };
type Issue = { gate: "coverage" | "correctness" | "capture"; collection: string; detail: string };
type ArmSummary = {
  arm: Arm; attemptsIncludingWarmups: number; measuredAttempts: number; acknowledgedMeasured: number;
  failuresIncludingWarmups: number; failuresMeasured: number;
  writeP95Ms: number | null; uploaderReadP95Ms: number | null; nearReadP95Ms: number | null;
  uploaderReadCount: number; nearReadCount: number; phaseP95Ms: Record<string, number | null>;
  measuredWriteNative: {
    requests: number; requestsWithoutAccounting: number;
    calls: number | null; readBytes: number | null; offeredPutBytes: number | null;
  };
};
type CellSummary = Cell & {
  off: ArmSummary; on: ArmSummary; writeRatio: number | null;
  uploaderReadRatio: number | null; nearReadRatio: number | null; noAdditionalCandidateFailures: boolean;
};
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const positive = (value: unknown): value is number => finite(value) && value > 0;
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const prefix = "p7-control/";

export function percentile(values: number[], fraction = 0.95): number | null {
  if (!values.length || values.some((value) => !finite(value))) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))]!;
}

export function ratioGate(values: Array<number | null>, medianMaximum: number, eachMaximum: number) {
  const valid = values.length === 3 && values.every((value) => positive(value));
  const ratios = values.filter((value): value is number => positive(value));
  const median = valid ? percentile(ratios, 0.5) : null;
  return {
    ratios: values, median, minimum: valid ? Math.min(...ratios) : null,
    maximum: valid ? Math.max(...ratios) : null, medianMaximum, eachMaximum,
    passed: valid && median! <= medianMaximum && ratios.every((value) => value <= eachMaximum),
  };
}

export function analyseRecords(records: Evidence[], runId: string) {
  const issues: Issue[] = [];
  const issue = (gate: Issue["gate"], collection: string, detail: string) =>
    issues.push({ gate, collection, detail });
  const index = new Map<string, unknown>();
  const expectedKeys = new Set<string>();
  for (const record of records) {
    if (typeof record.key !== "string" || index.has(record.key)) issue("coverage", "", "duplicate-or-invalid-evidence-key");
    index.set(record.key, record.value);
  }
  const take = <T>(key: string) => {
    expectedKeys.add(key);
    return index.get(key) as T | undefined;
  };
  const receiptValid = (record: Receipt | null | undefined) => {
    const metrics = record?.metrics;
    return Boolean(record && metrics && finite(record.bodyBytes) && finite(record.headersElapsedMs) &&
      typeof record.ingressColo === "string" && record.ingressColo !== "unknown" &&
      typeof record.instance === "string" && record.instance !== "unknown" &&
      (["calls", "gets", "puts", "deletes", "lists", "readBytes", "offeredPutBytes",
        "conditionalRejections", "errors"] as const).every((key) => finite(metrics[key])) &&
      metrics.calls === metrics.gets + metrics.puts + metrics.deletes + metrics.lists);
  };
  const verificationValid = (value: Verification | null | undefined, cell: Cell, state: State) =>
    Boolean(value?.ok && value.documentMatches &&
      value.actualRevision === state.revision && value.expectedRevision === state.revision &&
      canonical(value.actualDocument) === canonical(documentAt(cell.count, 0, state.step)) &&
      value.freshStore === true && value.httpCache === false && value.applicationCache === false &&
      Array.isArray(value.indexes) && value.indexes.length === cell.indexCount &&
      value.indexes.every((entry) => entry.ok && /^[a-f0-9]{64}$/.test(entry.hash)));
  const rows: CellSummary[] = [];
  let pairCount = 0;
  let sampleCount = 0;
  let measuredCount = 0;
  let readCheckCount = 0;
  let measuredReadCheckCount = 0;
  let acknowledgedReadFailures = 0;
  let unresolved = 0;
  let probeCount = 0;
  let probeFailures = 0;
  let finalFailures = 0;
  const ingressColos = new Set<string>();
  const instances = new Set<string>();

  for (const cell of cells()) {
    const modes = assignment(cell.replicate);
    const state: Record<Arm, State> = { A: { step: -1, revision: 1 }, B: { step: -1, revision: 1 } };
    const samples: Record<"off" | "on", Sample[]> = { off: [], on: [] };
    for (let step = 0; step < MUTATIONS; step += 1) {
      const suffix = `${cell.region}/${cell.collection}/step-${String(step).padStart(2, "0")}.json`;
      const intent = take<{
        kind: string; collection: string; region: string; step: number; prior: Record<Arm, State>;
      }>(`${prefix}intents/${suffix}`);
      const pair = take<Pair>(`${prefix}frames/${suffix}`);
      if (!intent || intent.kind !== "pair-intent" || intent.collection !== cell.collection ||
          intent.region !== cell.region || intent.step !== step || canonical(intent.prior) !== canonical(state)) {
        issue("coverage", cell.collection, `invalid-or-missing-intent-${step}`);
      }
      if (!pair || pair.kind !== "pair" || pair.runId !== runId || canonical(pair.cell) !== canonical(cell) ||
          pair.step !== step || !Array.isArray(pair.samples)) {
        issue("coverage", cell.collection, `invalid-or-missing-pair-${step}`);
        if (intent) { unresolved += 2; issue("correctness", cell.collection, `orphaned-intent-${step}`); }
        continue;
      }
      pairCount += 1;
      const off: Arm = modes.A === "off" ? "A" : "B";
      const on: Arm = off === "A" ? "B" : "A";
      const order = step % 2 === 0 ? [off, on] : [on, off];
      if (canonical(pair.order) !== canonical(order) ||
          canonical(pair.samples.map((sample) => sample.arm)) !== canonical(order)) {
        issue("coverage", cell.collection, `invalid-paired-order-${step}`);
      }
      for (const arm of ["A", "B"] as const) {
        const selected = pair.samples.filter((sample) => sample?.arm === arm);
        const sample = selected[0];
        if (selected.length !== 1 || !sample || sample.step !== step ||
            sample.mode !== modes[arm] || sample.warmup !== (step < WARMUPS) ||
            typeof sample.acknowledged !== "boolean" || !positive(sample.elapsedMs)) {
          issue("coverage", cell.collection, `invalid-sample-${arm}-${step}`);
          continue;
        }
        samples[sample.mode].push(sample);
        sampleCount += 1;
        if (!sample.warmup) measuredCount += 1;
        const previous = state[arm];
        const committed = { step, revision: previous.revision + 1 };
        if (sample.resolution === "acknowledged" || sample.resolution === "committed-after-failure") {
          state[arm] = committed;
          if (sample.acknowledged !== (sample.resolution === "acknowledged") ||
              (sample.acknowledged && sample.revision !== committed.revision)) {
            issue("correctness", cell.collection, `invalid-acknowledgement-${arm}-${step}`);
          }
        } else if (sample.resolution === "not-committed") {
          if (sample.acknowledged || ![sample.uploaderRead, sample.nearRead].every((read) =>
            read?.body?.actualRevision === previous.revision &&
            canonical(read.body.actualDocument) === canonical(documentAt(cell.count, 0, previous.step)))) {
            issue("correctness", cell.collection, `invalid-noncommit-resolution-${arm}-${step}`);
          }
        } else {
          unresolved += 1;
          issue("correctness", cell.collection, `unresolved-commit-${arm}-${step}`);
        }
        for (const [location, read] of [["uploader", sample.uploaderRead], ["near", sample.nearRead]] as const) {
          if (read && finite(read.elapsedMs)) {
            readCheckCount += 1;
            if (!sample.warmup) measuredReadCheckCount += 1;
          } else issue("coverage", cell.collection, `missing-${location}-read-attempt-${arm}-${step}`);
          const valid = Boolean(read?.ok && positive(read.elapsedMs) &&
            read.receipt?.status === 200 && verificationValid(read.body, cell, committed));
          if (sample.acknowledged && !valid) {
            acknowledgedReadFailures += 1;
            issue("correctness", cell.collection, `failed-acknowledged-${location}-read-${arm}-${step}`);
          }
          if ((sample.acknowledged || sample.resolution === "committed-after-failure") &&
              (!valid || !receiptValid(read?.receipt))) {
            issue("capture", cell.collection, `invalid-${location}-read-capture-${arm}-${step}`);
          }
        }
        if (!Array.isArray(sample.network)) {
          issue("capture", cell.collection, `missing-network-capture-${arm}-${step}`);
          continue;
        }
        for (const network of sample.network) {
          if (!receiptValid(network)) issue("capture", cell.collection, `invalid-native-accounting-${arm}-${step}`);
          if (network.ingressColo) ingressColos.add(network.ingressColo);
          if (network.instance) instances.add(network.instance);
        }
        if (sample.acknowledged) {
          const mutations = sample.network.filter((network) => network.diagnostics?.route === "collections");
          const diagnostics = mutations[0]?.diagnostics;
          if (mutations.length !== 1 || mutations[0]?.status !== 200 ||
              diagnostics?.status !== 200 || diagnostics.method !== "POST" ||
              !phases.every((phase) => finite(diagnostics.phases?.[phase]?.durationMs))) {
            issue("capture", cell.collection, `missing-production-phase-capture-${arm}-${step}`);
          }
        }
      }
    }
    const final = take<Final>(`${prefix}frames/${cell.region}/${cell.collection}/final.json`);
    if (!final || final.kind !== "final" || canonical(final.cell) !== canonical(cell) || !Array.isArray(final.finals)) {
      issue("coverage", cell.collection, "missing-final-validation");
    } else for (const arm of ["A", "B"] as const) {
      const selected = final.finals.filter((value) => value.arm === arm);
      const value = selected[0];
      if (selected.length !== 1 || !value || value.mode !== modes[arm] ||
          canonical(value.expected) !== canonical(state[arm]) ||
          !verificationValid(value.verification, cell, state[arm]) ||
          value.verification.allDocumentsMatch !== true || value.verification.documentCount !== cell.count ||
          !/^[a-f0-9]{64}$/.test(value.verification.documentsSha256 ?? "")) {
        finalFailures += 1;
        issue("correctness", cell.collection, `failed-final-validation-${arm}`);
      }
    }
    const armStats = (mode: "off" | "on"): ArmSummary => {
      const all = samples[mode];
      const measured = all.filter((sample) => !sample.warmup);
      const successful = measured.filter((sample) => sample.acknowledged);
      const readP95 = (location: "uploaderRead" | "nearRead") => percentile(successful
        .filter((sample) => sample[location]?.ok && positive(sample[location].elapsedMs))
        .map((sample) => sample[location].elapsedMs));
      const diagnostics = successful.flatMap((sample) => sample.network ?? [])
        .map((network) => network.diagnostics).filter((value) => value?.route === "collections");
      const network = measured.flatMap((sample) => sample.network ?? []);
      const missingNative = network.filter((request) => !request.metrics).length;
      const native = network.reduce((total, request) => ({
        calls: total.calls + (request.metrics?.calls ?? 0),
        readBytes: total.readBytes + (request.metrics?.readBytes ?? 0),
        offeredPutBytes: total.offeredPutBytes + (request.metrics?.offeredPutBytes ?? 0),
      }), { calls: 0, readBytes: 0, offeredPutBytes: 0 });
      return {
        arm: modes.A === mode ? "A" : "B",
        attemptsIncludingWarmups: all.length, measuredAttempts: measured.length,
        acknowledgedMeasured: successful.length, failuresIncludingWarmups: all.filter((sample) => !sample.acknowledged).length,
        failuresMeasured: measured.filter((sample) => !sample.acknowledged).length,
        writeP95Ms: percentile(successful.map((sample) => sample.elapsedMs)),
        uploaderReadP95Ms: readP95("uploaderRead"), nearReadP95Ms: readP95("nearRead"),
        uploaderReadCount: successful.filter((sample) => sample.uploaderRead?.ok).length,
        nearReadCount: successful.filter((sample) => sample.nearRead?.ok).length,
        measuredWriteNative: {
          requests: network.length, requestsWithoutAccounting: missingNative,
          calls: missingNative ? null : native.calls,
          readBytes: missingNative ? null : native.readBytes,
          offeredPutBytes: missingNative ? null : native.offeredPutBytes,
        },
        phaseP95Ms: Object.fromEntries(phases.map((phase) => [phase,
          percentile(diagnostics.map((value) => value?.phases?.[phase]?.durationMs).filter(finite))])),
      };
    };
    const off = armStats("off");
    const on = armStats("on");
    const divide = (candidate: number | null, baseline: number | null) =>
      positive(candidate) && positive(baseline) ? candidate / baseline : null;
    rows.push({
      ...cell, off, on,
      writeRatio: divide(on.writeP95Ms, off.writeP95Ms),
      uploaderReadRatio: divide(on.uploaderReadP95Ms, off.uploaderReadP95Ms),
      nearReadRatio: divide(on.nearReadP95Ms, off.nearReadP95Ms),
      noAdditionalCandidateFailures: on.failuresIncludingWarmups <= off.failuresIncludingWarmups +
        protocol.promotionGates.additionalCandidateFailuresPerCell,
    });
  }
  for (const region of REGIONS) {
    const claim = take<{ region: string; runId: string; runtime: { node: string; platform: string; architecture: string } }>(
      `${prefix}claims/${region}.json`);
    const ready = take<{ kind: string; region: string }>(`${prefix}frames/${region}/ready.json`);
    if (claim?.runId !== runId || claim.region !== region || claim.runtime?.node !== "v22.23.5" ||
        claim.runtime?.platform !== "linux" || claim.runtime?.architecture !== "x64" ||
        ready?.kind !== "caller-ready" || ready.region !== region) {
      issue("coverage", "", `invalid-caller-readiness-${region}`);
    }
    for (const replicate of [1, 2, 3]) {
      const done = take<Done>(`${prefix}done/${region}/r${replicate}.json`);
      if (done?.kind !== "replicate-done" || done.region !== region || done.replicate !== replicate ||
          !Array.isArray(done.probes) || done.probes.length !== 4) {
        issue("coverage", "", `missing-replicate-completion-${region}-${replicate}`);
        continue;
      }
      for (const arm of ["A", "B"] as const) for (const layout of ["snapshot", "trie"]) {
        const selected = done.probes.filter((probe) => probe.arm === arm && probe.layout === layout);
        const result = selected[0]?.result;
        probeCount += selected.length;
        if (selected.length !== 1 || !result?.ok || result.winnerCount !== 1 || !result.staleRejected ||
            !result.unchangedAfterStale || result.acknowledged !== 2 || result.retained !== 2 ||
            result.documentCount !== 2 || canonical(result.concurrentWrites) !== '["fulfilled","fulfilled"]') {
          probeFailures += 1;
          issue("correctness", "", `failed-conditional-probe-${region}-${replicate}-${arm}-${layout}`);
        }
      }
    }
  }
  for (const key of index.keys()) {
    if (!expectedKeys.has(key)) issue("coverage", "", `unexpected-evidence-key:${key}`);
  }
  const limits = protocol.promotionGates;
  const summaries = cells(1).map((cell) => {
    const selected = rows.filter((row) => row.region === cell.region && row.layout === cell.layout &&
      row.count === cell.count && row.indexCount === cell.indexCount);
    const near = cell.region === "eastus";
    return {
      region: cell.region, layout: cell.layout, count: cell.count, indexCount: cell.indexCount,
      write: ratioGate(selected.map((row) => row.writeRatio),
        near ? limits.nearBucketMedianPairedWriteP95RatioMaximum : limits.remoteMedianPairedWriteP95RatioMaximum,
        near ? limits.nearBucketEachReplicateWriteP95RatioMaximum : limits.remoteEachReplicateWriteP95RatioMaximum),
      uploaderRead: ratioGate(selected.map((row) => row.uploaderReadRatio),
        limits.immediateReadMedianPairedP95RatioMaximum, limits.immediateReadEachReplicateP95RatioMaximum),
      nearRead: ratioGate(selected.map((row) => row.nearReadRatio),
        limits.immediateReadMedianPairedP95RatioMaximum, limits.immediateReadEachReplicateP95RatioMaximum),
      noAdditionalCandidateFailures: selected.every((row) => row.noAdditionalCandidateFailures),
    };
  });
  const gates = {
    completeCoverage: !issues.some((value) => value.gate === "coverage") &&
      pairCount === cells().length * MUTATIONS && sampleCount === cells().length * MUTATIONS * 2,
    correctness: !issues.some((value) => value.gate === "correctness"),
    completeCapture: !issues.some((value) => value.gate === "capture"),
    noAdditionalCandidateFailures: rows.every((row) => row.noAdditionalCandidateFailures),
    writeLatency: summaries.every((row) => row.write.passed),
    uploaderReadLatency: summaries.every((row) => row.uploaderRead.passed),
    nearReadLatency: summaries.every((row) => row.nearRead.passed),
  };
  return {
    gates, qualified: Object.values(gates).every(Boolean),
    counts: { records: records.length, pairs: pairCount, samples: sampleCount, measured: measuredCount,
      warmups: sampleCount - measuredCount, readCheckCount, measuredReadCheckCount,
      acknowledgedReadFailures, unresolved, probeCount, probeFailures, finalFailures },
    ingressColos: [...ingressColos].sort(), observedIsolates: instances.size,
    executionLocationProven: false, rows, summaries, issues,
  };
}

function ratioPlot(analysis: ReturnType<typeof analyseRecords>, metric: "write" | "uploaderRead" | "nearRead") {
  const title = { write: "Write", uploaderRead: "Uploader-side read", nearRead: "East US read" }[metric];
  const maximum = Math.max(1.2, ...analysis.summaries.map((row) => row[metric].maximum ?? 0)) * 1.08;
  const x = (ratio: number) => 340 + ratio / maximum * 690;
  const parts = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1160" height="800" viewBox="0 0 1160 800">',
    '<rect width="1160" height="800" fill="white"/>',
    `<text x="20" y="28" font-size="20" font-family="sans-serif">${title} p95: Local Uploads on / off</text>`,
    '<text x="20" y="50" font-size="13" font-family="sans-serif">Point: median of three replicate ratios. Line: replicate range, not a confidence interval. Tick: median gate.</text>',
  ];
  for (let tick = 0; tick <= 5; tick += 1) {
    const ratio = maximum * tick / 5;
    parts.push(`<line x1="${x(ratio)}" x2="${x(ratio)}" y1="70" y2="735" stroke="#ddd"/>`,
      `<text x="${x(ratio)}" y="757" text-anchor="middle" font-size="12" font-family="sans-serif">${ratio.toFixed(2)}</text>`);
  }
  parts.push(`<line x1="${x(1)}" x2="${x(1)}" y1="70" y2="735" stroke="#333" stroke-dasharray="5 4"/>`);
  analysis.summaries.forEach((row, index) => {
    const y = 88 + index * 27;
    const value = row[metric];
    const colour = value.passed ? "#18704a" : "#b33a25";
    parts.push(`<text x="20" y="${y + 4}" font-size="13" font-family="sans-serif">${row.region} / ${row.layout} / ${row.count} / ${row.indexCount} indexes</text>`,
      `<line x1="${x(value.medianMaximum)}" x2="${x(value.medianMaximum)}" y1="${y - 7}" y2="${y + 7}" stroke="#2556a5" stroke-width="2"/>`);
    if (value.median !== null && value.minimum !== null && value.maximum !== null) {
      parts.push(`<line x1="${x(value.minimum)}" x2="${x(value.maximum)}" y1="${y}" y2="${y}" stroke="${colour}" stroke-width="2"/>`,
        `<circle cx="${x(value.median)}" cy="${y}" r="4" fill="${colour}"/>`,
        `<text x="1050" y="${y + 4}" font-size="12" font-family="monospace">${value.median.toFixed(4)}</text>`);
    } else parts.push(`<text x="1050" y="${y + 4}" font-size="12" font-family="sans-serif">unqualified</text>`);
  });
  parts.push('<text x="340" y="785" font-size="13" font-family="sans-serif">Lower ratios are better. Separate per-replicate gates also apply.</text>', "</svg>");
  return `${parts.join("\n")}\n`;
}

async function main() {
  const { values } = parseArgs({ options: { raw: { type: "string" }, output: { type: "string" } } });
  if (!values.raw || !values.output) throw new Error("--raw RAW_JSON and a new --output SUMMARY_JSON are required");
  const rawPath = path.resolve(values.raw);
  const output = path.resolve(values.output);
  if (path.dirname(output) !== path.join(here, "results")) throw new Error("Write analysis into this benchmark's results directory");
  const rawBytes = await readFile(rawPath);
  const raw = JSON.parse(rawBytes.toString("utf8"));
  const manifestBytes = await readFile(path.join(path.dirname(rawPath), `live-${raw.runId}-manifest.json`));
  if (digest(manifestBytes) !== raw.executionManifestSha256) throw new Error("Execution manifest hash mismatch");
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const outcomes = raw.outcomesArtifact;
  if (path.basename(outcomes.file) !== outcomes.file) throw new Error("Invalid outcomes artifact path");
  const gzip = await readFile(path.join(path.dirname(rawPath), outcomes.file));
  const text = gunzipSync(gzip);
  if (digest(gzip) !== outcomes.gzipSha256 || digest(text) !== outcomes.uncompressedSha256 ||
      gzip.byteLength !== outcomes.gzipBytes || text.byteLength !== outcomes.uncompressedBytes) {
    throw new Error("Outcome artifact hash or size mismatch");
  }
  const protocolBytes = (await readFile(path.join(here, "protocol.json"), "utf8")).replace(/\r\n/g, "\n");
  const planBytes = (await readFile(path.join(here, "analysis-plan.json"), "utf8")).replace(/\r\n/g, "\n");
  if (digest(protocolBytes) !== manifest.protocolSha256 ||
      digest(planBytes) !== manifest.sourceInventory.find((file: { path: string }) =>
        file.path === "benchmarks/r2-local-uploads/analysis-plan.json")?.sha256) {
    throw new Error("Prospective protocol or analysis plan changed");
  }
  const records = text.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Evidence);
  if (records.length !== outcomes.records) throw new Error("Outcome record count mismatch");
  const analysis = analyseRecords(records, raw.runId);
  const stopped = (raw.callerLogs ?? []).map((caller: { region: string; records: Array<{ kind: string; budget?: Record<string, number> }> }) =>
    ({ region: caller.region, budget: [...caller.records].reverse().find((record) => record.kind === "caller-stopped")?.budget }));
  const consumption = { requests: 0, mutations: 0, calls: 0, putBytes: 0 };
  const budgets = [raw.controllerBudget, raw.cleanupBudget,
    ...stopped.map((caller: { budget: unknown }) => caller.budget),
    ...(raw.carryoverUsed ? [raw.carryoverUsed] : [])];
  const validBudget = (value: Record<string, unknown> | null | undefined) =>
    Boolean(value && Object.keys(consumption).every((key) => finite(value[key]) && Number.isInteger(value[key])));
  for (const budget of budgets) {
    if (budget) for (const key of Object.keys(consumption) as Array<keyof typeof consumption>) consumption[key] += budget[key] ?? 0;
  }
  const elapsedMinutes = (Date.parse(raw.cleanup?.completedAt) -
    Date.parse(raw.campaignStartedAt ?? raw.startedAt)) / 60_000;
  const caps = protocol.proposedStopLimits;
  const metadataGates = {
    baselineMatches: raw.productionBaseline === protocol.productionBaseline &&
      manifest.productionBaseline === protocol.productionBaseline && manifest.sourceCommit === raw.sourceCommit,
    fullTrialCompleted: raw.error === null && raw.events.some((event: { phase: string }) => event.phase === "trial-completed"),
    cleanupVerified: raw.cleanup?.complete === true && raw.cleanup.removal?.credentialsRemoved === true &&
      raw.cleanup.removal.workers.length === 2 && raw.cleanup.removal.buckets.length === 2 &&
      raw.cleanup.removal.callers.length === 3 && raw.cleanup.removal.resourceGroup?.absent === true &&
      [...raw.cleanup.removal.workers, ...raw.cleanup.removal.buckets, ...raw.cleanup.removal.callers]
        .every((resource: { absent: boolean }) => resource.absent === true),
    regionalFinalBudgetsCaptured: stopped.length === 3 && REGIONS.every((region) =>
      stopped.filter((caller: { region: string; budget: Record<string, unknown> | undefined }) =>
        caller.region === region && validBudget(caller.budget)).length === 1),
    operationAccountingCaptured: budgets.every(validBudget),
    bucketAssignmentsCaptured: [1, 2, 3].every((replicate) => (["A", "B"] as const).every((arm) =>
      ["before", "after"].every((when) => raw.events.filter((event: {
        phase: string; replicate: number; arm: string; result: { enabled: boolean };
      }) => event.phase === `local-uploads-${when}` && event.replicate === replicate &&
        event.arm === arm && event.result?.enabled === (assignment(replicate)[arm] === "on")).length === 1))),
    bucketPlacementCaptured: ["A", "B"].every((arm) => raw.events.filter((event: {
      phase: string; arm: string; location: string; jurisdiction: string; storageClass: string;
    }) => event.phase === "bucket-created" && event.arm === arm && event.location.toUpperCase() === "ENAM" &&
      ["default", "unrestricted-default"].includes(event.jurisdiction) && event.storageClass === "Standard").length === 1),
    workerSettingsCaptured: ["A", "B"].every((arm) => raw.events.filter((event: {
      phase: string; arm: string; compatibilityDate: string; compatibilityFlags: string[];
      placement: { mode: string }; limits: { cpu_ms: number }; observability: { enabled: boolean };
    }) => event.phase === "worker-deployed" && event.arm === arm && event.compatibilityDate === "2026-09-01" &&
      event.compatibilityFlags?.includes("global_fetch_strictly_public") &&
      ["off", "off-default"].includes(event.placement?.mode) && event.limits?.cpu_ms === 1000 &&
      event.observability?.enabled === false).length === 1),
    callerSourceCaptured: REGIONS.every((region) => {
      const claim = records.find((record) => record.key === `${prefix}claims/${region}.json`)?.value as {
        runnerSha256?: string;
      } | undefined;
      return claim?.runnerSha256 === manifest.bundles.caller.sha256;
    }),
    campaignCaps: Object.values(consumption).every(finite) &&
      consumption.requests <= caps.workerRequests && consumption.mutations <= caps.measuredAndWarmupMutationRequests &&
      consumption.calls <= caps.objectStoreCallsIncludingSetupAndCleanup && consumption.putBytes <= caps.storedBytes &&
      finite(elapsedMinutes) && elapsedMinutes <= caps.wallClockMinutes,
  };
  const summary = {
    schemaVersion: 1, kind: "r2-local-uploads-live-analysis", runId: raw.runId,
    rawFile: path.basename(rawPath), rawSha256: digest(rawBytes),
    executionManifestSha256: raw.executionManifestSha256,
    protocolSha256: digest(protocolBytes), analysisPlanSha256: digest(planBytes),
    analysisSourceSha256: digest((await readFile(fileURLToPath(import.meta.url), "utf8")).replace(/\r\n/g, "\n")),
    percentileEstimator: "nearest rank", ratio: "enabled / disabled", crossReplicateSummary: "median of three per-replicate ratios",
    ...analysis, metadataGates, consumption, elapsedMinutes,
    qualified: analysis.qualified && Object.values(metadataGates).every(Boolean),
  };
  await writeFile(output, `${JSON.stringify(summary, null, 2)}\n`, { flag: "wx" });
  const stem = output.slice(0, -path.extname(output).length);
  const header = [
    "region", "layout", "documents", "indexes", "replicate",
    "off_attempts", "on_attempts", "off_acknowledged", "on_acknowledged", "off_failures", "on_failures",
    "off_write_p95_ms", "on_write_p95_ms", "write_ratio",
    "off_uploader_read_p95_ms", "on_uploader_read_p95_ms", "uploader_read_ratio",
    "off_near_read_p95_ms", "on_near_read_p95_ms", "near_read_ratio",
  ];
  const csv = analysis.rows.map((row) => [
    row.region, row.layout, row.count, row.indexCount, row.replicate,
    row.off.measuredAttempts, row.on.measuredAttempts, row.off.acknowledgedMeasured, row.on.acknowledgedMeasured,
    row.off.failuresIncludingWarmups, row.on.failuresIncludingWarmups,
    row.off.writeP95Ms, row.on.writeP95Ms, row.writeRatio,
    row.off.uploaderReadP95Ms, row.on.uploaderReadP95Ms, row.uploaderReadRatio,
    row.off.nearReadP95Ms, row.on.nearReadP95Ms, row.nearReadRatio,
  ].map((value) => value ?? "").join(","));
  await writeFile(`${stem}-cells.csv`, `${[header.join(","), ...csv].join("\n")}\n`, { flag: "wx" });
  if (analysis.counts.measured) for (const metric of ["write", "uploaderRead", "nearRead"] as const) {
    await writeFile(`${stem}-${metric}.svg`, ratioPlot(analysis, metric), { flag: "wx" });
  }
  console.log(JSON.stringify({ runId: raw.runId, qualified: summary.qualified, gates: analysis.gates,
    metadataGates, counts: analysis.counts, consumption, elapsedMinutes }));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Analysis failed");
    process.exitCode = 1;
  });
}
