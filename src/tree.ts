import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { join } from "node:path";
import { resolveTool } from "./crosscheck.ts";

export interface Snapshot {
  takenAt: string;
  head: string;
  /** repo-relative path -> content hash, or "deleted" */
  files: Record<string, string>;
  /** the subset of files that git does not track (status ??) */
  untracked: string[];
}

export interface TreeDiff {
  headChanged: boolean;
  added: string[];
  removed: string[];
  changed: string[];
  /** every path that differs, for scoping a diff review */
  all: string[];
}

const IGNORED = [/^\.reviews\//, /^\.security-review\//];

/**
 * Run git against the reviewed repo without letting the repo's own config execute anything. git is
 * resolved from PATH outside the repo (so a planted git.exe cannot run), repo-controlled hooks are
 * neutralised with -c overrides (command-line config beats .git/config), and the call has a timeout.
 */
export function runGit(repoRoot: string, args: string[], opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): string {
  const bin = resolveTool("git", repoRoot, opts.env ?? process.env);
  if (!bin) throw new Error("git was not found on PATH outside the reviewed repo");
  const safe = [
    "--no-optional-locks",
    "-c", "core.fsmonitor=false",
    "-c", "core.untrackedCache=false",
    "-c", `core.hooksPath=${devNull}`,
    "-c", "core.sshCommand=",
    "-c", "core.pager=cat",
    "-c", "core.editor=",
    "-c", "diff.external=",
    "-c", "protocol.ext.allow=never",
    "-c", "protocol.allow=never",
    // status would spawn a child status inside each submodule, which reads the submodule's OWN config (its filter
    // drivers are not covered by the blanking below), so never recurse into submodules.
    "-c", "diff.ignoreSubmodules=all",
    "-c", "status.submoduleSummary=false",
  ];
  const timeout = opts.timeoutMs ?? 60_000;
  const env = { ...(opts.env ?? process.env), GIT_TERMINAL_PROMPT: "0", GIT_EXTERNAL_DIFF: "", GIT_PAGER: "cat", GIT_ASKPASS: "", GIT_OPTIONAL_LOCKS: "0" };
  // status runs a repo-configured clean filter to decide whether a file changed. Driver names are chosen by
  // the repo, so list them (a config read executes nothing) and blank each command.
  const listed = spawnSync(bin, [...safe, "config", "--name-only", "--get-regexp", "^filter[.].*[.](clean|smudge|process)$"], { cwd: repoRoot, encoding: "utf8", timeout, env });
  // Blank them through GIT_CONFIG_COUNT/KEY_n/VALUE_n, not `-c key=`: a driver name may contain "=", and `-c` splits at
  // the first "=", so it would set a different key and leave the real filter active. Append after any inherited entries.
  const inherited = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  let n = Number.isInteger(inherited) && inherited > 0 ? inherited : 0;
  for (const key of new Set((listed.stdout || "").split(String.fromCharCode(10)).map((k) => k.trim()).filter(Boolean))) {
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = "";
    n++;
  }
  env.GIT_CONFIG_COUNT = String(n);
  const p = spawnSync(bin, [...safe, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout,
    env,
  });
  if (p.error) {
    if ((p.error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new Error(`git ${args[0]} timed out after ${timeout}ms in ${repoRoot}`);
    throw p.error;
  }
  if (p.status !== 0) throw new Error(`git ${args[0]} failed (exit ${p.status}): ${(p.stderr || "").trim().slice(0, 300)}`);
  return p.stdout;
}

const git = runGit;

async function hashFile(abs: string): Promise<string> {
  try {
    return createHash("sha1").update(await readFile(abs)).digest("hex");
  } catch {
    return "deleted";
  }
}

/** Record HEAD plus a content hash of every modified or untracked file (review output excluded). */
export async function takeSnapshot(repoRoot: string): Promise<Snapshot> {
  const head = git(repoRoot, ["rev-parse", "HEAD"]).trim();
  const out = git(repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=all"]);
  const files: Record<string, string> = {};
  const untracked: string[] = [];
  const entries = out.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const status = entries[i].slice(0, 2);
    const path = entries[i].slice(3);
    if (status[0] === "R" || status[0] === "C") i++; // rename/copy entries carry the old name next
    if (IGNORED.some((re) => re.test(path))) continue;
    files[path] = await hashFile(join(repoRoot, path));
    if (status === "??") untracked.push(path);
  }
  return { takenAt: new Date().toISOString(), head, files, untracked };
}

export function diffSnapshots(before: Snapshot, after: Snapshot): TreeDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [p, h] of Object.entries(after.files)) {
    if (!(p in before.files)) (after.untracked.includes(p) ? added : changed).push(p);
    else if (before.files[p] !== h) changed.push(p);
  }
  // A path that was dirty before and is clean now was committed, reverted or restored.
  for (const p of Object.keys(before.files)) if (!(p in after.files)) removed.push(p);
  return {
    headChanged: before.head !== after.head,
    added, removed, changed,
    all: [...new Set([...added, ...removed, ...changed])].sort(),
  };
}

export const snapshotPath = (reviewsDir: string) => join(reviewsDir, "snapshot.json");

/**
 * The tree as it was when the sprint started. `snapshot.json` is re-taken after every verified fix, so it cannot say what the
 * reviewers read; this file is written once, by the first `snapshot` of a sprint, and never overwritten. It has the same shape
 * as a snapshot: `files` lists what was modified or untracked at that moment (with content hashes), `head` is the commit.
 */
export const sprintStartPath = (reviewsDir: string) => join(reviewsDir, "sprint-start.json");

export async function saveSnapshot(repoRoot: string, reviewsDir: string): Promise<Snapshot> {
  const snap = await takeSnapshot(repoRoot);
  await mkdir(reviewsDir, { recursive: true });
  await writeFile(snapshotPath(reviewsDir), JSON.stringify(snap, null, 2) + "\n");
  try {
    // flag "wx": create only, so a later snapshot (the sprint-review skill re-takes it after each fix) never replaces the sprint-start record
    await writeFile(sprintStartPath(reviewsDir), JSON.stringify(snap, null, 2) + "\n", { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  return snap;
}

/** The sprint-start record, or undefined when there is none (an older sprint, or `snapshot` was never run) or it is unreadable. */
export async function loadSprintStart(reviewsDir: string): Promise<Snapshot | undefined> {
  try {
    const j = JSON.parse(await readFile(sprintStartPath(reviewsDir), "utf8"));
    if (j && typeof j.head === "string" && j.head && j.files && typeof j.files === "object" && !Array.isArray(j.files)) return j as Snapshot;
  } catch { /* none, or unreadable */ }
  return undefined;
}

export async function loadSnapshot(reviewsDir: string): Promise<Snapshot | undefined> {
  try {
    return JSON.parse(await readFile(snapshotPath(reviewsDir), "utf8")) as Snapshot;
  } catch {
    return undefined;
  }
}

/** Compare the tree now with the saved snapshot. Undefined when no snapshot was taken. */
export async function checkTree(repoRoot: string, reviewsDir: string): Promise<TreeDiff | undefined> {
  const before = await loadSnapshot(reviewsDir);
  if (!before) return undefined;
  return diffSnapshots(before, await takeSnapshot(repoRoot));
}

export function describeDiff(d: TreeDiff, max = 8): string[] {
  const lines: string[] = [];
  if (d.headChanged) lines.push("HEAD moved (new commit or checkout)");
  const show = (label: string, list: string[]) => {
    if (list.length) lines.push(`${label} ${list.length}: ${list.slice(0, max).join(", ")}${list.length > max ? ", ..." : ""}`);
  };
  show("modified", d.changed);
  show("new", d.added);
  show("restored or committed", d.removed);
  return lines;
}
