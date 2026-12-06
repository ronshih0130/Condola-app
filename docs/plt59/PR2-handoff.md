# PLT-59 PR 2 local handoff — 2026-12-06

Confirmed-email implementation is local and validated without git, network or database execution. **Not merge-ready:** the requested existing `link-accept` for minted-email accounts is absent from this checkout. The supplied approved PLT-59 AC8 and the local hub story mention it, but searches of app routes/server code and local hub specs found no implementation. Those accounts keep PR 1's existing fail-closed path and never receive a code. The missing path/spec was requested from Ron; no recovery or account-merging behavior was invented.

Base/branch information is user-provided: `feat/mac/plt59-email-code`, stacked on PR #468 / `91dd742c`. No git command was used to verify or change it. No commit, push, publication, database run or real email was performed.

## Implementation

- Confirmed real `auth.users.email` only, after the proof-bound LINE flow is verified and an explicit send action. No client/invitation email chooses the destination.
- Six CSPRNG digits; HMAC-SHA256 with the existing **`ESIGN_EMAIL_SECRET`** (name only), a distinct domain, issuance ID, organization, invitation, flow, user, LINE subject hash and email hash. Constant-time comparison. Previous six-digit values are excluded on resend, including a random collision.
- Ten-minute code; 60-second resend wait; rolling five sends/account/hour; five incorrect email/TOTP attempts void the challenge. The principal row serializes parallel/cross-flow reservations. Counters commit before mail dispatch; failure audits/counters survive rejected attempts.
- Consent key `line.binding.v1` remains explicit. Required own/org TOTP is rechecked under locks. Successful consumption, contact/link/invitation/session changes are atomic through PR 1's shared finish helper. Bind failures roll back and receive a masked failure audit when their scope remains valid.
- R38 send/code/2FA/wrong/locked/expired cards, approved strings including email body 21, countdown and disabled confirmation. No password in the confirmed-email or pre-verification cards. Existing invitation-dead copy handles expired/revoked/accepted invitations.
- Flow remains 15 minutes. A separate, HttpOnly 30-minute recovery cookie retains the same browser proof for expired-page rendering/restart; it does not extend the flow or authorize a bind. Restart checks the original invitation, consumes the old flow, clears verification, creates a fresh flow and restarts LINE sign-in. Ordinary browserProof still rejects recovery-only requests unless explicitly requested by these entry handlers.
- Staging and staging-real capture only. Only capture status and masked audit are persisted; the optional test capture receives the message ephemerally. Production uses the existing `realEmailLaneEnabled` gate and `sendMail`; that gate currently returns false. No new production enable switch.
- Migration **`20261214090000_plt59_email_code.sql`** creates `app.plt59_email_codes` with RLS and no PUBLIC/anon/authenticated grants. Service-role DML only. No new function, SECURITY DEFINER or RPC, so no function/RPC allowlist additions are required. The existing RPC exposure and source-role guards pass. Migration is registered `addOnly: false` because it includes constraints/privileges; it does not rewrite existing tables/functions or activate flags.

## Files changed

New:

- `src/server/line/invite-email-code.ts`
- `src/server/line/invite-email-code.test.ts`
- `src/server/plt59-email-code.integration.test.ts`
- `supabase/migrations/20261214090000_plt59_email_code.sql`
- `docs/plt59/PR2-design.md`
- `docs/plt59/PR2-handoff.md`

Extended:

- `src/server/line/invite-join.ts`
- `src/server/line/invite-join-panel.ts`
- `src/server/line/login-link.ts`
- `src/server/line/login-routes.ts`
- `src/server/line/bootstrap.ts`
- `src/server/line/entry.ts`
- `public/line-bootstrap.js`
- `public/line-join.css`
- `src/server/plt59-line-join.integration.test.ts`
- `src/server/lease-rules.test.ts`
- `src/server/seed.ts`
- `scripts/write-pr-migrations.mjs`
- `package.json`

PR 1 assertions about its temporary existing-account password form now assert the approved email-send card and absence of a password. Rejection, pending-invitation, no-link and history-preservation assertions remain. Existing same-LINE/history setup uses the legacy flag-OFF binding; the actual assertions still exercise flag ON. Spec-Change: `docs/plt59/PR2-design.md`.

The three staged text reference files and all seven PNG frames are unchanged, verified against SHA-256 snapshots taken before editing. No reference was edited or deleted.

## Local validation

