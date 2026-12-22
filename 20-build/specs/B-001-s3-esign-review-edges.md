# B001 S3 e-sign review corrections

Spec-Change: hub `07-brand/brand-3.0-1113/stories.md` Round 15 wording, Round 22 MGT-158-AC24 / MGT-159-AC6; `screens.md` R3-SIGN, R15-SIGN-HALT/ME/LEGACY, R18-SIGN-WAITJOIN; `tone-formal-r16.md`.

This addendum records the signing and paper contract edge cases from the adopted stories.

- Given any refused action, return a stable reason code. Map open signing, missing tenant/owner, ineligible company signer, deadline cap and resend limits to the approved sentence. Unknown failures use 「沒有存成功，請再試一次。」, never internal error text.
- Given unknown identity/device/halting actor, omit the unsupported fact. Prefer the signature's recorded user agent over its session identifier. Without a built staff 3.0 signing page, omit 前往簽署.
- Given both e-sign and paper admission, compose one 簽約 card. The send form's paper action opens the existing upload dialog; an admin can void a halted signing with the approved reason prefilled before uploading. Keep paper history.
- Given e-sign admission but paper OFF, retain the existing v2 paper upload and signed-PDF display, suppress only legacy click-sign controls. No new legacy copy.
- MGT-191-AC5. Given an unsigned lease with paper enabled and no open signing, show 「送出簽署」 and 「改用紙本：上傳已簽署的租約」 when in-app signing is on. When off, show 「尚未簽約。」 and the solid 「上傳已簽署的紙本租約」 button. If signing state is unreadable, show 「目前無法載入，請再試一次。」 and a 「再試一次」 button without offering upload or a new signing. Never show an empty 簽約 heading. Use the e-sign lane for these labels in both locales.
- MGT-158-AC5/10/11/25/26. Given an admitted staff paper read, decide from all signing versions for this organization and lease, even with online signing off. A wizard lease marked `sent` alone is eligible regardless of tenant join. Unexpired draft, sent and partially signed versions (including halted) require void first. Expiry or void releases the block. Completed versions, live paper, legacy PDFs, fully signed, cancelled and archived leases block upload. Preserve the gateway's ended-lease filing and imported-lease rules.
- MGT-158-AC28. Given a signed paper contract, recording it never requires ID photos, regardless of id_sign_gate_v2, collect_id or require_id_before_sign. In-app signing keeps its ID rule. Recording activates an unsigned wizard lease and issues one move-in bill, closing MGT-188 correction and MGT-190 cancellation. A failed upload still shows the online signing refusal for `open` and the signed-lease message for `signed`.
- Given self-managing owner, reject any pair other than company/tenant or any company signer other than the signup admin, both before invitations and in the locked send transaction.
- Dates use paper helpers, org timezone and calendar. Locale resolves through the e-sign lane; unapproved English falls back to zh-TW. Invite controls are inline, without repeating the existing invitation cards.

Verification: regression rendering / handler / action tests, paper-contract unit tests, typecheck and changed-file eslint. No network, migrations, commits, or external review in this executor task.

Merge compatibility (TEN-60-AC5 / S3a-mail): the reducer is the sole resend cooldown/cap enforcement and budget writer. Its cooldown refusal carries ceil(remaining milliseconds / 1000) through transaction sanitization to the staff action. Production mail retains sent/unknown/rejected/paused outcomes; legacy delivery-unavailable remains a save failure, while admission unavailability remains 404.

Action-result compatibility: retain main's success/failure union and required `error` on failures, adding the staff `reason` and `retryAfterSeconds` fields. Safe domain denials retain `errors.forbidden`; legacy delivery-unavailable uses `errors.generic`; mail dispatch failures retain the exact main `error`/`emailOutcome` payload. Existing assertions for these two staff action shapes gain the required `error` field without dropping any reason checks.
