# Deploy

CI deploys **staging only**, and only when `STAGING_AUTODEPLOY` is exactly `true`. See [STAGING.md](STAGING.md). Production is a separate Wrangler env. Nothing in this repository deploys it.

Do not put database URLs, Supabase keys, or Cloudflare tokens in git.

## Production

Worker name: `condola-prod`. Wrangler env: `production`.

Hostname on this Worker:

- `https://app.condola.app`

`condola.app` belongs to the condola-site Worker. `/` on this app redirects to `/login`, or to `/m` when a session cookie is present.

Tokyo placement is the same as staging: `aws:ap-northeast-1`. Use a **production** Supabase project in that region, not the staging project.

Plain vars:

| Name | Value |
| --- | --- |
| `CONDOLA_ENV` | `production` |
| `DEMO_MODE` | `false` |
| `LINE_LOGIN_ENABLED` | `false` |
| `STAGING_AUTODEPLOY` | `false` |
| `MAIL_PROVIDER` | `cloudflare` |
| `ESIGN_ENABLED` | `true` (each company also needs `esign`) |
| `ESIGN_V3_MAIL_ENABLED` | `true` (Email codes and notices for online signing) |
| `PAPER_CONTRACT_V3_ENABLED` | `true` (each company also needs `paper_contract_v3`) |
| `MOVE_OUT_NOTICE_ENABLED` | `true` (each company also needs `move_out_notice`) |

`CONDOLA_ENV=production` refuses to start if `DEMO_MODE` or `LINE_LOGIN_ENABLED` is `true`. `workers.dev` is off.

Required secret names. Each `ID_DOC_*` value is exactly 32 bytes (64 hex characters, or standard base64 that decodes to 32 bytes). `openssl rand -hex 32` prints one. Do not reuse one key for all three. `ESIGN_EMAIL_SECRET` is a key of its own, too.

- `DATABASE_URL` — production transaction pooler, port **6543**, Tokyo
- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `ID_DOC_ENCRYPTION_KEY` — raw AES-256-GCM key
- `ID_DOC_HMAC_KEY` — raw HMAC-SHA256 key for the ID number
- `ID_DOC_SIGNING_SECRET` — raw HMAC-SHA256 key for photo tokens
- `CRON_SECRET` — shared secret for the Worker crons. `0 1 * * *` (09:00 Asia/Taipei) sends it as `x-cron-secret` to `/api/cron/reminders`. `7,22,37,52 * * * *` sends the same header to `/api/cron/line-now`, which writes down the ends of the LINE messages that are sent right after a save and, with every switch on, asks LINE again. `0 19 * * *` (03:00 Asia/Taipei) sends the same header to `/api/cron/purge-id-documents`. Cron Triggers are on the Workers Free plan.
- `ESIGN_EMAIL_SECRET` — at least 32 bytes. Makes the six-digit codes for online signing and for joining with an invitation. Save it before the first deploy that has it on its list: Wrangler refuses the deploy while a required name is missing. A new value ends the codes that are still open

Optional, not required to boot, and not one of the required secrets above:

- `CONDOLA_PLATFORM_ADMIN_EMAILS` — comma-separated emails allowed to open `/m/admin` (create partner codes and per-firm price overrides). Leave it unset to keep that screen closed. Set it as a Worker var or secret on staging and production when you want the screen. Sign-up confirmation uses the existing Supabase URL and anon key.
- `BREVO_API_KEY` — fallback mail provider for this round. Leave it unset unless Cloudflare Email Sending blocks reminders. Then set `MAIL_PROVIDER` to `brevo`. The Worker calls Brevo's transactional API (`https://api.brevo.com/v3/smtp/email`), which delivers through the same `smtp-relay.brevo.com` relay Supabase already uses. The sender is `租多啦 Condola <no-reply@condola.app>`. A missing key logs and skips the send.
- `RESEND_API_KEY` — additional backup. Leave it unset unless `MAIL_PROVIDER` is `resend`. Cloudflare Email Sending is the default (`MAIL_PROVIDER=cloudflare`). It uses the `EMAIL` binding (`send_email`) and does not need a token. The sender is `"租多啦 Condola" <noreply@send.condola.app>`.
- `CONDOLA_SITE_URL` — public origin for the confirmation link when the request host is not already `staging.condola.app` or `app.condola.app`. Non-app hosts, including `condola.app` and `*.workers.dev`, use this value. Wrangler sets `https://staging.condola.app` on staging and `https://app.condola.app` on production. The mail link is `{origin}/signup/confirm`, which must stay in the Supabase redirect allow-list. Not a secret.

In production the session cookie `Domain` is `.condola.app`, so a sign-in on either hostname is sent to the other. Server Actions allow those two hosts as origins. Redirect targets that are absolute URLs are accepted only for `https://app.condola.app` and `https://condola.app`, and only as a path on this app.

Apply `supabase/migrations/*.sql` in filename order to the production database before the first deploy. Use the session connection (port 5432) for migrations. Do not run `npm run db:reset`. Do not apply `supabase/stub/supabase_stub.sql`.

