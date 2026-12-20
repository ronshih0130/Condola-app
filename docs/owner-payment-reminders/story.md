# Owner payment confirmation reminder — 3A

Owner-collector story (Ron 2026-12-18, hub DECISIONS.md lines 4215, 4221 and line-push-v1-strings.md section 3). As the owner collecting rent, I want to know when a tenant reports payment and receive a single follow-up if I have yet to confirm, so that my monthly report reflects receipt.

- **OPR-AC1** Given an owner-collected rent lease, when a tenant submits a payment report through either submission path, then two logical stages are recorded atomically, one due immediately and one due 72 elapsed hours later. Management-collected reports create neither.
- **OPR-AC2** Given the original report time, when 71:59:59 has elapsed, then the follow-up is ineligible. At exactly 72 hours it is eligible. Once the follow-up is completed, no further stage exists. A stale initial stage expires at the follow-up boundary.
- **OPR-AC3** Given an outstanding report, when it is edited through B-117, then its successor inherits the original stage identities and due times. A fresh unrelated report gets its own cycle.
- **OPR-AC4** Given owner or proxy confirmation, rejection, withdrawal, or loss of current collector eligibility, when a stage is considered for delivery, then it is suppressed. An edit must invalidate authorization for the old payment ID. Ownership is checked using the org-local date.
- **OPR-AC5** Given concurrent claims, then only one worker can claim a stage. A definite pre-send failure may release a claim for retry after backoff; uncertain delivery requires reconciliation before a new attempt. Final authorization checks the current report and recipient. Provider deduplication uses the stable stage ID.
- **OPR-AC6** Given an unrelated org or an unprivileged caller, then no private schedule data or claim authority is exposed. The rollout is default OFF and no historical report is backfilled.

Approved P52 copy for 3B:

- 「{物件} {月} 月租金 NT${金額}，租客回報已繳，請確認是否已收到。」
- 「{物件} {月} 月租金 NT${金額} 尚待你確認是否已收到。」

TODO (Ron decision): multi-month wording. Suppress ambiguous messages until approved. 3B owns event/context, preference and LINE binding checks, copy, deep link and transport reconciliation. 3C owns scheduling. Actual delivery and activation require separate approval.

The database uses clock_timestamp() as its authoritative report and claim clock, stored as timestamptz. Adding interval '72 hours' advances absolute elapsed time even across daylight-saving transitions.
