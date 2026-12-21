# Design-partner admission check (privacy v3.0)

Run once per partner organization, before Ron admits it, under Ron's per-partner card. Read-only: the transaction is `READ ONLY` and ends in `ROLLBACK`. It reads no personal data beyond counts and timestamps, and changes no flag.

It answers two questions:

1. Is the design-partner consent gate ON for this organization?
2. Has the organization's admin consented to the privacy policy and partner agreement that the release actually serves?

## Inputs, all taken from the release tag

| Variable | Value |
|---|---|
| `org` | The partner organization's id, from Ron's card. Paste it from tool output; never type it. |
| `privacy_version` | `v3.0@<PRIVACY_VERSION>`. Take `PRIVACY_VERSION` from `src/server/legal-versions.ts` at the release tag. It is the real ship date, not `2099-12-31`. |
| `privacy_sha` | `shasum -a 256 content/legal/privacy.md` at the release tag. |
| `pa_version` | The `partner_agreement` entry's `version` in `config/partner-consent-documents.json` (`v0.1`) for the partner admin's locale. |
| `pa_sha` | That same entry's `sha256`. |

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
-- 3. Company consent evidence, counts only. The table is append-only.
SELECT doc_type, version, document_sha256, count(*) AS rows, max(consented_at) AS latest
  FROM public.partner_agreement_consents
 WHERE company_id = :'org'
 GROUP BY doc_type, version, document_sha256
 ORDER BY doc_type, latest DESC;
ROLLBACK;
```

## Pass conditions (all four must hold)

1. **Gate on.** One of these holds:
   - `global_gate = 'on'` and `org_override` is not `false`;
   - `global_gate = 'org'` and `org_override = true`.

   This is the app's own rule: `partnerGateEnabled()` in `src/server/partner-consent-rules.ts`. `org_override` must be a JSON boolean: the text `"false"` is not `false`, and the text `"true"` is not `true`.
2. **Live organization.** `environment = 'live'`.
3. **Privacy evidence.** At least one `privacy` row has `version = :privacy_version` and `document_sha256 = :privacy_sha`.
4. **Partner-agreement evidence.** At least one `partner_agreement` row has `version = :pa_version` and `document_sha256 = :pa_sha`.

Rows for v2.1 or other older versions may also be present. They do not count, and they are never edited.

If any condition fails, do not admit the partner. Report which condition failed and which values were seen.

- **The gate is off:** Ron turns it on as a separate step on his card. This check never changes it.
- **Evidence is missing:** the partner admin signs at `/partner-consent` before admission.
