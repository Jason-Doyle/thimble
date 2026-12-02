import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";

const here = path.dirname(fileURLToPath(import.meta.url));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fields = ["requests", "mutations", "calls", "putBytes"];
const identity = (value) => [value.region, value.collection, value.arm, value.step].join("/");
const validBudget = (value) => value && fields.every((key) => Number.isSafeInteger(value[key]) && value[key] >= 0);

export function auditRun(raw, manifest, records, analysis, caps) {
  const admissions = [], outcomes = [], samples = [], readFailures = [];
  const cleanupStartedAt = raw.events.find((event) => event.phase === "cleanup-started")?.at;
  const callers = (raw.callerLogs ?? []).map((caller) => {
    const logs = caller.records ?? [];
    for (const record of logs) {
      if (record.kind === "mutation-started") admissions.push(identity(record));
      if (record.kind === "mutation-outcome") outcomes.push(identity(record));
    }
    const stops = logs.flatMap((record, index) => record.kind === "caller-stopped" ? [index] : []);
    const last = stops.at(-1);
    return {
      region: caller.region, state: caller.state?.state ?? null, exitCode: caller.state?.exitCode ?? null,
      stoppedRecords: stops.length,
      recordsAfterStopped: last === undefined ? [] : logs.slice(last + 1).map((record) => record.kind),
      finalBudgetProven: stops.length === 1 && last === logs.length - 1 &&
        caller.state?.state === "Terminated" && caller.state.exitCode === 0 &&
        validBudget(logs[last]?.budget),
    };
  });
  let finalChecks = 0;
  for (const record of records) {
    const value = record.value;
    if (value?.kind === "final") finalChecks += value.finals.length;
    if (value?.kind !== "pair") continue;
    for (const sample of value.samples) {
      samples.push(identity({ ...value.cell, ...sample }));
      for (const side of ["uploaderRead", "nearRead"]) {
        const check = sample[side];
        if (sample.acknowledged && !check?.ok) readFailures.push({
          collection: value.cell.collection, region: value.cell.region,
          step: sample.step, arm: sample.arm, mode: sample.mode, warmup: sample.warmup, side,
          acknowledgementAt: sample.acknowledgementAt, cleanupStartedAt,
          acknowledgementAfterCleanupStarted: Number.isFinite(Date.parse(cleanupStartedAt)) &&
            Date.parse(sample.acknowledgementAt) >= Date.parse(cleanupStartedAt),
          workerReceiptCaptured: Boolean(check?.receipt), bodyCaptured: Boolean(check?.body),
          error: check?.error ?? null,
        });
      }
    }
  }
  const ordered = (values) => [...values].sort();
  const unique = (values) => new Set(values).size === values.length;
  const same = (left, right) => JSON.stringify(ordered(left)) === JSON.stringify(ordered(right));
  const mutationLedgerMatches = [admissions, outcomes, samples].every(unique) &&
    same(admissions, outcomes) && same(outcomes, samples);
  const upperBound = Object.fromEntries(fields.map((key) => [key, 0]));
  for (const budget of [raw.controllerBudget, raw.cleanupBudget, raw.carryoverUsed,
    ...manifest.resources.callers.map(() => manifest.quotas.eachRegionalCaller)].filter(Boolean)) {
    if (!validBudget(budget)) throw new Error("Missing conservative budget evidence");
    for (const key of fields) upperBound[key] += budget[key];
  }
  const completedRows = analysis.rows.filter((row) => row.replicate === 1 &&
    row.off.measuredAttempts === 30 && row.on.measuredAttempts === 30 &&
    row.off.acknowledgedMeasured === 30 && row.on.acknowledgedMeasured === 30);
  const readCeilingViolations = completedRows.filter((row) => row.nearReadRatio > 1.10).map((row) => ({
    region: row.region, layout: row.layout, count: row.count, indexCount: row.indexCount,
    replicate: row.replicate, ratio: row.nearReadRatio,
    offP95Ms: row.off.nearReadP95Ms, onP95Ms: row.on.nearReadP95Ms,
  }));
  const conservativeCapsSatisfied = upperBound.requests <= caps.workerRequests &&
    upperBound.mutations <= caps.measuredAndWarmupMutationRequests &&
    upperBound.calls <= caps.objectStoreCallsIncludingSetupAndCleanup &&
    upperBound.putBytes <= caps.storedBytes && analysis.elapsedMinutes <= caps.wallClockMinutes;
  const finalBudgetsProven = callers.length === 3 &&
    ["eastus", "northeurope", "australiaeast"].every((region) =>
      callers.filter((caller) => caller.region === region && caller.finalBudgetProven).length === 1);
  return {
    callers, finalBudgetsProven, mutationLedger: {
      admissions: admissions.length, outcomes: outcomes.length, capturedSamples: samples.length,
      exactIdentitySetsMatch: mutationLedgerMatches, sortedIdentitySha256: digest(JSON.stringify(ordered(samples))),
    },
    finalChecks, readFailures, completedReplicateOneRows: completedRows.length, readCeilingViolations,
    conservativeConsumptionUpperBound: upperBound,
    upperBoundMethod: "Final controller/cleanup plus prior consumption plus every regional caller's entire allocation; not an actual usage total",
    conservativeCapsSatisfied,
    reportedSnapshotConsumption: analysis.consumption,
    reportedSnapshotConsumptionIsFullyFinal: finalBudgetsProven,
    qualified: analysis.qualified && finalBudgetsProven && mutationLedgerMatches && conservativeCapsSatisfied,
  };
}

