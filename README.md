# riker

A crew of AI personas that review, plan, build and verify code, with one rule: **nothing counts until it is checked against the real files.** Every finding, reply, ruling, fix and test result has to quote code that actually exists on the line it names. A small validator enforces that, so agents cannot agree with each other without looking.

It runs inside [Claude Code](https://claude.com/claude-code) as skills. Each persona is an agent with its own lens (reliability, QA, business analyst, security, developer, arbiter) and writes JSON into a `.reviews/` folder in the repo under review. The validator merges it into a board you can read.

## What it does

| Skill | Use it for |
|---|---|
| `/go-security`, `/js-security`, `/python-security` | One security review of an existing codebase. Findings are checked against the code and written to `.security-review/`. |
| `/sprint-review` | A team review: reliability, QA, business-analyst and (optionally) security personas review in parallel, cross-examine each other's findings, and an arbiter rules on disputes. Optional fix phase and retro. |
| `/sprint-task` | New work: a planner writes testable acceptance criteria, an arbiter accepts or defers, a developer builds test-first, QA checks each criterion by running the real thing, reliability and security review only the diff. |
| `/security-fix` | Walk through security findings one at a time and fix the ones you accept. |

You start these yourself: they are marked so a model cannot launch them on its own. They tell you how many agents will start before spawning them, and nothing is committed or pushed without your say-so.

## The sprint, in order

1. **Snapshot** the working tree so later changes can be detected. The first snapshot of a sprint also writes `.reviews/sprint-start.json` (HEAD plus the modified or untracked files and their hashes), which later snapshots never overwrite; the retro's Yield block uses it as the baseline.
2. **Cross-check** (optional): run the static analysers that are installed, so the board can show whether they agree with each finding.
3. **Review** (parallel, read-only): each persona writes `.reviews/<persona>/draft.json`.
4. **Canary** (optional): one deliberately wrong finding, with a real quote but a claim a guard on another line defeats, is planted under a neutral persona name, to test whether refinement and the arbiter really catch a bad claim. Any severity plants; `medium` is the recommended default, because a medium finding looks like something worth raising, and since the arbiter rules on every finding anyway the severity does not decide whether it is examined. The plant is recorded in `.reviews/.canary.json`, which is never cleared, and it blocks the next plant in the same `.reviews/` folder. Between sprints archive `.reviews/` (move it outside the repo; never delete it) and copy `retro-history.json` into the new one so the trend survives, before planting again.
5. **Refinement** (one round): each persona reads the others' findings and replies with `challenge`, `support` or `extend`, each with a quoted anchor.
6. **Tree check**, then **ruling**: the arbiter accepts, rejects, defers, escalates or marks `needs-info` on every finding (a decision never has to be accept or reject; a `needs-info` ruling carries a required `revisit` saying what is missing and who can supply it, a `defer` may carry one, and both are listed under "Waiting" in `board.md` and can never be fixed), whatever its severity and whether corroborated or not, so the fix phase has an explicit decision for each; an accept carries a priority ("Priority N" at the start of its reason) and an optional `effort` (`small`, `medium` or `large`) that `board.md` shows beside the ruling. `board` exits non-zero while any of those still needs a ruling, or while any post is rejected.
7. **Fix phase** (optional, you approve each fix): a developer fixes one accepted finding with a regression test; the persona that raised it tries to defeat the fix.
8. **Retro** (optional): per-persona metrics and validated proposals for changing the persona prompts. You approve the proposals one by one. Each retro is also recorded in `.reviews/retro-history.json`. Each sprint is one entry, identified by when its `.reviews` folder was created, so re-running retro after the fix phase updates the sprint's entry instead of adding a second one. The next sprint's retro prints the change since the last sprint (a higher share of findings challenged, a lower share left uncorroborated and a caught canary count as better; fixes are compared as the share of attempted fixes that ended verified, and only when both sprints had a fix phase), so a changed prompt can be judged against the sprint before it. A `Yield` section asks whether more sprints on the same code still pay off: each accepted finding is classed as in churned code or in unchanged code, by whether the code changed between the previous sprint's head and the tree the reviewers read (the sprint-start record): a file that did not exist then, a line inside a `git diff -U0 <previous head> <sprint-start head>` hunk, or a file that was already modified or untracked when the sprint started (file level only, because its contents then were not stored). The sprint's own fix edits do not count. A sprint with no `.reviews/sprint-start.json` falls back to comparing with the current working tree and says so on the `baseline:` line, so its churned number may include the sprint's own edits. The retro also counts the findings that ended the sprint with no ruling and no fix (`N findings ended the sprint with no decision`) and trends that number, lower being better. The Yield section also gives the count by severity, the not-fixed verdicts and, when you pass `--agents <N>` (how many agents the sprint spawned), the cost per accepted finding. Once three sprints carry yield data, two in a row with nothing accepted in unchanged code print a conservative `diminishing returns` verdict; zero findings can also mean a blind spot shared by all personas, so read it beside the canary result.

## The validator

Node 24 or later (it runs TypeScript directly). No dependencies.

```
node src/cli.ts <repo> [draft.json] [--persona <name>]       validate one persona's findings
node src/cli.ts board <repo> [--trust-gone]                  merge findings, replies, rulings and fixes into .reviews/board.md
node src/cli.ts snapshot <repo>                              record the working tree before Phase 1
node src/cli.ts tree <repo> [--files]                        exit 1 if the tree changed since the snapshot
node src/cli.ts retro <repo> [--personas <dir>] [--agents <N>]  metrics and validated prompt-change proposals
node src/cli.ts crosscheck <repo> [--semgrep-config <cfg>]   run installed static analysers; board.md then shows whether they agree with each finding
node src/cli.ts canary <repo> <finding.json> [--as <name>]   plant one deliberately wrong finding to test the review
node src/cli.ts canary-report <repo>                         verdict on the planted finding: caught (exit 0); missed, unexamined or missing (exit 1); exit 2 if there is no canary or no board. Delete .reviews/.canary.json (and the planted persona's folder) before planting again
node src/cli.ts tasks <repo>                                 validate the task flow into .reviews/tasks.md
npm test
```

What it checks:

- **Evidence:** a finding must quote its line exactly (whitespace-insensitive) and give a source-to-sink trace.
- **Shape:** a persona file that cannot be parsed, is not a JSON object, or has an entry of the wrong shape (or a finding nested too deeply) is rejected with a message, not silently dropped. Finding titles must be unique per persona.
- **Paths:** anchors and counter-trace references are checked against real paths, so a symlink or junction cannot be used to read outside the repo, and over-long paths are rejected. A counter-trace must cite a line other than the flagged one.
- **Drift:** board posts survive line numbers shifting after a fix. Evidence deleted by a fix is accepted only for posts that were already accepted earlier (an append-only ledger in `.reviews/accepted.json`, which covers fix entries as well as replies and rulings, so an unchanged fix keeps its anchors when later work rewrites the anchored line).
- **Baselines:** a clean run is saved as `baseline.json`. The next run must account for every earlier finding as `fixed`, `still-present` or `unverifiable`.
- **Roles:** only arbiter-accepted findings can be fixed; the developer cannot verify its own fix; QA cannot pass a criterion without evidence; a task with open questions cannot be accepted.
- **Cross-check:** `crosscheck` runs semgrep, gosec and bandit when installed and `board` shows beside each finding whether a tool flagged the same spot (within 3 lines). It is an independent signal for the arbiter, never a veto. The board also says when no tool that ran covers the file type (a Dockerfile counts for semgrep) and warns when the result is from an older commit than the repo's current HEAD. Run it as `node src/cli.ts crosscheck <repoRoot> [--semgrep-config <cfg>]`; `<cfg>` is passed to semgrep as `--config` and defaults to `auto`. The default `auto` config fetches rules over the network and may send usage metrics, so for offline or sensitive use pass a local config (a rules file or directory, for example `--semgrep-config ./semgrep-rules`).
- **Adversarial rigour:** a `challenge` must carry a counter-trace of real `file:line` references; a finding no other persona examined is `uncorroborated`, not agreed (the arbiter rules on every finding, agreed or not); a `fixed` entry needs a `testCommand`, which the orchestrator re-runs against the pre-fix code to confirm the test fails without the fix. That pre-fix re-run is performed by the orchestrator (step 6 of the fix phase in the `sprint-review` SKILL.md), not by the validator: the validator only requires the command to be present.

## Install

```
git clone https://github.com/JamesWoolfenden/riker
```

Link each folder in `claude-skills/` into `~/.claude/skills/` (on Windows use a junction: `New-Item -ItemType Junction -Path "$HOME\.claude\skills\sprint-review" -Target "<clone>\claude-skills\sprint-review"`).

**Clone location:** the clone can live anywhere. The skills refer to it as `<riker>`, and the orchestrating skill resolves that once at the start: the environment variable `RIKER_HOME` if it is set, otherwise the real path of the linked skill folder, two levels up. So linking the skills as above is all the setup needed; set `RIKER_HOME` only if you copied the skills instead of linking them. The validator is `<riker>/src/cli.ts`, and the default `--personas` directory of `retro` is found relative to that file, so it works from any location (pass `--personas <dir>` to override it). `RIKER_HOME` is read by the orchestrating skill (the agent), not by the CLI: the validator and the `retro` default personas directory always come from the location of the `cli.ts` being run.

`skills/` and `src/extension.ts` hold an older variant for the pi coding agent (`@earendil-works/pi-coding-agent` on npm), which uses `report_finding` tools instead of a draft file. The pi store refuses to write through a symlink or outside the repo, and rejects a finding reported after `finish_review`. See `docs/pi-notes.md`.

## Limits

- It reads and reasons about code; it only runs things where a persona says so (QA acceptance, the developer's tests), and then in a scratch copy of the tree, because test suites and generators can rewrite tracked files.
- Findings are only as good as the personas' prompts. The retro exists to improve them with evidence, not to rewrite them freely.
- One sprint reviews one repo at a time. Findings go stale when the code changes under them, which is why the tree check exists.