```bash
npx wrangler@4.151.2 secret put DATABASE_URL --env production
npx wrangler@4.151.2 secret put SUPABASE_URL --env production
npx wrangler@4.151.2 secret put SUPABASE_ANON_KEY --env production
npx wrangler@4.151.2 secret put SUPABASE_SERVICE_ROLE_KEY --env production
npx wrangler@4.151.2 secret put ID_DOC_ENCRYPTION_KEY --env production
npx wrangler@4.151.2 secret put ID_DOC_HMAC_KEY --env production
npx wrangler@4.151.2 secret put ID_DOC_SIGNING_SECRET --env production
npx wrangler@4.151.2 secret put CRON_SECRET --env production
npx wrangler@4.151.2 secret put ESIGN_EMAIL_SECRET --env production
```

Build, then check the bundle, then deploy. `--env production` is required. Without it, Wrangler publishes the top-level name `condola`.

```bash
npm run cf:build
npx wrangler@4.151.2 deploy --env production --dry-run
npx wrangler@4.151.2 deploy --env production
```

Export `CLOUDFLARE_API_TOKEN` for the deploy. Export `CLOUDFLARE_ACCOUNT_ID` only when the token can see more than one account. Do not export `DATABASE_URL`, the Supabase keys, the `ID_DOC_*` keys, `CRON_SECRET`, or `ESIGN_EMAIL_SECRET` in that shell. The Worker reads them from the secrets above. Cron `0 1 * * *` sends reminders at 09:00 Asia/Taipei. Cron `0 19 * * *` purges ID photos at 03:00 Asia/Taipei as `service_role`.

`wrangler versions upload` and `versions deploy` leave the Worker's cron times as they are. When a release changes them in `wrangler.jsonc`, `scripts/wr-prod.sh triggers deploy` (under `secrets-run-prod.sh`, from the release's own checkout, no options) sets them after the 100% rollout. It stops if anything but the times would change, and reads them back.

Way back to an older version: `scripts/wr-prod.sh versions deploy <version-id>@100% --yes`. If a secret has changed since that version, Cloudflare refuses it (error 10220). `scripts/wr-prod.sh rollback <version-id> --yes` goes past that refusal and asks nothing, so check first which secrets have changed. Every run on production needs Ron's yes at that moment. Run both from the release's own checkout and keep it: in a checkout whose privacy date is still provisional, the script refuses both. Which value of a changed secret the older version then runs with isn't proven yet.

## ID_PURGE_ENABLED (global destructive Class B kill switch)

Owner: PE. Retain as a long-lived kill switch; review quarterly under PRINCIPLES section 5.
This is a `public.platform_settings` JSON string, not a Worker env var/secret.
No migration is needed; the existing 20261030151200 migration stays unchanged.
Fresh service-role read on every invocation before purge transactions; no cache.
Only exact `"dry_run"` or `"on"` enables work. Missing, invalid, `"off"` or
read failure returns disabled and emits one structured log, with zero DB writes.
OFF performs no preview, identity update, photo/object/watermark/storage delete,
upload-slot cleanup or audit insert. Transaction control/local role setup is not
a persistent write. Failures log a bounded reason without DB error details.

All entrypoints obey it: Worker daily `0 19 * * *` through the authenticated
cron route, direct route requests, `npm run id:purge`, preview helpers and
`purgeDueIdDocumentsUntilDone`. Explicit `--dry-run` / `?dry_run=1` can reduce
ON to preview, never bypass OFF. Mode `dry_run` makes an ordinary scheduled
request preview automatically and returns/logs its counts. Preview examines
one bounded batch (default 500 documents) plus expired upload slots and writes
at most one counts-only audit row under the existing lane rule; no deletes.
Counts are bounded, not a whole-backlog total. Match expectations at that limit.
Mode `on` permits the existing bounded destructive run. A flip affects the next
invocation; an already authorized run can finish. Quiesce/drain for an immediate
stop of in-flight work. Direct privileged SQL is outside the application gate.

Operator SQL, on a controlled service-role connection (execute one state only):

```sql
-- OFF / emergency rollback / initial state:
INSERT INTO public.platform_settings (key, value, description)
VALUES ('ID_PURGE_ENABLED', '"off"'::jsonb, 'PE global ID purge kill switch')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

-- Counts-only scheduled run:
INSERT INTO public.platform_settings (key, value, description)
VALUES ('ID_PURGE_ENABLED', '"dry_run"'::jsonb, 'PE global ID purge kill switch')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

-- Real deletes:
INSERT INTO public.platform_settings (key, value, description)
VALUES ('ID_PURGE_ENABLED', '"on"'::jsonb, 'PE global ID purge kill switch')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

SELECT key, value, updated_at FROM public.platform_settings
WHERE key = 'ID_PURGE_ENABLED';
```

Class B sequence (documented only): retain backup/approval evidence, set OFF and
deploy; collect T+0/T+15 evidence and QA's one-line OK after T+15; set dry_run;
observe the first scheduled counts-only run and match expected bounded counts;
only then set on under release authorization. Keep operator/reason/time and
QA/count evidence in release records. Configuration changes need no redeploy.
The run itself writes nothing while OFF; operator config writes are separate.

Worker rollback to b71fc68/5d8b002 restores the old UNFLAGGED purge already
live in production. OFF cannot contain those Workers. Prefer a forward fix or
a retained flagged Worker. Before a legacy rollback, suspend the purge trigger
in the deployed environment, block the purge HTTP endpoint and stop manual
runners; drain in-flight runs and verify containment before restoring old code.
Retain the additive schema/migration and OFF row. Keep those controls in place
until a flagged Worker is restored and verified OFF; do not restore cron with
the legacy Worker. A Worker rollback cannot undo deleted bytes or database rows.
