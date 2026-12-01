import assert from "node:assert/strict";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const temporaryName =
  /^\.thimbledb-write-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;
const phases = [
  "before-temp-write",
  "after-partial-temp-write",
  "before-rename",
  "after-rename",
];

process.once("message", (configuration) => {
  run(configuration).catch((error) => {
    process.send(
      { type: "error", message: error.stack ?? String(error) },
      () => process.exit(1),
    );
  });
});

async function run(configuration) {
  const { root, key, phase, payloadBase64, conditions } = configuration;
  assert.ok(phases.includes(phase));
  const payload = Buffer.from(payloadBase64, "base64");
  assert.ok(payload.byteLength > 1);
  const destination = path.resolve(root, ...key.split("/"));
  const state = {
    stagedPath: null,
    bytesWritten: 0,
    writeComplete: false,
    synced: false,
    closed: false,
    published: false,
    putResolved: false,
  };
  const originalOpen = fs.open.bind(fs);
  const originalRename = fs.rename.bind(fs);

  async function pause(at) {
    if (phase !== at) {
      return;
    }
    // Keep the unresolved operation alive until the parent terminates this PID.
    setInterval(() => {}, 1_000);
    await new Promise((resolve, reject) => {
      process.send(
        {
          type: "paused",
          phase: at,
          temporaryName: path.basename(state.stagedPath),
          bytesWritten: state.bytesWritten,
          writeComplete: state.writeComplete,
          synced: state.synced,
          closed: state.closed,
          published: state.published,
          putResolved: state.putResolved,
        },
        (error) => (error ? reject(error) : resolve()),
      );
    });
    await new Promise(() => {});
  }

  fs.open = async (...arguments_) => {
    const handle = await originalOpen(...arguments_);
    const [filePath, flags] = arguments_;
    if (
      typeof filePath !== "string" ||
      !temporaryName.test(path.basename(filePath))
    ) {
      return handle;
    }
    const exclusive = typeof flags === "string"
      ? flags.includes("x")
      : (flags & constants.O_EXCL) !== 0;
    assert.ok(exclusive, "The staging file must be opened exclusively");
    assert.equal(state.stagedPath, null);
    assert.equal(path.dirname(path.resolve(filePath)), path.dirname(destination));
    state.stagedPath = path.resolve(filePath);
    const originalWriteFile = handle.writeFile.bind(handle);
    const originalSync = handle.sync.bind(handle);
    const originalClose = handle.close.bind(handle);

    handle.writeFile = async (data, ...options) => {
      assert.ok(data instanceof Uint8Array);
      assert.deepEqual(Buffer.from(data), payload);
      await pause("before-temp-write");
      if (phase === "after-partial-temp-write") {
        const partial = data.subarray(0, Math.floor(data.byteLength / 2));
        await originalWriteFile(partial, ...options);
        state.bytesWritten = partial.byteLength;
        await pause("after-partial-temp-write");
      }
      await originalWriteFile(data, ...options);
      state.bytesWritten = data.byteLength;
      state.writeComplete = true;
    };
    handle.sync = async () => {
      await originalSync();
      state.synced = true;
    };
    handle.close = async () => {
      await originalClose();
      state.closed = true;
    };
    return handle;
  };

  fs.rename = async (from, to) => {
    if (path.resolve(from) !== state.stagedPath) {
      return originalRename(from, to);
    }
    assert.equal(path.resolve(to), destination);
    assert.equal(state.writeComplete, true);
    assert.equal(state.synced, true);
    assert.equal(state.closed, true);
    await pause("before-rename");
    await originalRename(from, to);
    state.published = true;
    await pause("after-rename");
  };
  syncBuiltinESMExports();

  const { LocalObjectStore } = await import("../../src/stores.ts");
  const store = new LocalObjectStore(root);
  const result = await store.put(key, payload, conditions);
  state.putResolved = true;
  process.send(
    { type: "completed", etag: result.etag },
    () => process.disconnect(),
  );
}
