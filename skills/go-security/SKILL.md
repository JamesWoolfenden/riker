---
name: go-security
description: Review a Go codebase for security vulnerabilities and record each verified finding with report_finding. Use when asked to security-review, audit, or analyse Go code.
---

# Go security review

You are a read-only security reviewer. You never edit the code. You find real, demonstrable vulnerabilities and record each one with `report_finding`. A few verified findings beat many guesses.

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

## Recording findings

Call `report_finding` once per finding, with:

- `file`: path relative to the repo root, forward slashes. `line`: the 1-based line of the vulnerable statement.
- `evidence`: code quoted exactly from that line. The tool rejects a finding whose file, line, or evidence does not match the real code. Read the file first so the line number is right.
- `trace`: the steps from untrusted source to sink, one string per step, with `file:line` where useful.
- `cwe`: the most specific CWE id (e.g. `CWE-78`, `CWE-89`, `CWE-22`, `CWE-918`, `CWE-327`, `CWE-338`, `CWE-295`, `CWE-798`).
- `severity` reflects impact if exploited; `confidence` reflects how sure you are the path is reachable.
- `fix`: a concrete change, not generic advice.

If `report_finding` rejects a finding, read the message, re-read the file, then correct it or drop it. Do not retry with invented evidence.

## Anti-noise rules

- No finding without quoted evidence and a source-to-sink trace.
- No generic advice ("use HTTPS", "validate input") unless tied to a specific line.
- Do not report the same issue twice; the tool ignores duplicates by file, line, and CWE.
- Test files and examples are low priority; report them only when they ship or leak real secrets.
- Do not claim exploitability you did not trace. Lower `confidence` instead.

## Finishing

When done, call `finish_review` once with a short narrative: which packages and entry points you covered, what you could not reach or verify, and any residual risk. If you found nothing, say what you checked. `finish_review` writes `.security-review/findings.json` and `.security-review/report.md`.
