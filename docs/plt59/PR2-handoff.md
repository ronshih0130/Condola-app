# PLT-59 PR 2 local handoff — 2026-12-06

Base: draft 2a1c7e7a merged with PR 1 head 94b26f7a on feat/mac/plt59-email-code (user-provided).

- CoS decision A: explicit join-code sends use the signup sendMail path on staging and production, with SERVICE_EMAIL reply-to. The existing plt59_line_join gate controls delivery; prod stays OFF until Ron’s prod GO. No additional enable switch.
- Delivery states: pending, accepted, failed. Failed sends void the challenge, write a masked plt59_email_failure audit and return 503 line_unavailable. Warnings omit the destination and code. Unit/integration tests inject a fake sender.
- AC8 minted-email link-accept: not present; minted accounts stay fail-closed; open item for CoS. No send card, challenge row or mail call.
- Existing proof, confirmed auth-email binding, rate limits, TOTP, consent, atomic consumption and expired-flow behavior remain unchanged.
- Migration 20261214090000_plt59_email_code.sql retains RLS and service-only DML; only the delivery CHECK changes in this revision.

No commit, push, network, provider send, migration application or DB/integration run authorized. Full unit suite and independent review remain for Claude/CoS; hub product-map update remains pending in the writable hub lane. Merge/release gates are not satisfied by selected offline tests.
