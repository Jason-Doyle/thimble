import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContentAddressedTrieEngine } from "../src/engines/content-trie.js";

afterEach(() => {
  vi.doUnmock("@toon-format/toon");
  vi.resetModules();
});

describe("TOON dependency isolation", () => {
  it("does not load the SDK for NDJSON exports", async () => {
    const { studioCollectionDownload, loaded } = await exportsFixture();
    const exported = await studioCollectionDownload({
      engine: boundedEngine(),
      scopeId: "user:one",
      collection: "notes",
      format: "ndjson",
    });

    expect(exported.body).toBe('{"id":"one","value":true}\n');
    expect(loaded).not.toHaveBeenCalled();
  });

  it("loads the SDK only for an explicitly selected TOON export", async () => {
    const { studioCollectionDownload, loaded } = await exportsFixture();
    expect(loaded).not.toHaveBeenCalled();
    const exported = await studioCollectionDownload({
      engine: boundedEngine(),
      scopeId: "user:one",
      collection: "notes",
      format: "toon",
    });

    expect(exported.body).toContain("[1]{id,value}:");
    expect(loaded).toHaveBeenCalledOnce();
  });

  it("rejects unsupported values before loading the SDK", async () => {
    const { studioCollectionDownload, loaded } = await exportsFixture();
    await expect(
      studioCollectionDownload({
        engine: boundedEngine("\ud800"),
        scopeId: "user:one",
        collection: "notes",
        format: "toon",
      }),
    ).rejects.toMatchObject({
      status: 422,
      code: "unsupported_export_value",
    });
    expect(loaded).not.toHaveBeenCalled();
  });
});

async function exportsFixture() {
  vi.resetModules();
  const loaded = vi.fn();
  vi.doMock("@toon-format/toon", async (importOriginal) => {
    loaded();
    return importOriginal();
  });
  return {
    ...await import("../src/studio-api.js"),
    loaded,
  };
}

function boundedEngine(
  value: string | boolean = true,
): ContentAddressedTrieEngine {
  return {
    exportStoredBounded: async () => [{ id: "one", value }],
  } as unknown as ContentAddressedTrieEngine;
}
