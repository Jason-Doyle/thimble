import https from "node:https";
import os from "node:os";
import { performance } from "node:perf_hooks";
import type { AddressInfo } from "node:net";
import { ThimbleClient } from "../../src/browser/client.js";
import { MemoryObjectCache, TieredObjectCache } from "../../src/browser/cache.js";
import type { TrieReadBundle } from "../../src/trie-protocol.js";
import { paired, settleAll } from "./control.js";
import {
  assignment, Budget, canonical, cells, documentAt, emptyMetrics,
  findCell, MUTATIONS, ORIGIN, REGIONS, REQUEST_LIMITS, WARMUPS,
  type Arm, type Cell, type NativeMetrics, type Region,
} from "./scenario.js";

type Settings = {
  runId: string; region: Region; token: string; jwt: string; scopeId: string;
  arms: Record<Arm, string>; nearUrl: string; tlsCertificate: string; tlsKey?: string;
  deadline: number; cleanupDeadline: number;
  quotas: { requests: number; mutations: number; calls: number; putBytes: number };
};
type Receipt = {
  status: number; ingressColo: string; placement: string | null; instance: string;
  metrics: NativeMetrics | null; diagnostics: unknown; bodyBytes: number;
  headersElapsedMs: number;
};
type Verification = {
  ok: boolean; documentMatches: boolean; actualRevision: number | null;
  actualDocument: unknown; indexes: Array<{ ok: boolean }>;
  [key: string]: unknown;
};
type Check = {
  ok: boolean; elapsedMs: number; body: Verification | null; receipt: Receipt | null;
  error?: string; relayElapsedMs?: number; startedAt?: string;
};
const maximumRequestBytes = 4 * 1024 * 1024;
const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function receipt(response: Response, headersElapsedMs: number): Receipt {
  return {
    status: response.status,
    ingressColo: response.headers.get("x-p7-ingress-colo") ?? "unknown",
    placement: response.headers.get("cf-placement"),
    instance: response.headers.get("x-p7-instance") ?? "unknown",
    metrics: JSON.parse(response.headers.get("x-p7-metrics") ?? "null") as NativeMetrics | null,
    diagnostics: JSON.parse(response.headers.get("x-p7-diagnostics") ?? "null") as unknown,
    bodyBytes: 0, headersElapsedMs,
  };
}

export function measuredBody(response: Response, record: Receipt): Response {
  return new Response(response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) { record.bodyBytes += chunk.byteLength; controller.enqueue(chunk); },
  })) ?? null, { status: response.status, headers: response.headers });
}

export async function measureMutation(
  client: Pick<ThimbleClient, "write">, cell: Cell, step: number, revision: number,
) {
  const started = performance.now();
  let bundle: TrieReadBundle | null = null;
  let error: string | undefined;
  try {
    bundle = await client.write(cell.collection, "note-000000", documentAt(cell.count, 0, step));
    if (canonical(bundle.document) !== canonical(documentAt(cell.count, 0, step)) ||
        bundle.revision !== revision || bundle.collection !== cell.collection) {
      error = "invalid-acknowledgement-bundle";
    }
  } catch (failure) { error = failure instanceof Error ? failure.name : "unknown"; }
  const result = {
    acknowledged: !error, elapsedMs: performance.now() - started,
    revision: bundle?.revision ?? null,
  };
  return error ? { ...result, error } : result;
}

function tlsJson(settings: Settings, pathname: string, value?: unknown): Promise<Check | { ready: boolean }> {
  return new Promise((resolve, reject) => {
    const payload = value === undefined ? undefined : JSON.stringify(value);
    const request = https.request(new URL(pathname, settings.nearUrl), {
      method: payload === undefined ? "GET" : "POST",
      ca: settings.tlsCertificate,
      headers: {
        "x-p7-token": settings.token,
        ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
      },
      signal: AbortSignal.timeout(60_000),
    }, (response) => {
      const buffers: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 128 * 1024) response.destroy(new Error("Relay response too large"));
        else buffers.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        if (response.statusCode !== 200) { reject(new Error("Relay rejected request")); return; }
        try { resolve(JSON.parse(Buffer.concat(buffers).toString("utf8")) as Check); }
        catch (error) { reject(error); }
      });
    });
    request.on("error", reject);
    request.end(payload);
  });
}

