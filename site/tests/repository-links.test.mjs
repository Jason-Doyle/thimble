import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import remarkRepositoryLinks from "../src/lib/remark-repository-links.js";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

/**
 * @param {import("mdast").Image | import("mdast").Link} node
 * @param {string} [sourcePath]
 */
function rewrite(node, sourcePath = path.join("docs", "BROWSER-CACHE.md")) {
  /** @type {import("mdast").Root} */
  const tree = {
    type: "root",
    children: [{ type: "paragraph", children: [node] }],
  };
  remarkRepositoryLinks({ repositoryRoot })(
    tree,
    /** @type {import("vfile").VFile} */ ({
      path: path.join(repositoryRoot, sourcePath),
    }),
  );
  return node.url;
}

test("repository-relative public images resolve to website assets", () => {
  assert.equal(
    rewrite({
      type: "image",
      url: "../site/public/benchmarks/browser-cache-write-p95.svg",
      alt: "Browser cache write cost",
    }),
    "/benchmarks/browser-cache-write-p95.svg",
  );
  assert.equal(
    rewrite({ type: "image", url: "https://example.com/chart.svg", alt: "" }),
    "https://example.com/chart.svg",
  );
  assert.equal(
    rewrite({ type: "image", url: "/diagrams/existing.svg", alt: "" }),
    "/diagrams/existing.svg",
  );
});

test("evidence and document links retain their existing website targets", () => {
  assert.equal(
    rewrite({
      type: "link",
      url: "../evidence/browser-cache-windows-2026-12-01.json",
      children: [],
    }),
    "https://github.com/Jason-Doyle/thimble/blob/main/evidence/browser-cache-windows-2026-12-01.json",
  );
  assert.equal(
    rewrite({
      type: "link",
      url: "QUICKSTART.md#optional-persistent-cache-limits",
      children: [],
    }),
    "/docs/quickstart/#optional-persistent-cache-limits",
  );
});

test("blog links resolve from documentation and other blog articles", () => {
  assert.equal(
    rewrite({
      type: "link",
      url: "../blog/enterprise-storefront-cache.md#qualify-the-whole-path",
      children: [],
    }),
    "/blog/enterprise-storefront-cache/#qualify-the-whole-path",
  );
  assert.equal(
    rewrite(
      { type: "link", url: "another-article.md#example", children: [] },
      path.join("blog", "enterprise-storefront-cache.md"),
    ),
    "/blog/another-article/#example",
  );
});

test("blog articles retain document routes and external references", () => {
  const source = path.join("blog", "enterprise-storefront-cache.md");
  assert.equal(
    rewrite(
      { type: "link", url: "../docs/BENCHMARKS.md", children: [] },
      source,
    ),
    "/benchmarks/",
  );
  assert.equal(
    rewrite(
      {
        type: "link",
        url: "../docs/BROWSER-CACHE.md#key-expiry-and-client-retirement",
        children: [],
      },
      source,
    ),
    "/docs/browser-cache/#key-expiry-and-client-retirement",
  );
  assert.equal(
    rewrite(
      {
        type: "link",
        url: "https://example.com/reference.md#section",
        children: [],
      },
      source,
    ),
    "https://example.com/reference.md#section",
  );
});
