-- MGT-213-AC5: a report says when less than the full management fee was deducted. app.statement_document also returns
-- feeLimited: yes, no, or null when the report did not store it. It is read from the row that each version of a report
-- stores for its fee (app.owner_statement_offsets, CALC-S1), never worked out again from a fee setting.
-- Owner and staff get yes or no only. How much is left stays with staff (app.current_owner_statement_offsets).
-- Reading only: no stored report, amount or row order changes. The older app ignores the new field.
-- The function's body is checked before and after by MD5; owner, grants and settings stay.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $pin$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure) IS DISTINCT FROM '801920b916389f4613cac93676ff07e9' THEN
    RAISE EXCEPTION 'statement_document preimage mismatch';
  END IF;
END $pin$;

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
  fee jsonb;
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
     OR row_security_active('app.owner_statement_offsets'::regclass)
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
        AND coalesce(p.report_month,p.paid_on) BETWEEN s.period_start AND s.period_end AND p.confirmed_at<=cutoff AND p.updated_at<=cutoff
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

  fee:=CASE WHEN d IS NULL THEN s.fee_rule_snapshot ELSE d->'fee_rule' END;
  -- Whitelist only display fields. Never return an entire stored JSON object.
  result:=result || jsonb_build_object('opening',m->>'opening_minor','rent',m->>'company_rent_minor',
    'directRent',m->>'direct_rent_minor','other',m->>'other_income_minor','fee',m->>'management_fee_minor',
    'expenses',m->>'expenses_minor','prepayDraws',m->>'prepay_draws_minor','payouts',m->>'payouts_minor',
    'closing',m->>'closing_minor','calculationPolicy',m->>'calculation_policy','deposit',d->>'deposit',
    'feeKind',fee->>'kind','feePercentBp',fee->>'percent_bp',
    -- MGT-213-AC5: whether less than the full fee was deducted, as this version stored it. Never how much is left.
    -- A report from before that was stored has no such row: null.
    'feeLimited',(SELECT o.applied_minor<o.assessed_minor FROM app.owner_statement_offsets o
      WHERE o.org_id=s.org_id AND o.statement_id=s.id AND o.version_id IS NOT DISTINCT FROM v.id AND o.expense_id IS NULL));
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
    SELECT jsonb_agg(jsonb_build_object('line_type',l.line_type,'description',l.description,'amount',l.amount_minor::text,'expense_id',l.expense_id)
      ORDER BY l.line_type,l.description,l.id) INTO raw_lines
    FROM public.owner_statement_lines l WHERE l.org_id=s.org_id AND l.statement_id=s.id;
  ELSE raw_lines:=d->'lines';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('line_type',l->>'line_type','amount',l->>'amount',
    'description',CASE WHEN p_kind='owner' AND NOT show_names AND EXISTS (
      SELECT 1 FROM public.contacts t WHERE t.org_id=s.org_id AND t.is_tenant AND length(btrim(t.display_name))>=2
        AND strpos(l->>'description',btrim(t.display_name))>0) THEN NULL ELSE l->>'description' END,
    -- MGT-213-AC1: the cost's date. A report stores it from now on; an older one takes it from the cost, which is locked once reported.
    'date',coalesce(l->>'date',(SELECT e.incurred_on::text FROM public.expenses e
      WHERE e.org_id=s.org_id AND e.id=(l->>'expense_id')::uuid)))
    ORDER BY l->>'line_type',l->>'description',ord),'[]'::jsonb)
    INTO visible_lines FROM jsonb_array_elements(raw_lines) WITH ORDINALITY AS items(l,ord)
    WHERE l->>'line_type'<>'expense' OR (l->>'amount')::numeric<>0;
  RETURN result || jsonb_build_object('lines',visible_lines);
END $$;

DO $pin$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure) IS DISTINCT FROM 'bf0a52c2e6ff480d9478036c5548c81c' THEN
    RAISE EXCEPTION 'statement_document result mismatch';
  END IF;
END $pin$;

COMMIT;
