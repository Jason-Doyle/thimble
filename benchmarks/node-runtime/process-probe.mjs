import { appendFileSync } from "node:fs";
import path from "node:path";

const expected = process.env.P5_EXPECTED_NODE;
const entry = path.basename(process.argv[1] ?? "(eval)");
appendFileSync(process.env.P5_PROCESS_AUDIT, JSON.stringify({
  node: process.version, entry, pid: process.pid, ppid: process.ppid,
}) + "\n");
if (expected && process.version !== expected) {
  throw new Error(`Node process mismatch: expected ${expected}, actual ${process.version} (${entry})`);
}
