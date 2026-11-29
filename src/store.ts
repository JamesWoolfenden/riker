import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Finding, PreviousOutcome } from "./schema.ts";
import { renderReport } from "./report.ts";

export class FindingStore {
  readonly repoRoot: string;
  #findings = new Map<string, Finding>();
  #narrative = "";
  #previous: PreviousOutcome[] = [];

  readonly outDir: string;
  readonly title: string;

  constructor(repoRoot: string, outDir = join(repoRoot, ".security-review"), title = "Security review") {
    this.repoRoot = repoRoot;
    this.outDir = outDir;
    this.title = title;
  }

  get findings(): Finding[] {
    return [...this.#findings.values()];
  }

  get narrative(): string {
    return this.#narrative;
  }

  add(f: Finding): { added: boolean } {
    const key = `${f.file}\0${f.line}\0${f.cwe}`;
    if (this.#findings.has(key)) return { added: false };
    this.#findings.set(key, f);
    return { added: true };
  }

  setPrevious(p: PreviousOutcome[]): void {
    this.#previous = p;
  }

  setNarrative(text: string): void {
    this.#narrative = text;
  }

  async writeJson(): Promise<string> {
    await mkdir(this.outDir, { recursive: true });
    const p = join(this.outDir, "findings.json");
    await writeFile(p, JSON.stringify({ findings: this.findings, narrative: this.#narrative, ...(this.#previous.length ? { previous: this.#previous } : {}) }, null, 2) + "\n");
    return p;
  }

  async writeReport(): Promise<string> {
    await mkdir(this.outDir, { recursive: true });
    const p = join(this.outDir, "report.md");
    await writeFile(p, renderReport(this.findings, this.#narrative, this.#previous, this.title));
    return p;
  }
}
