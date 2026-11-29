import { SEVERITIES, type Finding, type PreviousOutcome } from "./schema.ts";

const oneLine = (s: string) => s.replace(/\s+/g, " ").replace(/`/g, "'").trim();

const LANGS: Record<string, string> = {
  go: "go", js: "js", mjs: "js", cjs: "js", jsx: "jsx", ts: "ts", tsx: "tsx", py: "python",
};
const langFor = (file: string) => LANGS[file.split(".").pop()?.toLowerCase() ?? ""] ?? "";

function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  return "`".repeat(Math.max(3, longest + 1));
}

export function renderReport(findings: Finding[], narrative: string, previous: PreviousOutcome[] = [], title = "Security review"): string {
  const sorted = [...findings].sort(
    (a, b) =>
      SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );
  const out: string[] = [`# ${oneLine(title)}`, ""];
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
      ...(f.claim ? [`Claim: ${oneLine(f.claim.file)}:${f.claim.line}`, "", "> " + oneLine(f.claim.evidence), ""] : []),
      "Data flow:",
      ...f.trace.map((t, n) => `${n + 1}. ${oneLine(t)}`),
      "",
      `Fix: ${oneLine(f.fix)}`,
      "",
    );
  });

  if (previous.length) {
    out.push("## Since last review", "");
    for (const p of previous) {
      out.push(`- [${p.status}] ${oneLine(p.title)} (${oneLine(p.cwe)}, ${oneLine(p.file)}:${p.line})${p.note ? " - " + oneLine(p.note) : ""}`);
    }
    out.push("");
  }

  out.push("## Coverage", "", narrative.trim() || "(no narrative provided)", "");
  return out.join("\n");
}
