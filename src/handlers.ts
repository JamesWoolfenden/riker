import { validateFinding } from "./validate.ts";
import type { FindingStore } from "./store.ts";

export interface ToolOutcome {
  isError: boolean;
  text: string;
}

export async function handleReportFinding(store: FindingStore, input: unknown): Promise<ToolOutcome> {
  const v = await validateFinding(input, store.repoRoot);
  if (!v.ok) {
    return {
      isError: true,
      text: `Finding rejected. Fix these problems or drop the finding:\n- ${v.errors.join("\n- ")}`,
    };
  }
  const { added } = store.add(v.finding);
  return {
    isError: false,
    text: added
      ? `recorded (${v.finding.cwe} at ${v.finding.file}:${v.finding.line})`
      : `duplicate, ignored (${v.finding.cwe} at ${v.finding.file}:${v.finding.line} already reported)`,
  };
}

export async function handleFinish(store: FindingStore, narrative: string): Promise<ToolOutcome> {
  store.setNarrative(narrative);
  const json = await store.writeJson();
  const md = await store.writeReport();
  return { isError: false, text: `review finished: ${store.findings.length} finding(s)\n${json}\n${md}` };
}
