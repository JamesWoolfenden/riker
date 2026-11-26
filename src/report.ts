import { SEVERITIES, type Finding } from "./schema.ts";

const oneLine = (s: string) => s.replace(/\s+/g, " ").replace(/`/g, "'").trim();

const LANGS: Record<string, string> = {
  go: "go", js: "js", mjs: "js", cjs: "js", jsx: "jsx", ts: "ts", tsx: "tsx", py: "python",
};
const langFor = (file: string) => LANGS[file.split(".").pop()?.toLowerCase() ?? ""] ?? "";

function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  return "`".repeat(Math.max(3, longest + 1));
}

export function renderReport(findings: Finding[], narrative: string): string {
  const sorted = [...findings].sort(
    (a, b) =>
      SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );
  const out: string[] = ["# Security review", ""];
  out.push(sorted.length === 0 ? "No findings reported." : `${sorted.length} finding(s).`, "");

  sorted.forEach((f, i) => {
    const fence = fenceFor(f.evidence);
    out.push(
      `### ${i + 1}. ${oneLine(f.title)}`,
      "",
      `- Severity: ${f.severity}`,
      `- Confidence: ${f.confidence}`,
      `- ${oneLine(f.cwe)}`,
      `- Location: ${oneLine(f.file)}:${f.line}`,
      "",
      fence + langFor(f.file),
      f.evidence.replace(/\r?\n/g, "\n"),
      fence,
      "",
      "Data flow:",
      ...f.trace.map((t, n) => `${n + 1}. ${oneLine(t)}`),
      "",
      `Fix: ${oneLine(f.fix)}`,
      "",
    );
  });

  out.push("## Coverage", "", narrative.trim() || "(no narrative provided)", "");
  return out.join("\n");
}
