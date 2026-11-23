-- FILE: supabase/migrations/20261123130000_b001_s1_void_actor.sql
-- B-001 slice B001-S1: e-sign void-actor binding (B-001 Class B triage item 11, CAP-P-10).
-- Design: condola-hub 20-build/receipts/b001-s1/design-note-r1.md. Scoping: hub
-- 20-build/receipts/p49-partner-path/SCOPING.md section 1.1. Intent and tests from draft PR #111
-- (56f6d47d); its SQL body is NOT reused (it predates B-056 and would drop the pause predicate).
--
-- What changes: CREATE OR REPLACE public.esign_version_guard() from its CURRENT definition
-- (20261114000000_b056_pr3a_pause_predicate.sql, B-056 pause predicate included) with one added
-- block, delimited by the B001-S1 begin/end comments, right after the existing active, unpaused
-- company-admin check. When a version becomes 'voided' the trigger now also requires, failing
-- closed (42501 'Void actor must be the session user'):
--   1. NEW.voided_by = auth.uid(), and auth.uid() is not NULL. On the only write path
--      (svc/svcOn in src/server/db.ts) the transaction claim is set from the server-verified
--      session user (getSession -> guardEffectiveSession -> esignFlow.execute -> svc(session.userId))
--      in the same transaction as the UPDATE. The claim only NARROWS here: it is one more
--      conjunct on a write that already needs the service_role table grant (anon and
--      authenticated hold no INSERT/UPDATE/DELETE on esign_versions and no function they can
--      execute writes it), so a caller-set claim cannot confer void capability on an otherwise
--      unauthorized database role (B-117 lesson). A caller that already holds service_role can
--      still set a matching claim; see the design note section 4 (residual).
--   2. voided_by has a live session: a public.auth_sessions row with revoked_at IS NULL and
--      expires_at > clock_timestamp() (a database fact, not a setting).
--   3. the domain state agrees: NEW.state->>'voided_by' = NEW.voided_by::text.
-- Nothing else in the body changes. LANGUAGE, SECURITY DEFINER, SET search_path, owner and
-- grants are kept by CREATE OR REPLACE (EXECUTE stays revoked from PUBLIC/anon/authenticated).
-- The B-056 pause inventory pin (b056-pause.integration.test.ts) is updated for the new body;
-- the 'active' literal count (1) and guarded count (1) are unchanged.
--
-- Additive in behaviour only (a stricter void check); no table, column, row, flag or grant
-- change; no outbound. Sorts after 20261123120000_b095_ven_visit.sql.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE FUNCTION public.esign_version_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  keep_until timestamptz;
  predecessor public.esign_versions;
  marker text;
