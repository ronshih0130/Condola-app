-- STMT-V1b-1 / MGT-27, OWN-02, MGT-156-AC5. Existing corrections are
-- deliberately not reconstructed. Coordinate deployment with the new writer.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE app.owner_statement_details (
  org_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  version_id uuid,
  detail jsonb NOT NULL,
  UNIQUE NULLS NOT DISTINCT (org_id, statement_id, version_id),
  FOREIGN KEY (org_id, statement_id) REFERENCES public.owner_statements(org_id, id),
  FOREIGN KEY (org_id, statement_id, version_id) REFERENCES app.b014_statement_versions(org_id, statement_id, id),
  CHECK ((jsonb_typeof(detail->'snapshot')='object'
    AND jsonb_typeof(detail->'lines')='array' AND jsonb_typeof(detail->'properties')='array'
    AND jsonb_typeof(detail->'receipts')='array' AND jsonb_typeof(detail->'transfers')='array'
    AND jsonb_typeof(detail->'deposits')='array' AND detail->>'deposit' ~ '^-?[0-9]+$') IS TRUE)
);
ALTER TABLE app.owner_statement_details ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.owner_statement_details FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER statement_details_no_change BEFORE UPDATE OR DELETE ON app.owner_statement_details
  FOR EACH ROW EXECUTE FUNCTION app.b014_history_immutable();
CREATE TRIGGER statement_details_no_truncate BEFORE TRUNCATE ON app.owner_statement_details
  FOR EACH STATEMENT EXECUTE FUNCTION app.b014_history_immutable();

-- A private insert is allowed only alongside its own parent. The snapshot is
-- B014's public monetary identity. Sources and raw lines never enter B014.
CREATE FUNCTION app.check_statement_detail() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s public.owner_statements;
  m jsonb := NEW.detail->'snapshot';
  xid32 bigint := (pg_current_xact_id()::text::numeric % 4294967296)::bigint;
BEGIN
  SELECT * INTO STRICT s FROM public.owner_statements WHERE org_id=NEW.org_id AND id=NEW.statement_id;
  IF (NEW.detail->>'owner_contact_id'=s.owner_contact_id::text AND m->>'statement_id'=s.id::text
      AND m->>'currency'=s.currency::text AND m->>'period_start'=s.period_start::text
      AND m->>'period_end'=s.period_end::text AND m->>'schema'='b014-v1'
      AND m->>'prepay_draws_minor'='0' AND m->>'fingerprint'<>''
      AND m->>'opening_minor'=coalesce(NEW.detail#>>'{previous,closing_balance_minor}','0')
      AND (m->>'closing_minor')::numeric=(m->>'opening_minor')::numeric+(m->>'company_rent_minor')::numeric
        +(m->>'other_income_minor')::numeric-(m->>'management_fee_minor')::numeric
        -(m->>'expenses_minor')::numeric-(m->>'payouts_minor')::numeric) IS NOT TRUE THEN
    RAISE EXCEPTION 'Statement identity mismatch' USING ERRCODE='23514';
  END IF;
  IF NEW.version_id IS NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.owner_statements b WHERE b.id=s.id AND b.org_id=s.org_id
        AND b.xmin::text::bigint=xid32 AND b.status='issued'
        AND b.fee_rule_snapshot->>'calculation_policy'=m->>'calculation_policy'
        AND b.opening_balance_minor::text=m->>'opening_minor' AND b.rent_received_minor::text=m->>'company_rent_minor'
        AND b.direct_rent_minor::text=m->>'direct_rent_minor' AND b.other_income_minor::text=m->>'other_income_minor'
        AND b.management_fee_minor::text=m->>'management_fee_minor' AND b.expenses_minor::text=m->>'expenses_minor'
        AND b.payouts_minor::text=m->>'payouts_minor' AND b.closing_balance_minor::text=m->>'closing_minor') THEN
      RAISE EXCEPTION 'Original does not match detail' USING ERRCODE='23514';
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM app.b014_statement_versions v
      WHERE v.org_id=s.org_id AND v.statement_id=s.id AND v.id=NEW.version_id AND v.xmin::text::bigint=xid32
        AND v.snapshot=m AND v.fingerprint=m->>'fingerprint' AND v.closing_minor::text=m->>'closing_minor') THEN
    RAISE EXCEPTION 'Correction does not match detail' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM jsonb_to_recordset(NEW.detail->'lines') l(line_type text,amount numeric,property_id uuid)
    HAVING coalesce(bool_and(amount IS NOT NULL AND line_type IS NOT NULL AND line_type IN ('rent','other_income','expense','management_fee')
           AND (property_id IS NULL OR (NEW.detail->'properties') ? property_id::text)),true)
       AND coalesce(sum(amount) FILTER (WHERE line_type='rent'),0)=(m->>'company_rent_minor')::numeric
       AND coalesce(sum(amount) FILTER (WHERE line_type='other_income'),0)=(m->>'other_income_minor')::numeric
       AND coalesce(sum(amount) FILTER (WHERE line_type='management_fee'),0)=(m->>'management_fee_minor')::numeric
       AND coalesce(sum(amount) FILTER (WHERE line_type='expense'),0)=(m->>'expenses_minor')::numeric
  ) OR NOT EXISTS (
    SELECT 1 FROM jsonb_to_recordset(NEW.detail->'receipts')
      r(collector text,rent numeric,utility numeric,other numeric,deposit numeric,property_id uuid,allocation_id uuid,payment_id uuid)
    HAVING count(*)=count(DISTINCT allocation_id)
       AND coalesce(bool_and(payment_id IS NOT NULL AND property_id IS NOT NULL AND collector IS NOT NULL
           AND collector IN ('company','owner_direct') AND rent IS NOT NULL AND utility IS NOT NULL
           AND other IS NOT NULL AND deposit IS NOT NULL AND (NEW.detail->'properties') ? property_id::text),true)
       AND coalesce(sum(deposit),0)=(NEW.detail->>'deposit')::numeric
       AND coalesce(sum(rent) FILTER (WHERE collector='company'),0)=(m->>'company_rent_minor')::numeric
       AND coalesce(sum(rent) FILTER (WHERE collector='owner_direct'),0)=(m->>'direct_rent_minor')::numeric
       AND coalesce(sum(utility+other) FILTER (WHERE collector='company'),0)=(m->>'other_income_minor')::numeric
  ) OR (SELECT coalesce(sum(amount),0) FROM jsonb_to_recordset(NEW.detail->'transfers') t(amount numeric))
        IS DISTINCT FROM (m->>'payouts_minor')::numeric THEN
    RAISE EXCEPTION 'Statement detail does not reconcile' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.check_statement_detail() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER statement_details_match BEFORE INSERT ON app.owner_statement_details
  FOR EACH ROW EXECUTE FUNCTION app.check_statement_detail();

