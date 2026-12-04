# Changelog

All notable changes to riker. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.7.0] - 2026-12-03

### Changed

- The `retro` Yield block now classifies accepted findings against the tree the reviewers read, not the tree at the time `retro` runs. Before, churned meant "inside a hunk of `git diff -U0 <previous head>`, uncommitted edits included", so the sprint's own fix phase made findings it had just fixed look churned (the picard sprint reported 10 of 16 accepted findings churned, most in code that had not changed when they were read). The first `snapshot` of a sprint now also writes `.reviews/sprint-start.json` (the head, and every file modified or untracked at that moment with its content hash, in the same shape as `snapshot.json`); later snapshots, which the `sprint-review` skill re-takes after each verified fix, never overwrite it. With it, a finding is churned when its file did not exist at the previous history entry's `head`, when its line is inside a hunk (new-side numbers) of `git diff -U0 <previous head> <sprint-start head>`, or when its file was already modified or untracked at sprint start (file level only: the contents at that moment are not stored). Edits made after the sprint started do not count. When `sprint-start.json` is missing (older sprints, or `snapshot` never run) `retro` falls back to the old comparison against the current tree and prints `baseline: the current tree (no .reviews/sprint-start.json), so the churned number may include this sprint's own edits`; the yield entry records which baseline was used (`baseline`, optional, absent in older entries which used the current tree) and the change line notes when two sprints used different baselines.
- `canary` no longer refuses a severity below medium. Since 0.6.0 the arbiter rules on every finding of every severity, so a low or info canary is examined like any other. Medium stays the recommended default, because a medium finding looks like something worth raising; the `sprint-review` skill and the README say so instead of claiming the arbiter would only have to rule on medium and above.

### Added

- Findings that ended the sprint with no ruling and no fix (`needsRuling` plus disputed threads nobody ruled, the canary left out) are counted: `retro-metrics.json` gets `total.unruled`, each history entry gets an optional `unruled` total (entries from before it compare as `n/a`), the trend shows it as a lower-is-better line such as `unruled 3 -> 0 better`, and `retro.md` and the console say `N findings ended the sprint with no decision` when N is above zero.

## [0.6.0] - 2026-12-02

### Changed

- The arbiter now rules on every finding, whatever its severity (critical to info) and whether it is agreed, uncorroborated or disputed, not only on disputed threads, highs and uncorroborated mediums. In the picard sprint only 2 of 22 findings had to be ruled, so the most corroborated findings never got an accept, defer or reject, and the fix phase only picks accepted threads, so nobody had decided what to fix. `board` therefore exits non-zero, with a `NEEDS-RULING` line per thread, while any finding has no ruling; that is the same behaviour as before for highs and uncorroborated mediums, now extended to every other finding. A disputed thread is still reported once, as `UNRULED`. A low finding with a small, safe fix is normally an accept; a costly or unverifiable one is an explicit defer.
- The arbiter persona, the `sprint-review` skill and the README describe the new rule. The rulings schema has no priority field, so an accept states its priority as "Priority N" at the start of its reason.

### Added

- A `needs-info` ruling, for a finding the code cannot settle (a server-side limit, a decision only the maintainers know). It must carry a new `revisit` string (non-empty, at most 300 characters) saying what is missing and who or what can supply it; without it the ruling is rejected. `revisit` is optional on `defer` (when to come back) and must be a string wherever present. A `needs-info` or `defer` thread counts as decided, is listed under a new "Waiting" section of `board.md` with its revisit text, and is counted as `waiting` in the `board` summary line. Neither can be fixed (only `accept` can, as before). The `sprint-review` skill tells the orchestrator to list `needs-info` questions to the user and, when the user answers, to re-run only the arbiter on those threads in the same sprint. The retro adds a `needs-info` column and a `needsInfo` trend total; history entries from before it compare as n/a. A canary ruled `needs-info` counts as caught.
- An optional `effort` field on a ruling (`small`, `medium` or `large`), validated when present (anything else rejects the ruling) and shown beside the ruling in `board.md`. Rulings without it stay valid. The arbiter persona is told to set it on every accept.

## [0.5.0] - 2026-12-01

### Added

