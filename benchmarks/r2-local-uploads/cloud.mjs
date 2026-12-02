import { spawnSync } from "node:child_process";
import {
  createHash, generateKeyPairSync, randomBytes,
} from "node:crypto";
import { readFile, mkdir, open, rename, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const wranglerPath = path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const azurePython = "C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\python.exe";
export const sha = (value) => createHash("sha256").update(value).digest("hex");
export const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function run(command, args, input) {
  const result = spawnSync(command, args, {
    cwd: root, encoding: "utf8", windowsHide: true,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", FORCE_COLOR: "0" },
    ...(input === undefined ? {} : { input }),
    maxBuffer: 8 * 1024 * 1024,
    timeout: 240_000,
  });
  if (result.status !== 0) {
    const error = new Error(`Local command failed (${path.basename(command)}, exit ${result.status}; stderr SHA-256 ${sha(result.stderr ?? "")})`);
    Object.defineProperties(error, {
      commandStderr: { value: result.stderr ?? "" },
      commandStdout: { value: result.stdout ?? "" },
    });
    throw error;
  }
  return result.stdout;
}

export const wrangler = (args, input) => run(process.execPath, [wranglerPath, ...args], input);
const az = (args) => JSON.parse(run(azurePython, ["-IBm", "azure.cli", ...args, "--only-show-errors", "--output", "json"]));

export class Cloud {
  constructor(state) { this.state = state; }

  async credentials() {
    const identity = JSON.parse(wrangler(["whoami", "--json"]));
    const credential = JSON.parse(wrangler(["auth", "token", "--json"]));
    if (identity.accounts?.length !== 1 || !/^[a-f0-9]{32}$/.test(identity.accounts[0].id)) {
      throw new Error("An unambiguous authenticated Cloudflare account is required");
    }
    const account = az(["account", "show", ...(this.state ? ["--subscription", this.state.subscriptionId] : [])]);
    if (account.state !== "Enabled" || !/^[a-f0-9-]{36}$/i.test(account.id)) {
      throw new Error("An enabled default Azure subscription is required");
    }
    if (this.state && (
      identity.accounts[0].id !== this.state.accountId ||
      account.id !== this.state.subscriptionId
    )) throw new Error("Authenticated resource account changed");
    this.accountId = identity.accounts[0].id;
    this.subscriptionId = account.id;
    this.cfToken = credential.token;
    if (typeof this.cfToken !== "string") throw new Error("Unsupported Cloudflare authentication");
    const token = az(["account", "get-access-token", "--subscription", account.id, "--resource", "https://management.azure.com/"]);
    this.azureToken = token.accessToken;
    this.refreshedAt = Date.now();
  }

  async refresh() {
    if (!this.refreshedAt || Date.now() - this.refreshedAt > 20 * 60_000) await this.credentials();
  }

  async cf(method, suffix, body) {
    await this.refresh();
    if (method !== "GET") {
      const allowed = this.state?.resources.arms.some((arm) =>
        (method === "POST" && suffix === "/r2/buckets" && body?.name === arm.bucket) ||
        suffix === `/r2/buckets/${arm.bucket}` ||
        suffix === `/r2/buckets/${arm.bucket}/local-uploads` ||
        suffix === `/workers/scripts/${arm.worker}`);
      if (!allowed) throw new Error("Cloudflare mutation is outside the resource allowlist");
    }
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${this.accountId}${suffix}`, {
      method,
      headers: { authorization: `Bearer ${this.cfToken}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
      const error = new Error(`Cloudflare ${method} failed (HTTP ${response.status}, codes ${(result.errors ?? []).map((entry) => entry.code).join(",")})`);
      error.status = response.status;
      throw error;
    }
    return result.result;
  }

  async arm(method, suffix, body) {
    await this.refresh();
    const group = `/resourceGroups/${this.state.resources.resourceGroup}`;
    const resource = suffix.split("?")[0];
    if (resource !== group && !resource.startsWith(`${group}/`)) throw new Error("Azure request is outside the resource allowlist");
    const response = await fetch(`https://management.azure.com/subscriptions/${this.subscriptionId}${suffix}`, {
      method, headers: { authorization: `Bearer ${this.azureToken}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    const result = text ? JSON.parse(text) : null;
    if (!response.ok) {
      const error = new Error(`Azure ${method} failed (HTTP ${response.status}, code ${result?.error?.code ?? "unknown"})`);
      error.status = response.status;
      Object.defineProperty(error, "providerResponse", { value: text });
      throw error;
    }
    return { status: response.status, result };
  }
}

export async function captureCallerLog(cloud, caller, allowedKinds) {
  const suffix = `/resourceGroups/${cloud.state.resources.resourceGroup}/providers/Microsoft.ContainerInstance/containerGroups/${caller.name}`;
  let group;
  try { group = await cloud.arm("GET", `${suffix}?api-version=2023-05-01`); }
  catch (error) {
    return error.status === 404
      ? { region: caller.region, records: [], resourceAbsent: true, checkedAt: new Date().toISOString() }
      : { region: caller.region, records: [], error: error.message };
  }
  const current = group.result?.properties?.containers?.[0]?.properties?.instanceView?.currentState;
  const result = {
    region: caller.region, records: [],
    state: current ? {
      state: current.state, exitCode: current.exitCode ?? null,
      startTime: current.startTime ?? null, finishTime: current.finishTime ?? null,
    } : null,
  };
  try {
    const logs = await cloud.arm("GET", `${suffix}/containers/runner/logs?api-version=2023-05-01&tail=4000&timestamps=false`);
    result.records = (logs.result.content ?? "").split(/\r?\n/).flatMap((line) => {
      try {
        const record = JSON.parse(line);
        return allowedKinds.has(record.kind) ? [record] : [];
      } catch { return []; }
    });
  } catch (error) { result.error = error.message; }
  return result;
}

export async function existingWorkersPlan(cloud) {
  const subscriptions = await cloud.cf("GET", "/subscriptions");
  const paid = subscriptions.some((subscription) =>
    /workers paid/i.test(subscription.rate_plan?.public_name ?? "") &&
    /^paid$/i.test(subscription.state ?? ""));
  if (!paid) throw new Error("An existing paid Workers subscription is required; account upgrades are not permitted");
  return { paidWorkersSubscriptionVerified: true, accountUpgradePerformed: false };
}

const saves = new WeakMap();
export function saveState(state) {
  const contents = `${JSON.stringify(state, null, 2)}\n`;
  const pending = (saves.get(state) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const next = `${state.statePath}.next`;
    const file = await open(next, "w", 0o600);
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally { await file.close(); }
    await rename(next, state.statePath);
  });
  saves.set(state, pending);
  return pending;
}

export function continuationUsage(previous, records) {
  if (!previous.cleanup?.complete || !previous.cleanup.removal?.credentialsRemoved ||
      !previous.executionError || previous.events.some((event) =>
        /^(local-uploads-(before|after)|replicate-|trial-completed)/.test(event.phase))) {
    throw new Error("Only a cleaned setup failure before trial admission can continue");
  }
  const callerBudgets = [];
  if (previous.created.callers.length) {
    if (previous.executionError.message !== "Azure PUT failed (HTTP 409, code RegistryErrorResponse)" ||
        !Array.isArray(records)) throw new Error("Provisioned callers require verified unmeasured registry-failure evidence");
    const observed = new Set(previous.events.filter((event) => event.phase === "caller-running").map((event) => event.region));
    for (const record of records) {
      const match = /^p7-control\/(?:claims\/(eastus|northeurope|australiaeast)\.json|frames\/(eastus|northeurope|australiaeast)\/ready\.json)$/.exec(record.key);
      if (!match || record.value?.region !== (match[1] ?? match[2]) ||
          (match[1] ? record.value.runId !== previous.runId : record.value.kind !== "caller-ready")) {
        throw new Error("Performance, orphaned or unexpected evidence forbids a setup continuation");
      }
      observed.add(match[1] ?? match[2]);
    }
    for (const caller of previous.callerLogs ?? []) observed.add(caller.region);
    for (const region of observed) {
      const logs = previous.callerLogs?.filter((caller) => caller.region === region);
      const caller = logs?.[0];
      const stops = caller?.records?.filter((record) => record.kind === "caller-stopped");
      if (logs?.length !== 1 || caller.state?.state !== "Terminated" || caller.state.exitCode !== 0 ||
          stops?.length !== 1 || stops[0].budget?.mutations !== 0 ||
          caller.records.some((record) => ["mutation-started", "mutation-outcome", "replicate-done", "caller-fatal", "bootstrap-fatal"].includes(record.kind))) {
        throw new Error("A provisioned caller lacks a clean, zero-mutation final budget");
      }
      callerBudgets.push(stops[0].budget);
    }
  }
  const used = { requests: 0, mutations: 0, calls: 0, putBytes: 0 };
  for (const budget of [previous.carryoverUsed, previous.controllerUsed, previous.cleanupUsed, ...callerBudgets]) {
    if (!budget) continue;
    for (const key of Object.keys(used)) {
      if (!Number.isSafeInteger(budget[key]) || budget[key] < 0) throw new Error("Invalid previous campaign consumption");
      used[key] += budget[key];
    }
  }
  if (used.mutations) throw new Error("Measured or warm-up mutations cannot be silently repeated");
  return used;
}

export async function awaitReadiness(check, pending) {
  const readyBy = Date.now() + 2 * 60_000;
  for (let attempt = 1; ; attempt += 1) {
    try { await check(); return attempt; }
    catch (error) {
      if (![404, 503].includes(error.status)) throw error;
      await pending(attempt, error);
      if (Date.now() >= readyBy) throw error;
      await delay(3_000);
    }
  }
}

export async function prepare(directory) {
  if (process.env.P7_LIVE_APPROVAL !== "disposable-resources-usd10") {
    throw new Error("Explicit disposable-resource approval and the USD 10 planning ceiling are required");
  }
  const resolved = path.resolve(directory);
  try { await access(resolved); throw new Error("Private execution directory already exists"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const cloud = new Cloud();
  await cloud.credentials();
  const settings = await cloud.cf("GET", "/workers/account-settings");
  if (settings.default_usage_model !== "standard") throw new Error("Existing Workers Standard access is required; no account upgrade is permitted");
  const existingPlan = await existingWorkersPlan(cloud);
  const subdomain = await cloud.cf("GET", "/workers/subdomain");
  if (!/^[a-z0-9-]+$/.test(subdomain.subdomain)) throw new Error("An existing workers.dev subdomain is required");
  const rates = [];
  for (const region of ["eastus", "northeurope", "australiaeast"]) {
    const filter = `serviceName eq 'Container Instances' and armRegionName eq '${region}' and priceType eq 'Consumption'`;
    const response = await fetch(`https://prices.azure.com/api/retail/prices?$filter=${encodeURIComponent(filter)}`);
    if (!response.ok) throw new Error("Azure retail price lookup failed");
    const prices = (await response.json()).Items.filter((item) =>
      item.productName === "Container Instances" && item.skuName === "Standard");
    const cpu = prices.find((item) => item.meterName === "Standard vCPU Duration");
    const memory = prices.find((item) => item.meterName === "Standard Memory Duration");
    if (!cpu || !memory || cpu.currencyCode !== "USD" || cpu.unitOfMeasure !== "1 Hour" ||
        memory.unitOfMeasure !== "1 GB Hour") throw new Error("Unexpected Azure retail price units");
    rates.push({ region, cpuUsdHour: cpu.retailPrice, memoryUsdGiBHour: memory.retailPrice });
  }
  const cost = {
    currency: "USD", ceiling: 10,
    r2RoundedClassA: 4.5, r2RoundedClassB: 0.36, r2ConservativeStorage: 0.06,
    workersRoundedRequests: 0.30, workersMaximumCpu: 1.00,
    callersFourHours: rates.reduce((total, rate) => total + 4 * (rate.cpuUsdHour + rate.memoryUsdGiBHour), 0),
    networkAndAddressReserve: 1,
  };
  cost.estimatedUpperPlan = Object.entries(cost)
    .filter(([key]) => !["currency", "ceiling"].includes(key))
    .reduce((total, [, value]) => total + value, 0);
  if (cost.estimatedUpperPlan > cost.ceiling) throw new Error("Estimated plan exceeds the approved execution ceiling");
  const suffix = randomBytes(5).toString("hex");
  const runId = `p7-${suffix}`;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const protocolBytes = (await readFile(path.join(root, "benchmarks", "r2-local-uploads", "protocol-v2.json"), "utf8")).replace(/\r\n/g, "\n");
  const state = {
    schemaVersion: 2, campaignVersion: 2, runId,
    statePath: path.join(resolved, "private-state.json"), directory: resolved,
    createdAt: new Date().toISOString(),
    approval: {
      granted: true, disposableResourcesOnly: true,
      estimatedCostCeilingUsd: 10, source: "operator-approved-fresh-campaign-after-harness-repair",
      recordedAt: new Date().toISOString(),
    },
    protocolSha256: sha(protocolBytes),
    accountId: cloud.accountId, subscriptionId: cloud.subscriptionId,
    resources: {
      resourceGroup: `thimble-${runId}`,
      arms: ["A", "B"].map((arm) => ({
        arm, bucket: `thimble-${runId}-${arm.toLowerCase()}`,
        worker: `thimble-${runId}-${arm.toLowerCase()}`,
        url: `https://thimble-${runId}-${arm.toLowerCase()}.${subdomain.subdomain}.workers.dev`,
      })),
      callers: ["eastus", "northeurope", "australiaeast"].map((region) => ({
        region, name: `${runId}-${region}`,
      })),
    },
    image: "public.ecr.aws/docker/library/node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb",
    cpuMs: 1000, existingPlan, pricing: { checkedAt: new Date().toISOString(), rates, cost },
    token: randomBytes(32).toString("hex"), masterKey: randomBytes(32).toString("base64"),
    scopeId: `tenant:${runId}`,
    signingKey: privateKey.export({ type: "pkcs8", format: "pem" }),
    publicJwk: { ...publicKey.export({ format: "jwk" }), kid: runId, use: "sig", alg: "RS256" },
    regionalQuotas: {
      requests: 13500, mutations: 1680, calls: 120000, putBytes: 536870912,
    },
    controllerQuota: { requests: 8000, mutations: 0, calls: 120000, putBytes: 536870912 },
    cleanupQuota: { requests: 1500, mutations: 0, calls: 120000, putBytes: 1048576 },
    created: { buckets: [], workers: [], resourceGroup: false, callers: [] },
    events: [],
  };
  if (process.env.P7_PREVIOUS_STATE) {
    const previous = JSON.parse(await readFile(path.resolve(process.env.P7_PREVIOUS_STATE), "utf8"));
    if (previous.protocolSha256 !== state.protocolSha256) throw new Error("The campaign protocol changed");
    let records;
    if (previous.created.callers.length) {
      const rawBytes = await readFile(previous.rawPath);
      const raw = JSON.parse(rawBytes.toString("utf8"));
      if (sha(rawBytes) !== previous.rawSha256 || raw.runId !== previous.runId ||
          raw.executionManifestSha256 !== previous.manifestSha256 ||
          JSON.stringify(raw.callerLogs) !== JSON.stringify(previous.callerLogs)) {
        throw new Error("Previous unmeasured capture changed");
      }
      const artifact = raw.outcomesArtifact;
      if (path.basename(artifact.file) !== artifact.file) throw new Error("Invalid previous outcomes path");
      const gzip = await readFile(path.join(path.dirname(previous.rawPath), artifact.file));
      const outcomes = gunzipSync(gzip);
      if (sha(gzip) !== artifact.gzipSha256 || sha(outcomes) !== artifact.uncompressedSha256) {
        throw new Error("Previous unmeasured outcomes changed");
      }
      records = outcomes.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      if (records.length !== artifact.records) throw new Error("Previous evidence count changed");
    }
    const used = continuationUsage(previous, records);
    state.campaignStartedAt = previous.campaignStartedAt ?? previous.startedAt;
    const campaignStart = Date.parse(state.campaignStartedAt);
    if (!Number.isFinite(campaignStart) || Date.now() >= campaignStart + 180 * 60_000) {
      throw new Error("Insufficient campaign time remains");
    }
    state.carryoverUsed = used;
    state.priorAttempts = [...(previous.priorAttempts ?? []), {
      runId: previous.runId, manifestSha256: previous.manifestSha256,
      rawSha256: previous.rawSha256, cleanupComplete: true,
      performanceMeasurementsAttempted: 0, outcome: "unmeasured-setup-failure",
    }];
    for (const key of ["requests", "calls", "putBytes"]) state.controllerQuota[key] -= used[key];
    if (state.controllerQuota.requests < 1000 || state.controllerQuota.calls < 30000 ||
        state.controllerQuota.putBytes < 128 * 1024 * 1024) throw new Error("Insufficient reserved campaign budget remains");
  }
  await mkdir(resolved, { recursive: false, mode: 0o700 });
  await saveState(state);
  return state;
}
