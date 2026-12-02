import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import { analyseRecords, type Evidence } from "./analyse.js";
import { auditRun } from "./post-run-audit.mjs";
import { callersDrained } from "./control.js";
import { assignment, canonical, REGIONS } from "./scenario.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fields = ["requests", "mutations", "calls", "putBytes"] as const;
const zeroPending = (pending: Record<string, unknown> | undefined) =>
  Boolean(pending && ["requests", "calls", "putBytes"].every((key) => pending[key] === 0));
const validBudget = (value: Record<string, unknown> | undefined) =>
  Boolean(value && fields.every((key) => Number.isSafeInteger(value[key]) && Number(value[key]) >= 0));

export function lifecycleGates(raw: any, manifest: any) {
  const callers = raw.callerLogs ?? [];
  const callerFinals = callers.map((caller: any) => caller.records?.at(-1));
  const countsMatch = (value: any) => Boolean(value?.A && value?.B && canonical(value.A) === canonical(value.B));
  return {
    allCallersDrained: callersDrained(callers, [...REGIONS]),
    finalReservationsZero: callerFinals.length === 3 && callerFinals.every((record: any) =>
      record?.kind === "caller-stopped" && zeroPending(record.pending)) &&
      zeroPending(raw.controllerPending) && zeroPending(raw.cleanupPending),
    symmetricControlRequests: countsMatch(raw.controlTraffic) && callers.length === 3 &&
      ["GET /p7/results", "POST /p7/results", "POST /p7/command", "POST /p7/asset", "POST /p7/shakedown"]
        .every((route) => Number(raw.controlTraffic?.A?.[route]) > 0) &&
      callerFinals.every((record: any) => countsMatch(record?.controlTraffic) &&
        record.controlTraffic.A["/p7/claim"] === 1 && record.controlTraffic.A["/p7/runner.mjs"] === 1 &&
        record.controlTraffic.A["/p7/begin-pair"] === 840 && record.controlTraffic.A["/p7/result"] === 870 &&
        record.controlTraffic.A["/p7/command"] > 0),
    relayReleasedAfterDrain: raw.shutdown?.complete === true && raw.shutdown.relayReleased === true &&
      raw.events.filter((event: any) => event.phase === "all-callers-drained").length === 1 &&
      raw.events.filter((event: any) => event.phase === "relay-released" && event.allCallersDrained === true).length === 1 &&
      raw.events.findIndex((event: any) => event.phase === "all-callers-drained") <
        raw.events.findIndex((event: any) => event.phase === "relay-released") &&
      !raw.events.some((event: any) => event.phase === "caller-drain-timeout"),
    cloudCollectionQualified: raw.events.filter((event: any) =>
      event.phase === "collection-shakedown-completed" && event.recordsPerArm === 5201 &&
      event.valuePayloadBytes >= 6144 && event.realPagination === true &&
      event.matchingCopies === true && event.prefixVerifiedEmpty === true &&
      event.performanceMutations === 0).length === 1,
    cloudCallersQualified: raw.events.filter((event: any) =>
      event.phase === "cloud-callers-qualified" && event.fixtureArmChecks === 48 &&
      event.readChecks === 96 && event.performanceMutations === 0).length === 1,
    matchingJournalCopies: ["A", "B"].every((arm) => raw.mirroredOutcomes?.[arm]?.records === raw.outcomesArtifact.records &&
      raw.mirroredOutcomes[arm].uncompressedSha256 === raw.outcomesArtifact.uncompressedSha256),
    baselineMatches: raw.productionBaseline === "def9d1c1b34288770df80b42a01b320a9f984564" &&
      raw.productionBaseline === manifest.productionBaseline &&
      /^[a-f0-9]{40}$/.test(raw.sourceCommit ?? "") &&
      raw.sourceCommit === manifest.sourceCommit && raw.campaignVersion === 2 && manifest.campaignVersion === 2,
  };
}

