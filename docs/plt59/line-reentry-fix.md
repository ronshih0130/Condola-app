# PLT-59 fix PR 1 — re-entry edge cases (CoS Rule-12 GO, 2026-12-06)

Local implementation contract for the measured WebKit 09b–09e1 failures and Bug A; no new copy, invite, handoff or SQL changes.

- Given restored LIFF app selectors, LINE's exact redirect keys (code, state, liffClientId, liffRedirectUri, error, error_description, friendship_status_changed) are inert and discarded; other unknown keys and unresolved liff.state remain rejected.
- Given an authenticated LINE identity, a persona-only selector discovers only that persona's bindings. No binding yields the existing unavailable result. Explicit org, flow, CSRF, session mismatch and scope checks remain in force.
- Given an admitted tenant/owner alias with no org or flow, redirect to canonical /liff with the alias persona; existing scoped and SDK primary redirects retain their handling. Gemini r1 A1: an admitted alias carrying LINE redirect keys retains the URL for SDK initialization, just like an SDK primary redirect. SDK login always returns to canonical /liff, preserving only app selectors and supplying the alias persona when absent.
- Given a logged-in SDK and entry 401 invalid_line_token, logout and login once with a sanitized redirect. A five-minute session-local guard prevents looping; successful entry clears it. Backward clock movement stays inside the retry window; unavailable storage denies retry. Flow entry never retries, ordinary logged-out entry starts login, and manage reauthentication remains unchanged. Other errors never trigger retry.
- While entry is unresolved, render only a neutral loading state. Failed entry reveals existing fallback; no-JS retains existing fallback. Existing successful entry panels are unchanged. Design ruling 12/06: SDK module-load or init failure uses the existing r16 read-failed/retry panel, with a same-origin retry URL stripped of LINE redirect parameters and liff.*; successful stored-flow resume still takes precedence. Entry failures retain their existing fallback.

Verification: base-red/head-green focused unit/VM tests; private WebKit harness promotes the four measured fixes to required passes, leaving only 09a as an expected failure. Database and browser execution belong to Claude.

## Local verification (authoring sandbox)

- Focused red checks: each slice 1–5 reproduced a failing new/updated test before its fix (Node loader used because direct tsx CLI IPC bind is denied).
- Relevant regression suite: 320/320 pass across LINE URL, entry, alias, token/config/webhook/bootstrap, invite UI, flag-OFF, lineage, handoff and local harness isolation tests.
- Full `npm run test:unit`: all 445 files ran; 4,866 tests, 4,740 passed, 125 failed, 1 skipped. Not a green gate. Same failure count as the prior harness-only run: loopback/tsx IPC bind and mounted-browser launch restrictions. Full log: `/tmp/plt59-full-unit.txt` (local only).
- Typecheck passed; full lint 0 errors / 23 warnings in unchanged files; targeted lint clean.
- No DB, dev server, WebKit browser run, commit, push, external review or deployment. Claude must run the private harness, DB suites, and the required non-author review/CI/merge gates. 09a alone remains expected-failing; 09b, 09c, 09d2, 09e1 and Bug A are mandatory assertions before that marker.

Spec-Change: `docs/plt59/line-reentry-fix.md` (local reproduction/edge-case contract; no new feature, state machine or flag).
