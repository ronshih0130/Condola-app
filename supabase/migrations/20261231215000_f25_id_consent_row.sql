-- F25 / TEN-02: append one immutable consent event per accepted ID submission.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- IDs are captured at acceptance. Cascading deletion or detachment of a
-- mutable document, lease, contact or account must not change the evidence.
-- The freshly encrypted front digest identifies the revision of a reusable document.
CREATE TABLE public.id_document_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  document_id uuid NOT NULL,
  document_sha256 text NOT NULL CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
  contact_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  accepted_by uuid NOT NULL,
  notice_sha256 text NOT NULL CHECK (notice_sha256 ~ '^[0-9a-f]{64}$'),
  full_notice_sha256 text NOT NULL CHECK (full_notice_sha256 ~ '^[0-9a-f]{64}$'),
  upload_page_sha256 text NOT NULL CHECK (upload_page_sha256 ~ '^[0-9a-f]{64}$'),
  accepted_at timestamptz NOT NULL,
  UNIQUE (document_id, document_sha256)
);
CREATE INDEX id_document_consents_document_idx
 ON public.id_document_consents (document_id, org_id);

ALTER TABLE public.id_document_consents ENABLE ROW LEVEL SECURITY;
-- Remove all mutation privileges, including TRUNCATE, inherited from default ACLs.
REVOKE ALL ON TABLE public.id_document_consents FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.id_document_consents TO service_role;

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

-- Only a fresh, complete tenant acceptance in the current upload transaction
-- can be archived. All evidence fields come from the locked document revision.
CREATE FUNCTION app.f25_append_id_consent(p_document uuid, p_org uuid, p_contact uuid, p_lease uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  d public.identity_documents%ROWTYPE;
BEGIN
  SELECT * INTO d FROM public.identity_documents
   WHERE id = p_document AND org_id = p_org AND contact_id = p_contact AND lease_id = p_lease
   FOR UPDATE;
  IF NOT FOUND OR d.created_by IS DISTINCT FROM auth.uid()
     OR auth.uid() IS NULL OR d.deleted_at IS NOT NULL OR d.is_sample IS DISTINCT FROM false
     OR d.review_status IS DISTINCT FROM 'pending_review'
     OR d.consent_accepted_at IS DISTINCT FROM transaction_timestamp()
     OR d.consented_at IS DISTINCT FROM d.consent_accepted_at
     OR d.consent_notice_sha IS DISTINCT FROM d.consent_notice_sha256
     OR NOT EXISTS (
       SELECT 1 FROM public.leases l
       JOIN public.lease_parties lp ON lp.lease_id = l.id AND lp.org_id = l.org_id AND lp.role = 'primary'
       JOIN public.contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
       WHERE l.id = d.lease_id AND l.org_id = d.org_id AND c.id = d.contact_id
         AND c.user_id = auth.uid() AND c.is_tenant AND c.archived_at IS NULL
     )
     OR NOT EXISTS (
       SELECT 1 FROM public.identity_document_photos p
       WHERE p.document_id = d.id AND p.org_id = d.org_id AND p.slot = 'front'
         AND p.sha256 = d.sha256_ciphertext AND p.created_at = d.consent_accepted_at
     )
     OR NOT EXISTS (
       SELECT 1 FROM public.identity_document_photos p
       WHERE p.document_id = d.id AND p.org_id = d.org_id AND p.slot = 'selfie'
         AND p.created_at = d.consent_accepted_at
     )
     OR (d.doc_type <> 'passport' AND NOT EXISTS (
       SELECT 1 FROM public.identity_document_photos p
       WHERE p.document_id = d.id AND p.org_id = d.org_id AND p.slot = 'back'
         AND p.created_at = d.consent_accepted_at
     )) THEN
    RAISE EXCEPTION 'Invalid ID consent revision' USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.id_document_consents (
    org_id, document_id, document_sha256, contact_id, lease_id, accepted_by,
    notice_sha256, full_notice_sha256, upload_page_sha256, accepted_at
  ) VALUES (
    d.org_id, d.id, d.sha256_ciphertext, d.contact_id, d.lease_id, d.created_by,
    d.consent_notice_sha256, d.consent_full_text_sha256, d.consent_upload_text_sha256, d.consent_accepted_at
  );
END $$;
REVOKE ALL ON FUNCTION app.f25_append_id_consent(uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.f25_append_id_consent(uuid, uuid, uuid, uuid) TO service_role;

-- Evidence disposal is disabled pending the legal retention decision. Even
-- the ordinary table owner cannot mutate evidence through UPDATE/DELETE/TRUNCATE.
-- Reject the statement before it touches rows, including zero-row mutations.
CREATE FUNCTION app.f25_id_consent_append_only()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'ID consent evidence is append-only' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION app.f25_id_consent_append_only() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER f25_id_consent_no_change BEFORE UPDATE OR DELETE ON public.id_document_consents
  FOR EACH STATEMENT EXECUTE FUNCTION app.f25_id_consent_append_only();
CREATE TRIGGER f25_id_consent_no_truncate BEFORE TRUNCATE ON public.id_document_consents
  FOR EACH STATEMENT EXECUTE FUNCTION app.f25_id_consent_append_only();

COMMIT;
