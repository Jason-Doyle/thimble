import * as fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type * as PublicApi from "../../src/providers/local.js";
type Api = typeof PublicApi;
export type Spec = { facade: "raw" | "scoped"; prefix: string };
export const keys = ["group-a.json", "group-ab.json", "group/item.json", "group/nested/leaf.json", "group/nested-old.json", "group-extra/item.json", "other/item.json", "other-unrelated.json", "caf\u00e9/item.json", "cafe.json"].sort();
export const targets = ["gr", "group", "group-a", "group-a.json", "group/n", "group/nested", "group/nested/leaf.json", "caf"];
export const controls = ["", "group/", "group/nested/", "other/", "missing/", "empty/"];
export const allSpecs = (): Spec[] => (["raw", "scoped"] as const).flatMap(facade => [...targets, ...controls].map(prefix => ({ facade, prefix })));
export const caseId = (s: Spec) => `${s.facade}/${encodeURIComponent(s.prefix) || "(root)"}`;
export const isControl = (s: Spec) => controls.includes(s.prefix);
export const observerSymbol = Symbol.for("thimbledb.p27.fs");
const stagingFile = ".thimbledb-write-00000000-0000-4000-8000-000000000001.tmp";
const stagingDirectory = "group/.thimbledb-write-00000000-0000-4000-8000-000000000002.tmp";
const foreignKeys = ["scopes/app-foreign/private.json", "scopes/other/private.json"];
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
export const canonical = (v: unknown): string => v === null || typeof v !== "object" ? JSON.stringify(v) ?? "undefined" : Array.isArray(v)
  ? `[${v.map(canonical).join(",")}]` : `{${Object.keys(v).sort().map(key => `${JSON.stringify(key)}:${canonical((v as Record<string, unknown>)[key])}`).join(",")}}`;
