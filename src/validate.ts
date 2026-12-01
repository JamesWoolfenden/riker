import { realpath } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, dirname, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { CONFIDENCES, SEVERITIES, type Finding } from "./schema.ts";

export type ValidationResult = { ok: true; finding: Finding } | { ok: false; errors: string[] };

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** True when a path relative to the repo root leaves it: exactly "..", or starting with "../" (also "..\" on Windows). A name like "..foo.go" is inside. */
export function escapesRoot(rel: string): boolean {
  return rel === ".." || rel.startsWith("../") || (sep === "\\" && rel.startsWith("..\\")) || isAbsolute(rel);
}

const realpathNative = promisify(realpath.native);

/**
 * Real-path containment, run after the lexical check and BEFORE any read. Symlinks and
 * junctions are followed for both the target and the repo root (the root may itself sit under
 * a junction) and compared real to real, case-insensitively on win32.
 * "outside": the real target is outside the root (also when only the deepest existing ancestor
 * is, so a missing file under an outside link looks the same as an existing one).
 * A link whose target cannot be resolved (dangling, nonexistent, a loop) is also "outside", so
 * the message never says whether a link target exists (no existence oracle on the reviewer's disk).
 * "missing": nothing there and no link in the way: an ordinary nonexistent file.
 * Over-long paths (more than MAX_PATH_CHARS characters or MAX_PATH_PARTS components, measured
 * relative to the root) are "outside" before any filesystem work: the same text as any other
 * rejected path, so the limit reveals nothing, and the walk cannot be made quadratic.
 */
export const MAX_PATH_CHARS = 4096;
export const MAX_PATH_PARTS = 256;
export async function realContainment(root: string, abs: string): Promise<"ok" | "outside" | "missing"> {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const rel = relative(root, abs);
  if (rel.length > MAX_PATH_CHARS || rel.split(/[\\/]+/).length > MAX_PATH_PARTS) return "outside";
  let realRoot: string;
  try {
    realRoot = await realpathNative(root);
  } catch {
    return "missing";
  }
  // Walk up with lstat (no symlink following) to the deepest ancestor that exists, which may be
  // a link itself; then resolve only that one path. A dangling link fails to resolve: outside.
  let probe = abs;
  for (;;) {
    try {
      await lstat(probe);
      break;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return "missing";
      probe = parent;
    }
  }
  let real: string;
  try {
    real = await realpathNative(probe);
  } catch {
    return "outside";
  }
  if (escapesRoot(relative(norm(realRoot), norm(real)))) return "outside";
  return probe === abs ? "ok" : "missing";
}

/** Check that evidence appears on file:line inside the repo. Returns error strings. */
export async function checkAnchor(repoRoot: string, label: string, file: string, line: unknown, evidence: string): Promise<string[]> {
  return (await checkAnchorRead(repoRoot, label, file, line, evidence)).errors;
}

/** checkAnchor plus the text of the single read that passed containment (when there was one). */
async function checkAnchorRead(repoRoot: string, label: string, file: string, line: unknown, evidence: string): Promise<{ errors: string[]; text?: string }> {
  const errors: string[] = [];
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) return { errors: [`${label}line: must be a positive integer (1-based)`] };
  const root = resolve(repoRoot);
  const abs = resolve(root, file);
  const rel = relative(root, abs);
  if (rel === "" || escapesRoot(rel)) return { errors: [`${label}file: "${file}" is outside the repository`] };
  if ((await realContainment(root, abs)) === "outside") return { errors: [`${label}file: "${file}" is outside the repository`] };
  let text: string;
  try {
    text = await readFile(abs, "utf8");
  } catch {
    return { errors: [`${label}file: "${file}" does not exist or is not readable`] };
  }
  const lines = text.split(/\r?\n/);
  if (line > lines.length) errors.push(`${label}line: ${line} is beyond the end of ${file} (${lines.length} lines)`);
  else if (evidence && !squash(lines[line - 1]).includes(squash(evidence))) {
    errors.push(`${label}evidence: not found on ${file}:${line}; line is: ${squash(lines[line - 1])}`);
  }
  return { errors, text };
}

