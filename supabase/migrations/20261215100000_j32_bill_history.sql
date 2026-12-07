-- J3.2 follow-up: the bill-level 看紀錄 on the 收款 page (MGT-136-AC1 for invoices; hub #336, Design 12/06,
-- R11-STOPPED-ROW pattern). Stacked on 20261215090000_j32_c_deposit.sql. Authored by Claude (SQL); app code by Codex.
-- 1. CREATE OR REPLACE app.b076_record_history: adds kind 'invoice' (admin, manager, accountant with stmt.view;
--    brand_v3 + full_bill_v1, not record_history; the bill's own audit entries without routine creation; staff-written
--    reasons kept for the accountant as in B-124). Payment and lease behaviour, signature, owner and ACL unchanged.
-- 2. NEW app.j32_bill_history_marks: the per-row 「看紀錄」 signal, one call per page (service_role only).
-- 3. CREATE OR REPLACE app.j32_bill_audit_ready(): now true (the C preflight's J3217 attestation; hub #336).
-- No table, policy, seed or data change. No outbound.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE OR REPLACE FUNCTION app.b076_record_history(p_org uuid,p_live uuid,p_env text,p_session uuid,p_kind text,p_record uuid,
 p_after bigint DEFAULT NULL,p_limit integer DEFAULT 25)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; member_role text; authority jsonb; native text; staff boolean; tz text; cur text; result jsonb;
 page_limit integer:=greatest(1,least(50,coalesce(p_limit,25)));
BEGIN
 -- 1. The selected env/live tuple (verbatim from app.b076a_phone_history / B-093).
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
   OR current_setting('app.env',true) IS DISTINCT FROM p_env
   OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id=p_live AND live.environment='live' AND live.live_org_id IS NULL
  WHERE o.id=p_org AND o.environment::text=p_env AND
   ((p_env='live' AND o.id=p_live AND o.live_org_id IS NULL)
    OR (p_env='sandbox' AND o.live_org_id=p_live))
 ) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- 2. A live session whose user is the caller (explicit binding: actor = auth.uid()).
 SELECT x.user_id INTO actor FROM public.auth_sessions x
 WHERE x.id=p_session AND x.revoked_at IS NULL AND x.expires_at>clock_timestamp() FOR SHARE;
 IF NOT FOUND OR actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- 3. An active, unpaused staff membership of the live org (B-056: a paused member stays 'active' in org_members),
 --    on the selected org and the live org, whatever the custom-roles state.
 SELECT m.role::text INTO member_role FROM public.org_members m
 WHERE m.org_id=p_live AND m.user_id=actor AND m.status::text='active' FOR SHARE;
 IF member_role IS NULL OR app.b056_member_paused(p_live,actor) OR app.b056_member_paused(p_org,actor) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- 4. Effective authority in SQL: public.b017_resolve gives the native keys when custom roles are OFF and the
 --    assigned role's keys (a subset of the native role's) when they are ON.
 authority:=public.b017_resolve(p_live,actor,p_session);
 native:=authority->>'nativeRole';
 IF native IS DISTINCT FROM member_role THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_kind='payment' THEN
  -- Payment history: admin, manager, accountant (Ron 2026-11-22 decision 2), with stmt.view.
  IF native NOT IN ('admin','manager','accountant') OR NOT coalesce(authority->'keys' ? 'stmt.view',false) THEN
   RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 ELSIF p_kind='lease' THEN
  -- Lease history: admin and manager only (decision 2), with props.view.
  IF native NOT IN ('admin','manager') OR NOT coalesce(authority->'keys' ? 'props.view',false) THEN
   RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 ELSIF p_kind='invoice' THEN
  -- J3.2 bill 看紀錄 (MGT-136-AC1 for invoices, hub #336): admin, manager, accountant, with stmt.view.
  IF native NOT IN ('admin','manager','accountant') OR NOT coalesce(authority->'keys' ? 'stmt.view',false) THEN
   RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 ELSE RAISE EXCEPTION 'Invalid record history request' USING ERRCODE='22023'; END IF;
 -- 5. brand_v3 and the item flag record_history (org override + platform enabled + allowlist). OFF returns NULL.
 --    The bill history is part of the complete bill instead: brand_v3 + full_bill_v1 (CoS 12/06), not record_history.
 IF p_kind='invoice' THEN
  IF NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id=p_org AND o.feature_flags->'brand_v3'='true'::jsonb)
    OR NOT app.j32_flag_on(p_org,'full_bill_v1') THEN RETURN NULL; END IF;
 ELSIF NOT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='record_history'
  WHERE o.id=p_org AND o.feature_flags->'brand_v3'='true'::jsonb AND o.feature_flags->'record_history'='true'::jsonb
   AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
   AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) THEN
  RETURN NULL;
 END IF;
 IF p_record IS NULL OR (p_after IS NOT NULL AND p_after<1) THEN
  RAISE EXCEPTION 'Invalid record history request' USING ERRCODE='22023'; END IF;
 -- 6. The record, in this org. Another org's record and a missing one are indistinguishable.
 IF p_kind='payment' THEN
  SELECT btrim(p.currency) INTO cur FROM public.payments p WHERE p.org_id=p_org AND p.id=p_record;
 ELSIF p_kind='invoice' THEN
  SELECT btrim(i.currency) INTO cur FROM public.invoices i WHERE i.org_id=p_org AND i.id=p_record;
 ELSE
  SELECT btrim(l.currency) INTO cur FROM public.leases l WHERE l.org_id=p_org AND l.id=p_record;
 END IF;
 IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- Admin and manager get the staff projection (with the reason, masked by the server); everyone else admitted
 -- gets the accountant-safe projection. Payment history never selects the reason for the accountant. Bill history
 -- keeps staff-written reasons (void / write-off) for the accountant too, as B-124's R11-STOPPED-ROW reader does
 -- (MGT-136-AC4; hub #336); the server masks them the same way.
 staff:=native IN ('admin','manager');
 SELECT o.timezone INTO tz FROM public.organizations o WHERE o.id=p_org;
 WITH allow(tbl,col) AS (VALUES
  -- Named fields only: status codes, amounts, dates, enums, and (MGT-136-AC4 as amended by Ron via the Design
  -- Session, hub #67 efaba6c) the payment's account last five and reference. Never the transfer screenshot
  -- (proof_file_id), free-text reasons or notes, contact data or other file ids.
  ('payments','status'),('payments','amount_minor'),('payments','paid_on'),('payments','method'),
  ('payments','payer_account_last5'),('payments','reference'),
  ('payment_allocations','amount_minor'),
  ('leases','status'),('leases','rent_amount_minor'),('leases','deposit_amount_minor'),('leases','start_date'),
  ('leases','end_date'),('leases','due_day'),
  ('lease_charges','start_date'),('lease_charges','end_date'),
  ('lease_parties','role'),
  ('lease_signatures','status'),
  ('invoices','status'),('invoices','total_minor'),('invoices','paid_minor'),('invoices','due_date')
 ), h AS MATERIALIZED (
  SELECT a.id,a.occurred_at,a.table_name,a.action::text AS action,a.event_type,a.actor_user_id,
   CASE WHEN staff OR p_kind='invoice' THEN a.reason END AS reason,a.old_row,a.new_row,coalesce(a.changed_cols,'{}'::text[]) AS cols
  FROM public.audit_log a
  WHERE a.org_id=p_org AND (p_after IS NULL OR a.id<p_after) AND (
   (p_kind='payment' AND ((a.table_name='payments' AND a.row_id=p_record::text)
     OR (a.table_name='payment_allocations' AND coalesce(a.new_row,a.old_row)->>'payment_id'=p_record::text)))
   OR (p_kind='lease' AND ((a.table_name='leases' AND a.row_id=p_record::text)
     OR (a.table_name IN ('lease_parties','lease_charges','lease_signatures')
      AND coalesce(a.new_row,a.old_row)->>'lease_id'=p_record::text)))
   -- Bill history: the bill's own entries only (indexed by table_name,row_id); a line change moves total_minor.
   -- Routine creation is not a change and is left out (hub #336): the generic fn_audit entries (event_type NULL)
   -- written in the bill's creation transaction, i.e. sharing the creation insert's occurred_at (DEFAULT now(), the
   -- transaction start): the insert itself and the total/line maintenance of issuing. Named events are always kept.
   -- No insert row (pre-audit data): min() is NULL, IS NOT DISTINCT FROM is false, so every later update is kept.
   OR (p_kind='invoice' AND a.table_name='invoices' AND a.row_id=p_record::text
     AND NOT (a.event_type IS NULL AND (a.action::text='insert' OR a.occurred_at IS NOT DISTINCT FROM (SELECT min(c.occurred_at) FROM public.audit_log c
      WHERE c.org_id=p_org AND c.table_name='invoices' AND c.row_id=p_record::text AND c.action::text='insert')))))
  ORDER BY a.id DESC
  LIMIT page_limit+1
 ), r AS (
  SELECT h.*,row_number() OVER (ORDER BY h.id DESC) AS rn,
   (SELECT m.role::text FROM public.org_members m WHERE m.org_id=p_live AND m.user_id=h.actor_user_id) AS staff_role,
   (SELECT nullif(btrim(pr.display_name),'') FROM public.profiles pr WHERE pr.id=h.actor_user_id) AS staff_name,
   (SELECT nullif(btrim(c.display_name),'') FROM public.contacts c
     WHERE c.org_id=p_org AND c.user_id=h.actor_user_id AND c.is_tenant ORDER BY c.created_at,c.id LIMIT 1) AS tenant_name,
   EXISTS (SELECT 1 FROM public.contacts c WHERE c.org_id=p_org AND c.user_id=h.actor_user_id AND c.is_tenant) AS is_tenant
  FROM h
 ), v AS (
  SELECT r.*,
   CASE WHEN r.actor_user_id IS NULL THEN 'system' WHEN r.staff_role IS NOT NULL THEN 'staff'
    WHEN r.is_tenant THEN 'tenant' ELSE 'other' END AS actor_kind,
   coalesce((SELECT jsonb_agg(jsonb_build_object('field',w.tbl||'.'||w.col,
      'from',left(r.old_row->>w.col,200),'to',left(r.new_row->>w.col,200)) ORDER BY w.tbl,w.col)
     FROM allow w WHERE r.action='update' AND w.tbl=r.table_name AND w.col=ANY(r.cols)),'[]'::jsonb) AS changes,
   (r.action='update' AND EXISTS (SELECT 1 FROM unnest(r.cols) c(col) WHERE c.col NOT IN ('updated_at','created_at')
     AND NOT EXISTS (SELECT 1 FROM allow w WHERE w.tbl=r.table_name AND w.col=c.col))) AS other
  FROM r
 )
 SELECT jsonb_build_object('kind',p_kind,'projection',CASE WHEN staff THEN 'staff' ELSE 'accountant' END,'currency',cur,
  'rows',coalesce((SELECT jsonb_agg(jsonb_build_object('id',x.id::text,'occurredAt',x.occurred_at,
     'at',to_char(x.occurred_at AT TIME ZONE tz,'YYYY/MM/DD HH24:MI'),'table',x.table_name,'action',x.action,
     'event',CASE WHEN x.event_type ~ '^[a-z0-9_]{1,64}$' THEN x.event_type END,
     'actorKind',x.actor_kind,
     'actorRole',CASE WHEN x.actor_kind='staff' THEN x.staff_role END,
     'actorName',CASE WHEN x.actor_kind='staff' THEN x.staff_name WHEN x.actor_kind='tenant' THEN x.tenant_name END,
     'changes',x.changes,'other',x.other)
    || CASE WHEN staff OR p_kind='invoice' THEN jsonb_build_object('reason',x.reason) ELSE '{}'::jsonb END ORDER BY x.rn)
   FROM v x WHERE x.rn<=page_limit),'[]'::jsonb),
  'next',(SELECT x.id::text FROM v x WHERE x.rn=page_limit AND EXISTS (SELECT 1 FROM v y WHERE y.rn>page_limit)))
 INTO result;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.b076_record_history(uuid,uuid,text,uuid,text,uuid,bigint,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b076_record_history(uuid,uuid,text,uuid,text,uuid,bigint,integer) TO service_role;

-- 2. NEW app.j32_bill_history_marks: which of the given bills on the 收款 page have at least one entry in the bill
--    history above, in one call (no per-row query). Same admission as app.b076_record_history kind 'invoice'
--    (steps 1-4 copied verbatim), same flag rule, same entry predicate (creation transaction left out). Returns NULL when the flag is OFF.
CREATE FUNCTION app.j32_bill_history_marks(p_org uuid,p_live uuid,p_env text,p_session uuid,p_invoices uuid[])
RETURNS uuid[] LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; member_role text; authority jsonb; native text; result uuid[];
BEGIN
 -- 1. The selected env/live tuple (verbatim from app.b076a_phone_history / B-093).
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
   OR current_setting('app.env',true) IS DISTINCT FROM p_env
   OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id=p_live AND live.environment='live' AND live.live_org_id IS NULL
  WHERE o.id=p_org AND o.environment::text=p_env AND
   ((p_env='live' AND o.id=p_live AND o.live_org_id IS NULL)
    OR (p_env='sandbox' AND o.live_org_id=p_live))
 ) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- 2. A live session whose user is the caller (explicit binding: actor = auth.uid()).
 SELECT x.user_id INTO actor FROM public.auth_sessions x
 WHERE x.id=p_session AND x.revoked_at IS NULL AND x.expires_at>clock_timestamp() FOR SHARE;
 IF NOT FOUND OR actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- 3. An active, unpaused staff membership of the live org (B-056: a paused member stays 'active' in org_members),
 --    on the selected org and the live org, whatever the custom-roles state.
 SELECT m.role::text INTO member_role FROM public.org_members m
 WHERE m.org_id=p_live AND m.user_id=actor AND m.status::text='active' FOR SHARE;
 IF member_role IS NULL OR app.b056_member_paused(p_live,actor) OR app.b056_member_paused(p_org,actor) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- 4. Effective authority in SQL: public.b017_resolve gives the native keys when custom roles are OFF and the
 --    assigned role's keys (a subset of the native role's) when they are ON.
 authority:=public.b017_resolve(p_live,actor,p_session);
 native:=authority->>'nativeRole';
 IF native IS DISTINCT FROM member_role THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF native NOT IN ('admin','manager','accountant') OR NOT coalesce(authority->'keys' ? 'stmt.view',false) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id=p_org AND o.feature_flags->'brand_v3'='true'::jsonb)
   OR NOT app.j32_flag_on(p_org,'full_bill_v1') THEN RETURN NULL; END IF;
 IF p_invoices IS NULL OR cardinality(p_invoices)>500 THEN
  RAISE EXCEPTION 'Invalid record history request' USING ERRCODE='22023'; END IF;
 SELECT coalesce(array_agg(i.id ORDER BY i.id),'{}'::uuid[]) INTO result FROM public.invoices i
 WHERE i.org_id=p_org AND i.id=ANY(p_invoices) AND EXISTS (SELECT 1 FROM public.audit_log a
  WHERE a.org_id=p_org AND a.table_name='invoices' AND a.row_id=i.id::text
   AND NOT (a.event_type IS NULL AND (a.action::text='insert' OR a.occurred_at IS NOT DISTINCT FROM (SELECT min(c.occurred_at) FROM public.audit_log c
    WHERE c.org_id=p_org AND c.table_name='invoices' AND c.row_id=i.id::text AND c.action::text='insert'))));
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.j32_bill_history_marks(uuid,uuid,text,uuid,uuid[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.j32_bill_history_marks(uuid,uuid,text,uuid,uuid[]) TO service_role;

-- 3. The bill-level 看紀錄 is mounted: the J3217 attestation now holds. MGT-170 (J3213) still ships false.
CREATE OR REPLACE FUNCTION app.j32_bill_audit_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ SELECT true $$;
REVOKE ALL ON FUNCTION app.j32_bill_audit_ready() FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