CREATE FUNCTION app.require_statement_detail() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.owner_statement_details d WHERE d.org_id=NEW.org_id
      AND d.statement_id=NEW.statement_id AND d.version_id=NEW.id AND d.detail->'snapshot'=NEW.snapshot) THEN
    RAISE EXCEPTION 'Correction requires detail' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.require_statement_detail() FROM PUBLIC, anon, authenticated, service_role;
CREATE CONSTRAINT TRIGGER statement_version_requires_detail
  AFTER INSERT ON app.b014_statement_versions DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.require_statement_detail();

-- NULL is denial. An authorized but unreadable version returns only an error
-- marker. A history selector cannot influence a document or a source read.
CREATE FUNCTION app.statement_document(p_statement uuid, p_kind text, p_session uuid,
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
    IF s.status<>'issued' OR p_mode='roster' OR NOT EXISTS (
      SELECT 1 FROM public.contacts c JOIN public.property_owners po ON po.org_id=c.org_id AND po.owner_contact_id=c.id
       WHERE c.org_id=s.org_id AND c.id=s.owner_contact_id AND c.user_id=actor AND c.is_owner AND c.archived_at IS NULL
         AND po.effective_from<=scope_day AND (po.effective_to IS NULL OR po.effective_to>scope_day)
    ) THEN RETURN NULL; END IF;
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
  SELECT x.detail INTO d FROM app.owner_statement_details x
   WHERE x.org_id=s.org_id AND x.statement_id=s.id AND x.version_id IS NOT DISTINCT FROM v.id;
  IF d IS NULL THEN
    IF v.id IS NOT NULL THEN RETURN unavailable; END IF;
    -- Only proven v1 may use legacy rows. Unlinked rent is not provenance.
    m:=jsonb_build_object('opening_minor',s.opening_balance_minor::text,'company_rent_minor',s.rent_received_minor::text,
      'direct_rent_minor',s.direct_rent_minor::text,'other_income_minor',s.other_income_minor::text,
      'management_fee_minor',s.management_fee_minor::text,'expenses_minor',s.expenses_minor::text,
      'payouts_minor',s.payouts_minor::text,'closing_minor',s.closing_balance_minor::text,'prepay_draws_minor','0',
      'calculation_policy',s.fee_rule_snapshot->>'calculation_policy');
    props:=ARRAY(SELECT DISTINCT l.property_id FROM public.owner_statement_lines l
      WHERE l.org_id=s.org_id AND l.statement_id=s.id AND l.property_id IS NOT NULL);
  ELSE
    m:=d->'snapshot';
    IF (d->>'owner_contact_id'=s.owner_contact_id::text AND m->>'statement_id'=s.id::text
        AND m->>'currency'=s.currency::text AND m->>'period_start'=s.period_start::text
        AND m->>'period_end'=s.period_end::text AND (v.id IS NULL OR m=v.snapshot)) IS NOT TRUE THEN
      RETURN unavailable;
    END IF;
    props:=ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(d->'properties'));
  END IF;
  IF p_kind='owner' AND EXISTS (
    SELECT 1 FROM unnest(props) prop(id) WHERE NOT EXISTS (
      SELECT 1 FROM public.property_owners po JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
      WHERE po.org_id=s.org_id AND po.property_id=prop.id AND c.user_id=actor AND c.is_owner AND c.archived_at IS NULL
        AND po.effective_from<=scope_day AND (po.effective_to IS NULL OR po.effective_to>scope_day)
    )
  ) THEN RETURN NULL; END IF;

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
REVOKE ALL ON FUNCTION app.statement_document(uuid,text,uuid,text,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.statement_document(uuid,text,uuid,text,uuid) TO authenticated;

-- Replace only the owner predicate. CREATE OR REPLACE keeps the OID, owner
-- and ACL. Refuse drift in the reviewed B086 function body.
DO $pin$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid=
      'app.b086_read(uuid,uuid,text,uuid,text,uuid,text,uuid,boolean)'::regprocedure)
      IS DISTINCT FROM 'e839bb2cca21217831ac30011fae24f6' THEN
    RAISE EXCEPTION 'B086 reader preimage mismatch';
  END IF;
