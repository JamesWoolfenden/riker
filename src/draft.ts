import { readFile } from "node:fs/promises";
import { validateFinding } from "./validate.ts";
import { FindingStore } from "./store.ts";

export interface DraftResult {
  accepted: number;
  duplicates: number;
  rejected: { index: number; title: string; errors: string[] }[];
  jsonPath: string;
  mdPath: string;
}

/** Validate a hand-written draft against the real code and write findings.json + report.md. */
export async function processDraft(repoRoot: string, draftPath: string): Promise<DraftResult> {
  let draft: unknown;
  try {
    draft = JSON.parse(await readFile(draftPath, "utf8"));
  } catch (e) {
    throw new Error(`could not read draft ${draftPath}: ${(e as Error).message}`);
  }
  const list: unknown[] = Array.isArray(draft) ? draft : ((draft as { findings?: unknown[] })?.findings ?? []);
  const narrative = Array.isArray(draft) ? "" : String((draft as { narrative?: unknown })?.narrative ?? "");

  const store = new FindingStore(repoRoot);
  store.setNarrative(narrative);
  const rejected: DraftResult["rejected"] = [];
  let duplicates = 0;
  for (const [index, item] of list.entries()) {
    const v = await validateFinding(item, repoRoot);
    if (!v.ok) {
      const t = (item as { title?: unknown } | null)?.title;
      rejected.push({ index, title: typeof t === "string" ? t : "(untitled)", errors: v.errors });
    } else if (!store.add(v.finding).added) {
      duplicates++;
    }
  }
  const jsonPath = await store.writeJson();
  const mdPath = await store.writeReport();
  return { accepted: store.findings.length, duplicates, rejected, jsonPath, mdPath };
}
