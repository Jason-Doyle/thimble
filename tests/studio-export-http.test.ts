import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { decode } from "@toon-format/toon";
import {
  describe, expect, it, onTestFinished, vi,
} from "vitest";
import { OidcIdentityAdapter } from "../src/auth/oidc.js";
import { createCloudflareAuthority } from "../src/cloudflare-worker.js";
import type { R2BucketBinding } from "../src/cloudflare/r2-object-store.js";
import type { JsonDocument, JsonValue } from "../src/core.js";
import { createNodeAuthorityServer } from "../src/server.js";

type Runtime = "Node" | "Cloudflare";
type Session = {
  cookie: string;
  csrfToken: string;
  layoutGeneration: string;
};

const origin = "https://app.example.test";
const scopeId = "tenant:export-tests";
const exportPath = (collection = "notes", scope = scopeId) =>
  `/api/studio/scopes/${encodeURIComponent(scope)}/collections/${collection}/export`;

describe.each(["Node", "Cloudflare"] as const)(
  "%s collection export HTTP API",
  (runtime) => {
    it.each(["notes", "snapshots"])(
      "preserves NDJSON and exports the same live %s records to TOON for a read-only grant",
      async (collection) => {
        const fixture = await exportFixture(runtime);
        const writer = await fixture.login("writer");
        const records = [
          {
            id: "z",
            name: "\u00e9\ud83e\uddf5,\"quoted\"\n",
            value: "false",
            nested: { empty: [] },
          },
          {
            id: "a",
            name: "First",
            value: false,
            nested: { empty: null },
          },
        ];
        for (const record of records) {
          await fixture.write(writer, collection, record);
        }
        await fixture.write(writer, collection, {
          id: "deleted",
          value: "private-deleted-value",
        });
        await fixture.write(
          writer, collection, { id: "deleted" }, "DELETE",
        );
        const reader = await fixture.login("reader");
        const deniedWrite = await fixture.request(
          `/api/collections/${collection}/documents/denied`,
          {
            method: "POST",
            headers: mutationHeaders(reader),
            body: JSON.stringify({ id: "denied" }),
          },
        );
        expect(deniedWrite.status).toBe(403);
        await deniedWrite.text();
        const headers = { cookie: reader.cookie };
        const ndjson = await fixture.request(
          exportPath(collection),
          { headers: { ...headers, accept: "text/toon" } },
        );
        const originalBody = await ndjson.text();
        assertExportHeaders(ndjson, originalBody, "ndjson", 2);
        const explicit = await fixture.request(
          `${exportPath(collection)}?format=ndjson`, { headers },
        );
        expect(await explicit.text()).toBe(originalBody);
        expect(explicit.headers.get("x-thimble-sha256")).toBe(
          ndjson.headers.get("x-thimble-sha256"),
        );

        const toon = await fixture.request(
          `${exportPath(collection)}?format=toon`, { headers },
        );
        const toonBody = await toon.text();
        assertExportHeaders(toon, toonBody, "toon", 2);
        expect(decode(toonBody)).toEqual([...records].reverse());
        expect(toonBody).not.toContain("private-deleted-value");
        const after = await fixture.request(
          exportPath(collection), { headers },
        );
        expect(await after.text()).toBe(originalBody);
      },
    );

    it("keeps Studio disabled even when TOON is requested", async () => {
      const fixture = await exportFixture(runtime, false);
      const response = await fixture.request(
        `${exportPath()}?format=toon`,
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        error: "studio_disabled",
      });
    });

    it("checks sessions and scope grants before inspecting export formats", async () => {
      const fixture = await exportFixture(runtime);
      const anonymous = await fixture.request(
        `${exportPath()}?format=invalid`,
      );
      expect(anonymous.status).toBe(401);
      await anonymous.text();
      const reader = await fixture.login("reader");
      const forbidden = await fixture.request(
        `${exportPath("notes", "tenant:ungranted")}?format=invalid`,
        { headers: { cookie: reader.cookie } },
      );
      expect(forbidden.status).toBe(403);
      await forbidden.text();
    });

    it("rejects invalid and duplicate formats rather than falling back", async () => {
      const fixture = await exportFixture(runtime);
      const reader = await fixture.login("reader");
      for (const query of [
        "format=", "format=json", "format=TOON",
        "format=toon&format=toon",
        "format=ndjson&format=toon",
      ]) {
        const response = await fixture.request(
          `${exportPath()}?${query}`,
          { headers: { cookie: reader.cookie } },
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: "invalid_export_format",
        });
        expect(response.headers.has("content-disposition")).toBe(false);
      }
    });

    it("rejects unsupported Unicode without losing the NDJSON escape hatch", async () => {
      const fixture = await exportFixture(runtime);
      const session = await fixture.login("writer");
      for (const record of [
        { id: "private-value", value: "private\ud800" },
        { id: "private-key", ["\udfff"]: "private" },
      ]) {
        await fixture.write(session, "notes", record);
        const response = await fixture.request(
          `${exportPath()}?format=toon`,
          { headers: { cookie: session.cookie } },
        );
        expect(response.status).toBe(422);
        const error = await response.text();
        expect(JSON.parse(error)).toMatchObject({
          error: "unsupported_export_value",
        });
        expect(error).not.toContain("private");
        expect(response.headers.has("content-disposition")).toBe(false);
        const ndjson = await fixture.request(
          exportPath(), { headers: { cookie: session.cookie } },
        );
        expect(ndjson.status).toBe(200);
        expect(JSON.parse((await ndjson.text()).trim())).toEqual(record);
        await fixture.write(session, "notes", record, "DELETE");
      }
    });

    it("limits TOON depth without imposing the new bound on NDJSON", async () => {
      const fixture = await exportFixture(runtime);
      const session = await fixture.login("writer");
      let value: JsonValue = null;
      for (let depth = 0; depth < 63; depth += 1) {
        value = { child: value };
      }
      const record = { id: "deep", value };
      await fixture.write(session, "notes", record);
      const response = await fixture.request(
        `${exportPath()}?format=toon`,
        { headers: { cookie: session.cookie } },
      );
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({
        error: "studio_limit",
      });
      const ndjson = await fixture.request(
        exportPath(), { headers: { cookie: session.cookie } },
      );
      expect(ndjson.status).toBe(200);
      expect(JSON.parse((await ndjson.text()).trim())).toEqual(record);
    });

    it("rejects real indentation expansion above 16 MiB without returning partial TOON", async () => {
      const fixture = await exportFixture(runtime);
      const session = await fixture.login("writer");
      let value: JsonValue = Array.from(
        { length: 140_000 },
        (_, index) => index % 2 === 0 ? {} : { v: 1 },
      );
      for (let depth = 0; depth < 60; depth += 1) {
        value = { child: value };
      }
      const record = { id: "wide", value };
      await fixture.write(session, "notes", record);
      const response = await fixture.request(
        `${exportPath()}?format=toon`,
        { headers: { cookie: session.cookie } },
      );
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({
        error: "studio_limit",
        message: expect.stringContaining("UTF-8 bytes"),
      });
      expect(response.headers.has("content-disposition")).toBe(false);
      expect(response.headers.has("x-thimble-sha256")).toBe(false);
      const ndjson = await fixture.request(
        exportPath(), { headers: { cookie: session.cookie } },
      );
      expect(ndjson.status).toBe(200);
      expect(await ndjson.text()).toBe(`${JSON.stringify(record)}\n`);
    }, 30_000);

    it("exports an empty root array and rejects the same cookie after logout", async () => {
      const fixture = await exportFixture(runtime);
      const session = await fixture.login("reader");
      const response = await fixture.request(
        `${exportPath()}?format=toon`,
        { headers: { cookie: session.cookie } },
      );
      const body = await response.text();
      assertExportHeaders(response, body, "toon", 0);
      expect(decode(body)).toEqual([]);
      const logout = await fixture.request("/api/auth/logout", {
        method: "POST",
        headers: mutationHeaders(session),
        body: "{}",
      });
      expect(logout.status).toBe(200);
      await logout.text();
      const revoked = await fixture.request(
        `${exportPath()}?format=toon`,
        { headers: { cookie: session.cookie } },
      );
      expect(revoked.status).toBe(401);
      await revoked.text();
    });
  },
);

