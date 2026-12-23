# Design-partner admission check (privacy v3.0)

Run once per partner organization before Ron admits it, under Ron's per-partner card. The transaction is `READ ONLY` and ends in `ROLLBACK`. It returns no signer identifiers or names and changes no flag.

The check answers two questions.

1. Is the design-partner consent gate ON for this organization?
2. Has an authorized administrator agreed to the privacy policy, in the minimum version of this release or a later one?

## Inputs, all taken from the release tag

| Variable | Value |
|---|---|
| `org` | The partner organization's id, from Ron's card. Paste it from tool output; never type it. |
| `min_major`, `min_minor` | `PARTNER_PRIVACY_MIN_VERSION` in `src/server/partner-consent-rules.ts` at the release tag, as two numbers: `v3.0` is `3` and `0`. |
| `privacy_locale` | The served policy's locale in `config/partner-consent-documents.json` (`zh-TW`, including for the English UI). |

## Query

```sql
\set ON_ERROR_STOP on
BEGIN READ ONLY;
-- 1. Global gate. The app treats anything other than "on" or "org" as off.
SELECT value #>> '{}' AS global_gate
  FROM public.platform_settings WHERE key = 'design_partner_consent_gate';
-- 2. This organization. The gate applies only to live organizations.
SELECT environment,
       feature_flags -> 'design_partner_consent_gate' AS org_override
  FROM public.organizations WHERE id = :'org';
-- 3. Count only complete, matching privacy attestations for this company.
SELECT count(*) AS matching_rows, max(consented_at) AS latest
  FROM public.partner_agreement_consents
 WHERE company_id = :'org' AND doc_type = 'privacy'
   -- The document number before the @, compared as numbers. The date behind it is not compared.
   AND CASE WHEN version ~ '^v(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})@[0-9]{4}-[0-9]{2}-[0-9]{2}$'
            THEN (split_part(substr(version, 2), '.', 1)::int, split_part(split_part(version, '@', 1), '.', 2)::int)
                 >= (:min_major, :min_minor)
            ELSE false END
   AND document_sha256 ~ '^[0-9a-f]{64}$'
   AND locale = :'privacy_locale'
   AND user_id IS NOT NULL AND authority_attested IS TRUE
   AND actor_role IN ('owner', 'admin')
   AND consenter_name ~ '[^[:space:]]' AND char_length(consenter_name) <= 200
   AND isfinite(consented_at) AND consented_at <= clock_timestamp()
   AND isfinite(recorded_at) AND recorded_at <= clock_timestamp();
ROLLBACK;
```

## Pass conditions (all three must hold)

1. **Gate on.** Either of these combinations enables the gate.
   - `global_gate = 'on'` and `org_override` is not `false`.
   - `global_gate = 'org'` and `org_override = true`.

   This follows `partnerGateEnabled()` in `src/server/partner-consent-rules.ts`. Only JSON booleans count as overrides. Strings such as `"false"` or `"true"` have no effect.
2. **Live organization.** `environment = 'live'`.
3. **Privacy evidence.** `matching_rows >= 1`. One row must have at least the minimum version and the served locale, and contain the full owner or admin attestation. It may be of an earlier text: each row keeps the SHA-256 of the text that was accepted.

Historical `partner_agreement` rows may exist. Admission ignores them and privacy versions below the minimum. A fresh acceptance appends the missing privacy evidence and leaves all prior rows intact. Signup's personal terms and privacy consent is unchanged.

B-027 override changes have a separate `partner_consent_gate`. When enabled, that check still requires an approved agreement and matching historical agreement evidence. **Keep `partner_consent_gate` OFF** (platform setting and every org flag): /partner-consent no longer records agreement rows, so with it on every override change is refused (42501). It needs a privacy-only migration of `app.b027_require_partner_consent` first. `src/server/partner-consent.test.ts` pins this.

If any condition fails, do not admit the partner. Report which condition failed and which values were seen.

- If the gate is off, Ron turns it on as a separate step on his card. This check never changes it.
- If evidence is missing, the partner admin signs at `/partner-consent` before admission.
- If the enabled gate cannot verify the document or read the evidence, access and signing remain blocked until the check succeeds.
