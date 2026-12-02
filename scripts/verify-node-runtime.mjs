import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile,
} from "node:fs/promises";
import { isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { npmInvocation } from "./npm-invocation.mjs";

const { values } = parseArgs({
  options: {
    node: { type: "string", default: process.execPath },
    "expected-node": { type: "string" },
    output: { type: "string" },
    "consumer-mode": { type: "string" },
  },
});

if (values["consumer-mode"]) {
  await verifyConsumer(values["consumer-mode"]);
} else {
  await verifyRuntime();
}

async function verifyRuntime() {
  const root = process.cwd();
  const node = path.resolve(values.node);
  const output = values.output && path.resolve(values.output);
  if (output) {
    await assert.rejects(access(output), { code: "ENOENT" });
  }
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli, "Run this verifier through npm run verify:node-runtime");
  const workspace = await mkdtemp(
    path.join(os.tmpdir(), "thimbledb-node-runtime-"),
  );
  const consumer = path.join(workspace, "consumer");
  const childEnv = { ...process.env };
  for (const name of Object.keys(childEnv)) {
    if (/^(THIMBLE_|OIDC_|ENTRA_)/.test(name) || name === "NODE_OPTIONS") {
      delete childEnv[name];
    }
  }
  const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    bootstrapNode: process.version,
    expectedNode: values["expected-node"] ?? null,
    status: "running",
    commands: [],
    profiles: {},
  };
  try {
    const rootPackage = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    const rootLock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
    report.node = run("target-version", node, ["--version"], root).stdout.trim();
    assert.match(report.node, /^v(?:2[2-9]|[3-9]\d|\d{3,})\.\d+\.\d+$/);
    if (values["expected-node"]) {
      assert.equal(report.node, values["expected-node"], "Unexpected target Node");
    }
    report.nodeSha256 = sha256(await readFile(node));
    report.npm = run("target-npm-version", node, [npmCli, "--version"], root).stdout.trim();
    report.npmCliSha256 = sha256(await readFile(npmCli));
    report.source = await sourceHashes(root);
    const packed = runNpm(
      "pack", ["pack", "--json", "--pack-destination", workspace], root,
    );
    const [{ filename, integrity }] = JSON.parse(packed.stdout);
    const tarball = path.join(workspace, filename);
    report.package = {
      version: rootPackage.version,
      engines: rootPackage.engines,
      integrity,
      sha256: sha256(await readFile(tarball)),
    };
    await mkdir(consumer);
    await writeFile(
      path.join(consumer, "package.json"),
      '{"name":"thimbledb-node-runtime-verification","private":true,"type":"module"}\n',
    );
    for (const filename of ["verify-node-runtime.mjs", "npm-invocation.mjs"]) {
      await copyFile(
        path.join(root, "scripts", filename), path.join(consumer, filename),
      );
    }
    await copyFile(
      path.join(root, "protocol-fixtures", "v1", "envelopes.json"),
      path.join(consumer, "protocol-fixtures.json"),
    );
    runNpm("install-core", [
      "install", tarball, "--ignore-scripts", "--omit=optional", "--no-audit", "--no-fund",
    ], consumer);
    await profile("core");
    const providers = ["@aws-sdk/client-s3", "@azure/storage-blob"];
    report.providerPeers = Object.fromEntries(providers.map((name) => [
      name, {
        declared: rootPackage.peerDependencies[name],
        selected: rootLock.packages[`node_modules/${name}`].version,
      },
    ]));
    runNpm("install-providers", [
      "install",
      ...providers.map((name) => `${name}@${report.providerPeers[name].selected}`),
      "--ignore-scripts", "--no-audit", "--no-fund",
    ], consumer);
    await profile("providers");
    report.status = "passed";
  } catch (error) {
    report.status = "failed";
    report.error = errorDetails(error);
    process.exitCode = 1;
  } finally {
    await rm(workspace, { recursive: true, force: true });
    report.finishedAt = new Date().toISOString();
    const replacements = [
      [workspace, "<workspace>"], [root, "<repo>"], [node, "<target-node>"],
      [npmCli, "<npm-cli>"], [process.execPath, "<bootstrap-node>"],
      [os.tmpdir(), "<tmp>"], [os.homedir(), "<home>"],
    ].sort(([left], [right]) => right.length - left.length);
    const json = JSON.stringify(report, (_key, value) => {
      if (typeof value !== "string") return value;
      for (const [source, replacement] of replacements) {
        value = value.replaceAll(source, replacement);
      }
      return value;
    }, 2) + "\n";
    if (output) {
      await mkdir(path.dirname(output), { recursive: true });
      await writeFile(output, json, { flag: "wx" });
    }
    process.stdout.write(json);
  }

  function run(label, command, args, cwd) {
    const result = spawnSync(command, args, {
      cwd, env: childEnv, encoding: "utf8", timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    report.commands.push({
      label, command, args, status: result.status,
      stdout: result.stdout ?? "", stderr: result.stderr ?? "",
      ...(result.error ? { error: errorDetails(result.error) } : {}),
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${label} failed`);
    return result;
  }

  function runNpm(label, args, cwd) {
    const invocation = npmInvocation(args);
    return run(label, invocation.command, invocation.args, cwd);
  }

  async function profile(mode) {
    run(`${mode}-engines`, node, [
      npmCli, "install", "--dry-run", "--offline", "--engine-strict",
      "--ignore-scripts", "--no-audit", "--no-fund",
    ], consumer);
    const lock = JSON.parse(await readFile(path.join(consumer, "package-lock.json"), "utf8"));
    const result = run(mode, node, [
      path.join(consumer, "verify-node-runtime.mjs"),
      "--consumer-mode", mode, "--expected-node", report.node,
    ], consumer);
    report.profiles[mode] = {
      ...JSON.parse(result.stdout),
      dependencies: Object.fromEntries(Object.entries(lock.packages)
        .filter(([name]) => name.startsWith("node_modules/"))
        .map(([name, item]) => [name, {
          version: item.version,
          integrity: item.integrity,
          node: item.engines?.node ?? null,
        }])),
    };
    assert.equal(report.profiles[mode].node, report.node);
    assert.equal(report.profiles[mode].status, "passed");
  }
}

async function verifyConsumer(mode) {
  const report = { node: process.version, mode, status: "running", cases: [] };
  try {
    assert.equal(process.version, values["expected-node"]);
    assert.ok(mode === "core" || mode === "providers");
    if (mode === "providers") {
      for (const [entry, symbol] of [
        ["thimbledb/providers/s3", "S3ObjectStore"],
        ["thimbledb/providers/azure", "AzureBlobObjectStore"],
      ]) {
        await check(entry, async () => {
          assert.equal(typeof (await import(entry))[symbol], "function");
        });
      }
    } else {
      const modules = new Map();
      for (const entry of [
        "thimbledb", "thimbledb/auth", "thimbledb/authority/node",
        "thimbledb/authority/cloudflare", "thimbledb/providers/local", "thimbledb/migration",
      ]) {
        await check(entry, async () => {
          const module = await import(entry);
          assert.ok(Object.keys(module).length > 0);
          modules.set(entry, module);
        });
      }
      await check("optional-sdks-absent", async () => {
        for (const name of [
          "@aws-sdk/client-s3", "@azure/storage-blob", "@google-cloud/firestore", "pg",
        ]) {
          await assert.rejects(
            access(path.join("node_modules", ...name.split("/"))), { code: "ENOENT" },
          );
        }
      });
      const core = modules.get("thimbledb");
      await check("committed-tdb1-fixtures", async () => {
        const fixture = JSON.parse(await readFile("protocol-fixtures.json", "utf8"));
        assert.equal(fixture.protocol, "TDB1");
        const keys = new Map();
        for (const [id, raw] of Object.entries(fixture.testKeys)) {
          keys.set(id, await core.importAesGcmKey(core.base64ToBytes(raw), ["decrypt"]));
        }
        for (const item of fixture.cases) {
          assert.deepEqual(
            await core.decodeEnvelope(
              core.base64ToBytes(item.envelopeBase64),
              (id) => keys.get(id) ?? null,
              new TextEncoder().encode(item.objectKey),
            ),
            core.base64ToBytes(item.plaintextBase64),
            item.name,
          );
        }
        report.protocolFixtures = fixture.cases.length;
      });
      const migration = modules.get("thimbledb/migration");
      const sqliteOptions = {
        database: path.resolve("runtime.sqlite"), table: "runtime_notes",
        scopeId: "user:runtime", collection: "notes",
        records: [{ id: "one", title: "Runtime SQLite" }],
      };
      if (isBuiltin("node:sqlite")) {
        await check("sqlite-round-trip", async () => {
          await migration.recordsToSqlite(sqliteOptions);
          const records = await migration.recordsFromSqlite({
            database: sqliteOptions.database,
            query: "SELECT document_id AS id, document_json FROM runtime_notes",
          });
          assert.equal(records.length, 1);
          assert.deepEqual(JSON.parse(records[0].document_json), sqliteOptions.records[0]);
        });
      } else {
        await check("sqlite-unavailable-error", async () => {
          const [major, minor] = process.versions.node.split(".").map(Number);
          assert.ok(major === 22 && minor < 13, "SQLite missing on a required runtime");
          await assert.rejects(migration.recordsToSqlite(sqliteOptions), (error) => (
            error.code === "ERR_UNKNOWN_BUILTIN_MODULE" && /node:sqlite/.test(error.message)
          ));
          await assert.rejects(access(sqliteOptions.database), { code: "ENOENT" });
        });
        report.sqlite = { status: "unsupported", reason: "node:sqlite unavailable without flags" };
      }
      if (!report.sqlite) report.sqlite = { status: "passed" };
      const cli = path.resolve("node_modules", "thimbledb", "bin", "thimbledb.mjs");
      await check("cli-version", async () => {
        const installed = JSON.parse(await readFile(
          path.join("node_modules", "thimbledb", "package.json"), "utf8",
        ));
        assert.equal(runCli(["--version"]).stdout.trim(), installed.version);
      });
      await check("cli-entra-manifest", async () => {
        assert.equal(JSON.parse(runCli(["generate-entra-roles"]).stdout).appRoles.length, 4);
      });
      await check("cli-scaffold-no-install", async () => {
        runCli(["create", path.resolve("notes-app"), "--no-install"]);
        const generated = JSON.parse(await readFile(
          path.join("notes-app", "package.json"), "utf8",
        ));
        assert.equal(generated.engines.node, ">=22.12.0");
        await assert.rejects(access(path.join("notes-app", "node_modules")), { code: "ENOENT" });
        const doctor = runCli(["doctor"], path.resolve("notes-app"));
        assert.match(doctor.stdout, /PASS ThimbleDB dependency/);
      });
      await check("cli-studio-assets", async () => {
        runCli(["studio-assets", path.resolve("studio-assets")]);
        await access(path.join("studio-assets", "index.html"));
      });
      await loopback(core, modules.get("thimbledb/authority/node"), check);

      function runCli(args, cwd = process.cwd()) {
        const result = spawnSync(process.execPath, [cli, ...args], {
          cwd, env: process.env, encoding: "utf8", timeout: 30_000,
        });
        if (result.error) throw result.error;
        assert.equal(result.status, 0, result.stderr);
        return result;
      }
    }
    report.status = "passed";
  } catch (error) {
    report.status = "failed";
    report.error = errorDetails(error);
    process.exitCode = 1;
  }
  console.log(JSON.stringify(report));

  async function check(name, run) {
    try {
      await run();
      report.cases.push({ name, status: "passed" });
    } catch (error) {
      report.cases.push({ name, status: "failed", error: errorDetails(error) });
      throw error;
    }
  }
}

async function loopback(core, authority, check) {
  const origin = "http://127.0.0.1:5173";
  Object.assign(process.env, {
    NODE_ENV: "test", THIMBLE_DEV_IDENTITY: "true",
    THIMBLE_PROVIDER: "local", THIMBLE_HOST: "127.0.0.1",
    THIMBLE_ALLOWED_ORIGIN: origin, THIMBLE_HEAD_TTL_MS: "0",
    THIMBLE_LOCAL_DATA_ROOT: path.resolve("authority", "data"),
    THIMBLE_LOCAL_AUTH_ROOT: path.resolve("authority", "auth"),
    THIMBLE_LOCAL_SECRET_ROOT: path.resolve("authority", "secrets"),
  });
  const { server } = await authority.createNodeAuthorityServer({
    collections: ["trie_notes", "snapshot_notes"],
    collectionLayouts: { snapshot_notes: "snapshot" },
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = (target, init) => fetch(new URL(target, base), init);
    await check("loopback-rejects-anonymous", async () => {
      const response = await request("/api/config");
      assert.equal(response.status, 401);
      await response.text();
    });
    let cookie;
    let config;
    let keys;
    await check("loopback-encrypted-session", async () => {
      const response = await request("/api/auth/dev/session", {
        method: "POST",
        headers: { origin, "content-type": "application/json" }, body: "{}",
      });
      assert.equal(response.status, 200);
      await response.text();
      assert.match(response.headers.get("set-cookie"), /HttpOnly/i);
      cookie = response.headers.get("set-cookie").split(";")[0];
      config = await json("/api/config");
      assert.equal(config.scope.encrypted, true);
      assert.ok(config.csrfToken && config.layoutGeneration);
      const grant = await json(config.scope.keyEndpoint);
      assert.equal(grant.algorithm, "A256GCM");
      keys = new Map();
      for (const item of grant.keys) {
        keys.set(item.keyId, await core.importAesGcmKey(
          core.base64ToBytes(item.key), ["decrypt"],
        ));
      }
    });
    const headers = {
      cookie, origin, "content-type": "application/json",
      "x-thimble-csrf": config.csrfToken,
      "x-thimble-layout-generation": config.layoutGeneration,
      "x-thimble-scope": config.scope.id,
    };
    await check("loopback-rejects-missing-csrf", async () => {
      const { "x-thimble-csrf": _csrf, ...withoutCsrf } = headers;
      const response = await request("/api/collections/trie_notes/documents/rejected", {
        method: "POST", headers: withoutCsrf, body: '{"id":"rejected"}',
      });
      assert.equal(response.status, 403);
      await response.text();
      assert.equal(await readDocument("trie_notes", "rejected"), null);
    });
    for (const collection of ["trie_notes", "snapshot_notes"]) {
      const document = { id: "one", title: "Runtime round trip", nested: { ok: true }, count: 2 };
      const target = `/api/collections/${collection}/documents/${document.id}`;
      await check(`${collection}-write`, async () => {
        await json(target, { method: "POST", headers, body: JSON.stringify(document) });
      });
      await check(`${collection}-read`, async () => {
        assert.deepEqual(await readDocument(collection, document.id), document);
      });
      await check(`${collection}-delete`, async () => {
        await json(target, { method: "DELETE", headers, body: "{}" });
        assert.equal(await readDocument(collection, document.id), null);
      });
      await check(`${collection}-restore`, async () => {
        await json(`${target}/restore`, { method: "POST", headers, body: "{}" });
        assert.deepEqual(await readDocument(collection, document.id), document);
      });
    }

    async function json(target, init) {
      const response = await request(target, { headers: { cookie }, ...init });
      const body = await response.text();
      assert.equal(response.status, 200, `${target}: ${body}`);
      return JSON.parse(body);
    }

    async function readDocument(collection, id) {
      const authenticatedFetch = (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("cookie", cookie);
        return fetch(input, { ...init, headers });
      };
      const reader = new core.ScopedJsonObjectReader(
        new core.EnvelopeJsonObjectReader(
          new core.HttpByteObjectReader(`${base}/api/objects`, authenticatedFetch, base),
          (id) => keys.get(id) ?? null,
        ),
        config.scope.id,
      );
      const client = new core.ThimbleClient({
        reader, cache: new core.TieredObjectCache(new core.MemoryObjectCache(), false, "content"),
        headTtlMs: 0, collectionLayouts: config.collectionLayouts,
      });
      try {
        return await client.get(collection, id);
      } finally {
        client.close();
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

async function sourceHashes(root) {
  const result = spawnSync("git", [
    "ls-files", "-co", "--exclude-standard", "-z", "--",
    "src", "scripts", "docs", "tests", "templates", "protocol-fixtures",
    "package.json", "package-lock.json", "README.md", "CHANGELOG.md",
    "site/package.json", "site/package-lock.json", "site/README.md",
  ], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const files = new Set(result.stdout.split("\0").filter(Boolean));
  const hashes = {};
  for (const file of [...files].sort()) {
    hashes[file] = sha256(await readFile(path.resolve(root, ...file.split("/"))));
  }
  return { sha256: sha256(JSON.stringify(hashes)), files: hashes };
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function errorDetails(error) {
  return { name: error.name, message: error.message, code: error.code ?? null };
}
