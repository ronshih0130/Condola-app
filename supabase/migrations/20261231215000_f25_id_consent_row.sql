-- F25 / TEN-02: append one immutable consent event per accepted ID submission.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The existing B002 retention batch is the sole API-reachable disposal path.
-- Refuse to overwrite a changed retention implementation.
DO $f25_preflight$
BEGIN
  IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p
       WHERE p.oid = to_regprocedure('public.purge_due_identity_documents(integer)'))
     IS DISTINCT FROM '57dfee1622ca4ce49a4b992252d3d049' THEN
    RAISE EXCEPTION 'F25 preflight: purge_due_identity_documents changed' USING ERRCODE = '23514';
  END IF;
END $f25_preflight$;

-- IDs are captured at acceptance. Cascading deletion or detachment of a
-- mutable document, lease, contact or account must not change the evidence.
-- A revision ID is distinct from the document ID reused after a return.
CREATE TABLE public.id_document_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  document_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  accepted_by uuid NOT NULL,
  notice_sha256 text NOT NULL CHECK (notice_sha256 ~ '^[0-9a-f]{64}$'),
  full_notice_sha256 text NOT NULL CHECK (full_notice_sha256 ~ '^[0-9a-f]{64}$'),
  upload_page_sha256 text NOT NULL CHECK (upload_page_sha256 ~ '^[0-9a-f]{64}$'),
  accepted_at timestamptz NOT NULL
);
CREATE INDEX id_document_consents_document_idx
 ON public.id_document_consents (document_id, org_id);

ALTER TABLE public.id_document_consents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.id_document_consents FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.id_document_consents TO service_role;

