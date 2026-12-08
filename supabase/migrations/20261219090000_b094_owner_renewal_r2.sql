-- B-094 R2 / OWN-36-AC1, MGT-130 lower-rent ruling (hub #350, 0bd67dff).
-- Save is the publication event. Existing immutable terms revisions are proposals; no new table,
-- direct grants or flag values. The successor/handoff readiness rules still require owner agreement.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Preserve R1 owner admission; brand_v3 was already required by the R1 application.
CREATE OR REPLACE FUNCTION app.b094_renewal_enabled(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT count(*) = 2 FROM public.organizations o
    JOIN public.platform_settings f ON f.key IN ('owner_renewal_v1', 'owner_rules')
   WHERE o.id = p_org AND o.feature_flags -> 'brand_v3' = 'true'::jsonb AND o.feature_flags -> f.key = 'true'::jsonb
     AND f.value -> 'enabled' = 'true'::jsonb AND jsonb_typeof(f.value -> 'allowed_org_ids') = 'array'
     -- Every well-formed UUID array that R1 admitted still passes; malformed arrays fail closed.
     AND CASE WHEN jsonb_typeof(f.value -> 'allowed_org_ids') = 'array' THEN
       NOT EXISTS (SELECT 1 FROM jsonb_array_elements(f.value -> 'allowed_org_ids') a(value)
         WHERE jsonb_typeof(a.value) <> 'string' OR (a.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
       ELSE false END
     AND f.value -> 'allowed_org_ids' @> jsonb_build_array(p_org::text)
$$;

REVOKE ALL ON FUNCTION app.b094_renewal_enabled(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The same exact predicate serves both owner question read and answer admission.
CREATE FUNCTION app.b094_asks_owner(p_org uuid, p_rule text, p_currency text, p_frequency text, p_rent bigint,
  p_proposal_currency text, p_monthly_rent bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT coalesce(p_rule = 'ask_every_time' OR (
   p_rule = 'delegate_unless_lower' AND app.b071_enabled(p_org, true) AND p_proposal_currency = p_currency
   AND p_monthly_rent::numeric * (CASE p_frequency WHEN 'monthly' THEN 1 WHEN 'quarterly' THEN 3 WHEN 'yearly' THEN 12 END) < p_rent
 ), false)
$$;
REVOKE ALL ON FUNCTION app.b094_asks_owner(uuid,text,text,text,bigint,text,bigint) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION app.b071_snapshot(p_org uuid,p_lease uuid,p_inputs jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE oldrow public.leases; money_unit integer; new_terms jsonb; owner_cards jsonb; tenant_choice text; tenant_revision integer;
 notice_revision integer; primary_row record; snapshot jsonb; zone text; last_terms integer; saved_proposal app.lease_renewal_term_revisions; deposit_rule record; deposit_state text:='none'; valid_terms boolean; parties_ready boolean; proposal_editable boolean;
BEGIN
 SELECT * INTO oldrow FROM public.leases WHERE org_id=p_org AND id=p_lease;
 IF oldrow.id IS NULL THEN RETURN NULL; END IF;
 SELECT minor_unit INTO money_unit FROM public.currencies WHERE code=oldrow.currency;
 SELECT false regional_enabled,NULL::uuid rule_id,NULL::numeric max_months,NULL::text enforcement INTO deposit_rule;
 new_terms:=app.b071_terms(p_inputs,oldrow.currency,money_unit);
 IF new_terms IS NOT NULL THEN
  SELECT * INTO deposit_rule FROM public.resolve_deposit_rule(p_org,oldrow.property_id,(new_terms->>'startDate')::date);
  IF NOT FOUND THEN RAISE EXCEPTION 'deposit policy unavailable'; END IF;
  IF NOT deposit_rule.regional_enabled AND (p_inputs->>'depositMonths')::numeric>2 THEN deposit_state:='reason';
  ELSIF deposit_rule.regional_enabled AND deposit_rule.max_months IS NOT NULL AND (p_inputs->>'depositMonths')::numeric>deposit_rule.max_months THEN
   deposit_state:=CASE deposit_rule.enforcement WHEN 'hard_block' THEN 'block' WHEN 'override_required' THEN 'reason' WHEN 'warn' THEN 'warn' ELSE 'none' END;
  END IF;
 END IF;
 SELECT * INTO saved_proposal FROM app.lease_renewal_term_revisions WHERE org_id=p_org AND lease_id=p_lease ORDER BY revision DESC LIMIT 1;
 -- A saved proposal in a different currency cannot be interpreted as a same-currency amount.
 -- Leave conditional owners undecided (explicit intents still take precedence) until a new proposal is saved.
 owner_cards:=app.b071_owner_renewal_context(p_org,p_lease,
   CASE WHEN saved_proposal.currency IS DISTINCT FROM oldrow.currency AND saved_proposal.inputs = p_inputs
     THEN NULL ELSE new_terms->>'rentMinor' END,oldrow.currency);
 SELECT vi.choice,hi.current_revision INTO tenant_choice,tenant_revision FROM app.lease_party_intents hi
 JOIN app.lease_party_intent_versions vi ON vi.org_id=hi.org_id AND vi.lease_id=hi.lease_id AND vi.party_key=hi.party_key AND vi.revision=hi.current_revision
 WHERE hi.org_id=p_org AND hi.lease_id=p_lease AND hi.party_key='tenant';
 SELECT current_revision INTO notice_revision FROM app.lease_move_out_notices WHERE org_id=p_org AND lease_id=p_lease;
 SELECT ct.id,ct.user_id INTO primary_row FROM public.lease_parties lp JOIN public.contacts ct ON ct.org_id=lp.org_id AND ct.id=lp.contact_id
 WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.role='primary' AND ct.is_tenant AND ct.archived_at IS NULL;
 SELECT timezone INTO zone FROM public.properties WHERE org_id=p_org AND id=oldrow.property_id;
 last_terms:=saved_proposal.revision;
 snapshot:=jsonb_build_object('leaseId',p_lease,'targetId',coalesce(oldrow.target_room_id,oldrow.target_unit_id),'propertyId',oldrow.property_id,
 'successorLeaseId',(SELECT fact.source_record_id FROM app.b071_open_staff_actions fact WHERE fact.org_id=p_org AND fact.lease_id=p_lease AND fact.kind='renewal_drafted' LIMIT 1),
 'tenantContactId',primary_row.id,'tenantUserId',primary_row.user_id,'tenantChoice',tenant_choice,'intentRevision',coalesce(tenant_revision,0),
 'depositPolicy',to_jsonb(deposit_rule),'depositState',deposit_state,
 'noticeRevision',coalesce(notice_revision,0),'termsRevision',coalesce(last_terms,0),'owners',owner_cards,
 'bindings',coalesce((SELECT jsonb_agg(jsonb_build_array(binding.id,binding.owner_contact_id,binding.effective_from,binding.effective_to,binding.ownership_bp) ORDER BY binding.id)
 FROM public.property_owners binding WHERE binding.org_id=p_org AND binding.property_id=oldrow.property_id),'[]'::jsonb),
 'baseline',md5(to_jsonb(oldrow)::text),'terms',new_terms,'inputs',p_inputs,
 'intentFingerprint',md5(jsonb_build_array(oldrow.id,oldrow.start_date,oldrow.end_date,oldrow.status,oldrow.terminated_on,oldrow.moved_out_on,zone)::text));
 parties_ready:=coalesce(tenant_choice='renew',false) AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(owner_cards) card WHERE card->>'choice'<>'renew');
 valid_terms:=primary_row.user_id IS NOT NULL AND new_terms IS NOT NULL AND deposit_state<>'block'
 AND NOT EXISTS(SELECT 1 FROM public.leases occupied WHERE occupied.org_id=p_org AND occupied.status IN ('active','pending_signature')
 AND daterange(occupied.start_date,occupied.end_date,'[]') && daterange((new_terms->>'startDate')::date,(new_terms->>'endDate')::date,'[]')
 AND ((oldrow.target_room_id IS NOT NULL AND (occupied.target_room_id=oldrow.target_room_id OR occupied.target_unit_id=oldrow.unit_id))
 OR (oldrow.target_unit_id IS NOT NULL AND occupied.unit_id=oldrow.unit_id)));
 -- A conditional owner may need a proposal before agreement (including mixed owner rules).
 -- Once saved, replacement stays available while the tenant still wants to renew.
 proposal_editable:=coalesce(tenant_choice='renew',false) AND app.b094_renewal_enabled(p_org)
   AND (coalesce(last_terms,0)>0 OR EXISTS (
     SELECT 1 FROM jsonb_array_elements(owner_cards) card WHERE card->>'rule'='delegate_unless_lower'));
 RETURN snapshot||jsonb_build_object('fingerprint',md5(snapshot::text),'mutable',app.b071_mutable(p_org,p_lease),
 'ready',parties_ready AND valid_terms,
 -- Existing saves remain available when fully ready. Only the R2 branch gains pre-readiness saving.
 'proposalEditable',proposal_editable,
 'proposalSavable',valid_terms AND (parties_ready OR proposal_editable));
END $$;

REVOKE ALL ON FUNCTION app.b071_snapshot(uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION app.b071_save_renewal_terms(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_request uuid,p_expected text,p_inputs jsonb,p_reason text,p_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE snapshot jsonb; prior app.lease_renewal_receipts; payload jsonb; result jsonb; next_rev integer;
BEGIN
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 -- The context includes the archive lock. Acquire it before the flag rows, as in the owner writer.
 PERFORM app.b071_lock_context(p_org,p_lease);
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 PERFORM 1 FROM public.platform_settings WHERE key IN ('lease_renewal','owner_rules','owner_renewal_v1') ORDER BY key FOR SHARE;
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 IF NOT app.b071_admission(p_org,p_live,p_env,p_session,p_v2,true) THEN RETURN '{"status":"disabled"}'; END IF;
 payload:=jsonb_build_array('terms-v1',p_lease,p_expected,p_inputs,p_reason);
 SELECT * INTO prior FROM app.lease_renewal_receipts WHERE org_id=p_org AND actor_user_id=auth.uid() AND request_id=p_request;
 IF FOUND THEN IF prior.payload=payload THEN RETURN prior.result||'{"replayed":true}'; ELSE RETURN '{"status":"conflict"}'; END IF; END IF;
 snapshot:=app.b071_snapshot(p_org,p_lease,p_inputs);
 IF snapshot->>'fingerprint' IS DISTINCT FROM p_expected THEN RETURN '{"status":"conflict"}'; END IF;
 IF snapshot->'mutable' IS DISTINCT FROM 'true'::jsonb THEN RETURN '{"status":"locked"}'; END IF;
 IF snapshot->'proposalSavable' IS DISTINCT FROM 'true'::jsonb THEN RETURN '{"status":"invalid"}'; END IF;
 IF snapshot->>'depositState'='reason' AND coalesce(btrim(p_reason),'')='' THEN RETURN '{"status":"invalid","key":"errors.depositCap"}'; END IF;
 next_rev:=(snapshot->>'termsRevision')::integer+1;
 INSERT INTO app.lease_renewal_term_revisions(org_id,lease_id,revision,predecessor,actor_user_id,request_id,inputs,terms,context_fingerprint,start_date,months,monthly_rent_minor,due_day,deposit_months,currency,minor_unit,end_date,deposit_amount_minor,deposit_override_reason)
 VALUES(p_org,p_lease,next_rev,CASE WHEN next_rev>1 THEN next_rev-1 END,auth.uid(),p_request,p_inputs,snapshot->'terms',p_expected,
 (p_inputs->>'startDate')::date,(p_inputs->>'months')::integer,(snapshot->'terms'->>'rentMinor')::bigint,(p_inputs->>'dueDay')::integer,
 (p_inputs->>'depositMonths')::numeric,snapshot->'terms'->>'currency',(snapshot->'terms'->>'minorUnit')::integer,
 (snapshot->'terms'->>'endDate')::date,(snapshot->'terms'->>'depositMinor')::bigint,nullif(btrim(p_reason),''));
 result:=jsonb_build_object('status','saved','revision',next_rev);
 INSERT INTO app.lease_renewal_receipts(org_id,actor_user_id,request_id,lease_id,operation,payload,result) VALUES(p_org,auth.uid(),p_request,p_lease,'terms',payload,result);
 INSERT INTO app.lease_renewal_audit(org_id,actor_user_id,request_id,lease_id,operation,changed_fields) VALUES(p_org,auth.uid(),p_request,p_lease,'terms','["inputs"]');
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id)
 VALUES(p_org,auth.uid(),CASE WHEN app.has_role(p_org,'{admin}'::public.org_role[]) THEN 'admin' ELSE 'manager' END,
 'lease_renewal_term_revisions',p_lease,'insert','renewal_terms_saved',jsonb_build_object('leaseId',p_lease,'revision',next_rev,'changedFields',jsonb_build_array('inputs')),p_request);
 PERFORM app.b089_context(p_org,p_live,p_env,p_session,true);
 RETURN result;
END $$;

REVOKE ALL ON FUNCTION app.b071_save_renewal_terms(uuid,uuid,text,uuid,uuid,uuid,text,jsonb,text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b071_save_renewal_terms(uuid,uuid,text,uuid,uuid,uuid,text,jsonb,text,boolean) TO service_role;

CREATE OR REPLACE FUNCTION app.b094_owner_renewal_home(p_org uuid, p_live uuid, p_env text, p_session uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who record; rule text; questions jsonb; renewed jsonb; move_outs jsonb;
BEGIN
  SELECT * INTO who FROM app.b094_renewal_owner(p_org, p_live, p_env, p_session);
  IF who.actor IS NULL THEN RETURN NULL; END IF;
  SELECT coalesce((SELECT r.renewal_rule FROM app.b091_owner_rule_revisions r
                    WHERE r.org_id = p_org AND r.owner_contact_id = who.owner_id ORDER BY r.revision DESC LIMIT 1), 'delegate_notify')
    INTO rule;
  WITH owned AS (
    SELECT DISTINCT pr.id, pr.name FROM public.property_owners po
      JOIN public.properties pr ON pr.org_id = po.org_id AND pr.id = po.property_id AND pr.archived_at IS NULL
     WHERE po.org_id = p_org AND po.owner_contact_id = who.owner_id
       AND po.effective_from <= who.today AND (po.effective_to IS NULL OR po.effective_to > who.today)
  ), named AS (
    SELECT l.*, owned.name AS property_name, u.label AS unit_label, rm.label AS room_label,
      (SELECT ct.display_name FROM public.lease_parties lp JOIN public.contacts ct ON ct.org_id = lp.org_id AND ct.id = lp.contact_id
        WHERE lp.org_id = l.org_id AND lp.lease_id = l.id AND lp.role = 'primary' ORDER BY ct.id LIMIT 1) AS tenant
      FROM public.leases l JOIN owned ON owned.id = l.property_id
      LEFT JOIN public.units u ON u.org_id = l.org_id AND u.id = l.unit_id
      LEFT JOIN public.rooms rm ON rm.org_id = l.org_id AND rm.id = l.target_room_id
     WHERE l.org_id = p_org
  )
  SELECT
    coalesce((SELECT jsonb_agg(jsonb_build_object('leaseId', q.id, 'tenant', q.tenant, 'endDate', q.end_date, 'property', q.property_name,
        'unit', q.unit_label, 'room', q.room_label, 'revision', coalesce(h.current_revision, 0), 'proposalRevision', coalesce(p.revision, 0), 'undecided', coalesce(v.choice = 'undecided', false),
        'proposalRent', CASE WHEN rule = 'delegate_unless_lower' THEN
          jsonb_build_object('rentMinor', p.monthly_rent_minor::text, 'currency', p.currency, 'minorUnit', p.minor_unit) ELSE NULL END)
        ORDER BY q.end_date, q.id)
      FROM named q
      LEFT JOIN app.lease_party_intents h ON h.org_id = q.org_id AND h.lease_id = q.id AND h.party_key = 'owner:' || who.owner_id::text
      LEFT JOIN app.lease_party_intent_versions v ON v.org_id = h.org_id AND v.lease_id = h.lease_id AND v.party_key = h.party_key AND v.revision = h.current_revision
      LEFT JOIN LATERAL app.read_effective_move_out_notice(q.org_id, q.id, who.today) n ON true
      LEFT JOIN LATERAL (SELECT t.revision, t.currency, t.monthly_rent_minor, t.minor_unit FROM app.lease_renewal_term_revisions t
        WHERE t.org_id=q.org_id AND t.lease_id=q.id ORDER BY t.revision DESC LIMIT 1) p ON true
     WHERE app.b094_asks_owner(p_org, rule, q.currency, q.rent_frequency::text, q.rent_amount_minor, p.currency, p.monthly_rent_minor)
       AND q.status = 'active' AND q.start_date <= who.today AND q.end_date BETWEEN who.today AND who.today + 60
       AND q.terminated_on IS NULL AND (q.moved_out_on IS NULL OR q.moved_out_on > who.today)
       AND q.renewal_status IS DISTINCT FROM 'renewed' AND n.planned_on IS NULL
       AND (v.choice IS NULL OR v.choice = 'undecided')
       AND NOT EXISTS (SELECT 1 FROM app.b071_open_staff_actions f WHERE f.org_id = q.org_id AND f.lease_id = q.id AND f.kind IN ('renewal_drafted', 'handover_scheduled'))
       AND NOT EXISTS (SELECT 1 FROM public.leases s WHERE s.org_id = q.org_id AND s.previous_lease_id = q.id AND s.status <> 'cancelled')), '[]'::jsonb),
    coalesce((SELECT jsonb_agg(jsonb_build_object('leaseId', s.id, 'tenant', s.tenant, 'endDate', s.end_date, 'property', s.property_name,
        'unit', s.unit_label, 'room', s.room_label, 'rentMinor', s.rent_amount_minor::text, 'frequency', s.rent_frequency,
        'currency', s.currency, 'minorUnit', cu.minor_unit) ORDER BY s.start_date DESC, s.id)
      FROM named s JOIN public.currencies cu ON cu.code = s.currency
     WHERE s.previous_lease_id IS NOT NULL AND s.status IN ('pending_signature', 'active')
       AND s.start_date >= who.today - 30 AND app.b001s3b_lease_signed(p_org, s.id)), '[]'::jsonb),
    coalesce((SELECT jsonb_agg(jsonb_build_object('leaseId', m.id, 'tenant', m.tenant, 'plannedOn', n.planned_on, 'property', m.property_name,
        'unit', m.unit_label, 'room', m.room_label) ORDER BY n.planned_on, m.id)
      FROM named m CROSS JOIN LATERAL app.read_effective_move_out_notice(m.org_id, m.id, who.today) n
     WHERE m.status = 'active' AND n.declined IS TRUE AND n.planned_on >= who.today), '[]'::jsonb)
  INTO questions, renewed, move_outs;
  RETURN jsonb_build_object('rule', rule, 'today', who.today, 'questions', questions, 'renewed', renewed, 'moveOuts', move_outs);
END $$;

REVOKE ALL ON FUNCTION app.b094_owner_renewal_home(uuid,uuid,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b094_owner_renewal_home(uuid,uuid,text,uuid) TO service_role;

-- New app answers name the displayed proposal revision.
CREATE FUNCTION app.b094_owner_renewal_answer(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid,
  p_lease uuid, p_expected integer, p_proposal_revision integer, p_choice text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who record; l public.leases; party text; h app.lease_party_intents; v app.lease_party_intent_versions; n record;
  rule text; payload jsonb; receipt app.lease_intent_receipts; rev integer; result jsonb; target uuid; proposal app.lease_renewal_term_revisions;
BEGIN
  IF p_org IS NULL OR p_request IS NULL OR p_lease IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('b094/owner-renewal/' || p_org::text || '/' || p_request::text, 0));
  PERFORM app.b071_lock_context(p_org, p_lease);
  -- The B-091 lock set before any admission decision: the session row, the actor's owner contacts (B-091's rule
  -- writer holds these FOR UPDATE, so a rule change and an answer serialize), the org/live rows and all three platform flag rows.
  SELECT x.user_id INTO target FROM public.auth_sessions x WHERE x.id = p_session FOR SHARE;
  PERFORM 1 FROM public.contacts c WHERE c.org_id = p_org AND c.user_id = target AND c.is_owner ORDER BY c.id FOR SHARE;
  PERFORM 1 FROM public.organizations o WHERE o.id IN (p_org, p_live) ORDER BY o.id FOR SHARE;
  PERFORM 1 FROM public.platform_settings f WHERE f.key IN ('owner_renewal_v1', 'owner_rules', 'lease_renewal') ORDER BY f.key FOR SHARE;
  SELECT * INTO who FROM app.b094_renewal_owner(p_org, p_live, p_env, p_session);
  IF who.actor IS NULL THEN RETURN jsonb_build_object('status', 'disabled'); END IF;
  payload := jsonb_build_array('b094-renew-v2', p_lease, p_expected, p_proposal_revision, p_choice);
  SELECT * INTO receipt FROM app.lease_intent_receipts WHERE org_id = p_org AND actor_user_id = who.actor AND request_id = p_request FOR UPDATE;
  IF FOUND THEN
    -- An R1 receipt has no proposal revision; preserve its replay across migration and later proposals.
    IF receipt.payload = payload OR receipt.payload = jsonb_build_array('b094-renew-v1', p_lease, p_expected, p_choice) THEN RETURN receipt.result || '{"replayed":true}'::jsonb; END IF;
    RETURN jsonb_build_object('status', 'conflict');
  END IF;
  IF p_choice IS NULL OR p_choice NOT IN ('renew', 'decline', 'undecided') OR p_expected IS NULL OR p_expected < 0 OR p_proposal_revision IS NULL OR p_proposal_revision < 0 THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  SELECT * INTO l FROM public.leases WHERE org_id = p_org AND id = p_lease;
  -- The lease's property must be one this owner contact owns today (B-091 dates); anything else is not theirs.
  IF l.id IS NULL OR NOT EXISTS (SELECT 1 FROM public.property_owners po
       JOIN public.properties pr ON pr.org_id = po.org_id AND pr.id = po.property_id AND pr.archived_at IS NULL
      WHERE po.org_id = p_org AND po.property_id = l.property_id AND po.owner_contact_id = who.owner_id
        AND po.effective_from <= who.today AND (po.effective_to IS NULL OR po.effective_to > who.today)) THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  SELECT coalesce((SELECT r.renewal_rule FROM app.b091_owner_rule_revisions r
                    WHERE r.org_id = p_org AND r.owner_contact_id = who.owner_id ORDER BY r.revision DESC LIMIT 1), 'delegate_notify')
    INTO rule;
  party := 'owner:' || who.owner_id::text;
  SELECT * INTO h FROM app.lease_party_intents WHERE org_id = p_org AND lease_id = p_lease AND party_key = party;
  SELECT * INTO v FROM app.lease_party_intent_versions WHERE org_id = p_org AND lease_id = p_lease AND party_key = party AND revision = h.current_revision;
  SELECT * INTO n FROM app.read_effective_move_out_notice(p_org, p_lease, who.today);
  SELECT * INTO proposal FROM app.lease_renewal_term_revisions WHERE org_id=p_org AND lease_id=p_lease ORDER BY revision DESC LIMIT 1;
  -- Version check before question admission: replacement by equal/higher is stale too.
  IF p_proposal_revision IS DISTINCT FROM coalesce(proposal.revision, 0) THEN
    RETURN jsonb_build_object('status', 'conflict', 'revision', coalesce(h.current_revision, 0));
  END IF;
  -- The same conditions as the reader's question: anything else means the question is no longer on 首頁.
  IF NOT app.b094_asks_owner(p_org, rule, l.currency, l.rent_frequency::text, l.rent_amount_minor, proposal.currency, proposal.monthly_rent_minor) OR l.status <> 'active' OR l.start_date > who.today OR l.end_date IS NULL
     OR l.end_date < who.today OR l.end_date > who.today + 60 OR l.terminated_on IS NOT NULL OR l.moved_out_on <= who.today
     OR l.renewal_status IS NOT DISTINCT FROM 'renewed' OR n.planned_on IS NOT NULL
     OR EXISTS (SELECT 1 FROM app.b071_open_staff_actions f WHERE f.org_id = p_org AND f.lease_id = p_lease AND f.kind IN ('renewal_drafted', 'handover_scheduled'))
     OR EXISTS (SELECT 1 FROM public.leases s WHERE s.org_id = p_org AND s.previous_lease_id = p_lease AND s.status <> 'cancelled') THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  IF p_expected IS DISTINCT FROM coalesce(h.current_revision, 0) OR (v.choice IS NOT NULL AND v.choice <> 'undecided') THEN
    RETURN jsonb_build_object('status', 'conflict', 'revision', coalesce(h.current_revision, 0));
  END IF;
  rev := coalesce(h.current_revision, 0) + 1;
  IF h.lease_id IS NULL THEN
    INSERT INTO app.lease_party_intents (org_id, lease_id, party_key, side, party_contact_id, origin, answerer_user_id, answerer_contact_id, current_revision)
    VALUES (p_org, p_lease, party, 'owner', who.owner_id, 'owner_app', who.actor, who.owner_id, rev);
  ELSE
    UPDATE app.lease_party_intents SET current_revision = rev,
      answerer_user_id = coalesce(answerer_user_id, who.actor), answerer_contact_id = coalesce(answerer_contact_id, who.owner_id)
     WHERE org_id = p_org AND lease_id = p_lease AND party_key = party;
  END IF;
  INSERT INTO app.lease_party_intent_versions (org_id, lease_id, revision, choice, operation, source, recorder_user_id, stated_on, predecessor, party_key, staff_channel)
  VALUES (p_org, p_lease, rev, p_choice, CASE WHEN v.choice IS NULL THEN 'answer' ELSE 'change' END, 'owner_app', who.actor, who.today,
          CASE WHEN rev > 1 THEN rev - 1 END, party, NULL);
  INSERT INTO app.lease_intent_audit (org_id, lease_id, actor_user_id, persona, operation, old_revision, new_revision, request_id, changed_fields, party_key)
  VALUES (p_org, p_lease, who.actor, 'owner', CASE WHEN v.choice IS NULL THEN 'answer' ELSE 'change' END, h.current_revision, rev, p_request,
          jsonb_build_object('choice', p_choice, 'source', 'owner_app'), party);
  INSERT INTO public.audit_log (org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, new_row, request_id)
  VALUES (p_org, who.actor, 'owner', 'lease_party_intents', p_lease::text, 'insert', 'renewal_intent_saved',
          jsonb_build_object('leaseId', p_lease, 'partyKey', party, 'revision', rev, 'choice', p_choice, 'source', 'owner_app'), p_request::text);
  result := jsonb_build_object('status', 'saved', 'revision', rev, 'choice', p_choice);
  INSERT INTO app.lease_intent_receipts (org_id, actor_user_id, request_id, lease_id, payload, result)
  VALUES (p_org, who.actor, p_request, p_lease, payload, result);
  RETURN result || '{"replayed":false}'::jsonb;
END $$;

REVOKE ALL ON FUNCTION app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,integer,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,integer,text) TO service_role;
-- Deploy-window compatibility: the previous app has no proposal revision argument.
-- Fail closed for new delegate_unless_lower answers: the old UI cannot display the lower-rent proposal. Existing receipts still replay.
-- Keep the R1 signature until that app is retired; drop it in a later migration.
CREATE OR REPLACE FUNCTION app.b094_owner_renewal_answer(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid,
  p_lease uuid, p_expected integer, p_choice text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE proposal_revision integer; target uuid; who record; rule text;
BEGIN
  IF p_org IS NULL OR p_request IS NULL OR p_lease IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  -- Same lock order as the versioned writer; its re-entrant locks hold through the answer.
  PERFORM pg_advisory_xact_lock(hashtextextended('b094/owner-renewal/' || p_org::text || '/' || p_request::text, 0));
  PERFORM app.b071_lock_context(p_org, p_lease);
  SELECT x.user_id INTO target FROM public.auth_sessions x WHERE x.id = p_session FOR SHARE;
  PERFORM 1 FROM public.contacts c WHERE c.org_id = p_org AND c.user_id = target AND c.is_owner ORDER BY c.id FOR SHARE;
  PERFORM 1 FROM public.organizations o WHERE o.id IN (p_org, p_live) ORDER BY o.id FOR SHARE;
  PERFORM 1 FROM public.platform_settings f WHERE f.key IN ('owner_renewal_v1', 'owner_rules', 'lease_renewal') ORDER BY f.key FOR SHARE;
  SELECT * INTO who FROM app.b094_renewal_owner(p_org, p_live, p_env, p_session);
  IF who.actor IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.lease_intent_receipts
    WHERE org_id = p_org AND actor_user_id = who.actor AND request_id = p_request
      AND payload->>0 IN ('b094-renew-v2', 'b094-renew-v1')) THEN
    SELECT coalesce((SELECT r.renewal_rule FROM app.b091_owner_rule_revisions r
                    WHERE r.org_id = p_org AND r.owner_contact_id = who.owner_id ORDER BY r.revision DESC LIMIT 1), 'delegate_notify')
      INTO rule;
    IF rule = 'delegate_unless_lower' THEN RETURN jsonb_build_object('status', 'conflict'); END IF;
  END IF;
  -- A legacy request never carried a proposal revision. Reuse the revision from its
  -- receipt on retry; the versioned gateway still validates the full payload and admission.
  SELECT (payload->>3)::integer INTO proposal_revision FROM app.lease_intent_receipts
    WHERE org_id=p_org AND actor_user_id=(SELECT user_id FROM public.auth_sessions WHERE id=p_session)
      AND request_id=p_request AND lease_id=p_lease AND payload->>0='b094-renew-v2';
  IF NOT FOUND THEN
    SELECT max(revision) INTO proposal_revision FROM app.lease_renewal_term_revisions WHERE org_id=p_org AND lease_id=p_lease;
  END IF;
  RETURN app.b094_owner_renewal_answer(p_org, p_live, p_env, p_session, p_request, p_lease, p_expected, coalesce(proposal_revision, 0), p_choice);
END $$;
REVOKE ALL ON FUNCTION app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,text) TO service_role;
COMMIT;