- `retro` gains a `Yield` section (in `retro.md` and on the console) that says whether more sprints on the same code still pay off. Each accepted finding (the canary excluded) is classed as churned (its file did not exist at the previous history entry's `head`, is untracked, or its line is inside a hunk of `git diff -U0 <head>`, uncommitted edits included) or unchanged, and the block shows the counts, the ids of the unchanged ones, accepted by severity, not-fixed verdicts, the change against the previous entry (`n/a` without one) and a conservative verdict: `not enough sprints yet` below 3 entries with yield data, `diminishing returns on unchanged code` when none of the last 2 sprints had an accepted finding there, `unchanged code is still yielding` when the latest did, otherwise `no clear signal`, with a caveat that zero can be a shared blind spot and the canary is the sensitivity check. With no previous sprint, no previous head or no git it prints `no previous sprint to compare` or `git unavailable` and classifies nothing.
- Each sprint is one entry in `retro-history.json`, identified by a new `sprintId` (the birth time of its `.reviews` folder, in whole milliseconds), so re-running `retro` after the fix phase updates the sprint's entry instead of adding a second one, even though `board.json` changed. Entries without a `sprintId` (older ones, or filesystems that report no birth time) still replace on an identical board hash, and the previous sprint used by the trend and the Yield block is the nearest earlier entry from a different sprint.
- `retro --agents <N>` (a positive integer, anything else exits 2) records how many agents the sprint spawned and prints the cost per accepted finding. Each `retro-history.json` entry gains an optional `yield` object (`accepted`, `acceptedChurned`, `acceptedUnchanged`, `acceptedBySeverity`, `notFixedVerdicts`, `agents`); older entries without it stay valid, and `retro-metrics.json` gains the same `yield` object as its only new field. The `sprint-review` skill tells the orchestrator to pass it.

## [0.4.0] - 2026-12-01

### Added

- `canary` and `canary-report`: plant one deliberately wrong finding (a real quote with a claim that a guard on another line defeats) under a neutral persona name, then report whether refinement or the arbiter caught it (`caught`), it was accepted or only supported (`missed`), nobody looked (`unexamined`) or it never reached the board (`missing`). `retro` leaves the canary out of the real totals. The `sprint-review` skill gains an optional Phase 1b that tells the orchestrator how to craft the canary and to report the verdict first.
- `retro` appends each sprint to `.reviews/retro-history.json` and prints the change against the previous sprint, labelling challenges, uncorroborated findings, rejected posts, verified fixes and the canary as `better`, `worse` or `same`.

### Changed

- The retro trend compares `uncorroborated` and `challenges` as shares of the sprint's findings (printed as `14/30 (47%) -> 10/18 (56%)`), so a smaller sprint no longer reads as better. `fixesVerified` is compared as the share of attempted fixes that ended verified (`11/12 (92%) -> 3/3 (100%)`), and the fix lines are labelled only when both sprints had a fix phase, otherwise `n/a (no fix phase)`. Retro proposals that change the shared `_common.md` rules use `persona: "common"` (accepted only with that file). Older history entries without the fields compare as n/a.
- The canary reset is documented in the README and the `sprint-review` skill: `.reviews/.canary.json` is never cleared, so archive `.reviews/` (move it outside the repo; never delete it) and copy `retro-history.json` forward before planting again. The README now lists the four `canary-report` verdicts and their exit codes.
- Persona prompts, from the second retro: refinement replies must go at least half to findings nobody has replied to yet, and a duplicate of your own finding is supported rather than refiled; BA ranks findings by harm and files at most one finding per document for sentence-level mismatches; security leaves harm that only the tool's own user can cause to reliability; QA looks first for the input that makes a new detector or canary expose itself.
- `sprint-review` skill: the canary difficulty should vary between sprints (a guard in a different file is the harder version), and a rule never to delete `.reviews/` or recurse into a folder the orchestrator did not create, and to work around a defect in the pipeline's own commands from a scratch copy instead of editing code mid-sprint.

### Fixed

- Every test file now removes the temporary directories and marker files it creates (a shared `test/helpers/tmp.ts`, used from an `after` hook); a full run leaves nothing behind in the temp folder, where the older tests had left about 20,000 directories.
- The canary: its narrative no longer says it is a canary (it leaked into the planted persona's `findings.json` and `report.md`); an accepted ruling now beats any challenge, so a canary the arbiter accepted reports `missed`; planting refuses when the persona folder already holds any file and on rejection removes only what it created.

## [0.3.1] - 2026-12-01

### Changed

- Persona prompts, from the six proposals approved in the retro:
  - `developer`: a regression test must fail on an assertion about the behaviour in the finding (not on an import or syntax error) and the failing assertion is quoted; source, test and docs files are edited only with the Edit or Write tools, never heredocs or `sed`, with a control-byte check after every edit; choose anchors on lines later fixes are unlikely to rewrite and re-check earlier entries when editing an anchored file; run `board` as the last action and fix any `REJECTED developer` entry.
  - Common persona rules: validate your own `replies.json` (valid JSON, no `REJECTED <persona>` line) before finishing; reply to `uncorroborated` findings first; a fix verifier must try to defeat the fix with real probes through the real entry point and report them.
- The `sprint-review` skill points the verify step at the new "When asked to verify a fix" section.
- The README now describes the cross-check step, the ruling rules and the `board` exit code, the shape and path checks, and the pi variant's output protections; this changelog was added. The README test now checks the Cross-check bullet for the `--semgrep-config` network and metrics caveat.

### Fixed

- The accepted-posts ledger (`.reviews/accepted.json`) now covers fix entries as well as replies and rulings, so an unchanged `fixes.json` entry keeps its anchors when later work rewrites the anchored line, while an edited or new anchor still needs real evidence.

## [0.3.0] - 2026-12-01

### Added

- The clone can live anywhere. Skills and personas refer to it as `<riker>`, resolved from `RIKER_HOME` or from the real path of the linked skill folder. The `retro` default personas directory is found relative to `cli.ts`.
- Tests for the analyser runner (`runTools`) and the CLI `crosscheck` command, with fake tools; tests that no hard-coded clone path remains in the README or skills.

### Changed

- Anchors, counter-traces and other file references are checked against real paths: symlinks and junctions are followed, so they cannot reach outside the repo, and over-long paths are rejected with the same message as any other outside path.

## [0.2.4] - 2026-12-01

### Fixed

- The pi store refuses to write through a symlink or junction, or outside the repo.
- A draft with the wrong top-level shape (`findings`, `narrative` or `previous`) fails with a clear message.
- `crosscheck` records the commit it ran on; `board` warns when the result is from an older commit and says when no tool that ran covers the file type.
- `retro` no longer resolves prototype keys such as `__proto__` and `constructor` as persona or metric names.
- The security skills cannot be launched by a model on its own (`disable-model-invocation`); the `sprint-task` agent count is stated up front.

## [0.2.3] - 2026-12-01

### Fixed

- The board validates the shape of each finding and rejects entries nested too deeply; rendering tolerates non-string values.
- File names that begin with `..` (such as `..foo.go`) are no longer treated as leaving the repo.
- The own-anchor check for counter-traces is case-insensitive on Windows.
- A disputed high-severity finding is no longer reported twice as needing a ruling.

## [0.2.2] - 2026-12-01

### Added

- `board` exits non-zero while a thread is `NEEDS-RULING` (every high finding and every uncorroborated medium or higher).

### Fixed

- Persona files that cannot be read, are not valid JSON, or are not a JSON object are reported as rejections instead of being dropped.
- Finding titles must be unique per persona, because thread ids are `persona:title`.
- Counter-trace references must stay inside the repo.

## [0.2.1] - 2026-12-01

### Fixed

- Tools and git are invoked safely: found on `PATH` outside the reviewed repo, run by absolute path, with repo-controlled hooks, filters and pagers neutralised.
- A whitespace regex in the baseline comparison that matched the letter `s`.
- A hard-coded path in the README.

## [0.2.0] - 2026-12-01

### Added

- Adversarial rigour: a `challenge` needs a counter-trace of real `file:line` references; a finding no other persona examined is `uncorroborated`, not agreed; a `fixed` entry needs a `testCommand`, which the orchestrator re-runs against the pre-fix code.
- `crosscheck`: runs semgrep, gosec and bandit when installed, and `board` shows beside each finding whether a tool flagged the same spot.

## [0.1.0] - 2026-11-30

### Added

- The validator: findings must quote their line exactly and give a trace; baselines for reruns.
- Skills for Go, JavaScript and Python security review, and `security-fix`.
- `sprint-review`: reliability, QA, business-analyst and security personas, refinement, an arbiter, a fix phase and a retro, merged into `.reviews/board.md`.
- `sprint-task`: planner, arbiter, developer and QA acceptance flow, validated by `tasks`.
- The tree snapshot and check, so findings made on changed code are flagged.
- A variant for the pi coding agent.
