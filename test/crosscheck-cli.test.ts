import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { resolveTool } from "../src/crosscheck.ts";
import { cleanupTmp, fakeBin, fakeSkip, mkdtemp } from "./helpers/fakes.ts";

// End to end: `node src/cli.ts crosscheck <repo>` with fake analysers on PATH. The fakes are .exe based (a tiny C#
// launcher compiled with the .NET Framework csc.exe), so these tests are skipped on non-Windows platforms.
// (the launcher, scripts, csc lookup and skip reason are shared: see test/helpers/fakes.ts)
const CLI = resolve(import.meta.dirname, "../src/cli.ts");

// Temp dirs made through the helper's mkdtemp are removed when this file finishes (never fails the run).
after(cleanupTmp);

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

/** A committed temp repo, plus a bin dir with the fakes. PATH for the CLI is the bin dir plus the dir of git (the CLI reads HEAD). */
async function setup(tools: string[], modes: Record<string, string>) {
  const bin = await fakeBin(tools, "cc-clibin-");
  const repo = await mkdtemp(join(tmpdir(), "cc-clirepo-"));
  await writeFile(join(repo, "a.txt"), "x\n");
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "one");
  const gitBin = resolveTool("git", repo);
  assert.ok(gitBin, "git must be on PATH");
  const p = [bin, dirname(gitBin)].join(delimiter);
  const env = { ...process.env, PATH: p, Path: p, FAKE_NODE: process.execPath, FAKE_REPO: repo, FAKE_MODES: JSON.stringify(modes) };
  return { repo, head: git(repo, "rev-parse", "HEAD"), env };
}
const runCli = (repo: string, env: NodeJS.ProcessEnv) => spawnSync(process.execPath, [CLI, "crosscheck", repo], { env, encoding: "utf8", timeout: 60000 });
const lines = (s: string) => s.split(/\r?\n/).filter(Boolean);

test("crosscheck CLI prints per-tool counts and skip reasons, writes the stamped crosscheck.json and exits 0", { skip: fakeSkip }, async () => {
  const { repo, head, env } = await setup(["semgrep", "gosec"], { semgrep: "exit1", gosec: "garbage" });
  const p = runCli(repo, env);
  assert.equal(p.status, 0, p.stderr);
  const out = lines(p.stdout);
  const written = join(repo, ".reviews", "crosscheck.json");
  assert.deepEqual(out, [
    "semgrep: 2 issue(s)",
    "gosec: skipped (could not parse output (exit 3): not json at all)",
    "bandit: skipped (not installed)",
    `wrote ${written}`,
  ]);
  const j = JSON.parse(await readFile(written, "utf8"));
  assert.deepEqual(j.ran, { semgrep: 2 });
  assert.deepEqual(j.skipped, { gosec: "could not parse output (exit 3): not json at all", bandit: "not installed" });
  assert.deepEqual(j.hits.map((h: any) => [h.tool, h.rule, h.file, h.line]), [["semgrep", "s.r1", "src/a.js", 3], ["semgrep", "s.r2", "sub/b.js", 9]]);
  assert.equal(j.head, head);
  assert.match(j.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.ok(Math.abs(Date.now() - Date.parse(j.at)) < 5 * 60_000, j.at);
});

test("crosscheck CLI with all three analysers reports each count", { skip: fakeSkip }, async () => {
  const { repo, env } = await setup(["semgrep", "gosec", "bandit"], {});
  const p = runCli(repo, env);
  assert.equal(p.status, 0, p.stderr);
  const out = lines(p.stdout);
  assert.deepEqual(out.slice(0, 3), ["semgrep: 2 issue(s)", "gosec: 2 issue(s)", "bandit: 2 issue(s)"]);
  assert.ok(!out.some((l) => l.includes("skipped") || l.includes("no static analysers")), p.stdout);
  const j = JSON.parse(await readFile(join(repo, ".reviews", "crosscheck.json"), "utf8"));
  assert.deepEqual(j.ran, { semgrep: 2, gosec: 2, bandit: 2 });
  assert.deepEqual(j.skipped, {});
  assert.deepEqual(j.hits.filter((h: any) => h.tool === "gosec").map((h: any) => [h.file, h.line]), [["src/a.go", 7], ["src/b.go", 2]]);
});

test("crosscheck CLI says so when no analyser ran, still writes the stamped file and exits 0", { skip: fakeSkip }, async () => {
  const { repo, head, env } = await setup([], {});
  const p = runCli(repo, env);
  assert.equal(p.status, 0, p.stderr);
  const out = lines(p.stdout);
  assert.deepEqual(out.slice(0, 3), ["semgrep: skipped (not installed)", "gosec: skipped (not installed)", "bandit: skipped (not installed)"]);
  assert.equal(out[3], "no static analysers ran; the board will show no cross-check");
  assert.equal(out[4], `wrote ${join(repo, ".reviews", "crosscheck.json")}`);
  const j = JSON.parse(await readFile(join(repo, ".reviews", "crosscheck.json"), "utf8"));
  assert.deepEqual(j.ran, {});
  assert.deepEqual(j.hits, []);
  assert.equal(j.head, head);
  assert.match(j.at, /^\d{4}-\d\d-\d\dT/);
});
