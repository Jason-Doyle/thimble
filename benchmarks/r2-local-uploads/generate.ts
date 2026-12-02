import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createAuthorityScopeRuntime } from "../../src/authority/request-runtime.js";
import { PrefixObjectStore } from "../../src/prefix-store.js";
import { LocalObjectStore } from "../../src/stores.js";
import { cells, configuration, DATA_PREFIX, digest, documentAt, scopeMaterial } from "./scenario.js";

export async function generateFixtures(state: {
  directory: string; masterKey: string; scopeId: string;
}) {
  const directory = path.join(state.directory, "fixtures");
  try { await access(directory); throw new Error("Fixture directory already exists"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  await mkdir(directory, { recursive: false });
  const raw = new LocalObjectStore(directory);
  const runtime = createAuthorityScopeRuntime(
    new PrefixObjectStore(raw, DATA_PREFIX),
    [await scopeMaterial(state.masterKey, state.scopeId)],
    configuration().indexes,
  );
  for (const cell of cells()) {
    const engine = cell.layout === "trie" ? runtime.trie : runtime.snapshot;
    await engine.putMany(cell.collection, Array.from({ length: cell.count }, (_, index) =>
      documentAt(cell.count, index)));
  }
  const objects: Array<{ key: string; bytes: string; byteLength: number; sha256: string }> = [];
  for (const key of await raw.list("")) {
    const object = await raw.get(key);
    if (!object) throw new Error("Generated fixture object disappeared");
    objects.push({
      key, bytes: Buffer.from(object.bytes).toString("base64"),
      byteLength: object.bytes.byteLength, sha256: await digest(object.bytes),
    });
  }
  const manifest = {
    cells: cells(), objectCountPerArm: objects.length,
    encodedBytesPerArm: objects.reduce((total, object) => total + object.byteLength, 0),
    objects: objects.map(({ bytes: _bytes, ...object }) => object),
    equivalentCiphertextCopiedToBothArms: true,
  };
  await writeFile(path.join(state.directory, "fixture-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  await writeFile(path.join(state.directory, "fixture-upload.json"), JSON.stringify(objects), { flag: "wx", mode: 0o600 });
  return manifest;
}