export async function main() {
  const settings = JSON.parse(process.env.P7_CONFIG ?? "") as Settings;
  if (!REGIONS.includes(settings.region) || !settings.runId || !settings.token) throw new Error("Invalid caller configuration");
  if (process.version !== "v22.23.5" || process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Caller runtime does not match the pinned execution plan");
  }
  const budget = new Budget({ ...settings.quotas, deadline: settings.cleanupDeadline });
  for (const metrics of JSON.parse(process.env.P7_BOOTSTRAP_METRICS ?? "[]") as NativeMetrics[]) {
    budget.reserve(REQUEST_LIMITS.control, 0)(metrics);
  }
  const controlTraffic: Record<Arm, Record<string, number>> = { A: {}, B: {} };
  for (const arm of ["A", "B"] as const) controlTraffic[arm]["/p7/runner.mjs"] = 1;
  let server: https.Server | undefined;

  async function request(
    arm: Arm, pathname: string, init: RequestInit = {},
    maximumCalls: number = REQUEST_LIMITS.control, mutation = false, charge = true,
  ) {
    if (mutation && Date.now() >= settings.deadline) throw new Error("Trial admission deadline reached");
    const release = charge ? budget.reserve(maximumCalls, maximumRequestBytes, mutation) : undefined;
    if (/^\/p7\/(claim|command|begin-pair|result|runner\.mjs)$/.test(pathname)) {
      controlTraffic[arm][pathname] = (controlTraffic[arm][pathname] ?? 0) + 1;
    }
    const started = performance.now();
    let record: Receipt | undefined;
    try {
      const headers = new Headers(init.headers);
      headers.set("x-p7-token", settings.token);
      const response = await fetch(new URL(pathname, settings.arms[arm]), {
        ...init, headers,
        signal: AbortSignal.timeout(60_000), redirect: "error", cache: "no-store",
      });
      record = receipt(response, performance.now() - started);
      if (!record.metrics) throw new Error("Missing operation accounting");
      return { response: measuredBody(response, record), record };
    } finally { release?.(record?.metrics ?? undefined); }
  }

  async function jsonRequest(
    arm: Arm, pathname: string, value?: unknown,
    maximumCalls: number = REQUEST_LIMITS.control,
  ) {
    const result = await request(arm, pathname, value === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value),
    }, maximumCalls);
    const parsed: unknown = await result.response.json();
    if (!result.response.ok) throw new Error(`Benchmark endpoint failed (${result.response.status})`);
    return parsed;
  }

  async function directCheck(arm: Arm, cell: Cell, step: number, revision: number, charge = true): Promise<Check> {
    const started = performance.now();
    const startedAt = new Date().toISOString();
    let record: Receipt | null = null;
    try {
      const result = await request(arm, "/p7/verify", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ collection: cell.collection, step, revision }),
      }, REQUEST_LIMITS.verify, false, charge);
      record = result.record;
      const parsed = await result.response.json() as Verification;
      return { ok: result.response.ok && parsed.ok, elapsedMs: performance.now() - started, body: parsed, receipt: record, startedAt };
    } catch (error) {
      return {
        ok: false, elapsedMs: performance.now() - started, body: null, receipt: record, startedAt,
        error: error instanceof Error ? error.name : "unknown",
      };
    }
  }

  async function nearCheck(arm: Arm, cell: Cell, step: number, revision: number): Promise<Check> {
    if (settings.region === "eastus") return directCheck(arm, cell, step, revision);
    const release = budget.reserve(REQUEST_LIMITS.verify, 0);
    const started = performance.now();
    let check: Check | undefined;
    try {
      check = await tlsJson(settings, "/verify", {
        arm, collection: cell.collection, step, revision, region: settings.region,
      }) as Check;
      return { ...check, relayElapsedMs: performance.now() - started };
    } catch (error) {
      return {
        ok: false, elapsedMs: performance.now() - started, body: null, receipt: null,
        error: error instanceof Error ? error.name : "unknown",
        relayElapsedMs: performance.now() - started,
      };
    } finally { release(check?.receipt?.metrics ?? undefined); }
  }

  async function result(key: string, value: unknown) {
    return paired((arm) => jsonRequest(arm, "/p7/result", { key, value }));
  }

  async function command() {
    const commands = await paired((arm) => jsonRequest(arm, "/p7/command")) as Array<{ kind: string; replicate?: number }>;
    if (canonical(commands[0]) === canonical(commands[1])) return commands[0]!;
    return { kind: commands.some((value) => ["stop", "release-relay"].includes(value.kind)) ? "stop" : "wait" };
  }

  try {
    const claim = {
      region: settings.region,
      runtime: { node: process.version, architecture: process.arch, platform: process.platform },
      runnerSha256: process.env.P7_RUNNER_SHA,
    };
    await paired((arm) => jsonRequest(arm, "/p7/claim", claim));
    if (settings.region === "eastus") {
      if (!settings.tlsKey) throw new Error("Missing near-caller TLS key");
      server = https.createServer({ key: settings.tlsKey, cert: settings.tlsCertificate }, (incoming, outgoing) => {
        void (async () => {
          if (incoming.headers["x-p7-token"] !== settings.token) {
            outgoing.writeHead(401).end(); return;
          }
          outgoing.setHeader("content-type", "application/json");
          if (incoming.url === "/health" && incoming.method === "GET") {
            outgoing.end(JSON.stringify({ ready: true })); return;
          }
          if (incoming.url !== "/verify" || incoming.method !== "POST") { outgoing.writeHead(404).end(); return; }
          const buffers: Buffer[] = [];
          let size = 0;
          for await (const chunk of incoming) {
            const buffer = Buffer.from(chunk as Uint8Array);
            size += buffer.byteLength;
            if (size > 16 * 1024) throw new Error("Relay request too large");
            buffers.push(buffer);
          }
          const input = JSON.parse(Buffer.concat(buffers).toString("utf8")) as {
            arm: Arm; collection: string; step: number; revision: number; region: Region;
          };
          const cell = findCell(input.collection);
          if (!["A", "B"].includes(input.arm) || cell.region !== input.region ||
              !REGIONS.includes(input.region)) throw new Error("Relay fixture mismatch");
          const check = await directCheck(input.arm, cell, input.step, input.revision, false);
          outgoing.end(JSON.stringify(check));
        })().catch(() => { outgoing.writeHead(500).end(JSON.stringify({ error: "relay-failed" })); });
      });
      server.requestTimeout = 65_000;
      server.headersTimeout = 10_000;
      server.maxConnections = 12;
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(8443, "0.0.0.0", resolve);
      });
      console.log(JSON.stringify({ kind: "relay-ready", port: (server.address() as AddressInfo).port }));
    } else await tlsJson(settings, "/health");
    async function session(arm: Arm) {
      const peerRequest = budget.reserve(0, 0);
      let login;
      try {
        login = await request(arm, "/api/auth/oidc/p7/session", {
          method: "POST", headers: {
            origin: ORIGIN, authorization: `Bearer ${settings.jwt}`, "content-type": "application/json",
          }, body: "{}",
        }, REQUEST_LIMITS.authentication);
      } finally { peerRequest(emptyMetrics()); }
      await login.response.text();
      const cookie = login.response.headers.get("set-cookie")?.split(";")[0];
      if (!login.response.ok || !cookie) throw new Error("Synthetic OIDC login failed");
      const configPath = `/api/config?scope=${encodeURIComponent(settings.scopeId)}`;
      const configuration = await request(arm, configPath, { headers: { cookie } }, REQUEST_LIMITS.authentication);
      const config = await configuration.response.json() as {
        csrfToken: string; layoutGeneration: string; scope: { keyId: string };
        collectionLayouts: Record<string, "snapshot" | "trie">;
        collectionIndexes: ConstructorParameters<typeof ThimbleClient>[0]["collectionIndexes"];
      };
      if (!configuration.response.ok) throw new Error("Authority configuration failed");
      return { cookie, config, configPath };
    }

    const sessions = new Map<Arm, Promise<Awaited<ReturnType<typeof session>>>>();
    async function client(arm: Arm, cell: Cell) {
      let pending = sessions.get(arm);
      if (!pending) { pending = session(arm); sessions.set(arm, pending); }
      const { cookie, config, configPath } = await pending;
      const network: Receipt[] = [];
      const customFetch: typeof fetch = async (target, init) => {
        const url = new URL(typeof target === "string" ? target : target instanceof URL ? target : target.url);
        if (url.origin !== new URL(settings.arms[arm]).origin) throw new Error("Client attempted an unapproved authority");
        const headers = new Headers(init?.headers);
        headers.set("cookie", cookie);
        headers.set("origin", ORIGIN);
        const mutation = url.pathname.startsWith("/api/collections/");
        const response = await request(arm, `${url.pathname}${url.search}`, {
          ...init, headers,
        }, mutation ? REQUEST_LIMITS.mutation : REQUEST_LIMITS.authentication, mutation);
        network.push(response.record);
        return response.response;
      };
      const value = new ThimbleClient({
        reader: { async get() { throw new Error("Unexpected object read during mutation"); } },
        cache: new TieredObjectCache(new MemoryObjectCache(), false),
        headTtlMs: 0, writeBaseUrl: settings.arms[arm], csrfToken: config.csrfToken,
        scopeId: settings.scopeId, scopeKeyId: config.scope.keyId,
        collectionLayouts: config.collectionLayouts,
        ...(config.collectionIndexes ? { collectionIndexes: config.collectionIndexes } : {}),
        layoutGeneration: config.layoutGeneration,
        configurationUrl: new URL(configPath, settings.arms[arm]).href,
        configurationCheckedAt: Date.now(),
        fetchImplementation: customFetch,
        channelName: `${settings.runId}-${cell.collection}-${arm}`,
      });
      return { client: value, network };
    }

    async function runCell(cell: Cell) {
      const first = await client("A", cell);
      let second: Awaited<ReturnType<typeof client>> | undefined;
      const states = { A: { step: -1, revision: 1 }, B: { step: -1, revision: 1 } };
      try {
        second = await client("B", cell);
        const clients = { A: first, B: second };
        for (let step = 0; step < MUTATIONS; step += 1) {
          const intent = {
            collection: cell.collection, step, region: settings.region,
            startedAt: new Date().toISOString(), prior: structuredClone(states),
          };
          const admissions = await paired((arm) =>
            jsonRequest(arm, "/p7/begin-pair", intent)) as Array<{ allowed: boolean }>;
          if (admissions.some((admission) => !admission.allowed)) break;
          const modes = assignment(cell.replicate);
          const off: Arm = modes.A === "off" ? "A" : "B";
          const on: Arm = off === "A" ? "B" : "A";
          const order: Arm[] = step % 2 === 0 ? [off, on] : [on, off];
          const samples = [];
          for (const arm of order) {
            const startReceipt = clients[arm].network.length;
            const previous = { ...states[arm] };
            console.log(JSON.stringify({
              kind: "mutation-started", region: settings.region,
              collection: cell.collection, arm, step, at: new Date().toISOString(),
            }));
            const mutation = await measureMutation(clients[arm].client, cell, step, previous.revision + 1);
            const acknowledgementAt = new Date().toISOString();
            const mutationReceipts = clients[arm].network.slice(startReceipt);
            if (mutation.acknowledged) states[arm] = { step, revision: previous.revision + 1 };
            const [uploader, near] = await Promise.all([
              directCheck(arm, cell, step, previous.revision + 1),
              nearCheck(arm, cell, step, previous.revision + 1),
            ]);
            let resolution = mutation.acknowledged ? "acknowledged" : "unresolved";
            if (uploader.ok && near.ok) {
              states[arm] = { step, revision: previous.revision + 1 };
              if (!mutation.acknowledged) resolution = "committed-after-failure";
            } else if (!mutation.acknowledged &&
                canonical(uploader.body?.actualDocument) === canonical(documentAt(cell.count, 0, previous.step)) &&
                canonical(near.body?.actualDocument) === canonical(documentAt(cell.count, 0, previous.step)) &&
                uploader.body?.actualRevision === previous.revision &&
                near.body?.actualRevision === previous.revision) {
              resolution = "not-committed";
            }
            samples.push({
              arm, mode: modes[arm], step, warmup: step < WARMUPS,
              ...mutation, acknowledgementAt, network: mutationReceipts,
              uploaderRead: uploader, nearRead: near, resolution,
            });
            console.log(JSON.stringify({
              kind: "mutation-outcome", region: settings.region,
              collection: cell.collection, arm, step, ...mutation, resolution,
            }));
          }
          await result(`frames/${settings.region}/${cell.collection}/step-${String(step).padStart(2, "0")}.json`, {
            kind: "pair", runId: settings.runId, cell, step, order, samples,
            budgetBeforeResult: { ...budget.used },
          });
          if (samples.some((sample) => sample.resolution === "unresolved" ||
              (sample.acknowledged && (!sample.uploaderRead.ok || !sample.nearRead.ok)))) break;
        }
        const finals = [];
        for (const arm of ["A", "B"] as const) {
          finals.push({
            arm, mode: assignment(cell.replicate)[arm], expected: states[arm],
            verification: await jsonRequest(arm, "/p7/final", {
              collection: cell.collection, ...states[arm],
            }, REQUEST_LIMITS.final),
          });
        }
        await result(`frames/${settings.region}/${cell.collection}/final.json`, { kind: "final", cell, finals });
      } finally {
        await settleAll([first, second].flatMap((value) => value ? [value.client.dispose()] : []));
      }
    }

    await paired((arm) => session(arm));
    const qualification = [];
    for (const cell of cells(1, settings.region)) {
      for (const arm of ["A", "B"] as const) {
        const [uploader, near] = await settleAll([
          directCheck(arm, cell, -1, 1), nearCheck(arm, cell, -1, 1),
        ]);
        if (!uploader?.ok || !near?.ok) throw new Error("Fresh encrypted fixture qualification failed");
        qualification.push({ collection: cell.collection, arm, uploader, near });
      }
    }
    await result(`qualification/${settings.region}.json`, {
      kind: "caller-qualification", region: settings.region, checks: qualification,
      mutationsBeforeReady: budget.used.mutations,
    });
    await result(`frames/${settings.region}/ready.json`, {
      kind: "caller-ready", ...claim,
    });

    let completed = 0;
    while (Date.now() < settings.deadline) {
      const current = await command();
      if (["stop", "release-relay"].includes(current.kind)) break;
      if (current.kind === "run" && current.replicate === completed + 1) {
        const replicate = current.replicate;
        sessions.clear();
        const probes = [];
        for (const layout of ["snapshot", "trie"] as const) {
          const cell = cells(replicate, settings.region).find((candidate) =>
            candidate.layout === layout && candidate.count === 128 && !candidate.indexCount)!;
          for (const arm of ["A", "B"] as const) {
            probes.push({ arm, layout, result: await jsonRequest(arm, "/p7/probe", {
              collection: cell.collection,
            }, REQUEST_LIMITS.probe) });
          }
        }
        const selected = cells(replicate, settings.region);
        for (let offset = 0; offset < selected.length; offset += 2) {
          sessions.clear();
          await settleAll(selected.slice(offset, offset + 2).map(runCell));
        }
        completed = replicate;
        await result(`done/${settings.region}/r${replicate}.json`, {
          kind: "replicate-done", region: settings.region, replicate, probes,
          runtime: { node: process.version, architecture: process.arch, platform: process.platform, cpus: os.availableParallelism() },
          budgetBeforeResult: { ...budget.used },
        });
        console.log(JSON.stringify({ kind: "replicate-done", region: settings.region, replicate, budget: budget.used }));
      } else await pause(30_000);
    }
  } catch (error) {
    const failure = { kind: "caller-fatal", region: settings.region, error: error instanceof Error ? error.name : "unknown", budget: { ...budget.used } };
    console.log(JSON.stringify(failure));
    try { await result(`fatal/${settings.region}/fatal.json`, failure); } catch { /* The controller also captures caller logs. */ }
    process.exitCode = 1;
  } finally {
    try {
      await result(`drained/${settings.region}.json`, {
        kind: "caller-drained", region: settings.region, pending: budget.pending,
        budgetBeforeResult: { ...budget.used },
      });
      console.log(JSON.stringify({ kind: "caller-drained", region: settings.region, pending: budget.pending }));
    } catch (error) {
      console.log(JSON.stringify({ kind: "drain-failed", region: settings.region, error: error instanceof Error ? error.name : "unknown" }));
      process.exitCode = 1;
    } finally {
      if (server) {
        while (Date.now() < settings.cleanupDeadline) {
          try { if ((await command()).kind === "release-relay") break; }
          catch (error) {
            console.log(JSON.stringify({ kind: "relay-wait-warning", region: settings.region, error: error instanceof Error ? error.name : "unknown" }));
          }
          await pause(2_000);
        }
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      console.log(JSON.stringify({
        kind: "caller-stopped", region: settings.region, budget: { ...budget.used },
        pending: budget.pending, controlTraffic,
      }));
    }
  }
}
