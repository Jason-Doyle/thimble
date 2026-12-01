import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreconditionFailedError, type PutConditions } from "../src/core.js";
import { LocalObjectStore } from "../src/providers/local.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: vi.fn(actual.open),
    rename: vi.fn(actual.rename),
    rm: vi.fn(actual.rm),
  };
});

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, randomUUID: vi.fn(actual.randomUUID) };
});

const actualFs = await vi.importActual<typeof import("node:fs/promises")>(
  "node:fs/promises",
);
const actualCrypto = await vi.importActual<typeof import("node:crypto")>(
  "node:crypto",
);
const oldBytes = Buffer.from("previous complete object");
const newBytes = Buffer.from("replacement complete object");

describe("atomic local object replacement", () => {
  let directory: string;

  beforeEach(async () => {
    vi.mocked(fs.open).mockReset().mockImplementation(actualFs.open);
    vi.mocked(fs.rename).mockReset().mockImplementation(actualFs.rename);
    vi.mocked(fs.rm).mockReset().mockImplementation(actualFs.rm);
    vi.mocked(randomUUID).mockReset().mockImplementation(actualCrypto.randomUUID);
    directory = await actualFs.mkdtemp(
      path.join(os.tmpdir(), "thimbledb-local-object-atomic-"),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await actualFs.rm(directory, { recursive: true, force: true });
  });

  it("writes, syncs, and closes a same-directory staging file before publication", async () => {
    const store = new LocalObjectStore(directory);
    await store.put("nested/object", oldBytes);
    const destination = path.join(directory, "nested", "object");
    const completed: string[] = [];
    const handles: fs.FileHandle[] = [];

    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await actualFs.open(...args);
      handles.push(handle);
      if (args[1] === "wx") {
        const write = handle.writeFile.bind(handle);
        const sync = handle.sync.bind(handle);
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "writeFile").mockImplementation(async (...writeArgs) => {
          await write(...writeArgs);
          completed.push("write");
          expect(await actualFs.readFile(destination)).toEqual(oldBytes);
        });
        vi.spyOn(handle, "sync").mockImplementation(async () => {
          await sync();
          completed.push("sync");
          expect(await actualFs.readFile(destination)).toEqual(oldBytes);
        });
        vi.spyOn(handle, "close").mockImplementation(async () => {
          await close();
          completed.push("close");
        });
      }
      return handle;
    });
    vi.mocked(fs.rename).mockImplementation(async (source, target) => {
      expect(path.dirname(String(source))).toBe(path.dirname(destination));
      expect(target).toBe(destination);
      expect(completed).toEqual(["write", "sync", "close"]);
      for (const handle of handles) {
        expect(handle.fd).toBe(-1);
      }
      expect(await actualFs.readFile(String(source))).toEqual(newBytes);
      expect(await actualFs.readFile(destination)).toEqual(oldBytes);
      await actualFs.rename(source, target);
      completed.push("rename");
    });

    await store.put("nested/object", newBytes);

    expect(completed).toEqual(["write", "sync", "close", "rename"]);
    expect(await actualFs.readFile(destination)).toEqual(newBytes);
    expect(await actualFs.readdir(path.dirname(destination))).toEqual(["object"]);
  });

  it.each(["writeFile", "sync", "close", "rename"] as const)(
    "preserves old bytes and conditions, cleans staging, and releases the queue after %s fails",
    async (stage) => {
      const store = new LocalObjectStore(directory);
      const first = await store.put("object", oldBytes);
      const failure = Object.assign(new Error(`injected ${stage} failure`), {
        code: stage === "rename" ? "EIO" : "EPERM",
      });
      let inject = true;
      let probe: fs.FileHandle | undefined;
      let staging: fs.FileHandle | undefined;
      vi.mocked(fs.rename).mockClear();

      vi.mocked(fs.open).mockImplementation(async (...args) => {
        const handle = await actualFs.open(...args);
        if (args[1] === "r+") {
          probe = handle;
        } else if (args[1] === "wx") {
          staging = handle;
        }
        if (args[1] === "wx" && inject) {
          inject = false;
          if (stage === "writeFile") {
            const write = handle.writeFile.bind(handle);
            vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
              await write(newBytes.subarray(0, 5));
              throw failure;
            });
          } else if (stage === "sync" || stage === "close") {
            vi.spyOn(handle, stage).mockRejectedValueOnce(failure);
          }
        }
        return handle;
      });
      if (stage === "rename") {
        vi.mocked(fs.rename).mockRejectedValueOnce(failure);
      }

      await expect(
        store.put("object", newBytes, { ifMatch: first.etag }),
      ).rejects.toBe(failure);
      expect(probe?.fd).toBe(-1);
      expect(staging?.fd).toBe(-1);
      if (stage === "close") {
        expect(staging?.close).toHaveBeenCalledTimes(2);
      }
      expect(fs.rename).toHaveBeenCalledTimes(stage === "rename" ? 1 : 0);
      expect(await actualFs.readFile(path.join(directory, "object"))).toEqual(
        oldBytes,
      );
      expect(await actualFs.readdir(directory)).toEqual(["object"]);
      await expect(
        store.put("object", newBytes, { ifNoneMatch: true }),
      ).rejects.toBeInstanceOf(PreconditionFailedError);
      await expect(
        store.put("object", newBytes, { ifMatch: "wrong-etag" }),
      ).rejects.toBeInstanceOf(PreconditionFailedError);

      const retried = await store.put("object", newBytes, {
        ifMatch: first.etag,
      });
      expect(await store.get("object")).toEqual({
        bytes: newBytes,
        etag: retried.etag,
      });
    },
  );

  it("preserves the write error when close and staging cleanup also fail", async () => {
    const store = new LocalObjectStore(directory);
    const first = await store.put("object", oldBytes);
    const failure = new Error("write failed");
    const cleanupFailure = new Error("cleanup failed");
    let inject = true;
    let probe: fs.FileHandle | undefined;
    let staging: fs.FileHandle | undefined;
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await actualFs.open(...args);
      if (args[1] === "r+") {
        probe = handle;
      } else if (args[1] === "wx") {
        staging = handle;
      }
      if (args[1] === "wx" && inject) {
        inject = false;
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "writeFile").mockRejectedValueOnce(failure);
        vi.spyOn(handle, "close").mockImplementationOnce(async () => {
          await close();
          throw cleanupFailure;
        });
      }
      return handle;
    });
    vi.mocked(fs.rm).mockImplementationOnce(() => {
      throw cleanupFailure;
    });

    await expect(
      store.put("object", newBytes, { ifMatch: first.etag }),
    ).rejects.toBe(failure);
    expect(probe?.fd).toBe(-1);
    expect(staging?.fd).toBe(-1);
    expect(await actualFs.readFile(path.join(directory, "object"))).toEqual(
      oldBytes,
    );
    expect(await actualFs.readdir(directory)).toHaveLength(2);
    await expect(new LocalObjectStore(directory).list("")).resolves.toEqual([
      "object",
    ]);

    await store.put("object", newBytes, { ifMatch: first.etag });
    expect((await store.get("object"))?.bytes).toEqual(newBytes);
  });

  it("releases the nontruncating probe when its first close fails", async () => {
    const store = new LocalObjectStore(directory);
    const first = await store.put("object", oldBytes);
    const failure = new Error("probe close failed");
    let probe: fs.FileHandle | undefined;
    let inject = true;
    vi.mocked(fs.rename).mockClear();
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await actualFs.open(...args);
      if (args[1] === "r+" && inject) {
        inject = false;
        probe = handle;
        vi.spyOn(handle, "close").mockRejectedValueOnce(failure);
      }
      return handle;
    });

    await expect(
      store.put("object", newBytes, { ifMatch: first.etag }),
    ).rejects.toBe(failure);
    expect(probe?.fd).toBe(-1);
    expect(probe?.close).toHaveBeenCalledTimes(2);
    expect(fs.rename).not.toHaveBeenCalled();
    expect(await actualFs.readdir(directory)).toEqual(["object"]);
    expect(await actualFs.readFile(path.join(directory, "object"))).toEqual(
      oldBytes,
    );

    await store.put("object", newBytes, { ifMatch: first.etag });
    expect((await store.get("object"))?.bytes).toEqual(newBytes);
  });

  it.skipIf(process.platform !== "win32")(
    "publishes without rewriting after transient Windows rename failures",
    async () => {
      const store = new LocalObjectStore(directory);
      const first = await store.put("object", oldBytes);
      let probe: fs.FileHandle | undefined;
      let staging: fs.FileHandle | undefined;
      vi.mocked(fs.open).mockClear().mockImplementation(async (...args) => {
        const handle = await actualFs.open(...args);
        if (args[1] === "r+") {
          probe = handle;
        } else if (args[1] === "wx") {
          staging = handle;
          vi.spyOn(handle, "writeFile");
          vi.spyOn(handle, "sync");
        }
        return handle;
      });
      vi.mocked(fs.rename).mockClear();
      for (const code of ["EPERM", "EACCES", "EBUSY"]) {
        vi.mocked(fs.rename).mockRejectedValueOnce(
          Object.assign(new Error("transient rename failure"), { code }),
        );
      }
      const waits = vi.spyOn(globalThis, "setTimeout");

      await store.put("object", newBytes, { ifMatch: first.etag });

      expect(fs.rename).toHaveBeenCalledTimes(4);
      expect(waits.mock.calls.map(([, delay]) => delay)).toEqual([10, 20, 40]);
      expect(fs.open).toHaveBeenCalledTimes(2);
      expect(staging?.writeFile).toHaveBeenCalledTimes(1);
      expect(staging?.sync).toHaveBeenCalledTimes(1);
      expect(probe?.fd).toBe(-1);
      expect(staging?.fd).toBe(-1);
      expect(fs.rm).not.toHaveBeenCalled();
      expect(await actualFs.readFile(path.join(directory, "object"))).toEqual(
        newBytes,
      );
      expect(await actualFs.readdir(directory)).toEqual(["object"]);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "preserves the first Windows rename error on exhaustion despite cleanup failure",
    async () => {
      const store = new LocalObjectStore(directory);
      const first = await store.put("object", oldBytes);
      const originalError = Object.assign(new Error("initial rename failure"), {
        code: "EPERM",
      });
      const laterError = Object.assign(new Error("later rename failure"), {
        code: "EBUSY",
      });
      let probe: fs.FileHandle | undefined;
      let staging: fs.FileHandle | undefined;
      let stagingPath: string | undefined;
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        const handle = await actualFs.open(...args);
        if (args[1] === "r+") {
          probe = handle;
        } else if (args[1] === "wx") {
          staging = handle;
          stagingPath = String(args[0]);
        }
        return handle;
      });
      vi.mocked(fs.rename)
        .mockClear()
        .mockRejectedValueOnce(originalError)
        .mockRejectedValue(laterError);
      vi.mocked(fs.rm).mockRejectedValueOnce(new Error("cleanup failed"));
      const waits = vi.spyOn(globalThis, "setTimeout");

      await expect(
        store.put("object", newBytes, { ifMatch: first.etag }),
      ).rejects.toBe(originalError);

      expect(fs.rename).toHaveBeenCalledTimes(5);
      expect(waits.mock.calls.map(([, delay]) => delay)).toEqual([10, 20, 40, 80]);
      expect(probe?.fd).toBe(-1);
      expect(staging?.fd).toBe(-1);
      expect(fs.rm).toHaveBeenCalledExactlyOnceWith(stagingPath, { force: true });
      expect(await actualFs.readFile(path.join(directory, "object"))).toEqual(
        oldBytes,
      );
      expect(await actualFs.readFile(String(stagingPath))).toEqual(newBytes);
      await expect(new LocalObjectStore(directory).list("")).resolves.toEqual([
        "object",
      ]);

      vi.mocked(fs.rename).mockReset().mockImplementation(actualFs.rename);
      await store.put("object", newBytes, { ifMatch: first.etag });
      expect((await store.get("object"))?.bytes).toEqual(newBytes);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not retry transient-looking rename errors outside Windows",
    async () => {
      const store = new LocalObjectStore(directory);
      const first = await store.put("object", oldBytes);
      const failure = Object.assign(new Error("rename failed"), { code: "EBUSY" });
      vi.mocked(fs.rename).mockClear().mockRejectedValueOnce(failure);

      await expect(
        store.put("object", newBytes, { ifMatch: first.etag }),
      ).rejects.toBe(failure);

      expect(fs.rename).toHaveBeenCalledTimes(1);
      expect(await actualFs.readFile(path.join(directory, "object"))).toEqual(
        oldBytes,
      );
      expect(await actualFs.readdir(directory)).toEqual(["object"]);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "replaces through a separate store queue after a Windows reader releases",
    async () => {
      await new LocalObjectStore(directory).put("object", oldBytes);
      const destination = path.join(directory, "object");
      const reader = await actualFs.open(destination, "r");
      let released: Promise<void> | undefined;
      vi.mocked(fs.rename).mockImplementation(async (...args) => {
        if (released === undefined) {
          expect(reader.fd).not.toBe(-1);
          released = new Promise<void>((resolve, reject) => {
            setTimeout(() => {
              void reader.close().then(resolve, reject);
            }, 50);
          });
        }
        await actualFs.rename(...args);
      });

      try {
        await new LocalObjectStore(directory).put("object", newBytes);
        await released;
        expect(reader.fd).toBe(-1);
        expect(await actualFs.readFile(destination)).toEqual(newBytes);
        expect(await actualFs.readdir(directory)).toEqual(["object"]);
      } finally {
        await released;
        await reader.close();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a POSIX reader on old complete bytes while the path is replaced",
    async () => {
      await new LocalObjectStore(directory).put("object", oldBytes);
      const destination = path.join(directory, "object");
      const reader = await actualFs.open(destination, "r");
      try {
        await new LocalObjectStore(directory).put("object", newBytes);

        expect(await reader.readFile()).toEqual(oldBytes);
        expect(await actualFs.readFile(destination)).toEqual(newBytes);
      } finally {
        await reader.close();
      }
      expect(reader.fd).toBe(-1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "replaces a POSIX symlink without modifying its target bytes or mode",
    async () => {
      const target = path.join(directory, "target");
      const destination = path.join(directory, "object");
      await actualFs.writeFile(target, oldBytes);
      await actualFs.chmod(target, 0o764);
      const targetMode = (await actualFs.stat(target)).mode & 0o7777;
      await actualFs.symlink("target", destination);
      const store = new LocalObjectStore(directory);
      const original = await store.get("object");

      await store.put("object", newBytes, { ifMatch: original!.etag });

      expect((await actualFs.lstat(destination)).isFile()).toBe(true);
      expect(await actualFs.readFile(destination)).toEqual(newBytes);
      expect(await actualFs.readFile(target)).toEqual(oldBytes);
      expect((await actualFs.stat(target)).mode & 0o7777).toBe(targetMode);
      expect((await actualFs.stat(destination)).mode & 0o7777).toBe(targetMode);
    },
  );

  it.skipIf(process.platform === "win32")(
    "replaces a dangling POSIX symlink without creating its missing target",
    async () => {
      const destination = path.join(directory, "object");
      const missingTarget = path.join(directory, "missing-target");
      await actualFs.symlink("missing-target", destination);
      const store = new LocalObjectStore(directory);
      await expect(store.get("object")).resolves.toBeNull();

      await store.put("object", newBytes, { ifNoneMatch: true });

      expect((await actualFs.lstat(destination)).isFile()).toBe(true);
      expect(await actualFs.readFile(destination)).toEqual(newBytes);
      await expect(actualFs.stat(missingTarget)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("does not remove an existing file when exclusive staging creation collides", async () => {
    const store = new LocalObjectStore(directory);
    const first = await store.put("object", oldBytes);
    const uuid = "01234567-89ab-cdef-0123-456789abcdef";
    const collision = path.join(directory, `.thimbledb-write-${uuid}.tmp`);
    const unrelated = Buffer.from("another attempt's staging bytes");
    await actualFs.writeFile(collision, unrelated);
    vi.mocked(randomUUID).mockReturnValueOnce(uuid);

    await expect(
      store.put("object", newBytes, { ifMatch: first.etag }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(await actualFs.readFile(collision)).toEqual(unrelated);
    expect(await actualFs.readFile(path.join(directory, "object"))).toEqual(
      oldBytes,
    );
    expect(fs.rm).not.toHaveBeenCalled();

    await store.put("object", newBytes, { ifMatch: first.etag });
    expect((await store.get("object"))?.bytes).toEqual(newBytes);
  });

  it.each(["ifNoneMatch", "ifMatch"] as const)(
    "allows only one concurrent same-instance %s writer",
    async (condition) => {
      const store = new LocalObjectStore(directory);
      const conditions: PutConditions =
        condition === "ifNoneMatch"
          ? { ifNoneMatch: true }
          : { ifMatch: (await store.put("object", oldBytes)).etag };

      const results = await Promise.allSettled([
        store.put("object", newBytes, conditions),
        store.put("object", Buffer.from("competing value"), conditions),
      ]);

      expect(results[0]?.status).toBe("fulfilled");
      expect(results[1]).toMatchObject({
        status: "rejected",
        reason: expect.any(PreconditionFailedError),
      });
      expect((await store.get("object"))?.bytes).toEqual(newBytes);
    },
  );

  it("hides reserved staging components in fresh listings and refuses direct access", async () => {
    const reserved = ".thimbledb-write-01234567-89ab-cdef-0123-456789abcdef.tmp";
    const reservedDirectory = path.join(directory, "nested", reserved.toUpperCase());
    await actualFs.mkdir(reservedDirectory, { recursive: true });
    await actualFs.writeFile(path.join(directory, reserved), oldBytes);
    await actualFs.writeFile(path.join(reservedDirectory, "child"), oldBytes);
    const ordinary = [
      ".thimbledb-write-not-a-uuid.tmp",
      `${reserved}.extra`,
      "nested/ordinary.tmp",
    ];
    const store = new LocalObjectStore(directory);
    for (const key of ordinary) {
      await store.put(key, newBytes);
    }

    await expect(new LocalObjectStore(directory).list("")).resolves.toEqual(
      [...ordinary].sort(),
    );
    await expect(store.list("nested")).resolves.toEqual(["nested/ordinary.tmp"]);
    for (const key of [
      reserved,
      `nested/${reserved.toUpperCase()}/child`,
      `nested\\${reserved}\\child`,
    ]) {
      await expect(store.get(key)).rejects.toThrow(/reserved local staging name/);
      await expect(store.put(key, newBytes)).rejects.toThrow(
        /reserved local staging name/,
      );
      await expect(store.delete(key)).rejects.toThrow(
        /reserved local staging name/,
      );
      await expect(store.list(key)).rejects.toThrow(/reserved local staging name/);
    }
    expect(await actualFs.readFile(path.join(directory, reserved))).toEqual(
      oldBytes,
    );
  });

  it.skipIf(process.platform === "win32")(
    "preserves POSIX permission bits and uses native default umask for new objects",
    async () => {
      const existing = path.join(directory, "existing");
      await actualFs.writeFile(existing, oldBytes);
      await actualFs.chmod(existing, 0o764);
      const originalMode = (await actualFs.stat(existing)).mode & 0o7777;
      const store = new LocalObjectStore(directory);

      await store.put("existing", newBytes);
      expect((await actualFs.stat(existing)).mode & 0o7777).toBe(originalMode);

      const control = path.join(directory, "native-default");
      await actualFs.writeFile(control, newBytes);
      await store.put("created", newBytes);
      expect(
        (await actualFs.stat(path.join(directory, "created"))).mode & 0o7777,
      ).toBe((await actualFs.stat(control)).mode & 0o7777);
    },
  );

  it.skipIf(process.platform !== "win32" && process.getuid?.() === 0)(
    "does not bypass a read-only existing object's write restrictions",
    async () => {
      const destination = path.join(directory, "object");
      await actualFs.writeFile(destination, oldBytes);
      await actualFs.chmod(destination, 0o444);
      try {
        await expect(
          new LocalObjectStore(directory).put("object", newBytes),
        ).rejects.toMatchObject({
          code: expect.stringMatching(/^(EACCES|EPERM)$/),
        });
        expect(await actualFs.readFile(destination)).toEqual(oldBytes);
        expect(await actualFs.readdir(directory)).toEqual(["object"]);
      } finally {
        await actualFs.chmod(destination, 0o666);
      }
    },
  );
});