PASS: 83 selected offline unit tests, no skips/failures in that run:

```sh
node --import tsx --test src/server/line/invite-email-code.test.ts src/server/line/invite-join.test.ts src/server/line/invite-join-ui.test.ts src/server/line/bootstrap.test.ts src/server/line/entry.test.ts src/server/esign/line-source-guard.test.ts src/server/lease-rules.test.ts src/server/rpc-exposure.test.ts scripts/test-registration.test.ts
```

PASS: `./node_modules/.bin/tsc --noEmit --incremental false`.

PASS: ESLint on the ten changed/new LINE implementation and integration/unit test TypeScript files (invite-email-code, invite-join, invite-join-panel, login-link, login-routes, bootstrap, entry, and both PLT-59 integration files).

The first `tsx --test` CLI attempt could not open its local IPC pipe in this sandbox; the tests were rerun successfully with `node --import tsx --test`.

NOT RUN: DB integration / RLS / migration application (explicit no-DB restriction); full `npm run test:unit` (includes git-using scripts, explicitly prohibited); external non-author review (no network; author-family checks also require git); browser screenshot QA; staging acceptance. No claim that these gates are green.

Hub product-map regeneration/update remains pending in the hub lane, outside this writable worktree. Local primary hub was an old checkout; current rules and relevant invite/account state-machine sections were read in `condola-hub-mac`. The supplied staged approved PLT-59 references control this implementation. No hub URL or generated-map claim is included here.

## New unit test names

In `src/server/line/invite-email-code.test.ts` (registered in `test:unit`):

1. PLT-59 AC4/AC6 hash is domain bound to issuance, invitation, flow, user, subject and email
2. PLT-59 AC6 approved string 21, staging capture and production closed gate never deliver
3. PLT-59 AC1-AC5 approved card states omit password, escape text and require unticked consent
4. PLT-59 AC1/AC2 browser never auto-sends; not-my-email sends nothing; countdown uses elapsed time
5. PLT-59 AC2/AC3 browser requires consent and both complete codes; wrong code stays on card
6. PLT-59 storage is private hash-only, registered and creates no definer or RPC
7. PLT-59 before LINE verification: no password, email destination or factor fields
8. PLT-59 AC5 recovery cookie preserves expired-page proof without changing ordinary browserProof
9. PLT-59 OFF or failed flag lookup reaches no account, code table, audit or write
10. PLT-59 AC5 dead invitation reuses existing copy without restart or credentials

## New DB integration test names — authored, not executed

In `src/server/plt59-email-code.integration.test.ts` (registered in `test:rls`; 20 parameter-expanded cases):

1. PLT-59 PR2 happy path: send only after verified LINE and tap, confirmed auth email, hash-only, consume exactly once
2. PLT-59 PR2 invite email case/whitespace never changes confirmed delivery destination
3. PLT-59 PR2 five wrong attempts persist, void challenge and remove input without binding
4. PLT-59 PR2 expired code is refused and audited without binding
5. PLT-59 PR2 resend under 60 seconds refused, new send voids old, sixth per account/hour refused
6. PLT-59 PR2 code cannot replay in another flow, account or LINE subject
7. PLT-59 PR2 own 2FA requires correct TOTP as well as email code
8. PLT-59 PR2 org 2FA requires correct TOTP as well as email code
9. PLT-59 PR2 consent unticked and cross-org hints refuse without consumption
10. CoS: after PR 2 -> email code required for never-activated account failing guard
11. PLT-59 PR2 flag OFF keeps old form and creates no code rows or new audit
12. PLT-59 PR2 minted email remains on existing recovery path, never gets a code — proves fail-closed preservation only; **does not establish missing link-accept completion**
13. PLT-59 PR2 expired flow renders restart, fresh flow pins same invitation and requires LINE verification again
14. PLT-59 PR2 RLS denies anonymous/authenticated access, service-only privileges and no public RPC
15. PLT-59 PR2 parallel send reservations serialize the account budget
16. PLT-59 PR2 missing confirmed email or changed confirmed address cannot send/consume another address proof
17. PLT-59 PR2 mail gate failure is recorded and voids only the reserved code, without a real send
18. PLT-59 PR2 expired invitation keeps dead-link message and cannot restart
19. PLT-59 PR2 revoked invitation keeps dead-link message and cannot restart
20. PLT-59 PR2 accepted invitation keeps dead-link message and cannot restart
