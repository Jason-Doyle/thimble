import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..", "..");
const normal = (body) => body.toString().replace(/\r\n/g, "\n");
const sha = (body) => createHash("sha256").update(body).digest("hex");
function applyPatch(source, patch) {
  const before = source.split("\n"), after = [];
  let cursor = 0, inHunk = false;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
    if (hunk) { after.push(...before.slice(cursor, Number(hunk[1]) - 1)); cursor = Number(hunk[1]) - 1; inHunk = true; continue; }
    if (!inHunk || line === "") continue;
    if (line[0] === " " || line[0] === "-") { assert.equal(before[cursor], line.slice(1)); cursor++; }
    if (line[0] === " " || line[0] === "+") after.push(line.slice(1));
  }
  after.push(...before.slice(cursor)); return after.join("\n");
}
async function observe(api, arm, layout, policy) {
  let release, entered, second, reads = 0, sets = 0, cacheGets = 0;
  const held = new Promise((resolve) => { release = resolve; }), firstEntered = new Promise((resolve) => { entered = resolve; });
  const secondCacheEntered = new Promise((resolve) => { second = resolve; });
  const key = `content-${layout}/notes/HEAD.json`, field = layout === "trie" ? "rootHash" : "snapshotHash";
  const original = { key, etag: "p21-preparation:1", value: { revision: 1, [field]: "a".repeat(64) }, cachedAt: Date.UTC(2026, 11, 4), checkedAt: Date.UTC(2026, 11, 4), immutable: false };
  const newer = { key, etag: "p21-preparation:2", value: { revision: 2, [field]: "b".repeat(64) } }, backing = new Map([[key, original]]);
  const persistent = {
    async get(key) { const index = ++reads, value = structuredClone(backing.get(key) ?? null); if (index === 1) { entered(); await held; } return value; },
    async set(entry) { sets++; backing.set(entry.key, structuredClone(entry)); },
    async delete(key) { backing.delete(key); }, async clear() { backing.clear(); }, async destroy() { backing.clear(); },
  };
  class ObservedCache extends api.TieredObjectCache { get(key) { if (++cacheGets === 2) second(); return super.get(key); } }
  const cache = new ObservedCache(new api.MemoryObjectCache(), persistent, policy);
  const client = new api.ThimbleClient({ cache, headTtlMs: 60_000, channelName: `p21-preparation-${arm}-${layout}-${policy}`,
    collectionLayouts: { notes: layout }, reader: { async get(key) { return { status: "missing", key }; } } });
  const reading = cache.get(key);
  let publication, publicationCompleted = false;
  try {
    await firstEntered;
    publication = client.applyBundle({ collection: "notes", layout, objects: [newer] }).then(() => { publicationCompleted = true; });
    await secondCacheEntered;
    await new Promise((resolve) => setImmediate(resolve));
    const checkpoint = { firstReadHeld: true, cacheGetCalls: cacheGets, persistentGetCalls: reads, persistentSetCalls: sets,
      publicationCompleted, trackedReaders: [...cache.pendingReads.values()].reduce((sum, token) => sum + token.readers, 0) };
    release(); const returned = await reading; await publication;
    const retained = await cache.get(key);
    return { arm, layout, policy, checkpoint, returnedRevision: returned.value.revision, finalRevision: retained.value.revision, finalTrackedKeys: cache.pendingReads.size };
  } finally { release(); await Promise.allSettled([reading, publication]); client.close(); await cache.destroy(); }
}
export async function verifyPreparation() {
  const retained = JSON.parse(await readFile(path.join(here, "first-prototype.json"), "utf8"));
  const patch = normal(await readFile(path.join(here, "first-prototype.patch")));
  assert.equal(sha(patch), retained.patchSha256); assert.equal(retained.observations.length, 8);
  const require = createRequire(path.join(root, "package.json")), esbuild = require("esbuild"), observations = [];
  for (const arm of ["baseline", "first-prototype"]) {
    const loaded = new Map();
    const built = await esbuild.build({
      absWorkingDir: root, stdin: { contents: 'export * from "./src/index.ts";', resolveDir: root, sourcefile: "p21-preparation.ts", loader: "ts" },
      bundle: true, platform: "browser", format: "esm", target: "es2022", write: false,
      plugins: [{ name: "rebuild-rejected-prototype", setup(build) {
        build.onLoad({ filter: /\.ts$/ }, ({ path: filename }) => {
          const relative = path.relative(root, filename).replaceAll("\\", "/"); assert.ok(relative.startsWith("src/"));
          let contents = normal(execFileSync("git", ["--no-pager", "show", `${retained.baseline}:${relative}`], { cwd: root }));
          if (arm === "first-prototype" && relative === "src/browser/cache.ts") contents = applyPatch(contents, patch);
          loaded.set(relative, sha(contents)); return { contents, loader: "ts" };
        });
      } }],
    });
    const code = built.outputFiles[0].text, executable = retained.executables[arm];
    assert.equal(code, executable.code); assert.equal(sha(code), executable.sha256);
    assert.deepEqual([...loaded].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256 })), executable.loaded);
    const api = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
    for (const layout of ["trie", "snapshot"]) for (const policy of ["content", "locations"]) observations.push(await observe(api, arm, layout, policy));
  }
  assert.deepEqual(observations, retained.observations);
  return { verified: true, observations: 8, exactRebuilds: 2, modulesPerArm: 19, patchSha256: sha(patch) };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await verifyPreparation()));
