import assert from "node:assert/strict";
import { cp, mkdtemp as nodeMkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// Shared fake static analysers (semgrep, gosec, bandit) for the crosscheck tests.
// Real tools are never needed. On Windows resolveTool only accepts .exe/.com from an absolute PATH entry outside the
// repo, and a copy of node.exe cannot stand in (it rejects flags such as `-fmt` and `-r` at startup), so a tiny C#
// launcher is compiled once with the .NET Framework csc.exe. Each copy of it, named after the tool, runs fake.cjs
// with FAKE_NODE; the script prints canned output chosen per tool by FAKE_MODES.
// On other platforms these tests are skipped: the fakes are .exe based.

const created: string[] = [];

/** Drop-in for fs/promises mkdtemp (takes a full path prefix); the result is removed by `cleanupTmp`. */
export async function mkdtemp(prefix: string): Promise<string> {
  const dir = await nodeMkdtemp(prefix);
  created.push(dir);
  return dir;
}

/** Remove every directory made by `mkdtemp` here. Retries (Windows may still lock a just-killed fake exe); never throws. */
export async function cleanupTmp(): Promise<void> {
  const dirs = created.splice(0);
  for (const dir of dirs) {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        await rm(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }
}

const SYSROOT = process.env.SystemRoot ?? "C:\\Windows";
/** The .NET Framework csc.exe: the 64-bit directory first, then the 32-bit one. */
export const CSC = ["Framework64", "Framework"]
  .map((d) => join(SYSROOT, "Microsoft.NET", d, "v4.0.30319", "csc.exe"))
  .find((p) => existsSync(p)) ?? join(SYSROOT, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
export const fakeSkip: string | false =
  process.platform !== "win32" ? "fake analysers are .exe based: Windows only" : !existsSync(CSC) ? "csc.exe not found" : false;

export const FAKE_CS = `using System; using System.Diagnostics; using System.IO;
class P { static int Main(string[] a) {
  string me = Process.GetCurrentProcess().MainModule.FileName;
  string tool = Path.GetFileNameWithoutExtension(me);
  string js = Path.Combine(Path.GetDirectoryName(me), "fake.cjs");
  var psi = new ProcessStartInfo(Environment.GetEnvironmentVariable("FAKE_NODE"), "\\"" + js + "\\" " + tool);
  psi.UseShellExecute = false;
  var p = Process.Start(psi); p.WaitForExit(); return p.ExitCode; } }
`;
export const FAKE_CJS = `const path = require("path"), fs = require("fs");
const tool = process.argv[2];
const mode = JSON.parse(process.env.FAKE_MODES || "{}")[tool] || "ok";
const repo = process.env.FAKE_REPO;
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool, cwd: process.cwd() }) + "\\n");
const f = (n) => path.join(repo, "src", n);
const ok = {
  semgrep: { results: [{ check_id: "s.r1", path: f("a.js"), start: { line: 3 }, extra: { message: "m1" } }, { check_id: "s.r2", path: path.join("sub", "b.js"), start: { line: 9 }, extra: { message: "m2" } }] },
  gosec: { Issues: [{ rule_id: "G204", file: f("a.go"), line: "7-9", details: "d1" }, { rule_id: "G101", file: f("b.go"), line: "2", details: "d2" }] },
  bandit: { results: [{ test_id: "B602", filename: f("a.py"), line_number: 4, issue_text: "t1" }, { test_id: "B101", filename: f("b.py"), line_number: 8, issue_text: "t2" }] },
};
const wrong = { semgrep: { results: 5 }, gosec: { Issues: 5 }, bandit: { results: 5 } };
if (mode === "garbage") { console.log("not json at all"); process.exit(3); }
if (mode === "wrong") { console.log(JSON.stringify(wrong[tool])); process.exit(0); }
if (mode === "hang") { setTimeout(() => {}, 4000); } else {
  console.log(JSON.stringify(ok[tool]));
  process.exit(mode === "exit1" ? 1 : 0);
}
`;

let fakeBuild: Promise<string> | undefined;
/** Compile the launcher once per test process; returns the directory holding fake.exe and fake.cjs. */
export const fakeKit = (): Promise<string> => (fakeBuild ??= (async () => {
  const dir = await mkdtemp(join(tmpdir(), "cc-fakekit-"));
  await writeFile(join(dir, "fake.cs"), FAKE_CS);
  await writeFile(join(dir, "fake.cjs"), FAKE_CJS);
  const r = spawnSync(CSC, ["/nologo", `/out:${join(dir, "fake.exe")}`, join(dir, "fake.cs")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return dir;
})());

/** A bin dir (outside any repo) holding fake.cjs and a fake.exe copy named after each of `tools`. */
export async function fakeBin(tools: string[], prefix = "cc-fakebin-"): Promise<string> {
  const kit = await fakeKit();
  const bin = await mkdtemp(join(tmpdir(), prefix));
  await cp(join(kit, "fake.cjs"), join(bin, "fake.cjs"));
  for (const t of tools) await cp(join(kit, "fake.exe"), join(bin, `${t}.exe`));
  return bin;
}
