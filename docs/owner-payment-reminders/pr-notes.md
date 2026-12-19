# OPR 3B architect review follow-up

Review base `5ba87605`. Local changes pending integration and review.

Spec-Change: `docs/owner-payment-reminders/story.md` (OPR-AC1–AC6, PLT-55-AC8 and Ron's review binding choices).

- Resolve the live channel credential first, then reserve quota through the existing final authorization gateway and submit the prepared request. Both stages use this ordering. The live adapter also rechecks process switches before HTTP.
- F15: the existing property display name is the only available short label on this branch. Reject personal-data patterns and unsafe formatting, record one fixed diagnostic per suppressed stage, and keep addresses and contact data out of copy.
- Eligible allocations must touch rent-only invoices from one billing month. Mixed/non-rent and multi-month wording remain pending Ron's decision.
- **F14 activation dependency:** no centralized first-release persona/event allowlist exists on this branch. Integrate both `reported` and `day3` owner reminder stages with the F14 lane before activation (TODO at the transport call).
- Add the quota consistency CHECK as `NOT VALID`, then validate it in a separate transaction within the unmerged migration.
- Exercise wrong-org, unrelated same-org owner claim/context, and authenticated unrelated owner ACL denials. Assert unchanged stage records, org budgets and channel usage, including an existing quota hold.

## Verification

Focused pure unit files passed using `node --import tsx --test <file>` individually, 42 tests total (`live-transport.test.ts` 31, `push-runner.test.ts` 6, `transport.test.ts` 2, `owner-payment-reminders.test.ts` 3). Targeted ESLint and `git diff --check` passed. The ordinary live-switch revocation regression was observed failing on the original implementation before the fix. DB integration tests, DB red-on-base, typecheck and the full unit suite are pending integration verification per Ron's run scope.

Updated integration red-on-base expectation (failure assertion messages):

```text
OPR_SEND_FIRST_STAGE expected one owner push|OPR_CREDENTIAL_REVOCATION:|OPR_UNSAFE_PROPERTY:|OPR_NON_RENT:
```

Use `src/server/owner-payment-reminder-send.integration.test.ts` with the repo DB proof wrapper when authorized to run DB tests. The live adapter's pure regression expectation is `B137_CREDENTIAL_GATE: revoked live switch still admitted a push` in `src/server/line/live-transport.test.ts`.