type NativeFailure = { name: string; message: string; code: string | null; errno: string | number | null; syscall: string | null; path: string | null };
type Failure = { name: string; message: string | null; code: string | null; syscall: string | null; path: string | null };
type Observer = (directory: string, options: { withFileTypes?: boolean }, invoke: () => Promise<Dirent[]>) => Promise<Dirent[]>;
type Tree = { directories: string[]; files: Array<{ key: string; text: string; bytes: number; sha256: string }> };
type Registry = { [key: symbol]: Observer | undefined };
function nativeFailure(error: unknown): NativeFailure {
  const e = error as NodeJS.ErrnoException;
  return { name: e.name ?? typeof error, message: e.message ?? String(error), code: e.code ?? null, errno: e.errno ?? null, syscall: e.syscall ?? null, path: e.path === undefined ? null : String(e.path) };
}
export async function runCase(api: Api, spec: Spec) {
  const createdRoot = await fs.mkdtemp(path.join(os.tmpdir(), "thimbledb-p27-")), root = await fs.realpath(createdRoot);
  const temporaryParent = await fs.realpath(os.tmpdir());
  if (path.dirname(root) !== temporaryParent || !path.basename(root).startsWith("thimbledb-p27-")) throw new Error("Unowned fixture root");
  const registry = globalThis as unknown as Registry, previous = registry[observerSymbol], base = spec.facade === "scoped" ? "scopes/app" : "";
  let phase = "setup", token = 0, fatal: Failure | null = null, before: Tree | null = null, after: Tree | null = null;
  let outcome: { value: string[] | null; error: Failure | null } = { value: null, error: null }, removedFiles = 0, removedDirectories = 0;
  const events: Array<{ sequence: number; phase: string; op: string; [key: string]: unknown }> = [];
  const rawErrors: Array<{ token: number; error: NativeFailure }> = [];
  const relative = (file: string) => {
    const result = path.relative(root, file);
    if (path.isAbsolute(result) || result === ".." || result.startsWith(`..${path.sep}`)) throw new Error("Fixture operation escaped its root");
    return result.split(path.sep).join("/") || ".";
  };
  const failure = (error: unknown): Failure => {
    const e = nativeFailure(error);
    return { name: e.name, message: e.code ? null : e.message.replaceAll(root, "$ROOT"), code: e.code, syscall: e.syscall, path: e.path ? relative(e.path) : null };
  };
  const record = (op: string, detail: Record<string, unknown> = {}) => events.push({ sequence: events.length, phase, op, ...json(detail) });
  const physical = (key: string) => path.join(root, ...key.split("/"));
  async function snapshot(): Promise<Tree> {
    const directories = ["."], files: Tree["files"] = [];
    async function walk(directory: string): Promise<void> {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name), key = relative(file);
        if (entry.isDirectory()) { directories.push(key); await walk(file); }
        else if (entry.isFile()) { const bytes = await fs.readFile(file); files.push({ key, text: bytes.toString("utf8"), bytes: bytes.byteLength, sha256: sha(bytes) }); }
        else throw new Error("Unexpected non-regular fixture entry");
      }
    }
    await walk(root);
    return { directories: directories.sort(), files: files.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0) };
  }
  async function removeOwned(directory: string): Promise<void> {
    relative(directory);
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await removeOwned(file);
      else if (entry.isFile()) { await fs.unlink(file); removedFiles++; }
      else throw new Error("Refusing to remove a non-regular fixture entry");
    }
    await fs.rmdir(directory); removedDirectories++;
  }
  const observer: Observer = async (directory, options, invoke) => {
    const ownToken = token++, key = relative(String(directory));
    record("readdir", { token: ownToken, path: key, withFileTypes: options?.withFileTypes === true });
    try {
      const entries = await invoke();
      const values = entries.map(entry => ({ name: entry.name, kind: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other" })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      record("readdir-result", { token: ownToken, path: key, entries: values });
      return entries;
    } catch (error) {
      rawErrors.push({ token: ownToken, error: nativeFailure(error) });
      record("readdir-error", { token: ownToken, path: key, error: failure(error) });
      throw error;
    }
  };
  try {
    const local = new api.LocalObjectStore(root), store = base ? new api.PrefixObjectStore(local, base) : local;
    for (const key of keys) await store.put(key, Buffer.from(JSON.stringify({ key, version: 1 })));
    await fs.mkdir(physical([base, "empty"].filter(Boolean).join("/")), { recursive: true });
    await fs.writeFile(physical([base, stagingFile].filter(Boolean).join("/")), "staging-file");
    const reservedDirectory = physical([base, stagingDirectory].filter(Boolean).join("/"));
    await fs.mkdir(reservedDirectory, { recursive: true }); await fs.writeFile(path.join(reservedDirectory, "hidden.json"), "staging-directory");
    if (base) for (const key of foreignKeys) await local.put(key, Buffer.from(JSON.stringify({ foreign: key })));
    before = await snapshot();
    phase = "exercise"; registry[observerSymbol] = observer;
    try { outcome = { value: await store.list(spec.prefix), error: null }; }
    catch (error) { outcome = { value: null, error: failure(error) }; }
    finally { if (previous === undefined) delete registry[observerSymbol]; else registry[observerSymbol] = previous; }
    phase = "verification"; after = await snapshot();
  } catch (error) { fatal = failure(error); }
  finally {
    if (previous === undefined) delete registry[observerSymbol]; else registry[observerSymbol] = previous;
    phase = "cleanup";
    try { await removeOwned(root); }
    catch (error) { fatal ??= failure(error); }
  }
  const rootAbsent = await fs.lstat(root).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  const starts = events.filter(event => event.op === "readdir"), results = events.filter(event => event.op === "readdir-result");
  const entries = results.flatMap(event => event.entries as Array<{ name: string; kind: string }>);
  return { id: caseId(spec), spec, role: isControl(spec) ? "control" : "target", base, expected: keys.filter(key => key.startsWith(spec.prefix)), outcome, fatal, before, after, events,
    work: { readdirStarts: starts.length, readdirCompleted: results.length, readdirErrors: events.filter(event => event.op === "readdir-error").length, returnedEntries: entries.length, returnedDirectories: entries.filter(entry => entry.kind === "directory").length, returnedFiles: entries.filter(entry => entry.kind === "file").length },
    binding: { root, platform: process.platform, nativeErrors: rawErrors },
    cleanup: { rootAbsent, observerRestored: registry[observerSymbol] === previous, removedFiles, removedDirectories },
    transportSentinel: JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}') };
}
