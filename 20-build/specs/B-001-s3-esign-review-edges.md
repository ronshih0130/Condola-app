# B001 S3 e-sign review corrections

Spec-Change: hub `07-brand/brand-3.0-1113/stories.md` Round 15 wording, Round 22 MGT-158-AC24 / MGT-159-AC6; `screens.md` R3-SIGN, R15-SIGN-HALT/ME/LEGACY, R18-SIGN-WAITJOIN; `tone-formal-r16.md`.

This local edge-case addendum records the executor's authorized corrections; no new product transitions or copy.

- Given any refused action, return a stable reason code. Map open signing, missing tenant/owner, ineligible company signer, deadline cap and resend limits to the approved sentence. Unknown failures use 「沒有存成功，請再試一次。」, never internal error text.
- Given unknown identity/device/halting actor, omit the unsupported fact. Prefer the signature's recorded user agent over its session identifier. Without a built staff 3.0 signing page, omit 前往簽署.
- Given both e-sign and paper admission, compose one 簽約 card. The send form's paper action opens the existing upload dialog; an admin can void a halted signing with the approved reason prefilled before uploading. Keep paper history.
- Given e-sign admission but paper OFF, retain the existing v2 paper upload and signed-PDF display, suppress only legacy click-sign controls. No new legacy copy.
- Given paper read failure, retain the e-sign panel with a read failure, but expose no paper write action.
- Given self-managing owner, reject any pair other than company/tenant or any company signer other than the signup admin, both before invitations and in the locked send transaction.
- Dates use paper helpers, org timezone and calendar. Locale resolves through the e-sign lane; unapproved English falls back to zh-TW. Invite controls are inline, without repeating the existing invitation cards.

Verification: regression rendering / handler / action tests, paper-contract unit tests, typecheck and changed-file eslint. No network, migrations, commits, or external review in this executor task.

Merge compatibility (TEN-60-AC5 / S3a-mail): the reducer is the sole resend cooldown/cap enforcement and budget writer. Its cooldown refusal carries ceil(remaining milliseconds / 1000) through transaction sanitization to the staff action. Production mail retains sent/unknown/rejected/paused outcomes; legacy delivery-unavailable remains a save failure, while admission unavailability remains 404.

Action-result compatibility: retain main's success/failure union and required `error` on failures, adding the staff `reason` and `retryAfterSeconds` fields. Safe domain denials retain `errors.forbidden`; legacy delivery-unavailable uses `errors.generic`; mail dispatch failures retain the exact main `error`/`emailOutcome` payload. Existing assertions for these two staff action shapes gain the required `error` field without dropping any reason checks.