function graph(rows: any[], metric: "writeRatio" | "uploaderReadRatio" | "nearReadRatio") {
  const groups = rows.filter((row) => row.replicate === 1);
  const maximum = Math.max(1.2, ...rows.map((row) => row[metric]).filter(Number.isFinite)) * 1.05;
  const x = (ratio: number) => 365 + ratio / maximum * 650;
  const title = { writeRatio: "Write", uploaderReadRatio: "Uploader read", nearReadRatio: "East US read" }[metric];
  const parts = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1250" height="850" viewBox="0 0 1250 850">',
    '<rect width="1250" height="850" fill="white"/><g font-family="sans-serif" fill="#222">',
    `<text x="20" y="28" font-size="20">${title} p95: enabled / disabled, each replicate</text>`,
    '<text x="20" y="52" font-size="13">Blue: replicate 1. Orange: crossed replicate 2. Green: replicate 3. Missing observations are not filled.</text>',
    `<line x1="${x(1)}" x2="${x(1)}" y1="75" y2="800" stroke="#333" stroke-dasharray="4 4"/>`,
  ];
  groups.forEach((group, index) => {
    const y = 95 + index * 29;
    parts.push(`<text x="15" y="${y + 4}" font-size="12">${group.region} / ${group.layout} / ${group.count} / ${group.indexCount} indexes</text>`);
    const selected = rows.filter((row) => row.region === group.region && row.layout === group.layout &&
      row.count === group.count && row.indexCount === group.indexCount);
    for (const row of selected) if (Number.isFinite(row[metric]) &&
        row.off.measuredAttempts === 30 && row.on.measuredAttempts === 30) {
      parts.push(`<circle cx="${x(row[metric])}" cy="${y + (row.replicate - 2) * 5}" r="3" fill="${["#2556a5", "#b45309", "#17803d"][row.replicate - 1]}"/>`);
    }
    parts.push(`<text x="1030" y="${y + 4}" font-size="11">${selected.map((row) =>
      Number.isFinite(row[metric]) ? row[metric].toFixed(3) : "missing").join(" / ")}</text>`);
  });
  parts.push('<text x="365" y="827" font-size="13">Below 1 means lower observed p95. See the JSON gates and CSV for exact values and qualification.</text>', "</g></svg>");
  return parts.join("\n") + "\n";
}