END $pin$;
CREATE OR REPLACE FUNCTION app.b086_read(p_org uuid,p_live uuid,p_env text,p_session uuid,p_kind text,p_payment uuid,p_view text,p_statement uuid,p_env_v2 boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a uuid; p public.payments; role_name text; allowed boolean:=false; x app.b086_report_screenshots;
BEGIN
 IF NOT app.b086_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 a:=app.b086_admit(p_org,p_live,p_env,p_session);
 SELECT * INTO p FROM public.payments WHERE org_id=p_org AND id=p_payment AND source='tenant_portal';
 IF p.id IS NULL THEN RETURN NULL; END IF;
 IF p_kind='tenant' AND p_view='own' THEN
  allowed:=p.submitted_by=a AND p.status<>'withdrawn' AND app.b086_tenant(p_org,p.lease_id,a);
 ELSIF p_kind='staff' AND p_view IN ('confirm','history') THEN
  IF app.b056_member_paused(p_live,a) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  SELECT m.role::text INTO role_name FROM public.org_members m WHERE m.org_id=p_live AND m.user_id=a AND m.status='active';
  allowed:=CASE p_view WHEN 'confirm' THEN role_name IN ('admin','manager','accountant') AND p.status='submitted' ELSE role_name IN ('admin','manager') END;
  IF allowed THEN PERFORM public.b017_authorize(p_org,a,p_session,'pay.record',false); END IF;
 ELSIF p_kind='owner' AND p_view='owner' AND p.status='confirmed' AND p_statement IS NOT NULL THEN
  -- MGT-156-AC5: the same current, complete provenance as the owner report.
  allowed:=(app.statement_document(p_statement,'owner',p_session,'rent')->'payments')
    @> jsonb_build_array(jsonb_build_object('paymentId',p.id));
 END IF;
 IF allowed IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT asset.* INTO x FROM app.b086_report_screenshot_links link JOIN app.b086_report_screenshots asset
 ON asset.org_id=link.org_id AND asset.lease_id=link.lease_id AND asset.id=link.asset_id
 WHERE link.org_id=p_org AND link.payment_id=p.id AND link.lease_id=p.lease_id;
 IF x.id IS NULL THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('path',x.storage_path,'mime',x.mime,'size',x.size_bytes,'sha256',x.sha256);
END $$;

COMMIT;
