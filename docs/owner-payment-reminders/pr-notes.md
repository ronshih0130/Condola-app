# OPR 3B architect review follow-up

Review base `5ba87605`. Local changes pending integration and review.

Spec-Change: `docs/owner-payment-reminders/story.md` (OPR-AC1–AC6, PLT-55-AC8 and Ron's review binding choices).

- Resolve the live channel credential first, then reserve quota through the existing final authorization gateway and submit the prepared request. Both stages use this ordering. The live adapter also rechecks process switches before HTTP.
- F15: the existing property display name is the only available short label on this branch. Reject personal-data patterns and unsafe formatting, record one fixed diagnostic per suppressed stage, and keep addresses and contact data out of copy.
- Eligible allocations must touch rent-only invoices from one billing month. Mixed/non-rent and multi-month wording remain pending Ron's decision.
- **F14 activation dependency after integration.** Both `reported` and `day3` now check the [first-release policy](../privacy/f14-line-allowlist.md). The provisional owner events remain disabled. A due claim closes with `first_release_event_denied` even if the product and transport switches are on. The captured delivery tests use a test-only admission fixture. Separate tests exercise both denials with the real policy.
- Add the quota consistency CHECK as `NOT VALID`, then validate it in a separate transaction within the unmerged migration.
- Exercise wrong-org, unrelated same-org owner claim/context, and authenticated unrelated owner ACL denials. Assert unchanged stage records, org budgets and channel usage, including an existing quota hold.

## Verification

Focused pure unit files passed using `node --import tsx --test <file>` individually, 42 tests total (`live-transport.test.ts` 31, `push-runner.test.ts` 6, `transport.test.ts` 2, `owner-payment-reminders.test.ts` 3). Targeted ESLint and `git diff --check` passed. The ordinary live-switch revocation regression was observed failing on the original implementation before the fix. DB integration tests, DB red-on-base, typecheck and the full unit suite are pending integration verification per Ron's run scope.

Updated integration red-on-base expectation (failure assertion messages):

```text
OPR_SEND_FIRST_STAGE expected one owner push|OPR_CREDENTIAL_REVOCATION:|OPR_UNSAFE_PROPERTY:|OPR_NON_RENT:
```

Use `src/server/owner-payment-reminder-send.integration.test.ts` with the repo DB proof wrapper when authorized to run DB tests. The live adapter's pure regression expectation is `B137_CREDENTIAL_GATE: revoked live switch still admitted a push` in `src/server/line/live-transport.test.ts`.

## Claude review follow-up on a4e7b7fc (2026-12-19)

Spec-Change: docs/owner-payment-reminders/story.md (OPR-AC1/AC2/AC4/AC5, F15 and Ron's review fix brief).

- MED-1: prepared transport distinguishes a terminal gate refusal from missing, invalid, throwing or timed-out credentials. OPR defers credential errors for five minutes without reserving quota or starting HTTP.
- MED-2: 429 and 5xx are retryable outcomes for OPR. Release both quota counters and retry the stable stage ID after five minutes. Existing B-033 lanes retain their existing unknown/retry behavior. For an unknown HTTP result, record the hold as unknown and reconcile it at 24 hours, releasing quota and terminating the stage because a new push could duplicate an earlier acceptance. A confirmed/rejected/otherwise closed report with a recorded unknown hold releases the hold during closure, even when OPR is disabled. A quota cleanup failure leaves the closed hold for the next admitted runner pass. An in-flight accepted result still settles as used quota, an in-flight timeout after closure releases the hold, and an abandoned closed hold is eligible for release after five minutes. The scoped reconciliation gateway locks the hold, uses its stored channel/month and preserves closed payment state. New sends remain gated.
- LOW: address-like property names suppress with the existing fixed diagnostic. Missing/exhausted org budget and monthly OA cap defer. OPR due discovery is isolated and runs after the other lanes. A failed per-org run logs a fixed diagnostic and continues. Add a USD integration fixture proving both stages are suppressed.

### Verification

The final four focused unit files (`live-transport.test.ts`, `push-runner.test.ts`, `transport.test.ts`, `owner-payment-reminders.test.ts`) passed 52/52. Temporarily using the four original production files from `a4e7b7fc` in the same worktree with the final tests yielded 15 failures (37/52 passed). The fixed production files were restored and the same 52 tests passed again. The committed-SHA `red-on-base.mjs` wrapper requires a committed fix and separate worktrees, so this was a local red/green run under Ron's no-commit, single-worktree instructions.

Unit red-on-base expectation against `a4e7b7fc` (failure-only regex):

```text
OPR_PREPARE_RESULT:|OPR_HTTP_CLASSIFICATION:|OPR_ADDRESS_LABEL:|OPR_LANE_ISOLATION:|OPR_RUNNER_OUTCOME:
```

DB integration red-on-base expectation against `a4e7b7fc`, pending authorized DB execution:

```text
OPR_CREDENTIAL_RETRY:|OPR_HTTP_RETRY:|OPR_UNKNOWN_RETRY:|OPR_UNKNOWN_EXPIRY:|OPR_CLOSED_HOLD:|OPR_QUOTA_DEFER:|OPR_UNSAFE_PROPERTY:
```

Typecheck, targeted ESLint and `git diff --check` passed. The full `npm run test:unit` ran all five chunks and 490 files, with 5,539 tests, 5,391 passed, 147 failed and one skipped. All OPR/transport/runner unit files passed. The 34 failing files have the same causes as the earlier full run: the existing syntax error at `scripts/write-pr-migrations.mjs:1041` (also reproduced by `git show a4e7b7fc:scripts/write-pr-migrations.mjs | node --input-type=module --check`), sandbox denial of loopback/tsx IPC (`EPERM`), and sandbox denial of Chromium's Mach port registration (`Permission denied (1100)`, reported by mounted tests as `LPQ-77`). The full gate remains red.

DB tests and migration application were intentionally not run in this session per Ron. The new integration cases cover credential exception and deadline recovery, 429/503 stable-key retries, actual timeout, expiry and concurrent reconciliation, flag-off cleanup, closed and abandoned holds (including quota contention during payment confirmation), cross-org denial, all three quota deferrals, address and non-TWD suppression.