function assertExportHeaders(
  response: Response,
  body: string,
  format: "ndjson" | "toon",
  records: number,
): void {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(
    format === "toon"
      ? "text/toon; charset=utf-8"
      : "application/x-ndjson; charset=utf-8",
  );
  expect(response.headers.get("content-disposition")).toMatch(
    new RegExp(`^attachment; filename="[^"]+\\.${format}"$`),
  );
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("x-thimble-records")).toBe(String(records));
  expect(response.headers.get("x-thimble-sha256")).toBe(
    createHash("sha256").update(body, "utf8").digest("hex"),
  );
}

function mutationHeaders(session: Session): Record<string, string> {
  return {
    cookie: session.cookie,
    origin,
    "content-type": "application/json",
    "x-thimble-csrf": session.csrfToken,
    "x-thimble-layout-generation": session.layoutGeneration,
    "x-thimble-scope": scopeId,
  };
}

async function exportFixture(runtime: Runtime, studio = true) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "thimble-export-http-"),
  );
  let server: Server | undefined;
  onTestFinished(async () => {
    try {
      if (server) {
        await new Promise<void>((resolve, reject) => {
          server!.close((error) => error ? reject(error) : resolve());
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
  vi.spyOn(OidcIdentityAdapter.prototype, "authenticate")
    .mockImplementation(async (token) => ({
      provider: "oidc",
      issuer: "https://identity.example.test",
      subject: token,
      tenantId: "export-tests",
      roles: token === "writer" ? ["thimble.tenant.writer"] : [],
      scopes: ["thimble.access"],
    }));
  const environment = {
    THIMBLE_ALLOWED_ORIGIN: origin,
    THIMBLE_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"),
    THIMBLE_PREFIX: "exports",
    THIMBLE_HEAD_TTL_MS: "0",
    THIMBLE_AUTH_RATE_LIMIT: "100",
    OIDC_PROVIDER_ID: "export-test",
    OIDC_ISSUER: "https://identity.example.test",
    OIDC_AUDIENCE: "thimbledb",
    OIDC_JWKS_URI: "https://identity.example.test/jwks",
    OIDC_REQUIRED_SCOPE: "thimble.access",
  };
  const options = {
    studio,
    studioOrigin: origin,
    collections: ["notes", "snapshots"],
    collectionLayouts: { snapshots: "snapshot" as const },
    collectionIndexes: {},
  };
  let request: (target: string, init?: RequestInit) => Promise<Response>;
  if (runtime === "Node") {
    for (const name of Object.keys(process.env)) {
      if (/^(THIMBLE_|OIDC_|ENTRA_)/.test(name)) {
        vi.stubEnv(name, undefined);
      }
    }
    for (const [name, value] of Object.entries({
      ...environment,
      THIMBLE_PROVIDER: "local",
      THIMBLE_HOST: "127.0.0.1",
      THIMBLE_LOCAL_DATA_ROOT: path.join(directory, "data"),
      THIMBLE_LOCAL_AUTH_ROOT: path.join(directory, "auth"),
      THIMBLE_LOCAL_SECRET_ROOT: path.join(directory, "secrets"),
    })) {
      vi.stubEnv(name, value);
    }
    const authority = await createNodeAuthorityServer(options);
    server = authority.server;
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected an ephemeral HTTP port");
    }
    const base = `http://127.0.0.1:${address.port}`;
    request = (target, init) => fetch(new URL(target, base), init);
  } else {
    const authority = createCloudflareAuthority(options);
    const bindings = {
      ...environment,
      DB: memoryBucket(),
      AUTH_DB: memoryBucket(),
    };
    request = (target, init) => authority.fetch(
      new Request(new URL(target, origin), init),
      bindings,
    );
  }
  return {
    request,
    async login(token: "writer" | "reader"): Promise<Session> {
      const response = await request("/api/auth/oidc/export-test/session", {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: "{}",
      });
      expect(response.status).toBe(200);
      await response.text();
      const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
      const configuration = await request(
        `/api/config?scope=${encodeURIComponent(scopeId)}`,
        { headers: { cookie } },
      );
      expect(configuration.status).toBe(200);
      const config = await configuration.json() as {
        csrfToken: string;
        layoutGeneration: string;
        scope: { id: string };
      };
      expect(config.scope.id).toBe(scopeId);
      return {
        cookie,
        csrfToken: config.csrfToken,
        layoutGeneration: config.layoutGeneration,
      };
    },
    async write(
      session: Session,
      collection: string,
      document: JsonDocument,
      method = "POST",
    ): Promise<void> {
      const response = await request(
        `/api/collections/${collection}/documents/${document.id}`,
        {
          method,
          headers: mutationHeaders(session),
          body: JSON.stringify(document),
        },
      );
      const body = await response.text();
      expect(response.status, body.slice(0, 200)).toBe(200);
    },
  };
}

function memoryBucket(): R2BucketBinding {
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  let revision = 0;
  return {
    async get(key) {
      const object = objects.get(key);
      return object ? {
        etag: object.etag,
        arrayBuffer: async () => new Uint8Array(object.bytes).buffer,
      } : null;
    },
    async put(key, value, options) {
      const current = objects.get(key);
      const condition = options?.onlyIf;
      if (
        (condition?.etagMatches !== undefined &&
          condition.etagMatches !== current?.etag) ||
        (condition?.etagDoesNotMatch === "*" && current)
      ) {
        return null;
      }
      const source = value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const etag = String(++revision);
      objects.set(key, { bytes: new Uint8Array(source), etag });
      return { etag };
    },
    async delete(keys) {
      for (const key of typeof keys === "string" ? [keys] : keys) {
        objects.delete(key);
      }
    },
    async list(options) {
      return {
        objects: [...objects.keys()]
          .filter((key) => key.startsWith(options?.prefix ?? ""))
          .sort()
          .map((key) => ({ key })),
        truncated: false,
      };
    },
  };
}
