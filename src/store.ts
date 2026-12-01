import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Finding, PreviousOutcome } from "./schema.ts";
import { renderReport } from "./report.ts";

export class FindingStore {
  readonly repoRoot: string;
  #findings = new Map<string, Finding>();
  #narrative = "";
  #previous: PreviousOutcome[] = [];
  #finished = false;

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

  get finished(): boolean {
    return this.#finished;
  }

  markFinished(): void {
    this.#finished = true;
  }

  // Refuse to write through a symlink/junction or outside the repo root.
  async #target(name: string): Promise<string> {
    const refuse = (what: string) => new Error(`refusing to write review output: ${what}`);
    const lstatOrUndefined = (x: string) =>
      lstat(x).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));
    const outside = (real: string, root: string) => {
      const rel = relative(root, real);
      return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
    };
    const realRoot = await realpath(this.repoRoot);
    // Resolve the nearest existing ancestor before creating anything, so mkdir cannot create dirs outside the repo.
    let existing = resolve(this.outDir);
    const rest: string[] = [];
    while (!(await lstatOrUndefined(existing))) {
      rest.unshift(basename(existing));
      const parent = dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
    const dirSt = await lstatOrUndefined(this.outDir);
    if (dirSt?.isSymbolicLink()) throw refuse(`${this.outDir} is a symlink or junction`);
    if (outside(join(await realpath(existing), ...rest), realRoot)) {
      throw refuse(`${this.outDir} resolves outside the repository root`);
    }
    await mkdir(this.outDir, { recursive: true });
    if (outside(await realpath(this.outDir), realRoot)) throw refuse(`${this.outDir} resolves outside the repository root`);
    const p = join(this.outDir, name);
    const fst = await lstatOrUndefined(p);
    if (fst?.isSymbolicLink()) throw refuse(`${p} is a symlink or junction`);
    return p;
  }

  async writeJson(): Promise<string> {
    const p = await this.#target("findings.json");
    await writeFile(p, JSON.stringify({ findings: this.findings, narrative: this.#narrative, ...(this.#previous.length ? { previous: this.#previous } : {}) }, null, 2) + "\n");
    return p;
  }

  async writeReport(): Promise<string> {
    const p = await this.#target("report.md");
    await writeFile(p, renderReport(this.findings, this.#narrative, this.#previous, this.title));
    return p;
  }
}