/**
 * Like checkAnchor, but for board posts that outlive code changes: if the evidence is no
 * longer on the stated line, look for it elsewhere in the file and use the nearest match.
 * Fails only when the evidence is gone entirely. Returns the line to store.
 */
export async function resolveAnchor(
  repoRoot: string, label: string, file: string, line: unknown, evidence: string,
): Promise<{ errors: string[]; line?: number; relocatedFrom?: number }> {
  const { errors: strict, text } = await checkAnchorRead(repoRoot, label, file, line, evidence);
  if (strict.length === 0) return { errors: [], line: line as number };
  // text is the one read that passed containment; no second read, no second chance to race.
  if (text === undefined || typeof line !== "number" || !evidence || strict.some((e) => !e.includes("evidence:") && !e.includes("beyond the end"))) {
    return { errors: strict };
  }
  const needle = squash(evidence);
  const hits = text.split(/\r?\n/).flatMap((l, i) => (squash(l).includes(needle) ? [i + 1] : []));
  if (hits.length === 0) return { errors: [`${label}evidence: no longer found anywhere in ${file}: ${needle}`] };
  const nearest = hits.reduce((a, b) => (Math.abs(b - line) < Math.abs(a - line) ? b : a));
  return { errors: [], line: nearest, relocatedFrom: line };
}

export async function validateFinding(input: unknown, repoRoot: string): Promise<ValidationResult> {
  const errors: string[] = [];
  const o = (input ?? {}) as Record<string, unknown>;

  const str = (k: string): string => {
    const v = o[k];
    if (typeof v !== "string" || v.trim() === "") {
      errors.push(`${k}: required non-empty string`);
      return "";
    }
    return v;
  };

  const title = str("title");
  // "rule" is the generic id (any persona); "cwe" is the security-review form and must look like CWE-n.
  const usesRule = typeof o.rule === "string" && o.rule.trim() !== "";
  const cwe = usesRule ? (o.rule as string).trim() : str("cwe");
  const file = str("file");
  const evidence = str("evidence");
  const fix = str("fix");

  if (cwe && !usesRule && !/^CWE-\d+$/.test(cwe)) errors.push(`cwe: must look like CWE-79, got "${cwe}"`);
  if (!SEVERITIES.includes(o.severity as never)) errors.push(`severity: must be one of ${SEVERITIES.join(", ")}`);
  if (!CONFIDENCES.includes(o.confidence as never)) errors.push(`confidence: must be one of ${CONFIDENCES.join(", ")}`);
  const line = o.line;
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) errors.push("line: must be a positive integer (1-based)");
  const trace = o.trace;
  if (!Array.isArray(trace) || trace.some((t) => typeof t !== "string")) errors.push("trace: must be an array of strings");

  if (file) errors.push(...(await checkAnchor(repoRoot, "", file, line, evidence)));

  let claim: Finding["claim"];
  if (o.claim !== undefined) {
    const c = (o.claim ?? {}) as Record<string, unknown>;
    if (typeof c.file !== "string" || typeof c.evidence !== "string" || c.file === "" || c.evidence === "") {
      errors.push("claim: needs file, line and evidence strings");
    } else {
      const ce = await checkAnchor(repoRoot, "claim.", c.file, c.line, c.evidence);
      errors.push(...ce);
      if (!ce.length) claim = { file: c.file.split("\\").join("/"), line: c.line as number, evidence: c.evidence };
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    finding: {
      title, cwe, file: file.split("\\").join("/"), line: line as number, evidence, fix,
      severity: o.severity as Finding["severity"],
      confidence: o.confidence as Finding["confidence"],
      trace: trace as string[],
      ...(claim ? { claim } : {}),
    },
  };
}
