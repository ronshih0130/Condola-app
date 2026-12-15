-- OWN-03 / B-022. Keep statement provenance and current ownership in sync
-- across the report reader, reply eligibility and the reply writer.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- NULL on legacy rows: they predate the property-scope check. The writer
-- explicitly records admission on new immutable replies, without a backfill.
ALTER TABLE app.b022_report_replies ADD COLUMN property_scope_admitted boolean;

CREATE FUNCTION app.statement_document_scope(s public.owner_statements, v app.b014_statement_versions)
RETURNS TABLE(detail jsonb, properties uuid[])
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE m jsonb;
BEGIN
  IF row_security_active('app.b014_statement_versions'::regclass)
     OR row_security_active('app.owner_statement_details'::regclass)
     OR row_security_active('public.owner_statement_lines'::regclass) THEN
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT x.detail INTO detail FROM app.owner_statement_details x
   WHERE x.org_id=s.org_id AND x.statement_id=s.id AND x.version_id IS NOT DISTINCT FROM v.id;
  IF detail IS NULL THEN
    -- Only the unversioned original can fall back to legacy lines.
    IF v.id IS NULL THEN
      properties:=ARRAY(SELECT DISTINCT l.property_id FROM public.owner_statement_lines l
        WHERE l.org_id=s.org_id AND l.statement_id=s.id AND l.property_id IS NOT NULL);
    END IF;
  ELSE
    m:=detail->'snapshot';
    IF (detail->>'owner_contact_id'=s.owner_contact_id::text AND m->>'statement_id'=s.id::text
        AND m->>'currency'=s.currency::text AND m->>'period_start'=s.period_start::text
        AND m->>'period_end'=s.period_end::text AND (v.id IS NULL OR m=v.snapshot)) IS TRUE THEN
      properties:=ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(detail->'properties'));
    END IF;
  END IF;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION app.statement_document_scope(public.owner_statements,app.b014_statement_versions)
  FROM PUBLIC, anon, authenticated, service_role;

