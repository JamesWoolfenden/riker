import { resolve, join } from "node:path";
import { processDraft } from "./draft.ts";

async function main(): Promise<number> {
  const [repoArg, draftArg] = process.argv.slice(2);
  if (!repoArg) {
    console.error("usage: node src/cli.ts <repoRoot> [draft.json]   (default draft: <repoRoot>/.security-review/draft.json)");
    return 2;
  }
  const repoRoot = resolve(repoArg);
  const draftPath = resolve(draftArg ?? join(repoRoot, ".security-review", "draft.json"));
  try {
    const r = await processDraft(repoRoot, draftPath);
    console.log(`accepted ${r.accepted}, duplicates ${r.duplicates}, rejected ${r.rejected.length}`);
    for (const x of r.rejected) {
      console.log(`REJECTED #${x.index} "${x.title}":\n  - ${x.errors.join("\n  - ")}`);
    }
    console.log(`wrote ${r.jsonPath}\nwrote ${r.mdPath}`);
    return r.rejected.length > 0 ? 1 : 0;
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
}

process.exitCode = await main();
