-- MGT-236-AC14 (CoS and Design 2026-12-24): an entry under 租客應補 that was recorded by mistake can be voided, with a reason. The entry stays,
-- marked as voided, and no longer counts: not under 租客已補, not in what the settlement still owes, not in the owner's report. A bill that the
-- settlement settled stays as it is. No message goes out. A refund that was already recorded doesn't stop it: what the tenant got too much is
-- then owed under 租客應補.
-- A voided entry is given only to an app that asks for it (app.deposit_voided_entries in the transaction). The app version before this one reads
-- the entries that count, and their sum, as before. The tenant and the owner get the mark alone, never the reason or the name.
-- The changed functions are patched from their reviewed text; nothing changes if one of them differs.
-- Undo: scripts/rollback/20261231235870_void_deposit_topup.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE app.deposit_settlement_revisions DROP CONSTRAINT b011_revision_operation;
ALTER TABLE app.deposit_settlement_revisions ADD CONSTRAINT b011_revision_operation CHECK (operation IN ('open','save_line','remove_line','set_deposit',
  'begin_correction','send','record_refund','record_topup','attach_evidence','add_line','update_line','record_deposit_receipt','correct_deposit_receipt',
  'void_deposit_receipt','refresh_deposit','cancel_correction','detach_evidence','restore_evidence','add_electricity','add_bill','set_keeper','void_topup'));
ALTER TABLE app.b011_requests DROP CONSTRAINT b011_requests_op_check;
ALTER TABLE app.b011_requests ADD CONSTRAINT b011_requests_op_check CHECK (op IN ('open','save_line','remove_line','set_deposit','begin_correction','send',
  'record_refund','record_topup','prepare_evidence','attach_evidence','record_deposit_receipt','correct_deposit_receipt','void_deposit_receipt',
  'refresh_deposit','prepare_receipt_proof','cancel_correction','detach_evidence','restore_evidence','prepare_refund_proof','add_electricity','add_bill',
  'set_keeper','void_topup'));

CREATE TABLE app.deposit_settlement_topup_voids (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  settlement_id uuid NOT NULL,
  topup_id uuid NOT NULL UNIQUE,
  reason text NOT NULL CHECK (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 500),
  refund_ids uuid[] NOT NULL, -- the refunds recorded by then: they can have been paid out of this entry, later ones can't
  request_id uuid NOT NULL,
  voided_by uuid NOT NULL,
  created_at timestamptz NOT NULL,
  FOREIGN KEY (org_id, lease_id, settlement_id) REFERENCES app.deposit_settlement_records (org_id, lease_id, id),
  FOREIGN KEY (org_id, lease_id, topup_id) REFERENCES app.deposit_settlement_topups (org_id, lease_id, id)
);
CREATE INDEX deposit_settlement_topup_voids_settlement ON app.deposit_settlement_topup_voids (settlement_id);
ALTER TABLE app.deposit_settlement_topup_voids ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.deposit_settlement_topup_voids FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER deposit_settlement_topup_voids_no_change BEFORE UPDATE OR DELETE ON app.deposit_settlement_topup_voids FOR EACH ROW EXECUTE FUNCTION app.b014_history_immutable();
CREATE TRIGGER deposit_settlement_topup_voids_no_truncate BEFORE TRUNCATE ON app.deposit_settlement_topup_voids FOR EACH STATEMENT EXECUTE FUNCTION app.b014_history_immutable();

-- Whether a part of this entry pays for something that counts for the owner, by the version sent last.
CREATE FUNCTION app.b011_topup_counted(p_settlement uuid,p_topup uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT v.owner_known AND EXISTS (
   SELECT 1 FROM (SELECT m.topup_id,sum(m.amount_minor) OVER w-m.amount_minor AS a,sum(m.amount_minor) OVER w AS b
     FROM app.b011_money_left(h.id,v.deposit_held_minor) m WINDOW w AS (ORDER BY m.turn ROWS UNBOUNDED PRECEDING)) s
   JOIN app.b011_owner_parts(h.id,v.version_no) p ON least(p.starts_minor+p.amount_minor,s.b)>greatest(p.starts_minor,s.a)
   WHERE s.topup_id=p_topup AND p.kind<>'none')
  FROM app.deposit_settlement_records h JOIN app.deposit_settlement_versions v ON v.settlement_id=h.id AND v.version_no=h.sent_version WHERE h.id=p_settlement),false)
