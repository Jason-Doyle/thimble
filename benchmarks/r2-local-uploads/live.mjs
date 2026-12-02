import { access, appendFile, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import https from "node:https";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { importPKCS8, SignJWT } from "jose";
import { Cloud, awaitReadiness, delay, existingWorkersPlan, prepare, root, run, saveState, sha, wrangler } from "./cloud.mjs";

const here = path.join(root, "benchmarks", "r2-local-uploads");
const regions = ["eastus", "northeurope", "australiaeast"];
const allowedKinds = new Set([
  "relay-ready", "replicate-done", "caller-fatal", "caller-stopped",
  "bootstrap-fatal", "mutation-started", "mutation-outcome",
  "caller-drained", "drain-failed", "relay-wait-warning",
]);
const baseline = "def9d1c1b34288770df80b42a01b320a9f984564";

async function load(file) {
  const state = JSON.parse(await readFile(path.resolve(file), "utf8"));
  if (state.statePath !== path.resolve(file) || path.dirname(state.statePath) !== state.directory ||
      !/^p7-[a-f0-9]{10}$/.test(state.runId)) throw new Error("Invalid private execution state");
  if (state.resources.resourceGroup !== `thimble-${state.runId}` ||
      state.resources.arms.length !== 2 ||
      state.resources.arms.some((arm, index) =>
        arm.arm !== ["A", "B"][index] ||
        arm.bucket !== `thimble-${state.runId}-${arm.arm.toLowerCase()}` ||
        arm.worker !== arm.bucket ||
        !new RegExp(`^https://${arm.worker}\\.[a-z0-9-]+\\.workers\\.dev$`).test(arm.url)) ||
      state.resources.callers.length !== 3 ||
      state.resources.callers.some((caller, index) =>
        caller.region !== regions[index] || caller.name !== `${state.runId}-${caller.region}`)) {
    throw new Error("Disposable resource names do not match the owned execution namespace");
  }
  return state;
}

async function buildHarness(state) {
  if (state.manifestSha256 || state.startedAt) throw new Error("Frozen execution bundles cannot be replaced");
  const directory = path.join(state.directory, "build");
  await mkdir(directory, { recursive: true });
  for (const [entry, output, platform] of [
    ["worker", "worker", "browser"], ["caller", "caller", "node"],
    ["generate", "generate", "node"], ["scenario", "budget", "node"], ["control", "control", "node"],
  ]) {
    await build({
      entryPoints: [path.join(here, `${entry}.ts`)],
      outfile: path.join(directory, `${output}.mjs`),
      bundle: true, format: "esm", platform, target: platform === "browser" ? "es2022" : "node22",
      sourcemap: false, minify: false, logLevel: "silent",
    });
  }
  const generator = await import(pathToFileURL(path.join(directory, "generate.mjs")).href);
  const fixtureManifest = state.fixtureManifest
    ? JSON.parse(await readFile(path.join(state.directory, "fixture-manifest.json"), "utf8"))
    : await generator.generateFixtures(state);
  if (fixtureManifest.objectCountPerArm > 12000 || fixtureManifest.encodedBytesPerArm > 128 * 1024 * 1024) {
    throw new Error("Fixture setup exceeds the reserved execution budget");
  }
  state.fixtureManifest = {
    sha256: sha(await readFile(path.join(state.directory, "fixture-manifest.json"))),
    objectCountPerArm: fixtureManifest.objectCountPerArm,
    encodedBytesPerArm: fixtureManifest.encodedBytesPerArm,
  };
  state.bundles = {};
  for (const entry of ["worker", "caller", "generate", "budget", "control"]) {
    const bytes = await readFile(path.join(directory, `${entry}.mjs`));
    state.bundles[entry] = { sha256: sha(bytes), bytes: bytes.byteLength };
  }
  await saveState(state);
  return { bundles: state.bundles, fixtures: state.fixtureManifest };
}

async function sourceInventory() {
  const tracked = run("git", ["ls-files", "-z", "--", "src", "package.json", "package-lock.json"])
    .split("\0").filter(Boolean);
  const harness = (await readdir(here)).filter((file) => /\.(ts|mts|mjs|json)$/.test(file))
    .map((file) => `benchmarks/r2-local-uploads/${file}`);
  const paths = [...new Set([...tracked, ...harness,
    "tests/r2-local-uploads-harness.test.ts", "tests/r2-local-uploads-analysis.test.ts",
    "tests/r2-local-uploads-campaign.test.mjs",
  ])].sort();
  return Promise.all(paths.map(async (file) => ({
    path: file, sha256: sha((await readFile(path.join(root, ...file.split("/")), "utf8")).replace(/\r\n/g, "\n")),
  })));
}

async function freeze(state) {
  if (!state.bundles || state.startedAt) throw new Error("Build before freezing an unstarted execution");
  const sourceCommit = run("git", ["rev-parse", "HEAD"]).trim();
  const branch = run("git", ["branch", "--show-current"]).trim();
  if (branch !== "experiment/r2-local-uploads") throw new Error("Unexpected experiment branch");
  const trackedDiff = run("git", ["diff", "--name-only", baseline, "--", "src", "package.json", "package-lock.json"]);
  if (trackedDiff.trim()) throw new Error("Production baseline changed");
  state.sourceInventory = await sourceInventory();
  state.sourceCommit = sourceCommit;
  const cloud = new Cloud(state);
  await cloud.credentials();
  state.existingPlan = await existingWorkersPlan(cloud);
  const tooling = { hostNode: process.version, r2Sdk: "native Cloudflare Workers R2 binding" };
  for (const name of ["wrangler", "jose", "esbuild", "typescript", "vitest"]) {
    tooling[name] = JSON.parse(await readFile(path.join(root, "node_modules", name, "package.json"), "utf8")).version;
  }
  const baseProtocolBytes = (await readFile(path.join(here, "protocol.json"), "utf8")).replace(/\r\n/g, "\n");
  const revisionBytes = (await readFile(path.join(here, "protocol-v2.json"), "utf8")).replace(/\r\n/g, "\n");
  const revision = JSON.parse(revisionBytes);
  const protocol = { ...JSON.parse(baseProtocolBytes), proposedStopLimits: revision.proposedStopLimits };
  if (sha(revisionBytes) !== state.protocolSha256 || sha(baseProtocolBytes) !== revision.baseProtocolSha256 ||
      state.campaignVersion !== 2) {
    throw new Error("The approved prospective protocol changed");
  }
  for (const [entry, output, platform] of [
    ["worker", "worker", "browser"], ["caller", "caller", "node"],
    ["generate", "generate", "node"], ["scenario", "budget", "node"], ["control", "control", "node"],
  ]) {
    const compiled = await build({
      entryPoints: [path.join(here, `${entry}.ts`)],
      outfile: path.join(state.directory, "build", `${output}.mjs`),
      bundle: true, format: "esm", platform, target: platform === "browser" ? "es2022" : "node22",
      sourcemap: false, minify: false, logLevel: "silent", write: false,
    });
    if (sha(compiled.outputFiles[0].contents) !== state.bundles[output].sha256) {
      throw new Error("An execution bundle does not match the committed source");
    }
  }
  const planned = {
    cells: 72, measuredMutations: 4320, warmupMutations: 720,
    immediateMeasuredReads: 8640, immediateReadsIncludingWarmups: 10080,
  };
  const runtime = await import(pathToFileURL(path.join(state.directory, "build", "budget.mjs")).href);
  if (runtime.cells().length !== planned.cells || runtime.MUTATIONS !== 35 || runtime.WARMUPS !== 5 ||
      protocol.matrix.replicates !== 3 || protocol.matrix.measuredMutationsPerCellPerArmPerReplicate !== 30 ||
      protocol.matrix.warmupMutationsPerCellPerArmPerReplicate !== 5 ||
      state.regionalQuotas.requests * 3 + state.controllerQuota.requests + state.cleanupQuota.requests +
        (state.carryoverUsed?.requests ?? 0) > protocol.proposedStopLimits.workerRequests ||
      state.regionalQuotas.calls * 3 + state.controllerQuota.calls + state.cleanupQuota.calls +
        (state.carryoverUsed?.calls ?? 0) > protocol.proposedStopLimits.objectStoreCallsIncludingSetupAndCleanup) {
    throw new Error("Runtime plan does not match the frozen protocol");
  }
  for (const file of state.sourceInventory) {
    const committed = run("git", ["show", `${sourceCommit}:${file.path}`]).replace(/\r\n/g, "\n");
    if (sha(committed) !== file.sha256) throw new Error(`Uncommitted benchmark input: ${file.path}`);
  }
  const manifest = {
    schemaVersion: 2, campaignVersion: 2, kind: "approved-r2-local-uploads-execution",
    runId: state.runId, frozenAt: new Date().toISOString(),
    protocolSha256: state.protocolSha256,
    baseProtocolSha256: revision.baseProtocolSha256,
    previousRejectedCampaign: revision.previousCampaign,
    approval: state.approval,
    productionBaseline: baseline, sourceCommit, sourceHashPolicy: "UTF-8 CRLF normalised to LF",
    sourceInventory: state.sourceInventory,
    bundles: state.bundles, fixtureManifest: state.fixtureManifest, tooling, planned,
    campaignStartedAt: state.campaignStartedAt ?? null,
    carryoverUsed: state.carryoverUsed ?? null,
    priorAttempts: state.priorAttempts ?? [],
    existingPlan: state.existingPlan,
    resources: {
      ...state.resources,
      arms: state.resources.arms.map(({ url: _url, ...arm }) => arm),
      existingAuthenticatedAccounts: true, accountUpgradePermitted: false,
    },
    callerImage: state.image, cpuMsPerWorkerInvocation: state.cpuMs,
    workerCompatibility: { date: "2026-09-01", flags: ["global_fetch_strictly_public"] },
    pricing: state.pricing,
    quotas: {
      eachRegionalCaller: state.regionalQuotas, controller: state.controllerQuota, cleanup: state.cleanupQuota,
      trialMinutesMaximum: 210, cleanupReservedMinutes: 30,
      allNativePutBytesAreChargedConservativelyIncludingOverwrites: true,
      processRestartPolicy: "Never; conditional one-shot regional claim also prevents replay",
    },
    measurement: {
      productionAuthority: true, productionThimbleClient: true,
      authentication: "Synthetic RS256 OIDC login; public JWKS hosted by the peer disposable Worker",
      configurationCheckInsideEveryWrite: true,
      dataAndAuthenticationBindingsShareEachArmBucket: true,
      separateAuthenticationBucketPerformanceQualified: false,
      primaryLatency: "ThimbleClient.write through configuration check, complete body decoding, bundle application and expected document/revision validation",
      fixtureConcurrencyPerCaller: 2, mutationsInFlightPerFixture: 1,
      readback: "Concurrent fresh uncached engine reads from uploader and East US; remote callers use a certificate-pinned authenticated TLS relay",
      nearReadLatency: "Measured inside the East US caller; separate relay elapsed time and read-start UTC timestamp retained",
      nativeOperationCapsPerRequest: { mutation: 32, verification: 12, final: 300, probe: 100, fixture: 32, control: 32, cleanup: 501 },
      regionalLogRetention: "Capture mutation admission/outcome JSON and final budgets from ACI before resource deletion",
      smartPlacement: false, ingressColoIsNotExecutionLocationProof: true,
      mutationTransportRetries: 0,
      mirroredControlTraffic: true,
      matchedControlJournalCopiesRequired: true,
      cloudQualificationBeforePerformanceMutations: revision.qualificationBeforeTrial,
      shutdown: revision.shutdown,
    },
  };
  state.manifestPath = path.join(here, "results", `live-${state.runId}-manifest.json`);
  const fixtureBytes = await readFile(path.join(state.directory, "fixture-manifest.json"));
  if (sha(fixtureBytes) !== state.fixtureManifest.sha256) throw new Error("Fixture inventory changed");
  const fixtureGzip = gzipSync(fixtureBytes, { level: 9 });
  const fixtureFile = `live-${state.runId}-fixtures.json.gz`;
  await writeFile(path.join(here, "results", fixtureFile), fixtureGzip, { flag: "wx" });
  manifest.fixtureManifest = {
    ...manifest.fixtureManifest, file: fixtureFile, gzipSha256: sha(fixtureGzip),
  };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(state.manifestPath, text, { flag: "wx" });
  state.manifestSha256 = sha(text);
  await saveState(state);
  return { runId: state.runId, manifest: path.basename(state.manifestPath), sha256: state.manifestSha256 };
}

function workerConfig(state, arm) {
  const peer = state.resources.arms.find((candidate) => candidate.arm !== arm.arm);
  return {
    name: arm.worker, account_id: state.accountId,
    main: path.join(state.directory, "build", "worker.mjs"),
    compatibility_date: "2026-09-01", compatibility_flags: ["global_fetch_strictly_public"],
    workers_dev: true, preview_urls: false,
    placement: { mode: "off" }, limits: { cpu_ms: state.cpuMs },
    observability: { enabled: false },
    r2_buckets: [
      { binding: "DB", bucket_name: arm.bucket },
      { binding: "AUTH_DB", bucket_name: arm.bucket },
    ],
    vars: {
      THIMBLE_ALLOWED_ORIGIN: "https://p7.example.test",
      THIMBLE_PREFIX: "p7-fixtures", THIMBLE_HEAD_TTL_MS: "0",
      OIDC_PROVIDER_ID: "p7", OIDC_ISSUER: "https://p7-identity.example.test",
      OIDC_AUDIENCE: "thimbledb-p7", OIDC_JWKS_URI: `${peer.url}/p7/jwks`,
      OIDC_REQUIRED_SCOPE: "thimble.access",
      P7_SCOPE_ID: state.scopeId, P7_RUN_ID: state.runId,
      P7_JWK: JSON.stringify(state.publicJwk),
      P7_DEADLINE: String(state.trialDeadline ?? Date.now() + 210 * 60_000),
      P7_CLEANUP_DEADLINE: String(state.cleanupDeadline ?? Date.now() + 240 * 60_000),
    },
  };
}

async function dryRun(state) {
  const arm = state.resources.arms[0];
  const configPath = path.join(state.directory, "dry-run.wrangler.json");
  await writeFile(configPath, JSON.stringify(workerConfig(state, arm)), { mode: 0o600 });
  const output = wrangler(["deploy", "--dry-run", "--no-bundle", "--config", configPath,
    "--outdir", path.join(state.directory, "dry-run")]);
  return { passed: true, outputSha256: sha(output) };
}

async function execute(state, cleanupOnly = false) {
  if (!state.manifestSha256 || (!cleanupOnly && state.startedAt)) throw new Error("A frozen, unstarted execution is required");
  if (sha(await readFile(state.manifestPath)) !== state.manifestSha256) throw new Error("Frozen execution manifest changed");
  if (!cleanupOnly && JSON.stringify(await sourceInventory()) !== JSON.stringify(state.sourceInventory)) throw new Error("Frozen source inventory changed");
  const { Budget, emptyMetrics } = await import(pathToFileURL(path.join(state.directory, "build", "budget.mjs")).href);
  const { callersDrained, collectMirrored, paired, pairedRead } = await import(pathToFileURL(path.join(state.directory, "build", "control.mjs")).href);
  for (const [name, bundle] of Object.entries(state.bundles)) {
    if (sha(await readFile(path.join(state.directory, "build", `${name}.mjs`))) !== bundle.sha256) {
      throw new Error("Frozen executable bundle changed");
    }
  }
  const cloud = new Cloud(state);
  await cloud.credentials();
  const values = new Map();
  const captured = { A: new Map(), B: new Map() };
  const evidenceFile = path.join(state.directory, "captured-results.jsonl");
  try {
    for (const line of (await readFile(evidenceFile, "utf8")).trim().split("\n").filter(Boolean)) {
      const record = JSON.parse(line);
      values.set(record.key, record.value);
    }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  for (const arm of ["A", "B"]) {
    try {
      for (const line of (await readFile(path.join(state.directory, `captured-${arm}.jsonl`), "utf8")).trim().split("\n").filter(Boolean)) {
        const record = JSON.parse(line);
        captured[arm].set(record.key, record.value);
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const campaignStart = Date.parse(state.campaignStartedAt ?? state.startedAt ?? new Date().toISOString());
  if (!Number.isFinite(campaignStart)) throw new Error("Invalid campaign start time");
  const controller = new Budget({
    ...state.controllerQuota, deadline: campaignStart + 240 * 60_000,
  });
  const cleanupBudget = new Budget({ ...state.cleanupQuota, deadline: campaignStart + 240 * 60_000 });
  if (state.controllerUsed) Object.assign(controller.used, state.controllerUsed);
  if (state.cleanupUsed) Object.assign(cleanupBudget.used, state.cleanupUsed);

  async function event(phase, detail) {
    state.events.push({ at: new Date().toISOString(), phase, ...detail });
    state.controllerUsed = controller.accounted();
    state.cleanupUsed = cleanupBudget.accounted();
    await saveState(state);
    console.log(JSON.stringify({ phase, ...detail }));
  }

  async function worker(arm, route, value, options = {}) {
    const budget = options.cleanup ? cleanupBudget : controller;
    const maximumCalls = options.maximumCalls ?? 32;
    const maximumBytes = options.putBytes ?? (options.cleanup ? 0 : 4 * 1024 * 1024);
    const release = budget.reserve(maximumCalls, maximumBytes);
    const checkpoint = options.cleanup ? "cleanupUsed" : "controllerUsed";
    state[checkpoint] = budget.accounted();
    let metrics;
    try {
      await saveState(state);
      if (/^\/p7\/(asset|command|results|shakedown)(?:\?|$)/.test(route)) {
        const name = `${value === undefined ? "GET" : "POST"} ${route.split("?")[0]}`;
        state.controlTraffic ??= { A: {}, B: {} };
        state.controlTraffic[arm.arm][name] = (state.controlTraffic[arm.arm][name] ?? 0) + 1;
      }
      const response = await fetch(new URL(route, arm.url), {
        method: value === undefined ? "GET" : "POST",
        headers: {
          ...(options.unauthorised ? {} : { "x-p7-token": state.token }),
          ...(value === undefined ? {} : { "content-type": "application/json" }),
          ...options.headers,
        },
        ...(value === undefined ? {} : { body: JSON.stringify(value) }),
        signal: AbortSignal.timeout(90_000), redirect: "error", cache: "no-store",
      });
      metrics = JSON.parse(response.headers.get("x-p7-metrics") ?? "null");
      const text = await response.text();
      const providerCode = text.match(/error(?:\s+code)?\s*:?\s*(1\d{3,4})/i)?.[1];
      const failureDetail = `HTTP ${response.status}${providerCode ? `, provider code ${providerCode}` : ""}`;
      if (response.status !== (options.status ?? 200)) {
        await writeFile(path.join(state.directory, `worker-${arm.arm}-response.txt`), text, { mode: 0o600 });
      }
      let result;
      try { result = text ? JSON.parse(text) : null; }
      catch {
        const error = new Error(`Worker ${arm.arm} returned a non-JSON response (${failureDetail})`);
        error.status = response.status;
        throw error;
      }
      if (options.unauthorised && response.status === 401) metrics = emptyMetrics();
      if (response.status !== (options.status ?? 200)) {
        const error = new Error(`Worker ${arm.arm} ${route.split("?")[0]} failed (${failureDetail})`);
        error.status = response.status;
        error.classification = result?.classification;
        await event("worker-request-failed", {
          arm: arm.arm, route: route.split("?")[0], method: value === undefined ? "GET" : "POST",
          status: response.status, classification: result?.classification ?? "unclassified",
          ...(result?.storageFailure ? { storageFailure: result.storageFailure } : {}),
          metrics: metrics ?? null, maximumCalls,
        });
        throw error;
      }
      return result;
    } finally {
      try { release(metrics ?? undefined); }
      finally {
        state[checkpoint] = budget.accounted();
        await saveState(state);
      }
    }
  }

  async function collect(options = {}) {
    if (!state.resources.arms.every((arm) => state.created.workers.includes(arm.worker)) ||
        !state.dataUploadStarted || state.cleanup?.complete) return;
    state.lastCollection = await collectMirrored(
      (arm, route, value) => worker(state.resources.arms.find((candidate) => candidate.arm === arm),
        route, value, { ...options, putBytes: 0 }),
      captured,
      async (arm, records) => {
        if (!records.length) return;
        await appendFile(path.join(state.directory, `captured-${arm}.jsonl`),
          records.map((record) => JSON.stringify(record)).join("\n") + "\n");
        const added = records.filter((record) => !values.has(record.key));
        if (added.length) await appendFile(evidenceFile, added.map((record) => JSON.stringify(record)).join("\n") + "\n");
        for (const record of added) values.set(record.key, record.value);
      }, "p7-control/", (operation) => pairedRead(operation, (attempt, failures) => event("collection-read-retry", {
        route: "/p7/results", attempt,
        failures: failures.map((failure) => ({
          status: failure.status ?? null, name: failure.name ?? "unknown",
          classification: failure.classification ?? "transport",
        })),
      }), delay),
    );
  }

  async function readBoth(route, value, options = {}) {
    return pairedRead((name) => worker(state.resources.arms.find((arm) => arm.arm === name), route, value, {
      ...options, putBytes: 0,
    }), (attempt, failures) => event("collection-read-retry", {
      route: route.split("?")[0], attempt,
      failures: failures.map((failure) => ({
        status: failure.status ?? null, name: failure.name ?? "unknown",
        classification: failure.classification ?? "transport",
      })),
    }), delay);
  }

  async function command(value, options = {}) {
    await paired((name) => worker(state.resources.arms.find((arm) => arm.arm === name),
      "/p7/command", value, { ...options, putBytes: 512 }));
  }

  async function collectionShakedown() {
    const maps = { A: new Map(), B: new Map() };
    const records = Array.from({ length: 5201 }, (_, index) => ({
      key: `p7-shakedown/frames/record-${String(index).padStart(4, "0")}.json`,
      value: { kind: "shakedown", index, payload: "x".repeat(6144) },
    }));
    await event("collection-shakedown-started", { recordsPerArm: records.length, performanceMutations: 0 });
    for (let offset = 0; offset < records.length; offset += 32) {
      await paired((name) => worker(state.resources.arms.find((arm) => arm.arm === name),
        "/p7/shakedown", { records: records.slice(offset, offset + 32) }));
    }
    await collectMirrored(
      (arm, route, value) => worker(state.resources.arms.find((candidate) => candidate.arm === arm), route, value, { putBytes: 0 }),
      maps, async () => {}, "p7-shakedown/",
    );
    if (maps.A.size !== records.length || maps.B.size !== records.length ||
        records.some((record) => JSON.stringify(maps.A.get(record.key)) !== JSON.stringify(record.value))) {
      throw new Error("Cloud collection shakedown did not retain the complete identical journal");
    }
    for (;;) {
      const removed = await paired((name) => worker(state.resources.arms.find((arm) => arm.arm === name),
        "/p7/shakedown", { cleanup: true }, { putBytes: 0 }));
      if (removed.every((result) => result.deleted === 0)) break;
    }
    const after = await readBoth("/p7/results?scope=shakedown");
    if (after.some((page) => page.objects.length || page.truncated)) throw new Error("Shakedown prefix cleanup is incomplete");
    await event("collection-shakedown-completed", {
      recordsPerArm: records.length, valuePayloadBytes: 6144, realPagination: true,
      journalSha256: sha(records.map((record) => JSON.stringify(record)).join("\n") + "\n"),
      matchingCopies: true, prefixVerifiedEmpty: true, performanceMutations: 0,
    });
  }

  async function captureLogs() {
    const output = [];
    for (const caller of state.resources.callers) {
      if (!state.created.callers.includes(caller.name)) continue;
      const suffix = `/resourceGroups/${state.resources.resourceGroup}/providers/Microsoft.ContainerInstance/containerGroups/${caller.name}`;
      try {
        const group = await cloud.arm("GET", `${suffix}?api-version=2023-05-01`);
        const logs = await cloud.arm("GET", `${suffix}/containers/runner/logs?api-version=2023-05-01&tail=4000&timestamps=false`);
        const records = (logs.result.content ?? "").split(/\r?\n/).flatMap((line) => {
          try {
            const record = JSON.parse(line);
            return allowedKinds.has(record.kind) ? [record] : [];
          } catch { return []; }
        });
        const current = group.result.properties.containers[0]?.properties.instanceView?.currentState;
        output.push({
          region: caller.region, records,
          state: current ? {
            state: current.state, exitCode: current.exitCode ?? null,
            startTime: current.startTime ?? null, finishTime: current.finishTime ?? null,
          } : null,
        });
      } catch (error) {
        if (error.status !== 404) output.push({ region: caller.region, error: error.message });
      }
    }
    state.callerLogs = output;
    await saveState(state);
    return output;
  }

  async function persist() {
    const outcomeText = [...values.entries()].sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => JSON.stringify({ key, value })).join("\n") + "\n";
    const compressed = gzipSync(outcomeText, { level: 9 });
    const outcomePath = path.join(here, "results", `live-${state.runId}-outcomes.jsonl.gz`);
    await writeFile(outcomePath, compressed);
    const copies = {};
    for (const arm of ["A", "B"]) {
      const text = [...captured[arm].entries()].sort(([left], [right]) => left.localeCompare(right))
        .map(([key, value]) => JSON.stringify({ key, value })).join("\n") + "\n";
      const gzip = gzipSync(text, { level: 9 });
      const file = `live-${state.runId}-outcomes-${arm}.jsonl.gz`;
      await writeFile(path.join(here, "results", file), gzip);
      copies[arm] = {
        file, records: captured[arm].size, uncompressedBytes: Buffer.byteLength(text),
        uncompressedSha256: sha(text), gzipBytes: gzip.byteLength, gzipSha256: sha(gzip),
      };
    }
    const capture = {
      schemaVersion: 2, campaignVersion: 2, kind: "r2-local-uploads-live-raw",
      runId: state.runId, executionManifestSha256: state.manifestSha256,
      productionBaseline: baseline, sourceCommit: state.sourceCommit,
      startedAt: state.startedAt ?? null, capturedAt: new Date().toISOString(),
      campaignStartedAt: state.campaignStartedAt ?? state.startedAt ?? null,
      carryoverUsed: state.carryoverUsed ?? null, priorAttempts: state.priorAttempts ?? [],
      bundles: state.bundles, fixtureManifest: state.fixtureManifest,
      events: state.events, controllerBudget: controller.used, cleanupBudget: cleanupBudget.used,
      callerLogs: state.callerLogs ?? [],
      controllerPending: controller.pending, cleanupPending: cleanupBudget.pending,
      controlTraffic: state.controlTraffic ?? null, shutdown: state.shutdown ?? null,
      mirroredOutcomes: copies, lastCollection: state.lastCollection ?? null,
      outcomesArtifact: {
        file: path.basename(outcomePath), records: values.size,
        uncompressedBytes: Buffer.byteLength(outcomeText), uncompressedSha256: sha(outcomeText),
        gzipBytes: compressed.byteLength, gzipSha256: sha(compressed),
      },
      error: state.executionError ?? null,
      cleanup: state.cleanup ?? null,
    };
    const output = path.join(here, "results", `live-${state.runId}-raw.json`);
    await writeFile(output, `${JSON.stringify(capture, null, 2)}\n`);
    state.rawSha256 = sha(await readFile(output));
    state.rawPath = output;
    await saveState(state);
  }

  async function absent(get) {
    try { await get(); return false; }
    catch (error) { if (error.status === 404) return true; throw error; }
  }

  async function provision() {
    state.startedAt = new Date().toISOString();
    state.campaignStartedAt ??= state.startedAt;
    state.trialDeadline = Date.parse(state.campaignStartedAt) + 210 * 60_000;
    state.cleanupDeadline = Date.parse(state.campaignStartedAt) + 240 * 60_000;
    await saveState(state);
    for (const arm of state.resources.arms) {
      if (!await absent(() => cloud.cf("GET", `/r2/buckets/${arm.bucket}`)) ||
          !await absent(() => cloud.cf("GET", `/workers/scripts/${arm.worker}/settings`))) {
        throw new Error("A proposed resource already exists");
      }
    }
    const group = `/resourceGroups/${state.resources.resourceGroup}`;
    if (!await absent(() => cloud.arm("GET", `${group}?api-version=2024-03-01`))) throw new Error("Proposed resource group already exists");
    await event("resource-absence-verified", { buckets: 2, workers: 2, resourceGroups: 1 });
    for (const arm of state.resources.arms) {
      state.created.buckets.push(arm.bucket);
      await saveState(state);
      await cloud.cf("POST", "/r2/buckets", { name: arm.bucket, locationHint: "enam", storageClass: "Standard" });
      const information = await cloud.cf("GET", `/r2/buckets/${arm.bucket}`);
      if (String(information.location).toUpperCase() !== "ENAM" ||
          (information.jurisdiction && information.jurisdiction !== "default")) throw new Error("Bucket placement/jurisdiction does not match the protocol");
      const localUploads = await cloud.cf("GET", `/r2/buckets/${arm.bucket}/local-uploads`);
      await event("bucket-created", {
        arm: arm.arm, location: information.location,
        jurisdiction: information.jurisdiction ?? "unrestricted-default",
        storageClass: information.storage_class ?? information.storageClass ?? "Standard",
        localUploads,
      });
      await cloud.cf("PUT", `/r2/buckets/${arm.bucket}/local-uploads`, { enabled: false });
      const fixtureMode = await cloud.cf("GET", `/r2/buckets/${arm.bucket}/local-uploads`);
      if (fixtureMode.enabled !== false) throw new Error("Fixture upload requires Local Uploads disabled on both buckets");
      await event("fixture-upload-mode", { arm: arm.arm, result: fixtureMode });
    }
    const secretsFile = path.join(state.directory, "worker-secrets.json");
    await writeFile(secretsFile, JSON.stringify({
      P7_TOKEN: state.token, THIMBLE_MASTER_KEY: state.masterKey,
    }), { flag: "wx", mode: 0o600 });
    for (const arm of state.resources.arms) {
      const configFile = path.join(state.directory, `${arm.arm}.wrangler.json`);
      const config = workerConfig(state, arm);
      await writeFile(configFile, JSON.stringify(config), { flag: "wx", mode: 0o600 });
      const normalisedConfig = {
        ...config, name: "logical-arm", account_id: "selected-account", main: "build/worker.mjs",
        r2_buckets: config.r2_buckets.map((binding) => ({ ...binding, bucket_name: "logical-arm-bucket" })),
        vars: { ...config.vars, OIDC_JWKS_URI: "https://peer-worker.example.test/p7/jwks" },
      };
      const configSha256 = sha(JSON.stringify(normalisedConfig));
      if (state.deploymentConfigSha256 && state.deploymentConfigSha256 !== configSha256) {
        throw new Error("The paired Worker configurations differ beyond their resource bindings");
      }
      state.deploymentConfigSha256 = configSha256;
      state.created.workers.push(arm.worker);
      await saveState(state);
      const deployOutput = wrangler(["deploy", "--no-bundle", "--config", configFile, "--secrets-file", secretsFile]);
      const settings = await cloud.cf("GET", `/workers/scripts/${arm.worker}/settings`);
      const deployments = await cloud.cf("GET", `/workers/scripts/${arm.worker}/deployments`);
      if (settings.placement?.mode === "smart" || settings.limits?.cpu_ms !== state.cpuMs ||
          settings.compatibility_date !== "2026-09-01" || settings.observability?.enabled === true ||
          !settings.compatibility_flags?.includes("global_fetch_strictly_public")) {
        throw new Error("Deployed Worker settings do not match the execution manifest");
      }
      await event("worker-deployed", {
        arm: arm.arm, compatibilityDate: settings.compatibility_date,
        compatibilityFlags: settings.compatibility_flags,
        normalisedConfigSha256: configSha256,
        placement: { mode: settings.placement?.mode ?? "off-default" }, limits: { cpu_ms: settings.limits.cpu_ms },
        observability: { enabled: settings.observability?.enabled ?? false },
        deployments: (deployments.deployments ?? []).map((deployment) => ({
          id: deployment.id, createdAt: deployment.created_on,
          strategy: deployment.strategy,
          versions: deployment.versions.map((version) => ({
            versionId: version.version_id, percentage: version.percentage,
          })),
        })),
        deployOutputSha256: sha(deployOutput), secretsUploadedAtomicallyWithVersion: true,
      });
      const attempts = await awaitReadiness(async () => {
        const health = await worker(arm, "/p7/health", undefined, { maximumCalls: 0, putBytes: 0 });
        if (health.runId !== state.runId) throw new Error("Unexpected deployed Worker identity");
        for (const route of ["/p7/fixtures", "/p7/verify", "/p7/result", "/p7/cleanup"]) {
          await worker(arm, route, {}, { unauthorised: true, status: 401, maximumCalls: 0, putBytes: 0 });
        }
      }, (attempt, error) => event("worker-readiness-pending", { arm: arm.arm, attempt, error: error.message }));
      await event("worker-responsive", { arm: arm.arm, attempts, unauthorisedControlsVerified: 4 });
    }
    state.dataUploadStarted = true;
    await saveState(state);
    await collectionShakedown();
    const smokeKey = await importPKCS8(state.signingKey, "RS256");
    const smokeJwt = await new SignJWT({
      tid: state.runId, roles: ["thimble.tenant.writer"], scp: "thimble.access",
    }).setProtectedHeader({ alg: "RS256", kid: state.runId })
      .setIssuer("https://p7-identity.example.test").setAudience("thimbledb-p7")
      .setSubject(`${state.runId}-setup-smoke`).setIssuedAt().setExpirationTime("5m").sign(smokeKey);
    for (const arm of state.resources.arms) {
      const peerRequest = controller.reserve(0, 0);
      peerRequest(emptyMetrics());
      await worker(arm, "/api/auth/oidc/p7/session", {}, {
        headers: { origin: "https://p7.example.test", authorization: `Bearer ${smokeJwt}` },
      });
      await event("production-oidc-preflight-passed", { arm: arm.arm });
    }
    const objects = JSON.parse(await readFile(path.join(state.directory, "fixture-upload.json"), "utf8"));
    for (let offset = 0; offset < objects.length; offset += 32) {
      const batch = objects.slice(offset, offset + 32).map(({ key, bytes }) => ({ key, bytes }));
      const responses = await paired((name) =>
        worker(state.resources.arms.find((arm) => arm.arm === name), "/p7/fixtures", { objects: batch }));
      for (const response of responses) {
        if (response.objects.some((object) => !object.created)) throw new Error("Fixture upload was not an uncontended conditional create");
      }
    }
    for (const arm of state.resources.arms) {
      await event("fixtures-uploaded", { arm: arm.arm, objects: objects.length, encodedBytes: state.fixtureManifest.encodedBytesPerArm });
    }
    const asset = await readFile(path.join(state.directory, "build", "caller.mjs"), "utf8");
    const uploaded = await paired((name) =>
      worker(state.resources.arms.find((arm) => arm.arm === name), "/p7/asset", { source: asset }));
    if (uploaded.some((result) => result.sha256 !== state.bundles.caller.sha256)) throw new Error("Runner asset checksum mismatch");
    const dnsLabel = `${state.runId}-near`;
    const nearHostname = `${dnsLabel}.eastus.azurecontainer.io`;
    state.nearUrl = `https://${nearHostname}:8443`;
    const keyFile = path.join(state.directory, "near-key.pem");
    const certFile = path.join(state.directory, "near-cert.pem");
    run("C:\\Program Files\\Git\\usr\\bin\\openssl.exe", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile,
      "-out", certFile, "-days", "1", "-subj", `/CN=${nearHostname}`,
      "-addext", `subjectAltName=DNS:${nearHostname}`,
    ]);
    const tlsKey = await readFile(keyFile, "utf8");
    const tlsCertificate = await readFile(certFile, "utf8");
    state.tlsCertificate = tlsCertificate;
    await saveState(state);
    state.created.resourceGroup = true;
    await saveState(state);
    await cloud.arm("PUT", `${group}?api-version=2024-03-01`, {
      location: "eastus", tags: { experiment: state.runId, executionManifest: state.manifestSha256 },
    });
    const signingKey = await importPKCS8(state.signingKey, "RS256");
    const bootstrap = `try {
      const {createHash}=await import('node:crypto');
      const {writeFile}=await import('node:fs/promises');
      const {join}=await import('node:path');
      const {tmpdir}=await import('node:os');
      const {pathToFileURL}=await import('node:url');
      const settings=JSON.parse(process.env.P7_CONFIG);
      const downloads=await Promise.allSettled(['A','B'].map(async arm=>{
        const response=await fetch(settings.arms[arm]+'/p7/runner.mjs',{headers:{'x-p7-token':settings.token},signal:AbortSignal.timeout(60000)});
        const source=await response.text();
        if(!response.ok||createHash('sha256').update(source).digest('hex')!==process.env.P7_RUNNER_SHA)throw Error('Runner integrity check failed');
        return {source,metrics:JSON.parse(response.headers.get('x-p7-metrics'))};
      }));
      const failure=downloads.find(result=>result.status==='rejected');
      if(failure)throw failure.reason;
      const source=downloads[0].value.source;
      if(source!==downloads[1].value.source)throw Error('Mirrored runner assets differ');
      process.env.P7_BOOTSTRAP_METRICS=JSON.stringify(downloads.map(result=>result.value.metrics));
      const file=join(tmpdir(),'p7-runner.mjs');
      await writeFile(file,source,{flag:'wx',mode:0o600});
      const {main}=await import(pathToFileURL(file).href);
      await main();
    } catch(error) { console.log(JSON.stringify({kind:'bootstrap-fatal',error:error.name}));process.exitCode=1; }`;
    for (const caller of state.resources.callers) {
      const jwt = await new SignJWT({
        tid: state.runId, roles: ["thimble.tenant.writer"], scp: "thimble.access",
      }).setProtectedHeader({ alg: "RS256", kid: state.runId })
        .setIssuer("https://p7-identity.example.test").setAudience("thimbledb-p7")
        .setSubject(`${state.runId}-${caller.region}`).setIssuedAt()
        .setExpirationTime(Math.floor(state.trialDeadline / 1000) + 60).sign(signingKey);
      const config = {
        runId: state.runId, region: caller.region, token: state.token, jwt,
        scopeId: state.scopeId,
        arms: Object.fromEntries(state.resources.arms.map((arm) => [arm.arm, arm.url])),
        nearUrl: state.nearUrl, tlsCertificate,
        ...(caller.region === "eastus" ? { tlsKey } : {}),
        deadline: state.trialDeadline, cleanupDeadline: state.cleanupDeadline, quotas: state.regionalQuotas,
      };
      state.created.callers.push(caller.name);
      await saveState(state);
      const suffix = `${group}/providers/Microsoft.ContainerInstance/containerGroups/${caller.name}`;
      await cloud.arm("PUT", `${suffix}?api-version=2023-05-01`, {
        location: caller.region,
        tags: { experiment: state.runId, executionManifest: state.manifestSha256 },
        properties: {
          osType: "Linux", restartPolicy: "Never", sku: "Standard",
          containers: [{
            name: "runner", properties: {
              image: state.image, command: ["node", "--input-type=module", "-e", bootstrap],
              resources: { requests: { cpu: 1, memoryInGB: 1 } },
              environmentVariables: [
                { name: "P7_CONFIG", secureValue: JSON.stringify(config) },
                { name: "P7_RUNNER_SHA", value: state.bundles.caller.sha256 },
              ],
              ...(caller.region === "eastus" ? { ports: [{ port: 8443, protocol: "TCP" }] } : {}),
            },
          }],
          ...(caller.region === "eastus" ? {
            ipAddress: { type: "Public", dnsNameLabel: dnsLabel, ports: [{ port: 8443, protocol: "TCP" }] },
          } : {}),
        },
      });
      const started = Date.now();
      for (;;) {
        const information = await cloud.arm("GET", `${suffix}?api-version=2023-05-01`);
        const current = information.result.properties;
        const instance = current.containers[0]?.properties.instanceView?.currentState;
        if (instance?.state === "Running") {
          if (caller.region === "eastus" && current.ipAddress?.fqdn !== nearHostname) throw new Error("Unexpected near-caller DNS identity");
          await event("caller-running", {
            region: caller.region, cpu: 1, memoryGiB: 1, restartPolicy: "Never",
            image: state.image, provisioningState: current.provisioningState,
          });
          break;
        }
        if (instance?.state === "Terminated" || current.provisioningState === "Failed" || Date.now() - started > 8 * 60_000) {
          await captureLogs();
          throw new Error(`Caller ${caller.region} failed readiness (${instance?.state ?? current.provisioningState})`);
        }
        await delay(10_000);
      }
      if (caller.region === "eastus") await probeRelay(state);
    }
    const readyBy = Date.now() + 2 * 60_000;
    for (;;) {
      await collect();
      if ([...values.keys()].some((key) => key.startsWith("p7-control/fatal/"))) throw new Error("A regional caller failed pre-measurement readiness");
      if (regions.every((region) => values.has(`p7-control/frames/${region}/ready.json`))) break;
      if (Date.now() > readyBy) throw new Error("Not all regional callers became responsive");
      await delay(10_000);
    }
    for (const region of regions) {
      const claim = values.get(`p7-control/claims/${region}.json`);
      if (claim?.runtime?.node !== "v22.23.5" || claim.runtime.architecture !== "x64" ||
          claim.runtime.platform !== "linux" || claim.runnerSha256 !== state.bundles.caller.sha256) {
        throw new Error("Regional claim does not match the pinned runtime and runner");
      }
      const qualification = values.get(`p7-control/qualification/${region}.json`);
      if (qualification?.kind !== "caller-qualification" || qualification.mutationsBeforeReady !== 0 ||
          qualification.checks?.length !== 16 || qualification.checks.some((check) => !check.uploader.ok || !check.near.ok)) {
        throw new Error("A regional caller did not qualify every initial encrypted fixture and relay read");
      }
    }
    await event("cloud-callers-qualified", { regions, fixtureArmChecks: 48, readChecks: 96, performanceMutations: 0 });
  }

  async function trial() {
    for (const replicate of [1, 2, 3]) {
      const assignment = replicate === 2 ? { A: true, B: false } : { A: false, B: true };
      for (const arm of state.resources.arms) {
        await cloud.cf("PUT", `/r2/buckets/${arm.bucket}/local-uploads`, { enabled: assignment[arm.arm] });
        const before = await cloud.cf("GET", `/r2/buckets/${arm.bucket}/local-uploads`);
        if (before.enabled !== assignment[arm.arm]) throw new Error("Bucket assignment verification failed");
        await event("local-uploads-before", { replicate, arm: arm.arm, result: before });
      }
      await command({ kind: "run", runId: state.runId, replicate, assignment });
      await event("replicate-started", { replicate });
      for (;;) {
        await delay(30_000);
        await collect();
        if ([...values.keys()].some((key) => key.startsWith("p7-control/fatal/"))) throw new Error("A regional caller reported a fatal error");
        if (regions.every((region) => values.has(`p7-control/done/${region}/r${replicate}.json`))) break;
        if (Date.now() >= state.trialDeadline - 60_000) throw new Error("Trial time budget exhausted");
        const pairs = [...values.values()].filter((value) => value?.kind === "pair" && value.cell.replicate === replicate).length;
        if (pairs !== state.lastPairCount) {
          state.lastPairCount = pairs;
          console.log(JSON.stringify({ phase: "replicate-progress", replicate, pairedSamples: pairs, expected: 840 }));
        }
      }
      for (const arm of state.resources.arms) {
        const after = await cloud.cf("GET", `/r2/buckets/${arm.bucket}/local-uploads`);
        if (after.enabled !== assignment[arm.arm]) throw new Error("Bucket assignment changed during the replicate");
        await event("local-uploads-after", { replicate, arm: arm.arm, result: after });
      }
      await captureLogs();
      await persist();
      await event("replicate-completed", { replicate });
    }
    await stopCallers();
    await collect({ cleanup: true });
  }

  async function stopCallers() {
    if (!state.created.callers.length || !state.token ||
        !state.resources.arms.every((arm) => state.created.workers.includes(arm.worker))) return;
    if (state.shutdown?.complete) return;
    state.shutdown ??= {
      startedAt: new Date().toISOString(),
      graceDeadline: Math.min(Date.now() + 12 * 60_000, campaignStart + 228 * 60_000),
      relayReleased: false, complete: false,
    };
    try { await command({ kind: "stop", runId: state.runId }, { cleanup: true }); }
    catch (error) { await event("stop-command-warning", { error: error.message }); }
    do {
      const logs = await captureLogs();
      const drained = callersDrained(logs, state.resources.callers
        .filter((caller) => state.created.callers.includes(caller.name)).map((caller) => caller.region));
      if (drained && !state.shutdown.relayReleased) {
        await event("all-callers-drained", { regions: logs.map((caller) => caller.region) });
        await command({ kind: "release-relay", runId: state.runId }, { cleanup: true });
        state.shutdown.relayReleased = true;
        await event("relay-released", { allCallersDrained: true });
      }
      if (logs.length === state.created.callers.length && logs.every((caller) => caller.state?.state === "Terminated")) {
        state.shutdown.complete = true;
        await event("callers-terminated", {
          callers: logs.map((caller) => ({ region: caller.region, exitCode: caller.state.exitCode })),
          relayReleasedAfterDrain: state.shutdown.relayReleased,
        });
        return;
      }
      await delay(5_000);
    } while (Date.now() < state.shutdown.graceDeadline);
    await event("caller-drain-timeout", { forcedTerminationRequired: true });
  }

  async function cleanup() {
    await event("cleanup-started", {});
    try { await stopCallers(); }
    catch (error) { await event("stop-command-warning", { error: error.message }); }
    await captureLogs();
    await persist();
    const group = `/resourceGroups/${state.resources.resourceGroup}`;
    const removal = { callers: [], workers: [], buckets: [], resourceGroup: null, credentialsRemoved: false };
    const errors = [];
    for (const caller of state.resources.callers) {
      if (!state.created.callers.includes(caller.name)) continue;
      const suffix = `${group}/providers/Microsoft.ContainerInstance/containerGroups/${caller.name}`;
      try {
        if (!await absent(() => cloud.arm("GET", `${suffix}?api-version=2023-05-01`))) {
          await cloud.arm("DELETE", `${suffix}?api-version=2023-05-01`);
          const end = Date.now() + 10 * 60_000;
          while (!await absent(() => cloud.arm("GET", `${suffix}?api-version=2023-05-01`))) {
            if (Date.now() > end) throw new Error("Caller deletion did not finish");
            await delay(10_000);
          }
        }
        removal.callers.push({ region: caller.region, absent: true });
      } catch (error) { errors.push({ resource: `caller-${caller.region}`, error: error.message }); }
    }
    if (removal.callers.length === state.created.callers.length && state.created.callers.length) await delay(60_000);
    try { await collect({ cleanup: true }); } catch (error) { errors.push({ phase: "final-evidence-capture", error: error.message }); }
    await persist();
    for (const arm of state.resources.arms) {
      if (!state.created.buckets.includes(arm.bucket)) continue;
      try {
        if (!await absent(() => cloud.cf("GET", `/r2/buckets/${arm.bucket}`))) {
          if (state.dataUploadStarted && state.created.workers.includes(arm.worker)) {
            for (;;) {
              const response = await worker(arm, "/p7/cleanup", {}, { cleanup: true, maximumCalls: 501 });
              if (!response.deleted) break;
            }
          }
        }
        await event("bucket-emptied", { arm: arm.arm });
      } catch (error) { errors.push({ resource: `bucket-${arm.arm}-empty`, error: error.message }); }
    }
    for (const arm of state.resources.arms) {
      let bucketAbsent = !state.created.buckets.includes(arm.bucket);
      if (state.created.buckets.includes(arm.bucket)) {
        try {
          if (!await absent(() => cloud.cf("GET", `/r2/buckets/${arm.bucket}`))) {
            await cloud.cf("DELETE", `/r2/buckets/${arm.bucket}`);
          }
          bucketAbsent = await absent(() => cloud.cf("GET", `/r2/buckets/${arm.bucket}`));
          if (!bucketAbsent) throw new Error("Bucket still exists");
          removal.buckets.push({ arm: arm.arm, absent: true });
        } catch (error) { errors.push({ resource: `bucket-${arm.arm}`, error: error.message }); }
      }
      if (state.created.workers.includes(arm.worker) && bucketAbsent) {
        try {
          if (!await absent(() => cloud.cf("GET", `/workers/scripts/${arm.worker}/settings`))) {
            await cloud.cf("DELETE", `/workers/scripts/${arm.worker}`);
          }
          const gone = await absent(() => cloud.cf("GET", `/workers/scripts/${arm.worker}/settings`));
          if (!gone) throw new Error("Worker still exists");
          removal.workers.push({ arm: arm.arm, absent: true });
        } catch (error) { errors.push({ resource: `worker-${arm.arm}`, error: error.message }); }
      }
    }
    if (state.created.resourceGroup) {
      try {
        if (!await absent(() => cloud.arm("GET", `${group}?api-version=2024-03-01`))) {
          const remaining = await cloud.arm("GET", `${group}/resources?api-version=2021-04-01`);
          if (remaining.result.value.length) throw new Error("Resource group is not empty");
          await cloud.arm("DELETE", `${group}?api-version=2024-03-01`);
          const end = Date.now() + 10 * 60_000;
          while (!await absent(() => cloud.arm("GET", `${group}?api-version=2024-03-01`))) {
            if (Date.now() > end) throw new Error("Resource group deletion did not finish");
            await delay(10_000);
          }
        }
        removal.resourceGroup = { absent: true };
      } catch (error) { errors.push({ resource: "resource-group", error: error.message }); }
    }
    const complete =
      removal.workers.length === state.created.workers.length &&
      removal.buckets.length === state.created.buckets.length &&
      removal.callers.length === state.created.callers.length &&
      (!state.created.resourceGroup || removal.resourceGroup?.absent === true);
    if (complete) {
      state.token = null;
      state.masterKey = null;
      state.signingKey = null;
      for (const name of ["near-key.pem", "fixture-upload.json", "worker-secrets.json"]) {
        try { await unlink(path.join(state.directory, name)); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      removal.credentialsRemoved = true;
    }
    state.cleanup = { completedAt: new Date().toISOString(), complete, removal, errors };
    await event("cleanup-completed", { complete, errors });
    await persist();
    if (!complete) throw new Error("Allowlisted cleanup is incomplete");
  }

  try {
    if (!cleanupOnly) {
      await provision();
      await trial();
      await event("trial-completed", {});
    }
  } catch (error) {
    state.executionError = { name: error.name, message: error.message };
    if (typeof error.commandStderr === "string") {
      const code = error.commandStderr.match(/\[code:\s*(\d+)\]/)?.[1];
      if (code) state.executionError.providerValidationCode = Number(code);
    }
    for (const [filename, body] of [
      ["command-stderr.txt", error.commandStderr], ["provider-response.txt", error.providerResponse],
    ]) {
      if (typeof body !== "string") continue;
      let detail = body;
      for (const value of [state.token, state.masterKey, state.signingKey, cloud.cfToken, cloud.azureToken, state.accountId, state.subscriptionId]) {
        if (value) detail = detail.replaceAll(value, "<redacted>");
      }
      await writeFile(path.join(state.directory, filename), detail, { mode: 0o600 });
    }
    await event("execution-failed", state.executionError);
  } finally { await cleanup(); }
  return { runId: state.runId, error: state.executionError ?? null, cleanup: state.cleanup.complete, rawSha256: state.rawSha256 };
}

async function probeRelay(state) {
  const until = Date.now() + 3 * 60_000;
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        const request = https.get(new URL("/health", state.nearUrl), {
          ca: state.tlsCertificate, headers: { "x-p7-token": state.token },
          signal: AbortSignal.timeout(10_000),
        }, (response) => {
          response.resume();
          response.once("end", () => response.statusCode === 200 ? resolve() : reject(new Error("Relay health failed")));
        });
        request.once("error", reject);
      });
      return;
    } catch {
      if (Date.now() > until) throw new Error("Authenticated certificate-pinned near relay is not responsive");
      await delay(10_000);
    }
  }
}

async function main() {
  const [operation, target] = process.argv.slice(2);
  if (!target || !["--prepare", "--build", "--dry-run", "--freeze", "--run", "--cleanup"].includes(operation)) {
    throw new Error("Use --prepare PRIVATE_DIRECTORY, or --build/--dry-run/--freeze/--run/--cleanup PRIVATE_STATE_JSON");
  }
  if (operation === "--prepare") {
    const state = await prepare(target);
    console.log(JSON.stringify({ prepared: true, runId: state.runId, estimatedUsd: state.pricing.cost.estimatedUpperPlan }));
    return;
  }
  const state = await load(target);
  let result;
  if (operation === "--build") {
    result = await buildHarness(state);
  } else if (operation === "--dry-run") result = await dryRun(state);
  else if (operation === "--freeze") result = await freeze(state);
  else result = await execute(state, operation === "--cleanup");
  console.log(JSON.stringify(result));
  if (result?.error) process.exitCode = 1;
}

await main().catch((error) => {
  console.error(JSON.stringify({ error: error.name, message: error.message }));
  process.exitCode = 1;
});
