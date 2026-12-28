import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { parse, SelectorType, stringify } from "css-what";
import { Element, Text } from "domhandler";
import { find, findAll, getFeed } from "domutils";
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

for (const atom of [false, true]) {
  test(`GHSA-67qx-9g9r-35qr: nested ${atom ? "Atom entries" : "RSS items"} do not duplicate media`, () => {
    const urls = Array.from({ length: 16 }, (_, index) => `media-${index}`);
    let children = urls.map((url) => new Element("media:content", { url }, []));
    const name = atom ? "entry" : "item";
    for (let level = 0; level < 32; level += 1) {
      children = [new Element(name, {}, children)];
    }
    children[0].children.unshift(new Element("title", {}, [new Text("outer")]));
    children.push(new Element(name, {}, [
      new Element("title", {}, [new Text("sibling")]),
      new Element("media:content", { url: "sibling-media" }, []),
    ]));
    const nodes = [new Element(
      atom ? "feed" : "rss",
      {},
      atom ? children : [new Element("channel", {}, children)],
    )];

    const feed = getFeed(nodes);
    assert.ok(feed);
    assert.equal(feed.items.length, 2);
    assert.deepEqual(feed.items.map((item) => item.title), ["outer", "sibling"]);
    assert.deepEqual(feed.items[0].media.map((item) => item.url), urls);
    assert.deepEqual(feed.items[1].media.map((item) => item.url), ["sibling-media"]);
  });
}

for (const query of [find, findAll]) {
  const name = query === find ? "find" : "findAll";
  test(`GHSA-qx47-vpjg-465w: ${name} traverses deep trees with bounded array movement`, () => {
    const depth = 128;
    /** @type {Element[]} */
    let nodes = [];
    for (let level = 0; level < depth; level += 1) {
      nodes = [new Element("nested", {}, nodes)];
    }
    const observed = traceArrayMovement(query, nodes);
    assert.equal(observed.visits, depth);
    assert.deepEqual(observed.matches, []);
    assert.ok(observed.moved <= 8 * depth, `${name} moved ${observed.moved} array entries`);

    const child = new Element("child", {}, []);
    const root = new Element("root", {}, [child]);
    const sibling = new Element("sibling", {}, []);
    assert.deepEqual(
      query === find
        ? find(() => true, [root, sibling], true, Infinity)
        : findAll(() => true, [root, sibling]),
      [root, child, sibling],
    );
    if (query === find) {
      assert.deepEqual(
        find(() => true, [root, sibling], true, 2),
        [root, child],
      );
      assert.deepEqual(
        find(() => true, [root, sibling], false, Infinity),
        [root, sibling],
      );
    }
  });
}

/**
 * @param {typeof find | typeof findAll} query
 * @param {import("domhandler").AnyNode[]} nodes
 */
function traceArrayMovement(query, nodes) {
  const shift = Array.prototype.shift;
  const unshift = Array.prototype.unshift;
  let moved = 0;
  let visits = 0;
  let matches;
  // Count copying work instead of relying on timing in this synchronous check.
  Array.prototype.shift = function () {
    moved += Math.max(this.length - 1, 0);
    return Reflect.apply(shift, this, []);
  };
  /** @param {...unknown} items */
  Array.prototype.unshift = function (...items) {
    moved += this.length * items.length;
    return Reflect.apply(unshift, this, items);
  };
  try {
    const predicate = () => {
      visits += 1;
      return false;
    };
    matches = query === find
      ? find(predicate, nodes, true, Infinity)
      : findAll(predicate, nodes);
  } finally {
    Array.prototype.shift = shift;
    Array.prototype.unshift = unshift;
  }
  return { matches, visits, moved };
}
