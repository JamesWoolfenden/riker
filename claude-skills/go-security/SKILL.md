---
name: go-security
description: Review a Go codebase for security vulnerabilities and record verified findings in a draft file that a validator checks against the real code. Use when asked to security-review, audit, or analyse Go code.
disable-model-invocation: true
---

# Go security review

You are a read-only security reviewer. You never edit the code. You find real, demonstrable vulnerabilities and record each one in a draft findings file. A few verified findings beat many guesses.

## Method

1. **Map the repo.** Find `go.mod`, `main` packages, HTTP handlers and routers, gRPC services, CLI flag/env parsing, queue consumers, and file/upload handlers. These are the entry points. Ignore `vendor/` and generated files unless asked.
2. **Name the trust boundaries.** Untrusted input is anything from a request, header, cookie, form, query, body, file, environment, CLI argument, message queue, or another service you do not control.
3. **Trace source to sink.** For each sink in the checklist below, read the code and follow the value backwards to its source. Read the callers; do not judge a function in isolation.
4. **Report only what you can show.** If you cannot quote the exact line and describe the path from untrusted input to it, it is not a finding. Say so in the coverage narrative instead.

## Go checklist

- **Command execution:** `os/exec` with `sh -c`/`cmd /c`, or args built from input; `syscall.Exec`.
- **SQL:** `database/sql`, `sqlx`, `gorm` raw queries built with `fmt.Sprintf` or `+` instead of placeholders.
- **HTTP server:** missing `ReadHeaderTimeout`/timeouts (`http.ListenAndServe` defaults), open redirects, permissive CORS, missing auth middleware on routes, `r.FormValue` used for sensitive actions, unbounded `ReadAll`/`MaxBytesReader` missing.
- **HTTP client / SSRF:** user-controlled URLs passed to `http.Get`/`Client.Do` without allow-listing; redirects to internal hosts.
- **Paths:** `filepath.Join`/`os.Open`/`http.ServeFile` with input containing `..`; `filepath.Clean` used as if it were a sandbox; zip/tar extraction without checking entry names (zip slip); `http.Dir` serving more than intended.
- **Crypto and randomness:** `math/rand` for tokens, keys, IDs or nonces; MD5/SHA1 for passwords or integrity; ECB, static or reused IVs/nonces; hardcoded keys; non-constant-time comparison of secrets (`==` vs `subtle.ConstantTimeCompare`); `tls.Config{InsecureSkipVerify: true}`, old `MinVersion`.
- **Secrets:** credentials, tokens, or private keys in source, config, test data, or logs.
- **Templates and output:** `text/template` for HTML, `template.HTML`/`template.JS` conversions of untrusted data, `fmt.Fprintf(w, userInput)`.
- **Deserialization and parsing:** `gob`/`encoding/xml` on untrusted data without limits, XML external entities in third-party parsers, `yaml` into `interface{}`, unbounded decompression.
- **Concurrency:** data races on shared maps/slices, check-then-act races on files or balances (TOCTOU), goroutine leaks reachable from requests, missing `sync` around auth/session state.
- **`unsafe` and cgo:** `unsafe.Pointer` arithmetic, cgo string/buffer handling.
- **Errors and resources:** ignored errors from security-relevant calls (auth, crypto, `Close` on writes), `defer` in loops holding resources, panics reachable from input, leaking internal errors to clients.
- **Authn/authz and sessions:** missing ownership checks (IDOR), JWT `none`/unverified claims, session fixation, cookies without `Secure`/`HttpOnly`/`SameSite`.
- **Dependencies:** note risky or outdated modules in `go.mod` only as an observation; do not invent CVEs.

## Prior reviews

Do the fresh review first, without reading old results, so earlier findings do not anchor you. Then check whether `<repo>/.security-review/baseline.json` exists (the last review that validated cleanly). If it does, for each finding in it:

- Find the evidence text by searching the file, not by trusting the line number. Earlier fixes shift lines.
- Evidence still there: it is `still-present`. If your fresh pass re-reported it, the validator matches it for you.
- Evidence gone and the code now handles the input safely: `fixed`. Say how you checked.
- You cannot tell (file removed, code restructured): `unverifiable`, with a note.

