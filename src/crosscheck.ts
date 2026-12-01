import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative, resolve, isAbsolute, sep } from "node:path";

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

const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
const isInside = (root: string, p: string) => {
  const win = process.platform === "win32";
  const a = win ? real(root).toLowerCase() : real(root);
  const b = win ? real(p).toLowerCase() : real(p);
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep);
};

/**
 * Find a tool on PATH as an absolute path, never inside the reviewed repo. Relative and empty PATH
 * entries are ignored (they mean the cwd, which is the repo). On Windows only .exe/.com are
 * considered: libuv would otherwise search the child cwd first, and .cmd/.bat cannot be spawned safely.
 */
export function resolveTool(name: string, root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const pathVar = env.PATH ?? env.Path ?? Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "";
  const exts = process.platform === "win32" ? [".exe", ".com"] : [""];
  for (const dir of pathVar.split(delimiter)) {
    if (!dir || !isAbsolute(dir) || isInside(root, dir)) continue;
    for (const ext of exts) {
      const cand = join(dir, name + ext);
      try {
        if (existsSync(cand) && statSync(cand).isFile() && !isInside(root, cand)) return cand;
      } catch { /* unreadable entry */ }
    }
  }
  return undefined;
}

/** Run every installed tool that applies. Exit codes are ignored: these tools exit 1 when they find issues. */
export function runTools(root: string, opts: { semgrepConfig?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): CrosscheckResult {
  const res: CrosscheckResult = { ran: {}, skipped: {}, hits: [] };
  for (const name of Object.keys(commands)) {
    const [bin, ...args] = commands[name](root, opts.semgrepConfig ?? "auto");
    const abs = resolveTool(bin, root, opts.env ?? process.env);
    if (!abs) {
      res.skipped[name] = "not installed";
      continue;
    }
    // semgrep and bandit take the repo as an argument, so they run from a neutral cwd. gosec needs the
    // module dir as cwd for ./...; its binary is still resolved outside the repo and spawned by absolute path.
    const cwd = name === "gosec" ? root : tmpdir();
    const p = spawnSync(abs, args, { cwd, env: opts.env ? { ...process.env, ...opts.env } : process.env, encoding: "utf8", timeout: opts.timeoutMs ?? 300_000, maxBuffer: 256 * 1024 * 1024 });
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
