import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { parse, SelectorType, stringify } from "css-what";
import { svgoOptimizer } from "../node_modules/astro/dist/assets/svg/svgo.js";

const require = createRequire(import.meta.url);

test("GHSA-2xp8-p559-r942: deeply nested selectors parse without exhausting the stack", () => {
  const depth = 12_000;
  const selector = `${":is(".repeat(depth)}svg${")".repeat(depth)}`;
  let [[token]] = parse(selector);
  let levels = 0;
  while (token.type === SelectorType.Pseudo && Array.isArray(token.data)) {
    [[token]] = token.data;
    levels += 1;
  }
  assert.equal(levels, depth);
  assert.equal(token.type, SelectorType.Tag);
  assert.equal(token.name, "svg");
});

test("GHSA-9j36-46c5-8qff: deeply nested selector ASTs serialize without exhausting the stack", () => {
  const depth = 12_000;
  /** @type {import("css-what").Selector[][]} */
  let selectors = [[{ type: SelectorType.Tag, name: "svg", namespace: null }]];
  for (let level = 0; level < depth; level += 1) {
    selectors = [[{ type: SelectorType.Pseudo, name: "is", data: selectors }]];
  }
  assert.equal(
    stringify(selectors),
    `${":is(".repeat(depth)}svg${")".repeat(depth)}`,
  );
});

test("GHSA-4x64-245j-54h4: identifier serialization preserves selector structure", () => {
  for (const name of ["shape,svg", "shape{part}", "shape>path", "shape;rect"]) {
    /** @type {import("css-what").Selector[][]} */
    const selectors = [[{ type: SelectorType.Tag, name, namespace: null }]];
    assert.deepEqual(parse(stringify(selectors)), selectors);
  }
  for (const selector of ["{marker", "}marker", "@marker", "(marker"]) {
    assert.throws(() => parse(selector));
  }
});

test("Astro and CommonJS SVGO preserve selector-based SVG styling", async () => {
  const input = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">' +
    '<style>.tone{fill:#123456}[data-key="a,b"]{stroke:#abcdef}</style>' +
    '<rect class="tone" data-key="a,b" width="10" height="10"/></svg>';
  /** @type {import("svgo").Config} */
  const config = { plugins: ["inlineStyles", "convertStyleToAttrs"] };
  const output = await svgoOptimizer(config).optimize(input, "selectors.svg");
  assert.equal(
    output,
    require("svgo").optimize(input, { ...config, path: "selectors.svg" }).data,
  );
  assert.match(output, /fill="#123456"/);
  assert.match(output, /stroke="#abcdef"/);
  assert.doesNotMatch(output, /<style/);
});