$$;
REVOKE ALL ON FUNCTION app.b011_topup_counted(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- 作廢 at an entry. Statuses: voided | disabled | invalid | unavailable | conflict (voided already, or this request was used for something else).
-- Beyond pay.record, which every settlement gateway asks for, it needs pay.reverse. The locks are those of app.b011_record_topup, in its order.
CREATE FUNCTION app.b011_void_topup(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_settlement uuid,p_topup uuid,p_reason text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE a record; h app.deposit_settlement_records; t app.deposit_settlement_topups; m jsonb; payload jsonb; prior jsonb; answer jsonb; rev bigint; why text;
BEGIN
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 PERFORM app.lock_owner_months(p_org); -- as a payment does, before anything else of the lease
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_settlement FOR UPDATE;
 PERFORM 1 FROM public.currencies c WHERE c.code=btrim(h.currency) FOR KEY SHARE;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'pay.reverse', false);
 why := btrim(p_reason);
 IF p_request IS NULL OR p_lease IS NULL OR p_settlement IS NULL OR p_topup IS NULL OR why IS NULL OR char_length(why) NOT BETWEEN 1 AND 500 THEN
  RETURN '{"status":"invalid"}'::jsonb; END IF;
 payload := jsonb_build_object('lease',p_lease,'topup',p_topup,'reason',why);
 prior := app.b011_replay(p_org, p_request, 'void_topup', a.actor, p_settlement, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 IF h.id IS NULL OR h.status <> 'confirmed' OR h.basis <> 'move_out' THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
 SELECT * INTO t FROM app.deposit_settlement_topups x WHERE x.org_id=p_org AND x.lease_id=p_lease AND x.settlement_id=h.id AND x.id=p_topup;
 IF t.id IS NULL THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
 IF EXISTS (SELECT 1 FROM app.deposit_settlement_topup_voids z WHERE z.topup_id=t.id) THEN RETURN '{"status":"conflict"}'::jsonb; END IF;
 INSERT INTO app.deposit_settlement_topup_voids(org_id,lease_id,settlement_id,topup_id,reason,refund_ids,request_id,voided_by,created_at)
 VALUES (p_org,p_lease,h.id,t.id,why,ARRAY(SELECT p.id FROM app.deposit_settlement_payments p WHERE p.settlement_id=h.id AND p.direction='refund'),
  p_request,a.actor,clock_timestamp());
 PERFORM app.b011_count_for_owner(h.id,t.id,a.actor);
 rev := h.document_revision + 1;
 UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,h.id,rev,'void_topup',app.b011_snapshot(h.id,h.sent_version)
  || jsonb_build_object('position',app.b011_position(h.id)),a.actor,h.sent_version);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,reason,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,'deposit_settlement_topups',t.id::text,'update','deposit_settlement_topup_voided',
  jsonb_build_object('lease_id',p_lease,'settlement_id',h.id,'amount_minor',t.amount_minor::text,'currency',btrim(h.currency),
   'minor_unit',h.minor_unit,'received_on',t.received_on::text,'void_reason',why),
  'deposit_topup_voided',p_request::text,clock_timestamp());
 m := app.b011_money(h.id);
 answer := jsonb_build_object('status','voided','topupId',t.id,'owedMinor',m->>'owed','paidMinor',m->>'topped');
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer)
 VALUES (p_org,p_request,'void_topup',a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b011_void_topup(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b011_void_topup(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,text) TO service_role;

DO $patch$
DECLARE fn regprocedure := 'app.b011_money(uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '06795ca827d37c162830bff7a057d5fb' THEN RAISE EXCEPTION 'void a top-up: app.b011_money differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$SELECT coalesce(sum(t.amount_minor),0), count(*) INTO topped, nt FROM app.deposit_settlement_topups t
$old$, $new$SELECT coalesce(sum(CASE WHEN z.id IS NULL THEN t.amount_minor END),0), count(*) INTO topped, nt FROM app.deposit_settlement_topups t
  LEFT JOIN app.deposit_settlement_topup_voids z ON z.topup_id=t.id
$new$);
  IF md5(amended) <> '19112877a769d74926332bd32e8293c0' THEN RAISE EXCEPTION 'void a top-up: app.b011_money was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_position(uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '4dbf0044859c468a08dd520ff545a2e5' THEN RAISE EXCEPTION 'void a top-up: app.b011_position differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  WHERE t.org_id=r.org_id AND t.lease_id=r.lease_id AND t.settlement_id=r.id;$old$, $new$  WHERE t.org_id=r.org_id AND t.lease_id=r.lease_id AND t.settlement_id=r.id
   AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_topup_voids z WHERE z.topup_id=t.id);$new$);
  IF md5(amended) <> '666a8e35454acbdf814a3cc2a0220c05' THEN RAISE EXCEPTION 'void a top-up: app.b011_position was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_money_left(uuid,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '067024e1c20f04bfcc7e4a84e3c65600' THEN RAISE EXCEPTION 'void a top-up: app.b011_money_left differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$UNION ALL SELECT p.id,false,NULL,p.amount_minor,p.reported_at FROM app.deposit_settlement_payments p WHERE p.settlement_id=p_settlement AND p.direction='refund') x