-- Same native authority and effective leases.edit permission as canReviewId.
-- The tenant branch uses the original actor AND the exact current contact,
-- never membership of the lease (which would include other tenants).
CREATE FUNCTION app.f25_id_consent_can_read(p_org uuid, p_contact uuid, p_actor uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(
    (p_actor = auth.uid() AND EXISTS (
      SELECT 1 FROM public.contacts c
       WHERE c.org_id = p_org AND c.id = p_contact AND c.user_id = auth.uid()
         AND c.is_tenant AND c.archived_at IS NULL
    )) OR EXISTS (
      SELECT 1 FROM public.organizations o
       WHERE o.id = p_org AND app.has_role(o.id, '{admin,manager}'::public.org_role[])
         AND 'leases.edit' = ANY(app.b017_effective(coalesce(o.live_org_id, o.id), auth.uid()))
    ), false)
$$;
REVOKE ALL ON FUNCTION app.f25_id_consent_can_read(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.f25_id_consent_can_read(uuid, uuid, uuid) TO authenticated;

CREATE POLICY f25_id_consent_read ON public.id_document_consents FOR SELECT TO authenticated
  USING (app.f25_id_consent_can_read(org_id, contact_id, accepted_by));

-- ADR-112: no direct table or column grants to authenticated. The narrowly
-- scoped reader enforces the identical predicate under its definer context.
CREATE FUNCTION app.f25_id_consent_rows(p_document_id uuid)
RETURNS SETOF public.id_document_consents LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT e.* FROM public.id_document_consents e
   WHERE e.document_id = p_document_id
     AND app.f25_id_consent_can_read(e.org_id, e.contact_id, e.accepted_by)
   ORDER BY e.accepted_at, e.id
$$;
REVOKE ALL ON FUNCTION app.f25_id_consent_rows(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.f25_id_consent_rows(uuid) TO authenticated;

-- This is deliberately an invoker trigger: it sees the effective owner
-- inside the existing definer purge, and the actual API role on direct DML.
-- Do not trust a client-set flag/GUC as authority to mutate evidence.
CREATE FUNCTION app.f25_id_consent_append_only()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_user NOT IN ('anon', 'authenticated', 'service_role')
     AND current_user = (SELECT pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
                          WHERE p.oid = 'public.purge_due_identity_documents(integer)'::regprocedure)
     AND EXISTS (SELECT 1 FROM public.platform_settings WHERE key = 'ID_PURGE_ENABLED' AND value = '"on"'::jsonb)
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_class c
                   WHERE c.oid = to_regclass('pg_temp.id_purge_batch')
                     AND pg_get_userbyid(c.relowner) = current_user) THEN
    IF EXISTS (
      SELECT 1 FROM pg_temp.id_purge_batch b
       JOIN public.identity_documents d ON d.id = b.document_id AND d.org_id = b.org_id
      WHERE b.org_id = OLD.org_id AND b.document_id = OLD.document_id
        AND d.deleted_at IS NOT NULL AND d.storage_path = 'purged/' || d.id::text
    ) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'ID consent evidence is append-only' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION app.f25_id_consent_append_only() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER f25_id_consent_no_change BEFORE UPDATE OR DELETE ON public.id_document_consents
  FOR EACH ROW EXECUTE FUNCTION app.f25_id_consent_append_only();
CREATE TRIGGER f25_id_consent_no_truncate BEFORE TRUNCATE ON public.id_document_consents
  FOR EACH STATEMENT EXECUTE FUNCTION app.f25_id_consent_append_only();

CREATE OR REPLACE FUNCTION public.purge_due_identity_documents(p_limit integer DEFAULT 500)
RETURNS TABLE (document_id uuid, storage_bucket text, storage_path text, encryption_key_ref text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_enabled jsonb;
BEGIN
  SELECT value INTO v_enabled FROM public.platform_settings
   WHERE key = 'ID_PURGE_ENABLED' FOR SHARE;
  IF v_enabled IS DISTINCT FROM '"on"'::jsonb THEN
    RAISE EXCEPTION 'ID purge is disabled' USING ERRCODE = '42501';
  END IF;

  DROP TABLE IF EXISTS pg_temp.id_purge_batch;
  DROP TABLE IF EXISTS pg_temp.b002_locked_leases;
  CREATE TEMP TABLE b002_locked_leases (id uuid PRIMARY KEY) ON COMMIT DROP;
  -- Corrections lock lease then document. Acquire the same order; a busy
  -- lease is deferred rather than allowing a stale retention decision.
  INSERT INTO pg_temp.b002_locked_leases
  SELECT l.id FROM public.leases l
   WHERE EXISTS (
     SELECT 1 FROM public.identity_documents d
      WHERE d.lease_id=l.id AND d.org_id=l.org_id AND (
        (d.deleted_at IS NULL AND public.id_document_delete_after(d.lease_id,d.org_id,d.created_at) <= (timezone('Asia/Taipei',now()))::date)
        OR (d.deleted_at IS NOT NULL AND EXISTS (SELECT 1 FROM public.identity_document_photos p WHERE p.document_id=d.id))
      )
   )
   ORDER BY l.id
   LIMIT greatest(1, least(1000, coalesce(p_limit, 500)))
   FOR SHARE OF l SKIP LOCKED;

  CREATE TEMP TABLE id_purge_batch (
    document_id uuid,
    org_id uuid,
    storage_bucket text,
    storage_path text,
    encryption_key_ref text
  ) ON COMMIT DROP;

  INSERT INTO pg_temp.id_purge_batch
  SELECT d.id, d.org_id, d.storage_bucket, d.storage_path, d.encryption_key_ref
    FROM public.identity_documents d
   WHERE (d.lease_id IS NULL OR EXISTS (SELECT 1 FROM pg_temp.b002_locked_leases l WHERE l.id=d.lease_id))
     AND (
          d.deleted_at IS NULL AND public.id_document_delete_after(d.lease_id, d.org_id, d.created_at) <= (timezone('Asia/Taipei',now()))::date
        ) OR (
          d.deleted_at IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM public.identity_document_photos p
             WHERE p.document_id = d.id
          )
        )
   ORDER BY d.delete_after NULLS FIRST, d.id
   LIMIT greatest(1, least(1000, coalesce(p_limit, 500)))
     FOR UPDATE OF d SKIP LOCKED;

  -- This statement gets a fresh READ COMMITTED snapshot after both locks.
  -- Lease locks prevent later corrections until the transaction completes.
  DELETE FROM pg_temp.id_purge_batch b WHERE NOT EXISTS (
    SELECT 1 FROM public.identity_documents d WHERE d.id=b.document_id AND (
      (d.deleted_at IS NULL AND public.id_document_delete_after(d.lease_id,d.org_id,d.created_at) <= (timezone('Asia/Taipei',now()))::date)
      OR (d.deleted_at IS NOT NULL AND EXISTS (SELECT 1 FROM public.identity_document_photos p WHERE p.document_id=d.id))
    )
  );

  INSERT INTO pg_temp.id_purge_batch (document_id, org_id, storage_bucket, storage_path, encryption_key_ref)
  SELECT b.document_id, b.org_id, p.storage_bucket, p.storage_path, b.encryption_key_ref
    FROM pg_temp.id_purge_batch b
    JOIN public.identity_document_photos p ON p.document_id = b.document_id
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_temp.id_purge_batch already
      WHERE already.storage_bucket = p.storage_bucket AND already.storage_path = p.storage_path
   );

  -- Check the entire expanded batch before deleting any original or watermark.
  -- Never include identifiers or paths in the exception.
  IF EXISTS (
    SELECT 1 FROM pg_temp.id_purge_batch b
     WHERE b.storage_bucket IS DISTINCT FROM 'id-documents-private'
        OR b.storage_path IS NULL
        OR btrim(b.storage_path) = ''
        OR left(b.storage_path, 1) = '/'
        OR strpos(b.storage_path, '..') > 0
        OR strpos(b.storage_path, chr(92)) > 0
  ) THEN
    RAISE EXCEPTION 'Unsafe ID purge target' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.id_document_wm_objects w
   USING pg_temp.id_purge_batch b
   WHERE w.bucket = b.storage_bucket AND w.path = b.storage_path || '.wm';

  DELETE FROM public.id_document_objects o
   USING pg_temp.id_purge_batch b
   WHERE o.bucket = b.storage_bucket AND o.path = b.storage_path;

  DELETE FROM public.identity_document_photos p
   USING pg_temp.id_purge_batch b
   WHERE p.document_id = b.document_id;

  UPDATE public.identity_documents d
     SET deleted_at = coalesce(d.deleted_at, now()),
         storage_path = 'purged/' || d.id::text
    FROM pg_temp.id_purge_batch b
   WHERE d.id = b.document_id;

  -- F25: only the already-locked, validated purge batch can dispose of a
  -- document's immutable consent revisions. Log each removed revision in
  -- this transaction; failure to insert a receipt rolls back the whole batch.
  WITH removed AS (
    DELETE FROM public.id_document_consents e
     USING pg_temp.id_purge_batch b
     WHERE e.org_id = b.org_id AND e.document_id = b.document_id
     RETURNING e.id, e.org_id, e.document_id
  )
  INSERT INTO public.audit_log (
    org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, new_row
  )
  SELECT r.org_id, NULL::uuid, 'system', 'id_document_consents', r.id::text,
         'delete'::public.audit_action, 'id_document_consent_purged',
         jsonb_build_object('documentId', r.document_id, 'purpose', 'retention_purge')
    FROM removed r;

  INSERT INTO public.identity_document_access_log (org_id, document_id, accessed_by, purpose)
  SELECT DISTINCT b.org_id, b.document_id, NULL::uuid, 'retention_purge'
    FROM pg_temp.id_purge_batch b;

  INSERT INTO public.audit_log (
    org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, new_row
  )
  SELECT DISTINCT b.org_id, NULL::uuid, 'system', 'identity_documents',
         b.document_id::text, 'update'::public.audit_action,
         'id_document_purged',
         jsonb_build_object('documentId', b.document_id, 'purpose', 'retention_purge')
    FROM pg_temp.id_purge_batch b;

  RETURN QUERY
  SELECT DISTINCT b.document_id, b.storage_bucket, b.storage_path, b.encryption_key_ref
    FROM pg_temp.id_purge_batch b;
END $$;

REVOKE ALL ON FUNCTION public.purge_due_identity_documents(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_due_identity_documents(integer) TO service_role;

COMMIT;
