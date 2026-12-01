import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PreconditionFailedError } from "../src/core.js";
import { LocalObjectStore } from "../src/stores.js";

const fixture = fileURLToPath(
  new URL("./fixtures/local-object-write-child.mjs", import.meta.url),
);
const phases = [
  "before-temp-write",
  "after-partial-temp-write",
  "before-rename",
  "after-rename",
] as const;
type Phase = (typeof phases)[number];
type PausedWrite = {
  type: "paused";
  phase: Phase;
  temporaryName: string;
  bytesWritten: number;
  writeComplete: boolean;
  synced: boolean;
  closed: boolean;
  published: boolean;
  putResolved: boolean;
};
type ChildExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

describe.each([
  { workload: "existing-object replacement", existing: true },
  { workload: "absent-object creation", existing: false },
])("LocalObjectStore process termination: $workload", ({ existing }) => {
  it.each(phases)("recovers after %s", async (phase) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "thimbledb-local-object-crash-"));
    let child: ChildProcess | undefined;
    let childClosed: Promise<ChildExit> | undefined;
    try {
      const key = "nested/record.bin";
      const unrelatedKey = "nested/other.tmp";
      const previous = Buffer.alloc(64 * 1024 + 31, 0x61);
      const next = Buffer.alloc(128 * 1024 + 53, 0x6e);
      previous.write("previous complete object");
      next.write("next complete object");
      previous.write("previous tail", previous.byteLength - 13);
      next.write("next tail", next.byteLength - 9);
      const setup = new LocalObjectStore(root);
      await setup.put(unrelatedKey, Buffer.from("unrelated ordinary .tmp object"));
      if (existing) {
        await setup.put(key, previous, { ifNoneMatch: true });
      }

      child = fork(fixture, [], {
        execArgv: ["--import", "tsx"],
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        windowsHide: true,
      });
      childClosed = new Promise((resolve) => {
        child!.once("close", (code, signal) => resolve({ code, signal }));
      });
      let diagnostics = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        diagnostics += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        diagnostics += chunk.toString("utf8");
      });
      const paused = waitForPause(child, phase, () => diagnostics);
      child.send({
        root,
        key,
        phase,
        payloadBase64: next.toString("base64"),
        conditions: existing
          ? { ifMatch: etag(previous) }
          : { ifNoneMatch: true },
      });
      const acknowledgement = await paused;
      expect(acknowledgement.temporaryName).toMatch(
        /^\.thimbledb-write-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i,
      );
      const completedWrite = phase === "before-rename" || phase === "after-rename";
      expect(acknowledgement).toMatchObject({
        phase,
        bytesWritten: phase === "before-temp-write"
          ? 0
          : phase === "after-partial-temp-write"
            ? Math.floor(next.byteLength / 2)
            : next.byteLength,
        writeComplete: completedWrite,
        synced: completedWrite,
        closed: completedWrite,
        published: phase === "after-rename",
        putResolved: false,
      });

      expect(child.pid).toBeTypeOf("number");
      expect(child.kill("SIGKILL")).toBe(true);
      const exit = await deadline(childClosed, 5_000, "Child did not terminate");
      if (process.platform === "win32") {
        expect(
          exit.signal === "SIGKILL" ||
          (exit.code !== null && exit.code !== 0),
        ).toBe(true);
      } else {
        expect(exit.signal).toBe("SIGKILL");
      }

      const stagedPath = path.join(root, "nested", acknowledgement.temporaryName);
      if (phase === "after-rename") {
        expect(await readdir(path.dirname(stagedPath))).not.toContain(
          acknowledgement.temporaryName,
        );
      } else {
        const staged = await readFile(stagedPath);
        expect(staged).toEqual(next.subarray(0, acknowledgement.bytesWritten));
      }

      const reopened = new LocalObjectStore(root);
      const expected = phase === "after-rename" ? next : existing ? previous : null;
      const recovered = await reopened.get(key);
      if (expected === null) {
        expect(recovered).toBeNull();
      } else {
        expect(Buffer.from(recovered!.bytes)).toEqual(expected);
        expect(recovered!.etag).toBe(etag(expected));
      }
      const visibleKeys = expected === null ? [unrelatedKey] : [unrelatedKey, key].sort();
      await expect(reopened.list("")).resolves.toEqual(visibleKeys);
      await expect(reopened.list("nested")).resolves.toEqual(visibleKeys);

      const retry = Buffer.from("complete conditional retry after process termination");
      await expect(
        reopened.put(key, retry, { ifMatch: "not-the-current-etag" }),
      ).rejects.toBeInstanceOf(PreconditionFailedError);
      if (expected !== null) {
        await expect(
          reopened.put(key, retry, { ifNoneMatch: true }),
        ).rejects.toBeInstanceOf(PreconditionFailedError);
      }
      const retried = await reopened.put(
        key,
        retry,
        expected === null ? { ifNoneMatch: true } : { ifMatch: etag(expected) },
      );
      expect(retried.etag).toBe(etag(retry));
      await expect(
        reopened.put(key, next, { ifNoneMatch: true }),
      ).rejects.toBeInstanceOf(PreconditionFailedError);
      if (expected !== null) {
        await expect(
          reopened.put(key, next, { ifMatch: etag(expected) }),
        ).rejects.toBeInstanceOf(PreconditionFailedError);
      }
      const final = Buffer.from("final complete conditional write");
      await expect(
        reopened.put(key, final, { ifMatch: retried.etag }),
      ).resolves.toEqual({ etag: etag(final) });
      await expect(
        reopened.put(key, next, { ifMatch: retried.etag }),
      ).rejects.toBeInstanceOf(PreconditionFailedError);
      const finalObject = await reopened.get(key);
      expect(Buffer.from(finalObject!.bytes)).toEqual(final);
      expect(finalObject!.etag).toBe(etag(final));
      await expect(reopened.list("")).resolves.toEqual([unrelatedKey, key].sort());
    } finally {
      try {
        if (child !== undefined && childClosed !== undefined) {
          if (
            child.pid !== undefined &&
            child.exitCode === null &&
            child.signalCode === null
          ) {
            child.kill("SIGKILL");
          }
          await deadline(childClosed, 5_000, "Child cleanup did not complete");
        }
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    }
  }, 30_000);
});

function etag(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function waitForPause(
  child: ChildProcess,
  phase: Phase,
  diagnostics: () => string,
): Promise<PausedWrite> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      finish(new Error(`Timed out waiting for ${phase}\n${diagnostics()}`));
    }, 15_000);
    const onMessage = (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "type" in message &&
        message.type === "paused"
      ) {
        cleanup();
        resolve(message as PausedWrite);
      } else {
        finish(new Error(`Child did not pause: ${JSON.stringify(message)}\n${diagnostics()}`));
      }
    };
    const onError = (error: Error) => finish(error);
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(new Error(`Child exited before ${phase}: ${code}/${signal}\n${diagnostics()}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("error", onError);
      child.off("close", onClose);
    };
    const finish = (error: Error) => {
      cleanup();
      reject(error);
    };
    child.on("message", onMessage);
    child.once("error", onError);
    child.once("close", onClose);
  });
}

function deadline<T>(operation: Promise<T>, milliseconds: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
