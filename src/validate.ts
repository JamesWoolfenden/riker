import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { CONFIDENCES, SEVERITIES, type Finding } from "./schema.ts";

export type ValidationResult = { ok: true; finding: Finding } | { ok: false; errors: string[] };

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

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
  const cwe = str("cwe");
  const file = str("file");
  const evidence = str("evidence");
  const fix = str("fix");

  if (cwe && !/^CWE-\d+$/.test(cwe)) errors.push(`cwe: must look like CWE-79, got "${cwe}"`);
  if (!SEVERITIES.includes(o.severity as never)) errors.push(`severity: must be one of ${SEVERITIES.join(", ")}`);
  if (!CONFIDENCES.includes(o.confidence as never)) errors.push(`confidence: must be one of ${CONFIDENCES.join(", ")}`);
  const line = o.line;
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) errors.push("line: must be a positive integer (1-based)");
  const trace = o.trace;
  if (!Array.isArray(trace) || trace.some((t) => typeof t !== "string")) errors.push("trace: must be an array of strings");

  if (file && typeof line === "number" && Number.isInteger(line) && line >= 1) {
    const root = resolve(repoRoot);
    const abs = resolve(root, file);
    const rel = relative(root, abs);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      errors.push(`file: "${file}" is outside the repository`);
    } else {
      let text: string | undefined;
      try {
        text = await readFile(abs, "utf8");
      } catch {
        errors.push(`file: "${file}" does not exist or is not readable`);
      }
      if (text !== undefined) {
        const lines = text.split(/\r?\n/);
        if (line > lines.length) {
          errors.push(`line: ${line} is beyond the end of ${file} (${lines.length} lines)`);
        } else if (evidence && !squash(lines[line - 1]).includes(squash(evidence))) {
          errors.push(`evidence: not found on ${file}:${line}; line is: ${squash(lines[line - 1])}`);
        }
      }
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
    },
  };
}