function observedPlot(analysis) {
  const rows = analysis.rows.filter((row) => row.replicate === 1);
  const maximum = Math.max(2, ...rows.flatMap((row) =>
    [row.writeRatio, row.nearReadRatio].filter((value) => Number.isFinite(value)))) * 1.05;
  const x = (ratio) => 360 + ratio / maximum * 620;
  const parts = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" viewBox="0 0 1280 800">',
    '<rect width="1280" height="800" fill="white"/>',
    '<g font-family="sans-serif" fill="#222">',
    '<text x="20" y="27" font-size="20">Partial replicate 1: observed B-on / A-off p95 ratios</text>',
    '<text x="20" y="49" font-size="13">No crossed assignment completed. Control traffic used A only. These are not qualified causal feature effects.</text>',
    '<text x="20" y="69" font-size="13">Blue: write. Orange: East US read. Orange dashed line: per-replicate read ceiling 1.10. Only complete 30/arm cells are plotted.</text>',
  ];
  for (let tick = 0; tick <= 4; tick += 1) {
    const ratio = maximum * tick / 4;
    parts.push(`<line x1="${x(ratio)}" x2="${x(ratio)}" y1="83" y2="735" stroke="#ddd"/>`,
      `<text x="${x(ratio)}" y="755" text-anchor="middle" font-size="12">${ratio.toFixed(2)}</text>`);
  }
  parts.push(`<line x1="${x(1)}" x2="${x(1)}" y1="83" y2="735" stroke="#333" stroke-dasharray="4 4"/>`,
    `<line x1="${x(1.1)}" x2="${x(1.1)}" y1="83" y2="735" stroke="#b45309" stroke-dasharray="4 4"/>`);
  rows.forEach((row, index) => {
    const y = 100 + index * 26;
    parts.push(`<text x="20" y="${y + 4}" font-size="13">${row.region} / ${row.layout} / ${row.count} / ${row.indexCount} indexes</text>`);
    if (row.off.measuredAttempts === 30 && row.on.measuredAttempts === 30 &&
        row.off.acknowledgedMeasured === 30 && row.on.acknowledgedMeasured === 30 &&
        Number.isFinite(row.writeRatio) && Number.isFinite(row.nearReadRatio)) {
      parts.push(`<circle cx="${x(row.writeRatio)}" cy="${y - 3}" r="4" fill="#2556a5"/>`,
        `<circle cx="${x(row.nearReadRatio)}" cy="${y + 3}" r="4" fill="#b45309"/>`,
        `<text x="1015" y="${y + 4}" font-size="12" font-family="monospace">write ${row.writeRatio.toFixed(3)} / read ${row.nearReadRatio.toFixed(3)}</text>`);
    } else parts.push(`<text x="1015" y="${y + 4}" font-size="12">no complete measured cell</text>`);
  });
  parts.push('<text x="360" y="784" font-size="13">Ratio below 1 is lower latency in this assignment. Missing replicates and failed hard gates prohibit promotion.</text>', "</g></svg>");
  return `${parts.join("\n")}\n`;
}

async function main() {
  const { values } = parseArgs({ options: {
    raw: { type: "string" }, analysis: { type: "string" }, output: { type: "string" },
  } });
  if (!values.raw || !values.analysis || !values.output) throw new Error("--raw, --analysis and new --output are required");
  const rawPath = path.resolve(values.raw), output = path.resolve(values.output);
  if (path.dirname(output) !== path.join(here, "results")) throw new Error("Write into the benchmark results directory");
  const rawBytes = await readFile(rawPath), analysisBytes = await readFile(path.resolve(values.analysis));
  const raw = JSON.parse(rawBytes), analysis = JSON.parse(analysisBytes);
  const manifestBytes = await readFile(path.join(path.dirname(rawPath), `live-${raw.runId}-manifest.json`));
  const manifest = JSON.parse(manifestBytes);
  if (digest(rawBytes) !== analysis.rawSha256 || digest(manifestBytes) !== raw.executionManifestSha256 ||
      analysis.analysisSourceSha256 !== manifest.sourceInventory.find((file) =>
        file.path === "benchmarks/r2-local-uploads/analyse.ts")?.sha256) throw new Error("Frozen analysis provenance mismatch");
  const artifact = raw.outcomesArtifact;
  if (path.basename(artifact.file) !== artifact.file) throw new Error("Invalid outcome filename");
  const gzip = await readFile(path.join(path.dirname(rawPath), artifact.file)), text = gunzipSync(gzip);
  if (digest(gzip) !== artifact.gzipSha256 || digest(text) !== artifact.uncompressedSha256 ||
      gzip.byteLength !== artifact.gzipBytes || text.byteLength !== artifact.uncompressedBytes) throw new Error("Outcome capture changed");
  const records = text.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  if (records.length !== artifact.records) throw new Error("Outcome count changed");
  const protocolText = (await readFile(path.join(here, "protocol.json"), "utf8")).replace(/\r\n/g, "\n");
  if (digest(protocolText) !== manifest.protocolSha256) throw new Error("Frozen protocol changed");
  const protocol = JSON.parse(protocolText);
  const result = {
    schemaVersion: 1, kind: "post-capture-integrity-audit", runId: raw.runId, checkedAt: new Date().toISOString(),
    rawSha256: digest(rawBytes), frozenAnalysisSha256: digest(analysisBytes),
    auditSourceSha256: digest((await readFile(fileURLToPath(import.meta.url), "utf8")).replace(/\r\n/g, "\n")),
    timing: "Additional integrity checks written after capture; original frozen analysis and gates remain unchanged",
    ...auditRun(raw, manifest, records, analysis, protocol.proposedStopLimits),
  };
  await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
  await writeFile(output.replace(/\.json$/, "-replicate-1.svg"), observedPlot(analysis), { flag: "wx" });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
