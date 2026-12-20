# Owner payment confirmation reminder — 3A

Owner-collector story (Ron 2026-12-18, hub DECISIONS.md lines 4215, 4221 and line-push-v1-strings.md section 3). As the owner collecting rent, I want to know when a tenant reports payment and receive a single follow-up if I have yet to confirm, so that my monthly report reflects receipt.

- **OPR-AC1** Given an owner-collected rent lease, when a tenant submits a payment report through either submission path, then two logical stages are recorded atomically, one due immediately and one due 72 elapsed hours later. Management-collected reports create neither.
- **OPR-AC1_REPORT_TIME** Given an eligible live owner-collected report with LINE gates open, when either tenant submission commits a fresh payment, then the Worker attempts just that report’s first push within the same request including `waitUntil`. It does not wait for delivery or change the report result. No kick runs on replay, edit, staff entry or rollback. If registration is unavailable or HTTP cannot start within eight seconds, leave eligible work to cron. Cron also owns retries, reconciliation and day 3.
- **OPR-AC2** Given the original report time, when 71:59:59 has elapsed, then the follow-up is ineligible. At exactly 72 hours it is eligible. Once the follow-up is completed, no further stage exists. A stale initial stage expires at the follow-up boundary.
- **OPR-AC3** Given an outstanding report, when it is edited through B-117, then its successor inherits the original stage identities and due times. A fresh unrelated report gets its own cycle.
- **OPR-AC4** Given owner or proxy confirmation, rejection, withdrawal, or loss of current collector eligibility, when a stage is considered for delivery, then it is suppressed. An edit must invalidate authorization for the old payment ID. Ownership is checked using the org-local date.
- **OPR-AC5** Given concurrent claims, then only one worker can claim a stage. A definite pre-send failure may release a claim for retry after backoff; uncertain delivery requires reconciliation before a new attempt. Final authorization checks the current report and recipient. Provider deduplication uses the stable stage ID.
- **OPR-AC6** Given an unrelated org or an unprivileged caller, then no private schedule data or claim authority is exposed. The rollout is default OFF and no historical report is backfilled.

Approved P52 copy for 3B:

- 「{物件} {月} 月租金 NT${金額}，租客回報已繳，請確認是否已收到。」
- 「{物件} {月} 月租金 NT${金額} 尚待你確認是否已收到。」

3B delivery edge cases (architect review of 5ba87605, Ron's binding choices):

- **OPR-AC1/AC2** Given a pending report, when its oldest-bill-first allocation would touch any invoice with a non-rent line, more than one billing month, or an unknown billing month, then finish the due stage suppressed. Mixed and non-rent wording, like multi-month wording, remains pending Ron's decision.
- **OPR-AC1/AC2** Given a property label containing personal-data patterns (six or more consecutive digits, a Taiwan ID or an email address), then finish the stage suppressed once and never interpolate that label. Use only the short property display label, with no address or contact details (F15).
- **OPR-AC4/AC5, PLT-55-AC8** Given a pending stage, when transport credentials are resolved, then recheck the current flags, collector, payment, preferences, recipient and message inputs before starting the HTTP request. A revocation during credential lookup prevents the push and finishes the stage suppressed.
- **OPR-AC6** Given mismatched org, payment, claim or owner scope, then context, reservation and completion gateways deny access without changing either the stage or the shared quota counters.

3B delivery edge cases (Claude review of a4e7b7fc, Ron's 2026-12-19 fix brief):

- **OPR-AC5** Given credential resolution is missing, invalid, throws or exceeds its deadline, then release the claim as `pre_send_failure` and retry after five minutes. A closed live switch remains terminal for an admitted claim. HTTP 429 and 5xx are definite non-acceptance for OPR: release both quota counters, defer five minutes and keep the same stage retry key.
- **OPR-AC4/AC5** Given an uncertain HTTP outcome, retain the claim and both quota holds. On a subsequent runner pass at or after the 24-hour LINE retry-key window, release the hold and suppress that stage to avoid a possible duplicate. When a report closes after a recorded unknown outcome, release its hold during closure, with the next runner pass as a fallback if quota settlement fails. A closed report with an abandoned in-flight hold is eligible for release after five minutes. An accepted response that settles before reconciliation still consumes quota even if the report closed during transport. Reconciliation is bounded by the lane's existing batch limit and deadline, includes closed stages, and never reopens them.
- **OPR-AC5** Given an expired unknown hold, when a second worker skips the locked stage and tries to claim it while the first reconciles, then the first releases both counters exactly once and suppresses the stage. The second receives no claim. Neither worker sends again. On the reconcile and runner paths, settlement must not need a conflicting payment lock after taking the stage lock. The payment-close trigger and the runner's same-transaction denial still re-check the payment FKs, which is safe only because those callers already hold the payment row.
- **OPR-AC5** Given the org budget is missing or exhausted, or the shared channel monthly cap is reached, then defer the stage for five minutes with no reservation. A stale initial stage still expires at the day-3 boundary.
- **OPR-AC1/AC2, F15** Given a property label containing an Arabic digit and any of 路、街、段、巷、弄、號、樓 (including fullwidth digits after normalization), then suppress the stage and log the same fixed diagnostic once. A non-TWD payment also remains suppressed.
- **OPR-AC5** Given the OPR lane's due lookup or per-org runner throws, log a fixed diagnostic and continue the B-137 run for the other lanes and organizations.

### F14 / Round 53 AC14 and OPR-AC1, AC2, AC5

The first-release LINE policy applies to the private schedule too. The owner events for `reported` and `day3` are `owner_receipt_confirmation_requested` and `owner_receipt_confirmation_reminder`. [F14](../privacy/f14-line-allowlist.md) admits both only for the owner persona in the dedicated OPR lane. Shared LINE and Email fallback remain closed to both.

Given a due stage whose owner event is denied, when the OPR worker claims it, then it records terminal `suppressed` with reason `first_release_event_denied` before reading delivery context, resolving a recipient, preparing credentials or reserving quota. Replays cannot send or trigger Email. Previously held attempts still undergo reconciliation. The delivery cases above require admission of the exact event and owner persona.

3B owns event/context, preference and LINE binding checks, copy, deep link and transport reconciliation. 3C owns scheduling. Actual delivery and activation require separate approval.

The database uses clock_timestamp() as its authoritative report and claim clock, stored as timestamptz. Adding interval '72 hours' advances absolute elapsed time even across daylight-saving transitions.