BEGIN
  SELECT retention_until INTO STRICT keep_until
    FROM public.esign_cases WHERE id = NEW.case_id FOR UPDATE;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NEW.final_digest IS NOT NULL
      OR NEW.completed_at IS NOT NULL OR NEW.voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'New versions start as drafts' USING ERRCODE = '23514';
    END IF;
    NEW.retention_until := keep_until;
    IF NEW.supersedes_version_id IS NOT NULL THEN
      SELECT * INTO STRICT predecessor FROM public.esign_versions
        WHERE id = NEW.supersedes_version_id AND case_id = NEW.case_id;
      IF predecessor.status <> 'fully_signed' THEN
        RAISE EXCEPTION 'Predecessor is not effective' USING ERRCODE = '23514';
      END IF;
      marker := '本版取代 ' ||
        to_char(predecessor.completed_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD') ||
        ' 簽署之前版';
      IF NEW.replacement_text IS DISTINCT FROM marker OR NOT EXISTS (
        SELECT 1 FROM regexp_split_to_table(NEW.body, E'\r?\n') AS line
          WHERE trim(line) = marker
      ) THEN
        RAISE EXCEPTION 'Replacement text required' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.replacement_text IS NOT NULL THEN
      RAISE EXCEPTION 'Replacement text requires a predecessor' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF (to_jsonb(NEW) - ARRAY[
      'status','state','final_pdf_bytes','final_digest','completed_at',
      'void_reason','voided_by','voided_at'
    ]) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY[
      'status','state','final_pdf_bytes','final_digest','completed_at',
      'void_reason','voided_by','voided_at'
    ]) THEN
      RAISE EXCEPTION 'Document content and retention are immutable' USING ERRCODE = '23514';
    END IF;

    IF OLD.status IN ('voided','superseded') THEN
      RAISE EXCEPTION 'Old version is read-only' USING ERRCODE = '23514';
    END IF;

    IF OLD.status = 'fully_signed' THEN
      IF NEW.status <> 'superseded' OR
        (to_jsonb(NEW) - ARRAY['status','state']) IS DISTINCT FROM
        (to_jsonb(OLD) - ARRAY['status','state']) OR
        (NEW.state - ARRAY['status','effect']) IS DISTINCT FROM
        (OLD.state - ARRAY['status','effect']) OR NOT EXISTS (
          SELECT 1 FROM public.esign_versions v
          WHERE v.case_id = OLD.case_id AND v.supersedes_version_id = OLD.id
            AND v.status = 'fully_signed'
        ) THEN
        RAISE EXCEPTION 'Both parties must complete the replacement first'
          USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.status = 'superseded' THEN
      RAISE EXCEPTION 'Only a fully signed version can be superseded' USING ERRCODE = '23514';
    ELSIF NEW.status <> 'voided' AND NOT (
      (OLD.status = 'draft' AND NEW.status IN ('draft','sent')) OR
      (OLD.status = 'sent' AND NEW.status IN ('sent','partially_signed','fully_signed')) OR
      (OLD.status = 'partially_signed' AND NEW.status IN ('partially_signed','fully_signed'))
    ) THEN
      RAISE EXCEPTION 'Invalid version transition' USING ERRCODE = '23514';
    END IF;

    IF NEW.status = 'voided' AND NOT EXISTS (
      SELECT 1 FROM public.esign_cases c JOIN public.org_members m ON m.org_id = c.org_id
      WHERE c.id = NEW.case_id AND m.user_id = NEW.voided_by
        AND m.role = 'admin' AND m.status = 'active' AND NOT app.b056_member_paused(m.org_id, m.user_id)
    ) THEN
      RAISE EXCEPTION 'Company admin required to void' USING ERRCODE = '42501';
    END IF;

    -- B001-S1 begin: the void actor is the acting session user (fail closed)
    IF NEW.status = 'voided' AND (
      auth.uid() IS NULL
      OR NEW.voided_by IS DISTINCT FROM auth.uid()
      OR NEW.state->>'voided_by' IS DISTINCT FROM NEW.voided_by::text
      OR NOT EXISTS (
        SELECT 1 FROM public.auth_sessions s
        WHERE s.user_id = NEW.voided_by AND s.revoked_at IS NULL
          AND s.expires_at > clock_timestamp()
      )
    ) THEN
      RAISE EXCEPTION 'Void actor must be the session user' USING ERRCODE = '42501';
    END IF;
    -- B001-S1 end

    IF NEW.status = 'fully_signed' AND OLD.status <> 'fully_signed' THEN
      IF EXISTS (
        SELECT 1 FROM public.esign_signers s
        WHERE s.version_id = NEW.id AND
          (s.signed_at IS NULL OR s.email_step_state <> 'completed' OR NOT EXISTS (
            SELECT 1 FROM public.esign_signature_images i
            WHERE i.version_id = s.version_id AND i.signer_id = s.id
              AND i.document_digest = NEW.content_digest
          ))
      ) OR NOT EXISTS (
        SELECT 1 FROM public.esign_signers WHERE version_id = NEW.id AND party_role = 'owner'
      ) OR NOT EXISTS (
        SELECT 1 FROM public.esign_signers WHERE version_id = NEW.id AND party_role = 'tenant'
      ) THEN
        RAISE EXCEPTION 'Both parties must sign' USING ERRCODE = '23514';
      END IF;
    ELSIF OLD.status <> 'fully_signed' AND
      (NEW.final_digest IS NOT NULL OR NEW.completed_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Final artifact requires both signatures' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.state->>'id' IS DISTINCT FROM NEW.id::text OR
    NEW.state->>'body' IS DISTINCT FROM NEW.body OR
    NEW.state->>'documentDigest' IS DISTINCT FROM NEW.content_digest OR
    NEW.state->>'status' IS DISTINCT FROM (CASE NEW.status
      WHEN 'fully_signed' THEN 'completed'
      WHEN 'partially_signed' THEN 'signing'
      ELSE NEW.status END) THEN
    RAISE EXCEPTION 'Domain state mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

COMMIT;