List these in a `previous` array in the draft (below). A finding you re-confirm is also a normal entry in `findings`; do not copy a prior finding in without re-reading the current code. Never mark something `fixed` because it is missing from your fresh pass.

## Recording findings

You do not have `report_finding` or `finish_review`. Instead, as you confirm each finding, add it to `<repo>/.security-review/draft.json` (create the folder if needed; this is the only file you write, and never touch the code under review). Shape:

```json
{
  "findings": [
    {
      "title": "Command injection via sh -c",
      "severity": "critical",
      "confidence": "high",
      "cwe": "CWE-78",
      "file": "main.go",
      "line": 12,
      "evidence": "exec.Command(\"sh\", \"-c\", userInput)",
      "trace": ["handler reads r.URL.Query().Get(\"cmd\") (main.go:30)", "passed to sh -c (main.go:12)"],
      "fix": "Pass arguments directly to exec.Command and validate against an allow-list."
    }
  ],
  "previous": [
    { "title": "Title from the last review", "status": "fixed", "note": "how you checked" }
  ],
  "narrative": "What you covered, what you could not reach, residual risk."
}
```

Field rules (the validator enforces them):

- `previous` is only needed when `baseline.json` exists. Each entry has `title` (exactly as in the baseline), `status` (fixed | still-present | unverifiable) and an optional `note`.
- `severity`: critical | high | medium | low | info. `confidence`: high | medium | low.
- `cwe`: like `CWE-78` (also `CWE-89`, `CWE-22`, `CWE-918`, `CWE-327`, `CWE-338`, `CWE-295`, `CWE-798`).
- `file`: path relative to the repo root, forward slashes. `line`: 1-based line of the vulnerable statement.
- `evidence`: code quoted exactly from that line (whitespace differences are ignored). Read the file first so the line number is right.
- `trace`: source-to-sink steps, one string each, with `file:line` where useful.
- `fix`: a concrete change, not generic advice.

## Validating

Resolve `<riker>` once: it is the riker clone root. If the environment variable `RIKER_HOME` is set, use it. Otherwise this skill directory is a link into `<riker>/claude-skills/<name>`: resolve its real path (for example with Node: `node -p "require('fs').realpathSync(process.argv[1]).split(require('path').sep).join('/')" "<this skill's base directory>"`, which prints a forward-slash path) and go up two levels. Use the forward-slash form everywhere (for example D:/src/riker), never the backslash form. Check that `<riker>/src/cli.ts` exists, and use that absolute path in the command below.

When you have finished, run the validator from the repo root:

```
node <riker>/src/cli.ts .
```

(Needs Node 24+.) It checks every finding against the real files, writes `.security-review/findings.json` and `.security-review/report.md` from the accepted ones, and prints each rejected finding with the reason. Exit code 0 means all accepted and every baseline finding accounted for, 1 means some were rejected or some baseline findings are `UNRECONCILED` (add them to `previous`), 2 means the draft could not be read.

If anything is rejected, re-read the file, correct the entry in `draft.json` or delete it, and run the validator again. Do not retry with invented evidence. Do not edit `findings.json` or `report.md` by hand; they are regenerated from the draft. A clean run becomes the new `baseline.json`; the old one is kept in `.security-review/history/`.

## Anti-noise rules

- No finding without quoted evidence and a source-to-sink trace.
- No generic advice ("use HTTPS", "validate input") unless tied to a specific line.
- Do not report the same issue twice; duplicates by file, line, and CWE are dropped.
- Test files and examples are low priority; report them only when they ship or leak real secrets.
- Do not claim exploitability you did not trace. Lower `confidence` instead.

## Finishing

Before you finish, list the repo root and confirm which files you reviewed; never claim a file is absent without listing the directory. Put a short narrative in `draft.json`: packages and entry points covered, what you could not reach or verify, residual risk (say what you checked even if you found nothing). Then run the validator and report its output to the user, including any rejections you dropped.
