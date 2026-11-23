-- B-076 S3 (BR3-DEP record-visibility history reader, 看紀錄; MGT-136-AC1, AC3, AC4, AC5) per design note r2
-- (hub 20-build/receipts/b076-b079/design-note-r2.md, Codex r2 PASS) and Ron 2026-11-22 decision 2 (hub DECISIONS
-- a3872ee): payment history for admin, manager and accountant (read-only, no lease documents, no personal details);
-- lease history for admin and manager only. No UI in this slice. Default-OFF item flag record_history (no row seeded).
--
-- 1. NEW app.b076_record_history: VOLATILE service-only SECURITY DEFINER read gateway (search_path=pg_catalog,pg_temp;
--    EXECUTE to service_role only). Admission, in order: the env/live tuple; a live auth session whose user is
--    auth.uid(); an active membership of the live org that B-056 has not paused (selected and live org); effective
--    authority from public.b017_resolve (native keys when custom roles are OFF) with stmt.view (payment: admin,
--    manager, accountant) or props.view (lease: admin, manager); brand_v3 + record_history (OFF returns NULL); the
--    record in this org. Rows: the generic audit log for that payment (+ its allocations) or lease (+ parties,
--    charges, signatures), newest first, keyset paged. Named structured fields only (an allowlist), never old_row /
--    new_row snapshots (the payment's last five and reference are named fields, the transfer screenshot is not);
--    actor display names, never an email. The accountant projection never selects the reason.
-- 2. CREATE OR REPLACE app.b076a_phone_history (B-076's own narrow slice, 20261116170000): the same body plus the
--    explicit session-user binding (actor = auth.uid()) and the B-056 pause predicate on the selected and live org.
--    Signature, owner, settings and ACL are unchanged.
-- No table, policy, grant change, seed or data change. No outbound.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE FUNCTION app.b076_record_history(p_org uuid,p_live uuid,p_env text,p_session uuid,p_kind text,p_record uuid,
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
 ELSE RAISE EXCEPTION 'Invalid record history request' USING ERRCODE='22023'; END IF;
 -- 5. brand_v3 and the item flag record_history (org override + platform enabled + allowlist). OFF returns NULL.
 IF NOT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='record_history'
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
 ELSE
  SELECT btrim(l.currency) INTO cur FROM public.leases l WHERE l.org_id=p_org AND l.id=p_record;
 END IF;
 IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- Admin and manager get the staff projection (with the reason, masked by the server); everyone else admitted
 -- (the accountant, payment history only) gets the accountant-safe projection: no reason is ever selected.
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
  ('lease_signatures','status')
 ), h AS MATERIALIZED (
  SELECT a.id,a.occurred_at,a.table_name,a.action::text AS action,a.event_type,a.actor_user_id,
   CASE WHEN staff THEN a.reason END AS reason,a.old_row,a.new_row,coalesce(a.changed_cols,'{}'::text[]) AS cols
  FROM public.audit_log a
  WHERE a.org_id=p_org AND (p_after IS NULL OR a.id<p_after) AND (
   (p_kind='payment' AND ((a.table_name='payments' AND a.row_id=p_record::text)
     OR (a.table_name='payment_allocations' AND coalesce(a.new_row,a.old_row)->>'payment_id'=p_record::text)))
   OR (p_kind='lease' AND ((a.table_name='leases' AND a.row_id=p_record::text)
     OR (a.table_name IN ('lease_parties','lease_charges','lease_signatures')
      AND coalesce(a.new_row,a.old_row)->>'lease_id'=p_record::text))))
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
    || CASE WHEN staff THEN jsonb_build_object('reason',x.reason) ELSE '{}'::jsonb END ORDER BY x.rn)
   FROM v x WHERE x.rn<=page_limit),'[]'::jsonb),
  'next',(SELECT x.id::text FROM v x WHERE x.rn=page_limit AND EXISTS (SELECT 1 FROM v y WHERE y.rn>page_limit)))
 INTO result;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.b076_record_history(uuid,uuid,text,uuid,text,uuid,bigint,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b076_record_history(uuid,uuid,text,uuid,text,uuid,bigint,integer) TO service_role;

-- B-076a fix-forward (design note r2 §2, R3): session-user binding and the B-056 pause predicate.
CREATE OR REPLACE FUNCTION app.b076a_phone_history(p_org uuid,p_live uuid,p_env text,p_session uuid,p_contact uuid,
 p_after bigint DEFAULT NULL,p_limit integer DEFAULT 20)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; member_role text; tz text; tenant text; place text; result jsonb;
 page_limit integer:=greatest(1,least(50,coalesce(p_limit,20)));
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
   OR current_setting('app.env',true) IS DISTINCT FROM p_env
   OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id=p_live AND live.environment='live' AND live.live_org_id IS NULL
  WHERE o.id=p_org AND o.environment::text=p_env AND
   ((p_env='live' AND o.id=p_live AND o.live_org_id IS NULL)
    OR (p_env='sandbox' AND o.live_org_id=p_live))
 ) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT x.user_id INTO actor FROM public.auth_sessions x
 WHERE x.id=p_session AND x.revoked_at IS NULL AND x.expires_at>clock_timestamp() FOR SHARE;
 IF NOT FOUND OR actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT m.role::text INTO member_role FROM public.org_members m
 WHERE m.org_id=p_live AND m.user_id=actor AND m.status::text='active' FOR SHARE;
 IF member_role IS NULL OR member_role NOT IN ('admin','manager')
   OR app.b056_member_paused(p_live,actor) OR app.b056_member_paused(p_org,actor) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='tenant_directory_edit'
  WHERE o.id=p_org AND o.feature_flags->'tenant_directory_edit'='true'::jsonb
   AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
   AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) THEN
  RETURN NULL;
 END IF;
 IF p_contact IS NULL OR (p_after IS NOT NULL AND p_after<1) THEN
  RAISE EXCEPTION 'Invalid phone history request' USING ERRCODE='22023'; END IF;
 -- Another org's contact, a missing, archived or non-tenant contact are indistinguishable (the tenant page's population).
 SELECT c.display_name INTO tenant FROM public.contacts c
 WHERE c.org_id=p_org AND c.id=p_contact AND c.is_tenant AND c.archived_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT o.timezone INTO tz FROM public.organizations o WHERE o.id=p_org;
 SELECT pr.name||' '||u.label||coalesce(' '||r.label,'') INTO place
 FROM public.lease_parties lp
 JOIN public.leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
 JOIN public.properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id
 JOIN public.units u ON u.org_id=l.org_id AND u.id=l.unit_id
 LEFT JOIN public.rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
 WHERE lp.org_id=p_org AND lp.contact_id=p_contact AND l.status::text='active'
 ORDER BY l.created_at DESC,l.id DESC LIMIT 1;
 WITH h AS MATERIALIZED (
  SELECT a.id,a.occurred_at,cmd.actor_role,nullif(btrim(p.display_name),'') AS actor_name,
   a.old_row->>'phone_e164' AS old_phone,a.new_row->>'phone_e164' AS new_phone,
   row_number() OVER (ORDER BY a.id DESC) AS rn
  FROM public.audit_log a
  JOIN app.b015_edit_commands cmd ON cmd.org_id=a.org_id AND cmd.actor_id=a.actor_user_id
   AND cmd.request_id::text=a.request_id AND cmd.command_kind='edit' AND cmd.outcome='changed'
   AND cmd.scoped_contact_id=p_contact
  LEFT JOIN public.profiles p ON p.id=cmd.actor_id
  WHERE a.org_id=p_org AND a.table_name='contacts' AND a.row_id=p_contact::text AND a.action='update'
   AND a.reason='tenant_directory_contact_edit' AND 'phone_e164'=ANY(a.changed_cols)
   AND (p_after IS NULL OR a.id<p_after)
  ORDER BY a.id DESC
  LIMIT page_limit+1
 ), masked AS (
  -- Taiwan mobiles (+8869xxxxxxxx) read 09xx‑•••‑xxx as the frame draws them. Any other value shows its
  -- last three digits only when it has at least 8 digits (the tail is a strict minority); a shorter or
  -- digit-less value (legacy data, separators included) is fully masked. NULL or blank stays NULL.
  SELECT h.*,
   CASE WHEN h.old_phone IS NULL OR btrim(h.old_phone)='' THEN NULL
    WHEN h.old_phone ~ '^\+8869[0-9]{8}$' THEN '09'||substr(h.old_phone,6,2)||'‑•••‑'||right(h.old_phone,3)
    WHEN length(regexp_replace(h.old_phone,'[^0-9]','','g'))>=8
     THEN '•••‑•••‑'||right(regexp_replace(h.old_phone,'[^0-9]','','g'),3)
    ELSE '•••‑•••‑•••' END AS old_masked,
   CASE WHEN h.new_phone IS NULL OR btrim(h.new_phone)='' THEN NULL
    WHEN h.new_phone ~ '^\+8869[0-9]{8}$' THEN '09'||substr(h.new_phone,6,2)||'‑•••‑'||right(h.new_phone,3)
    WHEN length(regexp_replace(h.new_phone,'[^0-9]','','g'))>=8
     THEN '•••‑•••‑'||right(regexp_replace(h.new_phone,'[^0-9]','','g'),3)
    ELSE '•••‑•••‑•••' END AS new_masked
  FROM h
 )
 SELECT jsonb_build_object('tenant',tenant,'place',place,
  'rows',coalesce((SELECT jsonb_agg(jsonb_build_object('id',x.id::text,'occurredAt',x.occurred_at,
     'at',to_char(x.occurred_at AT TIME ZONE tz,'YYYY/MM/DD HH24:MI'),'status','direct',
     'actorRole',x.actor_role,'actorName',x.actor_name,'oldMasked',x.old_masked,'newMasked',x.new_masked) ORDER BY x.rn)
   FROM masked x WHERE x.rn<=page_limit),'[]'::jsonb),
  'next',(SELECT x.id::text FROM masked x WHERE x.rn=page_limit AND EXISTS (SELECT 1 FROM masked y WHERE y.rn>page_limit)))
 INTO result;
 RETURN result;
END $$;
COMMIT;
