import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const readme = readFileSync(resolve(import.meta.dirname, "../README.md"), "utf8");

test("README has no control characters other than LF and TAB, and no lone CR", () => {
  const bad: string[] = [];
  for (let i = 0; i < readme.length; i++) {
    const c = readme.charCodeAt(i);
    if (c < 0x20 && c !== 0x0a && c !== 0x09) {
      bad.push(`0x${c.toString(16)} near ${JSON.stringify(readme.slice(Math.max(0, i - 15), i + 15))}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("README install limitation names the validator path and the required clone path", () => {
  const para = readme.split("\n\n").find((p) => p.includes("Known limitation"));
  assert.ok(para, "Known limitation paragraph present");
  assert.ok(para.includes("C:/code/riker/src/cli.ts"), "validator path");
  assert.ok(para.includes("C:\\code\\riker"), "clone path");
  assert.ok(para.includes("--personas"), "retro --personas default mentioned");
});
