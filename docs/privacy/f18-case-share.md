# F18 — public repair case share

Ron, legal audit decision A (2026-12-19). Updates B-110 (VEN-25, MGT-124, OWN-32).

| Rule | Before | After |
| --- | --- | --- |
| Expiry | 90 days after the latest copy or document issue/void (creation only when neither exists). | A new link expires exactly 2160 hours (90 days) after creation. Existing links keep the earlier of that deadline and their pre-migration expiry. Copy, issue, void and reopen never move the deadline. At the cutoff the link is expired. |
| Revocation | Existing staff revoke gateway requires a closed case. | Staff with the existing `tickets.update` authority and share feature admission can revoke even after the case reopens. The old link shows only the existing revoked state and company name, and photo requests return 404. No public document download route exists. The vendor PDF route requires its separate document capability and refuses a share token. Revocation remains idempotent. |
| Case heading | The SQL payload and page contain the free-text ticket title. | The payload carries the existing `maintenance_tickets.category` enum and the heading uses the existing bilingual repair-category labels. The ticket title is omitted from the payload. |
| Photos | The page and photo gateway require a vendor-job attachment, after phase, non-internal and explicit staff approval for sharing. The photo gateway also requires private ticket-photo storage. | Retain these checks. Every photo request must independently pass the live-share and photo-approval checks. |
| Documents | Only issued/voided document summaries, including document numbers and totals, are listed. No public PDF. | The same summaries are available only while the share is live. Document events never renew a link. |

Copying preserves the existing URL and copy audit event even after expiry. Once staff revokes the link, the existing eligible create-or-return flow can issue a different link with its own creation deadline. Creation eligibility and feature admission are unchanged. During a migration/Worker version mismatch either decoder rejects the incompatible active-view payload, so the public page fails closed until both versions match.

## Acceptance checks

- Given an eligible case, opening or copying its link fixes its deadline at creation plus 2160 hours. When the link is copied again or a document is issued or voided, that deadline is unchanged.
- Given an existing share with an earlier pre-migration deadline or a later sliding deadline, migrating preserves the earlier of its old expiry and creation plus 2160 hours.
- Given a previously shared case that has reopened, when authorized staff revokes the link, then the public page renders the revoked state and its photo route returns 404. Unauthorized and cross-organization staff cannot revoke.
- Given an active share with a sensitive ticket title and a known category, the raw public payload and rendered page omit the title and the heading displays the category label.
- Given a live share with both approved after-repair photos and other attachments, only approved after-repair photos are listed and served. Expired or revoked shares serve no photos or document summaries.

## Open questions

- The worktree has the existing staff create/revoke server functions and database gateways. The manager-facing copy/revoke UI is recorded as unbuilt in the product map. This change exercises the existing staff gateway; a separate staff UI is outside this audit fix.
