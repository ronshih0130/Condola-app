-- OWN-03 / B-022. Reuse an admitted confirmation receipt for the same
-- statement version and owner contact.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE FUNCTION app.b022_record_report_reply(p_statement uuid,p_version uuid,p_request uuid,p_kind text,p_body text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE
  s public.owner_statements%ROWTYPE;
  prior app.b022_report_replies%ROWTYPE;
  v_latest app.b014_statement_versions%ROWTYPE;
  props uuid[];
  locked_links uuid[];
  v_id uuid;
BEGIN
  -- Dedup needs a READ COMMITTED statement snapshot taken after the version
  -- advisory lock. Otherwise a waiting writer could miss the prior commit.
  -- Fail with 40001 so a retry must start a new READ COMMITTED transaction.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Report unavailable' USING ERRCODE='40001';
  END IF;
  s:=app.b022_reply_statement(p_statement,true);
  IF p_request IS NULL THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='42501'; END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('confirm','dispute') OR (p_kind='confirm' AND p_body IS NOT NULL)
    OR (p_kind='dispute' AND (p_body IS NULL OR length(p_body) NOT BETWEEN 1 AND 1000 OR p_body<>btrim(p_body)
      OR p_body ~ '^[[:space:]]|[[:space:]]$')) THEN
    RAISE EXCEPTION 'Invalid report reply' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('b022_reply_request:'||s.org_id||':'||p_request,0));
  -- Same lock as B-014 version creation: latest admission and append are atomic.
  PERFORM pg_advisory_xact_lock(hashtextextended('b014_version:'||p_statement,0));
  IF NOT app.b022_flag_locked(s.org_id,'owner_report_replies') THEN
    RAISE EXCEPTION 'Report unavailable' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM public.owner_statements WHERE id=p_statement FOR SHARE;
  PERFORM 1 FROM public.contacts WHERE id=s.owner_contact_id FOR SHARE;
  s:=app.b022_reply_statement(p_statement,true);
  SELECT * INTO prior FROM app.b022_report_replies WHERE org_id=s.org_id AND request_id=p_request;
  IF FOUND THEN
    IF prior.statement_id=p_statement AND prior.version_id IS NOT DISTINCT FROM p_version
      AND prior.owner_contact_id=s.owner_contact_id AND prior.kind=p_kind AND prior.body IS NOT DISTINCT FROM p_body
      AND prior.actor_user_id=auth.uid() THEN
      -- Exact replay of a proven admission returns only its immutable receipt.
      IF prior.property_scope_admitted IS TRUE THEN RETURN prior.id; END IF;
      RAISE EXCEPTION 'Report unavailable' USING ERRCODE='42501';
    END IF;
    RAISE EXCEPTION 'Report reply request conflict' USING ERRCODE='42501';
  END IF;
  SELECT v.* INTO v_latest FROM app.b014_statement_versions v
    WHERE v.org_id=s.org_id AND v.statement_id=p_statement ORDER BY v.version_no DESC LIMIT 1;
  IF p_version IS DISTINCT FROM v_latest.id THEN
    RAISE EXCEPTION 'Report version changed' USING ERRCODE='42501';
  END IF;
  SELECT scope.properties INTO props FROM app.statement_document_scope(s,v_latest) scope;
  -- Lock potential witnesses after the existing request, version, flag and
  -- identity locks. SHARE conflicts with ending a link or reassigning its contact.
  locked_links:=ARRAY(
    SELECT po.id FROM public.property_owners po
    JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
    WHERE po.org_id=s.org_id AND c.user_id=auth.uid()
      AND (po.owner_contact_id=s.owner_contact_id OR po.property_id=ANY(props))
    ORDER BY po.id FOR SHARE OF po,c
  );
  -- Re-read scope after any lock wait, including mutable legacy lines.
  -- Admission can rely only on ownership links we actually locked. Use one
  -- snapshot for admission, the receipt lookup and the conditional insert.
  -- A dedup hit leaves p_request unrecorded. Replaying that ID runs the full
  -- admission path again and returns the same receipt while the caller remains
  -- admitted and the version is still current. Otherwise it fails closed.
  WITH admitted AS MATERIALIZED (
    SELECT s.org_id AS org_id,s.owner_contact_id AS owner_contact_id
    FROM app.statement_document_scope(s,v_latest) scope
    WHERE app.statement_owner_has_property_scope(s.org_id,s.owner_contact_id,auth.uid(),current_date,scope.properties,locked_links)
  ), prior_confirm AS MATERIALIZED (
    SELECT receipt.id FROM admitted a CROSS JOIN LATERAL (
      SELECT r.id FROM app.b022_report_replies r
      WHERE r.org_id=a.org_id AND r.statement_id=p_statement AND r.version_id IS NOT DISTINCT FROM p_version
        AND r.owner_contact_id=a.owner_contact_id AND r.kind='confirm' AND r.property_scope_admitted IS TRUE
      ORDER BY r.created_at,r.id LIMIT 1
    ) receipt WHERE p_kind='confirm'
  ), inserted_reply AS (
    INSERT INTO app.b022_report_replies(org_id,statement_id,version_id,owner_contact_id,request_id,kind,body,actor_user_id,property_scope_admitted)
    SELECT a.org_id,p_statement,p_version,a.owner_contact_id,p_request,p_kind,p_body,auth.uid(),true
    FROM admitted a WHERE NOT EXISTS (SELECT 1 FROM prior_confirm)
    RETURNING id
  )
  SELECT id INTO v_id FROM prior_confirm UNION ALL SELECT id FROM inserted_reply;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Report unavailable' USING ERRCODE='42501';
  END IF;
  RETURN v_id;
END $$;

COMMIT;
