import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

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

function git(repoRoot: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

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
  const out = git(repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all"]);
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

export async function saveSnapshot(repoRoot: string, reviewsDir: string): Promise<Snapshot> {
  const snap = await takeSnapshot(repoRoot);
  await mkdir(reviewsDir, { recursive: true });
  await writeFile(snapshotPath(reviewsDir), JSON.stringify(snap, null, 2) + "\n");
  return snap;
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