$old$, $new$UNION ALL SELECT p.id,false,NULL,p.amount_minor,greatest(p.reported_at,(SELECT max(z.created_at) FROM app.deposit_settlement_topup_voids z WHERE z.settlement_id=p_settlement AND NOT p.id=ANY(z.refund_ids)))
    FROM app.deposit_settlement_payments p WHERE p.settlement_id=p_settlement AND p.direction='refund'
   UNION ALL SELECT z.topup_id,NULL,NULL,0,z.created_at FROM app.deposit_settlement_topup_voids z WHERE z.settlement_id=p_settlement) x
$new$);
  amended := replace(amended, $old$  ORDER BY x.created_at,x.arrived DESC,x.id
$old$, $new$  ORDER BY x.created_at,x.arrived DESC NULLS FIRST,x.id
$new$);
  amended := replace(amended, $old$  IF e.arrived THEN
$old$, $new$  IF e.arrived IS NULL THEN
   -- Voided: what is left of it is gone, and so are the refunds that were paid out of it.
   rest[array_position(ids,e.id)]:=0;
  ELSIF e.arrived THEN
$new$);
  IF md5(amended) <> '4dd2f769c95fc8396465cb99d37e0da6' THEN RAISE EXCEPTION 'void a top-up: app.b011_money_left was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_topup_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '58d3269b7065009b000d4724afed1fd2' THEN RAISE EXCEPTION 'void a top-up: app.b011_topup_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$owed bigint; paid bigint;
BEGIN
$old$, $new$owed bigint; paid bigint;
 asked boolean := coalesce(current_setting('app.deposit_voided_entries',true),'')='1';
BEGIN
$new$);
  amended := replace(amended, $old$ IF owed = 0 AND paid = 0 THEN RETURN NULL; END IF;
$old$, $new$ IF owed = 0 AND paid = 0 AND NOT (asked AND EXISTS (SELECT 1 FROM app.deposit_settlement_topup_voids z WHERE z.settlement_id=h.id)) THEN RETURN NULL; END IF;
$new$);
  amended := replace(amended, $old$'receivedOn',t.received_on::text)
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO entries FROM app.deposit_settlement_topups t WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id;$old$, $new$'receivedOn',t.received_on::text)
   || CASE WHEN NOT asked THEN '{}'::jsonb
    WHEN z.id IS NOT NULL AND staff THEN jsonb_build_object('voided',jsonb_build_object('reason',z.reason,
     'by',coalesce((SELECT btrim(q.display_name) FROM public.profiles q WHERE q.id=z.voided_by),''),
     'on',(z.created_at AT TIME ZONE (SELECT o.timezone FROM public.organizations o WHERE o.id=p_org))::date::text))
    WHEN z.id IS NOT NULL THEN '{"voided":true}'::jsonb
    WHEN staff THEN jsonb_build_object('counted',app.b011_topup_counted(h.id,t.id)) ELSE '{}'::jsonb END
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO entries FROM app.deposit_settlement_topups t LEFT JOIN app.deposit_settlement_topup_voids z ON z.topup_id=t.id
 WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id AND (z.id IS NULL OR asked);$new$);
  IF md5(amended) <> 'b172ee4bef95f6d75999996a2c14a83e' THEN RAISE EXCEPTION 'void a top-up: app.b011_topup_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '2b310e697827f6a492d89a3e7f5e59f8' THEN RAISE EXCEPTION 'void a top-up: app.b011_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$draft jsonb; agreed bigint;
BEGIN
$old$, $new$draft jsonb; agreed bigint;
 asked boolean := coalesce(current_setting('app.deposit_voided_entries',true),'')='1';
BEGIN
$new$);
  amended := replace(amended, $old$'receivedOn',t.received_on::text)
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO topups FROM app.deposit_settlement_topups t WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id;$old$, $new$'receivedOn',t.received_on::text)
   || CASE WHEN z.id IS NULL THEN '{}'::jsonb ELSE '{"voided":true}'::jsonb END
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO topups FROM app.deposit_settlement_topups t LEFT JOIN app.deposit_settlement_topup_voids z ON z.topup_id=t.id
 WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id AND (z.id IS NULL OR asked);$new$);
  IF md5(amended) <> 'e2c890222950e41db86acd31e55c1b9c' THEN RAISE EXCEPTION 'void a top-up: app.b011_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;
