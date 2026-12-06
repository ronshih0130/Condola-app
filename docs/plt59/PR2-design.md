# PLT-59 PR 2 design

Spec-Change: approved PLT-59 AC1–AC6/AC8, screens Round 38 and story-b strings 1–21; CoS 2026-12-06 numbers and hub #324 explicit line.binding.v1 checkbox decision. This supersedes PR 1's temporary EXISTING password fallback for confirmed real email only. Same-LINE classification stays unchanged.

Before any code generation or destination lookup: browser/CSRF proof, tenant invite scope, effective plt59_line_join, verified LINE subject, invitation/contact/flow locks, tenant eligibility, auth row lock and CoS branch guard. Destination is the locked confirmed auth.users.email, never input or invite email. Existing accounts with unconfirmed email fail closed. AC8 (Design hub 09f2c220): minted login email and contact bound to another account fail closed with 409 contact_company and only the organization display name; G3 shows 請聯絡{company}。 Other account_mismatch refusals retain the generic line. No binding, code issuance or delivery on these refusals.

Private app.plt59_email_codes holds one row per issuance (hash only), bound to org, invitation, flow, principal and verified subject; timestamps implement a rolling per-account hour budget. The auth row serializes cross-flow sends. A fresh send voids all prior codes for that account. Resend wait is 60 seconds; 5 sends/hour; 10 minute lifetime; five failed email or required TOTP attempts void the challenge. Failure outcomes return from the transaction before throwing HTTP errors so counts/audits commit. Success consumes the challenge and calls the same contact/link/invitation/session transaction as PR 1; errors roll it all back.

CSPRNG randomInt creates six digits. HMAC-SHA256 reuses ESIGN_EMAIL_SECRET (minimum 32 bytes), with a PLT-59-specific domain, random issuance ID and complete binding. timingSafeEqual compares hashes. Neither challenge nor TOTP appears in audit, storage, logs or responses. Audit uses the same email mask as the card. CoS decision A: staging and production use sendMail, with SERVICE_EMAIL reply-to, gated by plt59_line_join. Prod stays OFF until Ron’s prod GO. Delivery is pending, accepted or failed; failed sends void the challenge, audit plt59_email_failure and return 503 line_unavailable. Tests inject a fake sender.

No new SECURITY DEFINER functions or RPCs: service-only table DML in the existing server transaction. RLS enabled, PUBLIC/anon/authenticated privileges explicitly revoked, service_role DML only. Function/RPC inventories remain unchanged; schema tests prove this. Migration classification is non-addOnly because of new constraints and privilege statements.

Expired proof-bound flows render R38-LINE-EXPIRED. Restart clones only the same still-valid invitation scope into a fresh flow, clears verification and restarts LINE sign-in; no invitation token exposed. Existing five-minute flows and flag-OFF behavior remain unchanged.

Validation restrictions: no git, network, database runs or external reviewer. Integration tests are authored for later disposable DB execution. Hub product-map update is pending in its writable lane (outside this worktree); no shipped/acceptance claim.

PR 2 validation and remaining AC8/hub/review work: see `PR2-handoff.md`. The expired-page recovery cookie preserves proof for 30 minutes while the operation stays at 15 minutes. Invalid invitations reuse the existing dead-link copy.

### Gemini R1 edge cases

Reserve and commit the pending challenge, send budget, and response-view snapshot in transaction 1. Dispatch outside any DB transaction; the authorized reservation is the dispatch decision (no locks held during mail I/O). Transaction 2 only finalizes that issuance by ID and writes its masked audit event. A failed dispatch voids the issuance and returns 503. If finalization cannot commit, pending remains non-acceptable; after two minutes its view is retryable like a failed delivery, subject to the existing five-per-hour budget. A retry voids the prior issuance; late finalization never clears a void. Pending dispatches have a two-minute resend interval; the normal accepted/failed resend interval remains 60 seconds. No schema change is needed.

Normal staff/tenant login's `firmRequiresMfa` in `src/server/auth.ts` considers only active memberships with `require_2fa` true. Both existing-email and same-LINE branches use this predicate; enabled personal MFA still requires TOTP. Invited/removed memberships do not require a factor by themselves. The email branch pins membership/organization requirements until bind.

AC8 contact-bound mismatch renders only the existing company-contact refusal, not destinations or factor metadata. Recovery proof is restricted to the flagged tenant invite expired-page render and restart; only restart renews ordinary proof when recovering an expired flow. The expired-page restart uses the normal LINE OAuth start navigation with the fresh flow. If an error-view refresh reports expiry, reload the flow page.
