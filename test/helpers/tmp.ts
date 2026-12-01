import { mkdtemp as nodeMkdtemp, rm } from "node:fs/promises";

// Shared temp-dir tracking for the tests (not matched by the `test/*.test.ts` glob, so it is never run as a test).
// Use the exported mkdtemp instead of fs/promises mkdtemp and register `after(cleanupTmp)` once per test file.

const created: string[] = [];

/** Drop-in for fs/promises mkdtemp (takes a full path prefix); the result is removed by `cleanupTmp`. */
export async function mkdtemp(prefix: string): Promise<string> {
  const dir = await nodeMkdtemp(prefix);
  created.push(dir);
  return dir;
}

/** Register an existing or future path (a loose file next to a temp dir, say) for removal by `cleanupTmp`; returns it. */
export function trackTmp(path: string): string {
  created.push(path);
  return path;
}

/** Remove every directory made by `mkdtemp` here. Retries (Windows may briefly lock files); never throws. */
export async function cleanupTmp(): Promise<void> {
  const dirs = created.splice(0);
  for (const dir of dirs) {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        await rm(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }
}