async function main() {
  const { values } = parseArgs({ options: { raw: { type: "string" }, output: { type: "string" } } });
  if (!values.raw || !values.output) throw new Error("--raw and a new --output are required");
  const output = path.resolve(values.output);
  if (path.dirname(output) !== path.join(here, "results")) throw new Error("Write analysis into this benchmark's results directory");
  const rawPath = path.resolve(values.raw), rawBytes = await readFile(rawPath), raw = JSON.parse(rawBytes.toString("utf8"));
  const manifestBytes = await readFile(path.join(path.dirname(rawPath), `live-${raw.runId}-manifest.json`));
  if (sha(manifestBytes) !== raw.executionManifestSha256) throw new Error("Manifest hash mismatch");
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const revisionBytes = (await readFile(path.join(here, "protocol-v2.json"), "utf8")).replace(/\r\n/g, "\n");
  const revision = JSON.parse(revisionBytes);
  const baseBytes = (await readFile(path.join(here, "protocol.json"), "utf8")).replace(/\r\n/g, "\n");
  if (sha(revisionBytes) !== manifest.protocolSha256 || sha(baseBytes) !== revision.baseProtocolSha256 ||
      manifest.baseProtocolSha256 !== revision.baseProtocolSha256) throw new Error("Prospective protocol changed");
  for (const file of ["analyse.ts", "analyse-v2.ts", "post-run-audit.mjs", "control.ts", "scenario.ts", "analysis-plan.json"]) {
    if (sha((await readFile(path.join(here, file), "utf8")).replace(/\r\n/g, "\n")) !==
        manifest.sourceInventory.find((entry: any) => entry.path === `benchmarks/r2-local-uploads/${file}`)?.sha256) {
      throw new Error(`Frozen analysis input changed: ${file}`);
    }
  }
  async function artifact(value: any) {
    if (!value || path.basename(value.file) !== value.file) throw new Error("Invalid outcome filename");
    const gzip = await readFile(path.join(path.dirname(rawPath), value.file)), bytes = gunzipSync(gzip);
    if (sha(gzip) !== value.gzipSha256 || sha(bytes) !== value.uncompressedSha256 ||
        gzip.byteLength !== value.gzipBytes || bytes.byteLength !== value.uncompressedBytes) throw new Error("Outcome hash/size mismatch");
    const records = bytes.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Evidence);
    if (records.length !== value.records) throw new Error("Outcome count mismatch");
    return records;
  }
  const records = await artifact(raw.outcomesArtifact);
  for (const arm of ["A", "B"]) await artifact(raw.mirroredOutcomes?.[arm]);
  const analysis = analyseRecords(records.filter((record) =>
    !/^p7-control\/(drained|qualification)\//.test(record.key)), raw.runId);
  const consumption = { requests: 0, mutations: 0, calls: 0, putBytes: 0 };
  const budgets = [raw.controllerBudget, raw.cleanupBudget,
    ...(raw.callerLogs ?? []).map((caller: any) => caller.records?.at(-1)?.budget),
    ...(raw.carryoverUsed ? [raw.carryoverUsed] : [])];
  for (const budget of budgets) if (validBudget(budget)) for (const key of fields) consumption[key] += budget[key];
  const elapsedMinutes = (Date.parse(raw.cleanup?.completedAt) - Date.parse(raw.campaignStartedAt ?? raw.startedAt)) / 60_000;
  const audit = auditRun(raw, manifest, records, { ...analysis, consumption, elapsedMinutes }, revision.proposedStopLimits);
  const limits = revision.proposedStopLimits;
  const metadataGates = {
    ...lifecycleGates(raw, manifest),
    fullTrialCompleted: raw.error === null && raw.events.some((event: any) => event.phase === "trial-completed"),
    fullyFinalBudgets: audit.finalBudgetsProven && budgets.every(validBudget),
    exactMutationIdentities: audit.mutationLedger.exactIdentitySetsMatch,
    conservativeCapsSatisfied: audit.conservativeCapsSatisfied,
    observedCapsSatisfied: consumption.requests <= limits.workerRequests &&
      consumption.calls <= limits.objectStoreCallsIncludingSetupAndCleanup &&
      consumption.mutations <= limits.measuredAndWarmupMutationRequests && consumption.putBytes <= limits.storedBytes &&
      Number.isFinite(elapsedMinutes) && elapsedMinutes >= 0 && elapsedMinutes <= limits.wallClockMinutes,
    cleanupVerified: raw.cleanup?.complete === true && raw.cleanup.removal?.credentialsRemoved === true &&
      raw.cleanup.removal.resourceGroup?.absent === true &&
      [["workers", 2], ["buckets", 2], ["callers", 3]].every(([kind, count]) =>
        raw.cleanup.removal[kind!]?.length === count && raw.cleanup.removal[kind!].every((item: any) => item.absent === true)),
    bucketAssignmentsCaptured: [1, 2, 3].every((replicate) => (["A", "B"] as const).every((arm) =>
      ["before", "after"].every((when) => raw.events.filter((event: any) =>
        event.phase === `local-uploads-${when}` && event.replicate === replicate && event.arm === arm &&
        event.result?.enabled === (assignment(replicate)[arm] === "on")).length === 1))),
    bucketPlacementCaptured: ["A", "B"].every((arm) => raw.events.filter((event: any) =>
      event.phase === "bucket-created" && event.arm === arm && event.location?.toUpperCase() === "ENAM" &&
      ["default", "unrestricted-default"].includes(event.jurisdiction) && event.storageClass === "Standard").length === 1),
    workerSettingsCaptured: ["A", "B"].every((arm) => raw.events.filter((event: any) =>
      event.phase === "worker-deployed" && event.arm === arm && event.compatibilityDate === "2026-09-01" &&
      event.compatibilityFlags?.includes("global_fetch_strictly_public") &&
      ["off", "off-default"].includes(event.placement?.mode) && event.limits?.cpu_ms === 1000 &&
      event.observability?.enabled === false).length === 1),
    callerSourceCaptured: REGIONS.every((region) => (records.find((record) =>
      record.key === `p7-control/claims/${region}.json`)?.value as any)?.runnerSha256 === manifest.bundles.caller.sha256),
  };
  const summary = {
    schemaVersion: 2, kind: "r2-local-uploads-live-analysis", runId: raw.runId,
    rawFile: path.basename(rawPath), rawSha256: sha(rawBytes), executionManifestSha256: raw.executionManifestSha256,
    protocolSha256: sha(revisionBytes), baseProtocolSha256: sha(baseBytes),
    previousRejectedCampaign: revision.previousCampaign, percentileEstimator: "nearest rank",
    ratio: "enabled / disabled", crossReplicateSummary: "median of three per-replicate ratios",
    ...analysis, metadataGates, audit, consumption, elapsedMinutes,
    qualified: analysis.qualified && Object.values(metadataGates).every(Boolean),
  };
  await writeFile(output, JSON.stringify(summary, null, 2) + "\n", { flag: "wx" });
  const stem = output.slice(0, -path.extname(output).length);
  const columns = ["region", "layout", "documents", "indexes", "replicate",
    "off_attempts", "on_attempts", "off_acknowledged", "on_acknowledged",
    "off_write_p95_ms", "on_write_p95_ms", "write_ratio",
    "off_uploader_read_p95_ms", "on_uploader_read_p95_ms", "uploader_read_ratio",
    "off_near_read_p95_ms", "on_near_read_p95_ms", "near_read_ratio"];
  const rows = analysis.rows.map((row) => [row.region, row.layout, row.count, row.indexCount, row.replicate,
    row.off.measuredAttempts, row.on.measuredAttempts, row.off.acknowledgedMeasured, row.on.acknowledgedMeasured,
    row.off.writeP95Ms, row.on.writeP95Ms, row.writeRatio,
    row.off.uploaderReadP95Ms, row.on.uploaderReadP95Ms, row.uploaderReadRatio,
    row.off.nearReadP95Ms, row.on.nearReadP95Ms, row.nearReadRatio].map((value) => value ?? "").join(","));
  await writeFile(`${stem}-cells.csv`, [columns.join(","), ...rows].join("\n") + "\n", { flag: "wx" });
  for (const metric of ["writeRatio", "uploaderReadRatio", "nearReadRatio"] as const) {
    await writeFile(`${stem}-${metric}.svg`, graph(analysis.rows, metric), { flag: "wx" });
  }
  console.log(JSON.stringify({ runId: raw.runId, qualified: summary.qualified, counts: summary.counts, gates: summary.gates, metadataGates }));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
