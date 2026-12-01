import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { CONFIDENCES, SEVERITIES, type Finding } from "./schema.ts";

export type ValidationResult = { ok: true; finding: Finding } | { ok: false; errors: string[] };

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** True when a path relative to the repo root leaves it: exactly "..", or starting with "../" (also "..\" on Windows). A name like "..foo.go" is inside. */
export function escapesRoot(rel: string): boolean {
  return rel === ".." || rel.startsWith("../") || (sep === "\\" && rel.startsWith("..\\")) || isAbsolute(rel);
}

/** Check that evidence appears on file:line inside the repo. Returns error strings. */
export async function checkAnchor(repoRoot: string, label: string, file: string, line: unknown, evidence: string): Promise<string[]> {
  const errors: string[] = [];
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) return [`${label}line: must be a positive integer (1-based)`];
  const root = resolve(repoRoot);
  const abs = resolve(root, file);
  const rel = relative(root, abs);
  if (rel === "" || escapesRoot(rel)) return [`${label}file: "${file}" is outside the repository`];
  let text: string;
  try {
    text = await readFile(abs, "utf8");
  } catch {
    return [`${label}file: "${file}" does not exist or is not readable`];
  }
  const lines = text.split(/\r?\n/);
  if (line > lines.length) errors.push(`${label}line: ${line} is beyond the end of ${file} (${lines.length} lines)`);
  else if (evidence && !squash(lines[line - 1]).includes(squash(evidence))) {
    errors.push(`${label}evidence: not found on ${file}:${line}; line is: ${squash(lines[line - 1])}`);
  }
  return errors;
}

/**
 * Like checkAnchor, but for board posts that outlive code changes: if the evidence is no
 * longer on the stated line, look for it elsewhere in the file and use the nearest match.
 * Fails only when the evidence is gone entirely. Returns the line to store.
 */
export async function resolveAnchor(
  repoRoot: string, label: string, file: string, line: unknown, evidence: string,
): Promise<{ errors: string[]; line?: number; relocatedFrom?: number }> {
  const strict = await checkAnchor(repoRoot, label, file, line, evidence);
  if (strict.length === 0) return { errors: [], line: line as number };
  if (typeof line !== "number" || !evidence || strict.some((e) => !e.includes("evidence:") && !e.includes("beyond the end"))) {
    return { errors: strict };
  }
  const text = await readFile(resolve(repoRoot, file), "utf8");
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