-- An empty property list still requires an active link on the recipient
-- contact. The reader accepts any active owner contact of this same user
-- in the org as a witness for each covered property.
CREATE FUNCTION app.statement_owner_has_property_scope(p_org uuid,p_recipient uuid,p_actor uuid,
  p_day date,p_properties uuid[],p_locked_links uuid[] DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  WITH links AS (
    SELECT po.owner_contact_id,po.property_id
    FROM public.property_owners po JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
    WHERE po.org_id=p_org AND c.user_id=p_actor AND c.is_owner AND c.archived_at IS NULL
      AND po.effective_from<=p_day AND (po.effective_to IS NULL OR po.effective_to>p_day)
      AND (p_locked_links IS NULL OR po.id=ANY(p_locked_links))
      AND (po.owner_contact_id=p_recipient OR po.property_id=ANY(p_properties))
  )
  SELECT p_properties IS NOT NULL
    AND EXISTS (SELECT 1 FROM links WHERE owner_contact_id=p_recipient)
    AND NOT EXISTS (
      SELECT 1 FROM unnest(p_properties) prop(id)
      WHERE NOT EXISTS (SELECT 1 FROM links WHERE property_id=prop.id)
    );
$$;
REVOKE ALL ON FUNCTION app.statement_owner_has_property_scope(uuid,uuid,uuid,date,uuid[],uuid[])
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app.statement_reply_actor_matches(p_org uuid,p_owner uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(app.is_my_contact(p_owner),false)
    AND EXISTS(SELECT 1 FROM public.contacts c WHERE c.org_id=p_org
      AND c.id=p_owner AND c.user_id=auth.uid() AND c.is_owner AND c.archived_at IS NULL)
    -- Defense in depth: staff of this org never write through the owner-only path.
    AND NOT EXISTS(SELECT 1 FROM public.organizations o JOIN public.org_members m
      ON m.org_id IN (o.id, coalesce(o.live_org_id, o.id))
      WHERE o.id=p_org AND m.user_id=auth.uid() AND m.status='active');
$$;
REVOKE ALL ON FUNCTION app.statement_reply_actor_matches(uuid,uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION app.statement_document(p_statement uuid, p_kind text, p_session uuid,
  p_mode text, p_version uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s public.owner_statements;
  v app.b014_statement_versions;
  actor uuid := auth.uid();
  d jsonb;
  m jsonb;
  props uuid[];
  result jsonb;
  raw_lines jsonb;
  visible_lines jsonb;
  zone text;
  scope_day date;
  live_id uuid;
  show_names boolean;
  cutoff timestamptz;
  unavailable constant jsonb := '{"unavailable":true}';
BEGIN
  IF actor IS NULL OR p_mode IS NULL OR p_mode NOT IN ('list','detail','history','rent','roster')
     OR (p_mode<>'history' AND p_version IS NOT NULL)
     OR NOT EXISTS (SELECT 1 FROM public.auth_sessions a WHERE a.id=p_session AND a.user_id=actor
        AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp()) THEN RETURN NULL; END IF;
  SELECT st.* INTO s FROM public.owner_statements st WHERE st.id=p_statement AND st.status<>'void'
    AND st.org_id::text=current_setting('app.active_org_id',true);
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT coalesce(o.live_org_id,o.id),o.timezone,(o.settings->'show_tenant_name' IS DISTINCT FROM 'false'::jsonb)
    INTO live_id,zone,show_names FROM public.organizations o
    WHERE o.id=s.org_id AND o.environment::text=current_setting('app.env',true);
  IF NOT FOUND THEN RETURN NULL; END IF;
  scope_day:=CASE WHEN p_mode='rent' THEN (clock_timestamp() AT TIME ZONE zone)::date ELSE current_date END;
  IF p_kind='staff' THEN
    IF p_mode='rent' OR NOT app.has_role(s.org_id,'{admin,manager,accountant}'::public.org_role[])
       OR ('stmt.view'=ANY(app.b017_effective(live_id,actor))) IS NOT TRUE THEN RETURN NULL; END IF;
  ELSIF p_kind='owner' THEN
    IF s.status<>'issued' OR p_mode='roster'
       OR NOT app.statement_owner_has_property_scope(s.org_id,s.owner_contact_id,actor,scope_day,ARRAY[]::uuid[])
    THEN RETURN NULL; END IF;
  ELSE RETURN NULL;
  END IF;

  IF row_security_active('app.b014_statement_versions'::regclass)
     OR row_security_active('app.owner_statement_details'::regclass)
     OR row_security_active('public.owner_statement_lines'::regclass) THEN RETURN unavailable; END IF;
  -- Like the V1a opening, the current version is an accounting fact.
  -- Only the optional ledger may select an earlier version.
  IF p_mode='history' THEN
    IF app.b014_flag_on(s.org_id,'owner_net_ledger') IS NOT TRUE THEN RETURN unavailable; END IF;
    IF p_version IS NOT NULL THEN
      SELECT * INTO v FROM app.b014_statement_versions
       WHERE org_id=s.org_id AND statement_id=s.id AND id=p_version;
      IF NOT FOUND THEN RETURN NULL; END IF;
    END IF;
  ELSE
    SELECT * INTO v FROM app.b014_statement_versions
     WHERE org_id=s.org_id AND statement_id=s.id ORDER BY version_no DESC LIMIT 1;
  END IF;
  SELECT scope.detail,scope.properties INTO d,props FROM app.statement_document_scope(s,v) scope;
  IF props IS NULL THEN RETURN unavailable; END IF;
  IF d IS NULL THEN
    -- Only proven v1 may use legacy rows. Unlinked rent is not provenance.
    m:=jsonb_build_object('opening_minor',s.opening_balance_minor::text,'company_rent_minor',s.rent_received_minor::text,
      'direct_rent_minor',s.direct_rent_minor::text,'other_income_minor',s.other_income_minor::text,
      'management_fee_minor',s.management_fee_minor::text,'expenses_minor',s.expenses_minor::text,
      'payouts_minor',s.payouts_minor::text,'closing_minor',s.closing_balance_minor::text,'prepay_draws_minor','0',
      'calculation_policy',s.fee_rule_snapshot->>'calculation_policy');
  ELSE m:=d->'snapshot';
  END IF;
  IF p_kind='owner' AND NOT app.statement_owner_has_property_scope(s.org_id,s.owner_contact_id,actor,scope_day,props)
  THEN RETURN NULL; END IF;

  result:=jsonb_build_object('versionId',v.id,'versionNo',coalesce(v.version_no,1));
  IF p_mode='rent' THEN
    cutoff:=CASE WHEN v.id IS NULL THEN s.issued_at ELSE v.created_at END;
    -- All or nothing, with one distinct match per attributed source. For new
    -- documents use the exact payment allocation, never a month-total guess.
    WITH sources AS (
      SELECT l.id,l.property_id,l.amount_minor,l.ledger_transaction_id,NULL::uuid AS payment_id
      FROM public.owner_statement_lines l
      WHERE d IS NULL AND l.org_id=s.org_id AND l.statement_id=s.id AND l.line_type='rent'
      UNION ALL
      SELECT r.allocation_id,r.property_id,r.rent,NULL::uuid,r.payment_id
      FROM jsonb_to_recordset(d->'receipts') r(allocation_id uuid,property_id uuid,rent bigint,payment_id uuid,collector text)
      WHERE r.collector='company' AND r.rent<>0
    ), attributed AS (
      SELECT sl.id AS line_id,sl.amount_minor,p.id AS payment_id,p.amount_minor AS payment_amount,
        p.paid_on,p.confirmed_at,p.currency,p.source,sum(sl.amount_minor) OVER (PARTITION BY p.id) AS attributed_minor
      FROM sources sl LEFT JOIN public.payments p ON p.org_id=s.org_id AND p.property_id=sl.property_id
        AND ((d IS NULL AND p.ledger_transaction_id=sl.ledger_transaction_id) OR (d IS NOT NULL AND p.id=sl.payment_id))
        AND p.currency=s.currency AND p.status='confirmed' AND NOT p.is_deposit
        AND p.paid_on BETWEEN s.period_start AND s.period_end AND p.confirmed_at<=cutoff AND p.updated_at<=cutoff
        AND EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=s.org_id AND po.owner_contact_id=s.owner_contact_id
          AND po.property_id=p.property_id AND po.effective_from<=scope_day
          AND (po.effective_to IS NULL OR po.effective_to>scope_day))
    )
    SELECT result || jsonb_build_object('count',count(DISTINCT payment_id),'date',(max(confirmed_at) AT TIME ZONE zone)::date,
      'payments',(SELECT jsonb_agg(jsonb_build_object('paymentId',q.payment_id,'date',q.paid_on,
         'amountMinor',q.payment_amount::text,'currency',q.currency,'fromTenantReport',q.source='tenant_portal')
         ORDER BY q.paid_on,q.payment_id) FROM (SELECT DISTINCT payment_id,paid_on,payment_amount,currency,source FROM attributed) q))
    INTO result FROM attributed
    HAVING count(*)>0 AND count(*)=count(DISTINCT line_id)
       AND bool_and(payment_id IS NOT NULL AND amount_minor>0 AND attributed_minor>0 AND attributed_minor<=payment_amount)
       AND sum(amount_minor)=(m->>'company_rent_minor')::numeric;
    RETURN result;
  END IF;

  -- Whitelist only display fields. Never return an entire stored JSON object.
  result:=result || jsonb_build_object('opening',m->>'opening_minor','rent',m->>'company_rent_minor',
    'directRent',m->>'direct_rent_minor','other',m->>'other_income_minor','fee',m->>'management_fee_minor',
    'expenses',m->>'expenses_minor','prepayDraws',m->>'prepay_draws_minor','payouts',m->>'payouts_minor',
    'closing',m->>'closing_minor','calculationPolicy',m->>'calculation_policy','deposit',d->>'deposit');
  IF p_mode='list' THEN RETURN result; END IF;
  IF p_mode IN ('detail','roster') THEN
    SELECT result || jsonb_build_object('properties',coalesce(string_agg(p.name,'・' ORDER BY p.name,p.id),''),
      'addresses',coalesce(jsonb_agg(DISTINCT btrim(p.address_display) ORDER BY btrim(p.address_display))
        FILTER (WHERE btrim(p.address_display)<>''),'[]'::jsonb))
    INTO result FROM public.properties p WHERE p.org_id=s.org_id AND p.id=ANY(props);
    IF p_mode='roster' THEN RETURN result || jsonb_build_object('feeRule',
      CASE WHEN d IS NULL THEN s.fee_rule_snapshot->>'name' ELSE d#>>'{fee_rule,name}' END); END IF;
  END IF;
  IF d IS NULL THEN
    SELECT jsonb_agg(jsonb_build_object('line_type',l.line_type,'description',l.description,'amount',l.amount_minor::text)
      ORDER BY l.line_type,l.description,l.id) INTO raw_lines
    FROM public.owner_statement_lines l WHERE l.org_id=s.org_id AND l.statement_id=s.id;
  ELSE raw_lines:=d->'lines';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('line_type',l->>'line_type','amount',l->>'amount',
    'description',CASE WHEN p_kind='owner' AND NOT show_names AND EXISTS (
      SELECT 1 FROM public.contacts t WHERE t.org_id=s.org_id AND t.is_tenant AND length(btrim(t.display_name))>=2
        AND strpos(l->>'description',btrim(t.display_name))>0) THEN NULL ELSE l->>'description' END)
    ORDER BY l->>'line_type',l->>'description',ord),'[]'::jsonb)
    INTO visible_lines FROM jsonb_array_elements(raw_lines) WITH ORDINALITY AS items(l,ord)
    WHERE l->>'line_type'<>'expense' OR (l->>'amount')::numeric<>0;
  RETURN result || jsonb_build_object('lines',visible_lines);
END $$;

CREATE OR REPLACE FUNCTION app.b022_reply_statement(p_statement uuid,p_owner_only boolean) RETURNS public.owner_statements
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE s public.owner_statements%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public.owner_statements WHERE id=p_statement;
  IF NOT FOUND OR s.status<>'issued' OR NOT app.b022_scope_matches(s.org_id)
    OR NOT app.b022_flag_on(s.org_id,'owner_report_replies') THEN
    RAISE EXCEPTION 'Report unavailable' USING ERRCODE='42501';
  END IF;
  IF p_owner_only THEN
    IF NOT app.statement_reply_actor_matches(s.org_id,s.owner_contact_id) THEN
      RAISE EXCEPTION 'Report unavailable' USING ERRCODE='42501';
    END IF;
  ELSIF NOT (coalesce(app.is_my_contact(s.owner_contact_id),false) OR coalesce(app.is_member(s.org_id),false)) THEN
    RAISE EXCEPTION 'Report unavailable' USING ERRCODE='42501';
  END IF;
  RETURN s;
END $$;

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
  -- Admission can rely only on ownership links we actually locked.
  INSERT INTO app.b022_report_replies(org_id,statement_id,version_id,owner_contact_id,request_id,kind,body,actor_user_id,property_scope_admitted)
  SELECT s.org_id,p_statement,p_version,s.owner_contact_id,p_request,p_kind,p_body,auth.uid(),true
  FROM app.statement_document_scope(s,v_latest) scope
  WHERE app.statement_owner_has_property_scope(s.org_id,s.owner_contact_id,auth.uid(),current_date,scope.properties,locked_links)
  RETURNING id INTO v_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Report unavailable' USING ERRCODE='42501';
  END IF;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION app.b022_report_reply_context(p_statement uuid)
RETURNS TABLE(latest_version_id uuid,latest_version_no int,can_reply boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE
  s public.owner_statements%ROWTYPE;
  v app.b014_statement_versions%ROWTYPE;
  props uuid[];
BEGIN
  s:=app.b022_reply_statement(p_statement,false);
  SELECT bv.* INTO v FROM app.b014_statement_versions bv
    WHERE bv.org_id=s.org_id AND bv.statement_id=p_statement ORDER BY bv.version_no DESC LIMIT 1;
  latest_version_id:=v.id;
  latest_version_no:=coalesce(v.version_no,1);
  can_reply:=false;
  IF app.statement_reply_actor_matches(s.org_id,s.owner_contact_id) THEN
    SELECT scope.properties INTO props FROM app.statement_document_scope(s,v) scope;
    can_reply:=app.statement_owner_has_property_scope(s.org_id,s.owner_contact_id,auth.uid(),current_date,props);
  END IF;
  RETURN NEXT;
END $$;

COMMIT;
