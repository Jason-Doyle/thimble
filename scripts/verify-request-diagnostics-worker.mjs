import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

process.env.WRANGLER_SEND_METRICS = "false";
process.env.NO_UPDATE_NOTIFIER = "1";
const root = fileURLToPath(new URL("..", import.meta.url));
const { unstable_dev } = await import("wrangler");
const { values } = parseArgs({ options: { output: { type: "string" } } });
const cache = path.join(root, "node_modules", ".cache");
await mkdir(cache, { recursive: true });
const workspace = await mkdtemp(path.join(cache, "request-diagnostics-worker-"));
const origin = "https://app.example.test";
const scopeId = "tenant:sensitive-native-tenant";
const sourceFiles = [
  "src/cloudflare-worker.ts", "src/request-diagnostics.ts",
  "src/authority/request-runtime.ts", "src/envelope-store.ts",
  "src/engines/content-trie.ts", "src/engines/immutable-snapshot.ts",
  "src/authority/cloudflare.ts", "src/studio-api.ts",
  "scripts/verify-request-diagnostics-worker.mjs", "package.json", "package-lock.json",
];
const sourceHashes = await hashes();
const specifier = (file) =>
  path.relative(workspace, path.join(root, ...file.split("/"))).split(path.sep).join("/");
let worker;
let base;
let result;
let runtimeOutput = "";
const restoreOutput = [];
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  restoreOutput.push(() => { stream.write = write; });
  stream.write = (chunk, ...args) => {
    runtimeOutput = (runtimeOutput + chunk.toString()).slice(-65_536);
    return write(chunk, ...args);
  };
}
try {
  const entry = path.join(workspace, "worker.ts");
  await writeFile(entry, `
import { createCloudflareAuthority } from ${JSON.stringify(specifier("src/cloudflare-worker.ts"))};
import { OidcIdentityAdapter } from ${JSON.stringify(specifier("src/auth/oidc.ts"))};
OidcIdentityAdapter.prototype.authenticate = async () => ({
  provider: "oidc", issuer: "https://identity.example.test", subject: "sensitive-native-subject",
  tenantId: "sensitive-native-tenant", roles: ["thimble.tenant.writer"], scopes: ["thimble.access"],
});
const events = [];
let mode = "record";
let registered = 0;
let active = 0;
let delivered = 0;
const options = { readBundles: true, collectionLayouts: { snapshots: "snapshot" } };
const disabled = createCloudflareAuthority(options);
const authority = createCloudflareAuthority({
  ...options,
  onRequestDiagnostics(event) {
    events.push(event);
    if (mode === "throw") throw new Error("sensitive-sink-error");
    if (mode === "reject") return Promise.reject(new Error("sensitive-sink-error"));
    if (mode === "pending") return new Promise(() => {});
    if (mode === "delayed") return new Promise((resolve) => {
      setTimeout(() => { delivered += 1; resolve(); }, 25);
    });
  },
});
export default {
  fetch(request, env, context) {
    const url = new URL(request.url);
    if (url.pathname === "/__qa/events") {
      return Response.json({ events: events.splice(0), registered, active, delivered });
    }
    if (url.pathname === "/__qa/mode") {
      mode = url.searchParams.get("mode");
      return new Response("ok");
    }
    if (url.pathname === "/__qa/disabled") {
      url.pathname = "/healthz";
      return disabled.fetch(new Request(url, request), env, context);
    }
    return authority.fetch(request, env, {
      waitUntil(promise) {
        registered += 1;
        active += 1;
        void promise.then(() => { active -= 1; });
        context.waitUntil(promise);
      },
    });
  },
};
`);
  const config = path.join(workspace, "wrangler.json");
  await writeFile(config, JSON.stringify({
    name: "thimble-request-diagnostics-qa",
    main: "worker.ts",
    compatibility_date: "2026-09-01",
    send_metrics: false,
    r2_buckets: [
      { binding: "DB", bucket_name: "diagnostics-qa-data", remote: false },
      { binding: "AUTH_DB", bucket_name: "diagnostics-qa-auth", remote: false },
    ],
    vars: {
      THIMBLE_ALLOWED_ORIGIN: origin,
      THIMBLE_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"),
      OIDC_PROVIDER_ID: "qa", OIDC_ISSUER: "https://identity.example.test",
      OIDC_AUDIENCE: "thimbledb", OIDC_JWKS_URI: "https://identity.example.test/jwks",
      OIDC_REQUIRED_SCOPE: "thimble.access",
    },
  }));
  worker = await unstable_dev(entry, {
    config, envFiles: [], local: true, ip: "127.0.0.1", port: 0,
    inspectorPort: 0, persist: false, logLevel: "error",
    experimental: {
      disableExperimentalWarning: true, disableDevRegistry: true,
      showInteractiveDevSession: false, watch: false,
    },
  });
  assert.ok(Number.isInteger(worker.port) && worker.port > 0);
  base = `http://127.0.0.1:${worker.port}`;
  const request = (target, init) => fetch(`${base}${target}`, {
    ...init, signal: AbortSignal.timeout(5_000),
  });
  const health = await request("/healthz");
  assert.equal(health.status, 200);
  const healthBody = await health.text();
  const first = await (await request("/__qa/events")).json();
  assert.equal(first.events.length, 1);
  const off = await request("/__qa/disabled");
  assert.equal(await off.text(), healthBody);
  assert.equal((await (await request("/__qa/events")).json()).events.length, 0);
  const login = await request("/api/auth/oidc/qa/session", {
    method: "POST",
    headers: { origin, authorization: "Bearer sensitive-native-token", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(login.status, 200, await login.text());
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const configuration = await request(`/api/config?scope=${encodeURIComponent(scopeId)}`, {
    headers: { cookie },
  });
  assert.equal(configuration.status, 200);
  const session = await configuration.json();
  await (await request("/__qa/events")).text();
  const records = [];
  for (const [collection, mode] of [
    ["notes", "record"], ["snapshots", "record"],
    ["notes", "throw"], ["snapshots", "reject"],
    ["snapshots", "delayed"], ["notes", "pending"],
  ]) {
    await (await request(`/__qa/mode?mode=${mode}`)).text();
    const document = { id: `native-${mode}`, value: "sensitive-native-document" };
    const response = await request(`/api/collections/${collection}/documents/${document.id}`, {
      method: "POST",
      headers: {
        origin, cookie, "content-type": "application/json",
        "x-thimble-csrf": session.csrfToken,
        "x-thimble-layout-generation": session.layoutGeneration,
        "x-thimble-scope": scopeId,
      },
      body: JSON.stringify(document),
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).document, document);
    const observed = await (await request("/__qa/events")).json();
    assert.equal(observed.events.length, 1);
    const event = observed.events[0];
    assert.deepEqual(event.commit, { casAttempts: 1, casConflicts: 0, casRetries: 0 });
    assert.ok(event.stores.auth.get.count > 0);
    assert.equal(event.stores.data.inFlight, 0);
    assert.ok(event.phases.objectPreparation.count > 0);
    assert.equal(event.phases.headPublication.count, 1);
    assert.ok(observed.registered > 0);
    records.push({ collectionLayout: collection === "notes" ? "trie" : "snapshot", sink: mode, event });
  }
  const serialized = JSON.stringify(records);
  for (const secret of [scopeId, cookie, session.csrfToken, "sensitive-native-document", "sensitive-native-token"]) {
    assert.ok(!serialized.includes(secret));
  }
  const deadline = Date.now() + 2_500;
  let active;
  let delivered;
  do {
    await delay(25);
    ({ active, delivered } = await (await request("/__qa/events")).json());
  } while (active > 0 && Date.now() < deadline);
  assert.equal(active, 0, "Worker keepalive did not drain within its bounded delivery window");
  assert.equal(delivered, 1, "The delayed asynchronous sink was not delivered");
  assert.deepEqual(await hashes(), sourceHashes, "Source changed during workerd qualification");
  const wrangler = JSON.parse(await readFile(path.join(root, "node_modules", "wrangler", "package.json"), "utf8"));
  result = {
    schemaVersion: 1, kind: "local-workerd-qualification", measuredAt: new Date().toISOString(),
    environment: {
      sharedHost: true, node: process.version, platform: process.platform, release: os.release(),
      wrangler: wrangler.version, wranglerDeclaredWorkerd: wrangler.dependencies.workerd,
    },
    sourceHashes,
    checks: {
      disabledHealthEquivalent: true, bothLayouts: true,
      throwingRejectedAndPendingSinksDoNotBlockCommit: true,
      waitUntilRegistered: true, sensitiveValuesExcluded: true,
      boundedKeepaliveDrained: true,
      delayedSinkDelivered: true,
      noCloudDeployment: true,
    },
    limitation: "Local workerd clocks do not establish deployed Cloudflare CPU timings.",
    records,
    passed: true,
  };
} finally {
  await worker?.stop();
  for (const restore of restoreOutput) restore();
  await rm(workspace, { recursive: true, force: true });
}
assert.doesNotMatch(runtimeOutput, /Uncaught Error|Workers runtime canceled this request|hanging Promise/);
result.checks.noUncaughtRuntimeErrors = true;
if (base) {
  await assert.rejects(() => fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1_000) }));
}
if (values.output) {
  const output = path.resolve(root, values.output);
  assert.equal(path.extname(output), ".json");
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
}
console.log(JSON.stringify({ passed: true, checks: result.checks, runtime: result.environment }));

async function hashes() {
  const values = {};
  for (const file of sourceFiles) {
    const text = (await readFile(path.join(root, ...file.split("/")), "utf8")).replaceAll("\r\n", "\n");
    values[file] = createHash("sha256").update(text).digest("hex");
  }
  return values;
}
