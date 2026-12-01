import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, relative, resolve, isAbsolute } from "node:path";

/** One issue reported by a static analysis tool, normalised. */
export interface ToolHit {
  tool: string;
  rule: string;
  file: string; // repo-relative, forward slashes
  line: number;
  message: string;
}
export interface CrosscheckResult {
  /** tools that ran, with how many issues each reported */
  ran: Record<string, number>;
  /** tools that were not installed or failed, with the reason */
  skipped: Record<string, string>;
  hits: ToolHit[];
}

const rel = (root: string, p: string) => {
  const abs = isAbsolute(p) ? p : resolve(root, p);
  return relative(root, abs).split("\\").join("/");
};

/** Parsers take a tool's JSON stdout and return normalised hits. Exported for tests. */
export const parsers: Record<string, (root: string, out: string) => ToolHit[]> = {
  semgrep(root, out) {
    const j = JSON.parse(out);
    return (j.results ?? []).map((r: any) => ({
      tool: "semgrep", rule: String(r.check_id), file: rel(root, r.path), line: Number(r.start?.line), message: String(r.extra?.message ?? ""),
    }));
  },
  gosec(root, out) {
    const j = JSON.parse(out);
    return (j.Issues ?? []).map((r: any) => ({
      tool: "gosec", rule: String(r.rule_id), file: rel(root, r.file), line: parseInt(String(r.line), 10), message: String(r.details ?? ""),
    }));
  },
  bandit(root, out) {
    const j = JSON.parse(out);
    return (j.results ?? []).map((r: any) => ({
      tool: "bandit", rule: String(r.test_id), file: rel(root, r.filename), line: Number(r.line_number), message: String(r.issue_text ?? ""),
    }));
  },
};

const commands: Record<string, (root: string, semgrepConfig: string) => string[]> = {
  semgrep: (root, cfg) => ["semgrep", "scan", "--json", "--quiet", "--config", cfg, root],
  gosec: (root) => ["gosec", "-fmt", "json", "-quiet", "./..."],
  bandit: (root) => ["bandit", "-r", "-f", "json", "-q", root],
};

/** Run every installed tool that applies. Exit codes are ignored: these tools exit 1 when they find issues. */
export function runTools(root: string, opts: { semgrepConfig?: string; timeoutMs?: number } = {}): CrosscheckResult {
  const res: CrosscheckResult = { ran: {}, skipped: {}, hits: [] };
  for (const name of Object.keys(commands)) {
    const [bin, ...args] = commands[name](root, opts.semgrepConfig ?? "auto");
    const p = spawnSync(bin, args, { cwd: root, encoding: "utf8", timeout: opts.timeoutMs ?? 300_000, maxBuffer: 256 * 1024 * 1024 });
    if (p.error) {
      res.skipped[name] = (p.error as NodeJS.ErrnoException).code === "ENOENT" ? "not installed" : p.error.message;
      continue;
    }
    try {
      const hits = parsers[name](root, p.stdout);
      res.ran[name] = hits.length;
      res.hits.push(...hits);
    } catch {
      res.skipped[name] = `could not parse output (exit ${p.status}): ${(p.stderr || p.stdout).slice(0, 200).trim()}`;
    }
  }
  return res;
}

/** Hits on the same file within `window` lines of the finding. */
export function hitsNear(hits: ToolHit[], file: string, line: number, window = 3): ToolHit[] {
  const f = file.split("\\").join("/").replace(/^\.\//, "");
  return hits.filter((h) => h.file === f && Math.abs(h.line - line) <= window);
}

export const crosscheckPath = (reviewsDir: string) => join(reviewsDir, "crosscheck.json");

export async function saveCrosscheck(reviewsDir: string, r: CrosscheckResult): Promise<string> {
  await mkdir(reviewsDir, { recursive: true });
  const p = crosscheckPath(reviewsDir);
  await writeFile(p, JSON.stringify(r, null, 2) + "\n");
  return p;
}
