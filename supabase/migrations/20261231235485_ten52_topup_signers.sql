-- TEN-52-AC3 (Ron 2A, CoS 2026-12-22): deposit top-ups after move-out are payments of the lease, so only the tenants who
-- signed it (primary, co_tenant) read them. Until now everybody on the lease did, people who live there without signing too.
-- The body is 20261123180000's; the only change is the role in the tenant check. Refused as before: 42501, a 404 on the page.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE FUNCTION app.b011_topup_view(p_org uuid, p_live uuid, p_env text, p_session uuid, p_kind text, p_lease uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; staff boolean; h app.deposit_settlement_records; m jsonb; entries jsonb; tenant text; owed bigint; paid bigint;
BEGIN
 PERFORM app.b011_scope(p_org, p_live, p_env);
 SELECT x.user_id INTO actor FROM public.auth_sessions x
 WHERE x.id=p_session AND x.revoked_at IS NULL AND x.expires_at>clock_timestamp() FOR SHARE;
 IF actor IS NULL OR actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_kind IS NULL OR p_kind NOT IN ('staff','tenant','owner') OR p_lease IS NULL THEN
  RAISE EXCEPTION 'Invalid top-up view' USING ERRCODE='22023'; END IF;
 IF NOT app.b011_enabled(p_org, p_live, p_env) THEN RETURN NULL; END IF;
 staff := p_kind='staff';
 IF staff THEN
  IF app.b056_member_paused(p_org, actor) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  PERFORM public.b017_authorize(p_org, actor, p_session, 'pay.record', false);
  PERFORM app.b011_recheck(p_live, p_session, actor);
 ELSIF p_kind='tenant' THEN
  IF NOT EXISTS (SELECT 1 FROM public.lease_parties lp
   JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   JOIN public.leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
   WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND c.user_id=actor AND c.archived_at IS NULL
    AND lp.role IN ('primary','co_tenant') AND l.status::text<>'draft') THEN
   RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 ELSE
  IF NOT EXISTS (SELECT 1 FROM public.leases l
   JOIN public.property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id
   JOIN public.contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
   JOIN public.organizations o ON o.id=po.org_id
   WHERE l.org_id=p_org AND l.id=p_lease
    AND c.user_id=actor AND c.is_owner AND c.archived_at IS NULL
    AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
    AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)) THEN
   RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 END IF;
 SELECT * INTO h FROM app.deposit_settlement_records r
 WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.basis='move_out' AND r.status='confirmed';
 IF h.id IS NULL THEN RETURN NULL; END IF;
 m := app.b011_money(h.id);
 owed := (m->>'owed')::bigint; paid := (m->>'topped')::bigint;
 IF owed = 0 AND paid = 0 THEN RETURN NULL; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',t.id,'amountMinor',t.amount_minor::text,'receivedOn',t.received_on::text)
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO entries FROM app.deposit_settlement_topups t WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id;
 IF staff THEN
  SELECT c.display_name INTO tenant FROM public.lease_parties lp
  JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
  WHERE lp.org_id=p_org AND lp.lease_id=p_lease
  ORDER BY (lp.role::text='primary') DESC,lp.created_at,lp.id LIMIT 1;
 END IF;
 RETURN jsonb_build_object('settlementId',h.id,'leaseId',p_lease,'tenant',tenant,
  'currency',btrim(h.currency),'minorUnit',h.minor_unit,'depositMinor',h.deposit_held_minor::text,
  'deductionMinor',h.confirmed_total_deduction_minor::text,'owedMinor',owed::text,'paidMinor',paid::text,
  'entries',entries,'canRecord',staff AND (m->>'remainingTopup')::bigint > 0);
END $$;

REVOKE ALL ON FUNCTION app.b011_topup_view(uuid,uuid,text,uuid,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b011_topup_view(uuid,uuid,text,uuid,text,uuid) TO service_role;
COMMIT;
