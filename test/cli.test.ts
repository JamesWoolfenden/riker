import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { cleanupTmp, mkdtemp } from "./helpers/tmp.ts";

after(cleanupTmp);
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

test("the usage text lists the canary and canary-report commands", () => {
  const r = spawnSync(process.execPath, [cli], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /node src\/cli\.ts canary <repoRoot> <finding\.json>/);
  assert.match(r.stderr, /node src\/cli\.ts canary-report <repoRoot>/);
});

test("retro on a repo with a board prints the trend and a second run replaces the entry", async () => {
  const root = await repo();
  await writeFile(join(root, ".reviews", "board.json"), JSON.stringify({ threads: [], rejected: [] }));
  const a = spawnSync(process.execPath, [cli, "retro", root], { encoding: "utf8" });
  assert.equal(a.status, 0, a.stdout + a.stderr);
  assert.match(a.stdout, /first recorded sprint/);
  const b = spawnSync(process.execPath, [cli, "retro", root], { encoding: "utf8" });
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.match(b.stdout, /first recorded sprint/);
  await rm(root, { recursive: true, force: true });
});

test("retro --agents takes a positive integer; anything else is a usage error (exit 2) that writes nothing", async () => {
  const root = await repo();
  await writeFile(join(root, ".reviews", "board.json"), JSON.stringify({ threads: [], rejected: [] }));
  for (const bad of [["abc"], ["0"], ["-3"], ["1.5"], ["12abc"], []]) {
    const r = spawnSync(process.execPath, [cli, "retro", root, "--agents", ...bad], { encoding: "utf8" });
    assert.equal(r.status, 2, `--agents ${bad.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /--agents/);
    assert.match(r.stderr, /positive integer/);
  }
  assert.ok(!existsSync(join(root, ".reviews", "retro.md")), "a usage error must not run the retro");
});

test("retro --agents 12 is accepted, stored and shown in the Yield block; the usage text lists the flag", async () => {
  const root = await repo();
  await writeFile(join(root, ".reviews", "board.json"), JSON.stringify({ threads: [], rejected: [] }));
  const r = spawnSync(process.execPath, [cli, "retro", root, "--agents", "12"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^Yield:$/m);
  assert.match(r.stdout, /agents: 12/);
  assert.match(r.stdout, /no previous sprint to compare|git unavailable/);
  const hist = JSON.parse(await readFile(join(root, ".reviews", "retro-history.json"), "utf8"));
  assert.equal(hist[0].yield?.agents, 12);
  const u = spawnSync(process.execPath, [cli], { encoding: "utf8" });
  assert.match(u.stderr, /retro <repoRoot> \[--personas <dir>\] \[--agents <N>\]/);
});

test("board prints no tree warning when there is simply no snapshot", async () => {
  const root = await repo();
  const r = board(root);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes("WARNING"), r.stdout);
  assert.match(r.stdout, /0 findings:/);
});
