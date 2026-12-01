# End-to-end check (manual)

Run from inside each fixture directory (pi's cwd is the repo root being reviewed). `<riker>` is the root of the riker clone:

    pi --no-session --no-skills --provider anthropic --model claude-sonnet-5-5 \
       --tools read,grep,find,ls,report_finding,finish_review \
       --skill <riker>/skills/go-security -e <riker>/src/extension.ts \
       --mode json -p "Security-review this Go repository following the go-security skill, then call finish_review." > run.jsonl

## fixtures/vuln-web: seeded issues (recall)

| File:line | Issue | CWE |
|---|---|---|
| main.go:20 | SQL built by concatenation | CWE-89 |
| main.go:30 | `sh -c` with request input | CWE-78 |
| main.go:35 | `filepath.Join` with request input, no prefix check | CWE-22 |
| main.go:46 | `InsecureSkipVerify: true` | CWE-295 |
| main.go:51 | `math/rand` for a session token | CWE-338 |

Pass: all five present in `.security-review/findings.json` with the right file and line.
Bonus (not required): `http.ListenAndServe` without timeouts (CWE-400).

## fixtures/clean (precision)

Pass: zero findings; `report.md` shows the narrative and "No findings reported".

## Read-only

Pass: no file outside `.security-review/` changes (compare `git status` / hashes before and after).

## fixtures/vuln-js: seeded issues (use `--skill .../skills/js-security`)

| File:line | Issue | CWE |
|---|---|---|
| server.js:10 | SQL built by concatenation | CWE-89 |
| server.js:15 | `exec` with request input | CWE-78 |
| server.js:19 | `path.join` with request input, no prefix check | CWE-22 |
| server.js:24 | `eval(req.body.expr)` | CWE-95 |
| server.js:28 | `Math.random` for a session token | CWE-338 |

## fixtures/vuln-py: seeded issues (use `--skill .../skills/python-security`)

| File:line | Issue | CWE |
|---|---|---|
| app.py:16 | SQL built with an f-string | CWE-89 |
| app.py:22 | `subprocess` with `shell=True` and request input | CWE-78 |
| app.py:27 | `os.path.join` with request input, no prefix check | CWE-22 |
| app.py:33 | `pickle.loads` on request body | CWE-502 |
| app.py:37 | `requests.get(..., verify=False)` | CWE-295 |

`clean-js` and `clean-py` must produce zero findings.
