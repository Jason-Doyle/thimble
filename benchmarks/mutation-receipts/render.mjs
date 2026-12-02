import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { input: { type: "string" }, output: { type: "string" } },
});
assert.ok(values.input && values.output, "Pass --input JSON and a new --output SVG");
assert.equal(path.extname(values.output), ".svg");
try {
  await access(values.output);
  assert.fail("Refusing to overwrite an existing chart");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const input = await readFile(values.input);
const data = JSON.parse(input);
assert.equal(data.probePassed, true);
assert.equal(data.featureImplemented, false);
assert.equal(data.sourceUnchanged, true);
const sourceHash = createHash("sha256").update(input).digest("hex");
const rows = data.byteCosts;
const parts = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="1060" height="570" viewBox="0 0 1060 570" role="img" aria-labelledby="title description">',
  "<title id=\"title\">Proposed receipt metadata: encrypted collection HEAD bytes</title>",
  "<desc id=\"description\">Actual TDB1 gzip and AES-GCM byte measurements, not latency. Each panel compares inline receipt metadata with a journal reference. The vertical axis is logarithmic and entry counts are fixed categories.</desc>",
  `<metadata>Source SHA-256: ${sourceHash}</metadata>`,
  '<rect width="1060" height="570" fill="#ffffff"/>',
  '<g font-family="system-ui, sans-serif" font-size="12" fill="#17243a">',
  '<text x="35" y="30" font-size="19">Proposed receipt metadata: encrypted collection HEAD bytes</text>',
  '<text x="35" y="53" fill="#44546b">Actual encoded bytes; logarithmic vertical scale; no performance claim</text>',
];
const colours = { inline: "#b14711", pointer: "#235ba8" };
for (const [panel, layout] of ["snapshot", "trie"].entries()) {
  const selected = rows.filter((row) => row.layout === layout);
  assert.equal(selected.length, 6);
  const left = 80 + panel * 520;
  const top = 105;
  const width = 400;
  const height = 315;
  const x = (index) => left + index * width / (selected.length - 1);
  const y = (bytes) => top + height - (Math.log10(bytes) - 1) / 5 * height;
  parts.push(`<text x="${left}" y="83" font-size="16">${layout}</text>`);
  for (const tick of [10, 100, 1000, 10000, 100000, 1000000]) {
    parts.push(`<path d="M${left} ${y(tick)}h${width}" stroke="#dce2e9"/>`);
    parts.push(`<text x="${left - 9}" y="${y(tick) + 4}" text-anchor="end">${tick.toLocaleString("en-US")}</text>`);
  }
  for (const [index, row] of selected.entries()) {
    for (const field of ["inlineEncodedBytes", "pointerEncodedBytes"]) {
      assert.ok(Number.isInteger(row[field]) && row[field] >= 10 && row[field] <= 1000000);
    }
    parts.push(`<text x="${x(index)}" y="${top + height + 24}" text-anchor="middle">${row.entries}</text>`);
  }
  for (const [field, colour] of [
    ["inlineEncodedBytes", colours.inline], ["pointerEncodedBytes", colours.pointer],
  ]) {
    parts.push(`<polyline points="${selected.map((row, index) => `${x(index)},${y(row[field])}`).join(" ")}" fill="none" stroke="${colour}" stroke-width="2.5"/>`);
    for (const [index, row] of selected.entries()) {
      parts.push(`<circle cx="${x(index)}" cy="${y(row[field])}" r="4" fill="${colour}"><title>${layout}, ${row.entries} entries: ${row[field]} bytes</title></circle>`);
    }
  }
  parts.push(`<text x="${left + width / 2}" y="474" text-anchor="middle">Journal entries (fixed categories)</text>`);
}
parts.push(
  `<path d="M80 505h30" stroke="${colours.inline}" stroke-width="3"/><text x="120" y="509">Inline journal in HEAD</text>`,
  `<path d="M365 505h30" stroke="${colours.pointer}" stroke-width="3"/><text x="405" y="509">Journal reference in HEAD</text>`,
  '<text x="35" y="545" fill="#44546b">Reference design adds a separate journal object. Its bytes and operations are reported in the raw tables.</text>',
  "</g></svg>",
);
await mkdir(path.dirname(path.resolve(values.output)), { recursive: true });
await writeFile(values.output, `${parts.join("\n")}\n`, { flag: "wx" });
console.log(`Chart source SHA-256: ${sourceHash}`);
console.log("| Layout | Entries | Baseline HEAD | Inline HEAD | Reference HEAD | Separate journal |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: |");
for (const row of rows) {
  console.log(`| ${row.layout} | ${row.entries} | ${row.baselineEncodedBytes} | ${row.inlineEncodedBytes} | ${row.pointerEncodedBytes} | ${row.journalEncodedBytes} |`);
}
