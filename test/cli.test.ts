import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const cli = join(import.meta.dirname, "..", "src", "cli.ts");

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cli-"));
  await mkdir(join(root, ".reviews"), { recursive: true });
  return root;
}
const board = (root: string) => spawnSync(process.execPath, [cli, "board", root], { encoding: "utf8" });

test("board warns, on one line, when the tree check fails, and still succeeds", async () => {
  const root = await repo();
  await writeFile(join(root, ".reviews", "snapshot.json"), "{ not json");
  const r = board(root);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("WARNING: the tree check failed"));
  assert.equal(lines.length, 1, r.stdout);
  assert.match(lines[0], /so staleness cannot be judged/);
  assert.match(r.stdout, /0 findings:/);
});

test("board prints no tree warning when there is simply no snapshot", async () => {
  const root = await repo();
  const r = board(root);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes("WARNING"), r.stdout);
  assert.match(r.stdout, /0 findings:/);
});
