-- B-011 S1b: deposit-settlement refund and top-up gateways. Back end only.
-- Design: hub 20-build/receipts/b011/design-note-r3.md (§3, §5.6, §6, §8, §10) amended by design-note-r4-s1b.md
-- (B011-R12: per-entry cap 10^15, at most 100 entries per direction per settlement, running totals bounded by bigint;
-- B011-R13: a top-up needs remaining 應補 > 0; owedMinor = max(0,(T−D)+R), paidMinor = P). B011-R14 (the TS write-result
-- check) is folded into this slice (Ron PR-076 「Fold fix into build (Recommended)」).
-- Ron 2026-11-23: G7 (refund never negative; excess is 應補); PR-071 (recorded refunds/top-ups stay across corrections;
-- the remaining 應退/應補 is net of them and never negative; staff record the difference; no ledger / owner-report posting).
-- Stories: MGT-107-AC6 (記錄已退), MGT-151-AC1…AC5 (記錄已收, MO-TOPUP), OWN-22-AC1, TEN-48-AC1. QA B-011 #1 (refund ceiling),
-- #4 (one request ledger for refunds and top-ups), #7 (session admission after every wait, for the money paths too).
-- * New service_role-only SECURITY DEFINER gateways: app.b011_record_refund, app.b011_record_topup, app.b011_topup_view.
--   Same admission as S1a (locks first, b017 'pay.record', session + live membership FOR SHARE, evaluation, writes, closing
--   recheck). The S1a guard now also covers deposit_settlement_topups (append-only).
-- * The MF-3 entry points app.mf3_topup_record / app.mf3_topup_view lose service_role EXECUTE (bodies unchanged): their
--   admission checked expiry before waiting and used native roles only (B011-R02/R05). The app calls the b011 gateways.
-- * No flag change (deposit_settlement stays default OFF), no ledger, owner-report, prepayment, notification or outbox write.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- 0. Fence; payments has never been written (no writer existed), so it must be empty.
LOCK TABLE app.deposit_settlement_records, app.deposit_settlement_payments, app.deposit_settlement_topups IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM app.deposit_settlement_payments) THEN
  RAISE EXCEPTION 'B011-S1b: deposit_settlement_payments must be empty before this migration';
 END IF;
END $$;

-- 1. Refund rows (MGT-107-AC6: amount, date, method; no account data). Top-ups live in deposit_settlement_topups.
ALTER TABLE app.deposit_settlement_payments
 ADD COLUMN paid_on date NOT NULL CHECK (paid_on BETWEEN DATE '2000-01-01' AND DATE '2100-12-31'),
 ADD COLUMN version_no int NOT NULL CHECK (version_no > 0),
 ADD COLUMN minor_unit smallint NOT NULL CHECK (minor_unit BETWEEN 0 AND 4),
 ADD CONSTRAINT b011_payment_refund_only CHECK (direction = 'refund'),
 ADD CONSTRAINT b011_payment_amount_cap CHECK (amount_minor <= 1000000000000000),
 ADD CONSTRAINT b011_payment_methods CHECK (method IN ('bank_transfer','cash','other')),
 ADD CONSTRAINT b011_payment_no_account_data CHECK (account_last5 IS NULL AND payee_account_id IS NULL AND external_ref IS NULL);

-- 2. Top-ups join the S1a write guard: only from inside a gateway, append-only.
CREATE TRIGGER b011_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_settlement_topups FOR EACH ROW EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard_truncate BEFORE TRUNCATE ON app.deposit_settlement_topups FOR EACH STATEMENT EXECUTE FUNCTION app.b011_write_guard();

-- 3. Shared helper: the locked header's money figures for the money gateways. R = refunds, P = top-ups (numeric sums;
-- every entry ≤ 10^15 and at most 100 per direction, so R, P ≤ 10^17 and every figure below fits bigint).
CREATE FUNCTION app.b011_money(p_settlement uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r app.deposit_settlement_records; v app.deposit_settlement_versions; refunded numeric; topped numeric; nr int; nt int; net numeric;
BEGIN
 SELECT * INTO r FROM app.deposit_settlement_records x WHERE x.id=p_settlement;
 SELECT * INTO v FROM app.deposit_settlement_versions x WHERE x.settlement_id=r.id AND x.version_no=r.sent_version;
 SELECT coalesce(sum(p.amount_minor),0), count(*) INTO refunded, nr FROM app.deposit_settlement_payments p
  WHERE p.org_id=r.org_id AND p.lease_id=r.lease_id AND p.settlement_id=r.id AND p.direction='refund';
 SELECT coalesce(sum(t.amount_minor),0), count(*) INTO topped, nt FROM app.deposit_settlement_topups t
  WHERE t.org_id=r.org_id AND t.lease_id=r.lease_id AND t.settlement_id=r.id;
 net := (v.deposit_held_minor::numeric - v.total_deduction_minor::numeric) - refunded + topped;
 IF abs(net) > 9223372036854775807 OR refunded > 9223372036854775807 OR topped > 9223372036854775807 THEN
  RAISE EXCEPTION 'Deposit settlement position out of range' USING ERRCODE='22003';
 END IF;
 RETURN jsonb_build_object('refunded',refunded::bigint,'topped',topped::bigint,'refunds',nr,'topups',nt,
  'remainingRefund',greatest(net,0)::bigint,'remainingTopup',greatest(-net,0)::bigint,
  'owed',greatest(v.total_deduction_minor::numeric - v.deposit_held_minor::numeric + refunded,0)::bigint);
END $$;

-- 4. MGT-107-AC6: 記錄已退. The owner pays the tenant outside the app; this records the basis only (never from owner
-- prepayment, R11). Ceiling: amount ≤ remaining 應退 on the current sent version, net of recorded money (#1, PR-071).
CREATE FUNCTION app.b011_record_refund(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
 p_settlement uuid, p_amount_minor bigint, p_paid_on date, p_method text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; m jsonb; payload jsonb; prior jsonb; answer jsonb; pid uuid; rev bigint; today date;
BEGIN
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_settlement FOR UPDATE;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 IF p_request IS NULL OR p_lease IS NULL OR p_settlement IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 payload := jsonb_build_object('lease',p_lease,'amount',p_amount_minor::text,'paidOn',p_paid_on::text,'method',p_method);
 prior := app.b011_replay(p_org, p_request, 'record_refund', a.actor, p_settlement, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date INTO today FROM public.organizations o WHERE o.id=p_org;
 IF h.id IS NULL OR today IS NULL OR p_amount_minor IS NULL OR p_amount_minor < 1 OR p_amount_minor > 1000000000000000
   OR p_paid_on IS NULL OR p_paid_on < DATE '2000-01-01' OR p_paid_on > today
   OR p_method IS NULL OR p_method NOT IN ('bank_transfer','cash','other') THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF h.status <> 'confirmed' THEN RETURN '{"status":"state"}'::jsonb; END IF;
 m := app.b011_money(h.id);
 IF (m->>'refunds')::int >= 100 THEN RETURN '{"status":"limit"}'::jsonb; END IF;
 IF (m->>'remainingRefund')::bigint = 0 THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
 IF p_amount_minor > (m->>'remainingRefund')::bigint THEN
  RETURN jsonb_build_object('status','over_refund','remainingRefundMinor',m->>'remainingRefund','refundedMinor',m->>'refunded',
   'toppedUpMinor',m->>'topped');
 END IF;
 INSERT INTO app.deposit_settlement_payments(org_id,lease_id,settlement_id,direction,amount_minor,currency,method,reported_by,
  request_id,paid_on,version_no,minor_unit)
 VALUES (p_org,p_lease,h.id,'refund',p_amount_minor,btrim(h.currency),p_method,a.actor,p_request,p_paid_on,h.sent_version,h.minor_unit)
 RETURNING id INTO pid;
 rev := h.document_revision + 1;
 UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,h.id,rev,'record_refund',app.b011_snapshot(h.id,h.sent_version)
  || jsonb_build_object('position',app.b011_position(h.id)),a.actor,h.sent_version);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,'deposit_settlement_payments',pid::text,'insert','deposit_settlement_refund_recorded',
  jsonb_build_object('settlementId',h.id,'amountMinor',p_amount_minor::text,'paidOn',p_paid_on::text,'method',p_method,
   'version',h.sent_version,'revision',rev),p_request::text,clock_timestamp());
 answer := jsonb_build_object('status','recorded','paymentId',pid,'settlementId',h.id,'revision',rev,'position',app.b011_position(h.id));
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer)
 VALUES (p_org,p_request,'record_refund',a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;

-- 5. MGT-151-AC1/AC3/AC4: 記錄已收 (MO-TOPUP). Needs remaining 應補 > 0 before the entry (R13); an entry above it still saves
-- (the sheet warned first, MGT-151-AC3). Per-entry cap 10^15, at most 100 entries; no cumulative cap (R12). The answer keeps
-- the MF-3 shape: owedMinor = max(0,(T−D)+R), paidMinor = P, overMinor = max(0, P − owed).
CREATE FUNCTION app.b011_record_topup(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
 p_settlement uuid, p_amount_minor bigint, p_received_on date, p_note text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; m jsonb; payload jsonb; prior jsonb; answer jsonb; tid uuid; rev bigint;
 today date; note text; owed bigint; paid bigint;
BEGIN
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_settlement FOR UPDATE;
 PERFORM 1 FROM public.currencies c WHERE c.code=btrim(h.currency) FOR KEY SHARE;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 IF p_request IS NULL OR p_lease IS NULL OR p_settlement IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 note := nullif(btrim(p_note),'');
 payload := jsonb_build_object('lease',p_lease,'amount',p_amount_minor::text,'receivedOn',p_received_on::text,'note',note);
 prior := app.b011_replay(p_org, p_request, 'record_topup', a.actor, p_settlement, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date INTO today FROM public.organizations o WHERE o.id=p_org;
 IF today IS NULL OR p_amount_minor IS NULL OR p_amount_minor < 1 OR p_amount_minor > 1000000000000000
   OR p_received_on IS NULL OR p_received_on < DATE '2000-01-01' OR p_received_on > today
   OR char_length(coalesce(note,'')) > 500 THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF h.id IS NULL OR h.status <> 'confirmed' OR h.basis <> 'move_out' THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
 m := app.b011_money(h.id);
 IF (m->>'topups')::int >= 100 THEN RETURN '{"status":"limit"}'::jsonb; END IF;
 IF (m->>'remainingTopup')::bigint = 0 THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
 INSERT INTO app.deposit_settlement_topups(org_id,lease_id,settlement_id,amount_minor,currency,minor_unit,received_on,note,request_id,recorded_by)
 VALUES (p_org,p_lease,h.id,p_amount_minor,btrim(h.currency),h.minor_unit,p_received_on,note,p_request,a.actor) RETURNING id INTO tid;
 rev := h.document_revision + 1;
 UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,h.id,rev,'record_topup',app.b011_snapshot(h.id,h.sent_version)
  || jsonb_build_object('position',app.b011_position(h.id)),a.actor,h.sent_version);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,reason,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,'deposit_settlement_topups',tid::text,'insert','deposit_settlement_topup_recorded',
  jsonb_build_object('lease_id',p_lease,'settlement_id',h.id,'amount_minor',p_amount_minor::text,'currency',btrim(h.currency),
   'minor_unit',h.minor_unit,'received_on',p_received_on::text,'note',note),
  'deposit_topup_recorded',p_request::text,clock_timestamp());
 m := app.b011_money(h.id);
 owed := (m->>'owed')::bigint; paid := (m->>'topped')::bigint;
 answer := jsonb_build_object('status','recorded','topupId',tid,'currency',btrim(h.currency),'minorUnit',h.minor_unit,
  'owedMinor',owed::text,'paidMinor',paid::text,'overMinor',greatest(paid-owed,0)::text);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer)
 VALUES (p_org,p_request,'record_topup',a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;

-- 6. MGT-151-AC1/AC2 reader (MO-TOPUP), the mf3_topup_view JSON shape: one version for staff, the tenant and the owner.
-- owedMinor = max(0,(T−D)+R); paidMinor = P; owedMinor − paidMinor = remaining 應補 (R13). Returned when owedMinor > 0 or
-- any top-up is recorded (recorded money never disappears, PR-071); canRecord only for staff with remaining 應補 > 0.
-- NULL when the flag is OFF or nothing qualifies. Not admitted: 42501. Entries carry date and amount only.
CREATE FUNCTION app.b011_topup_view(p_org uuid, p_live uuid, p_env text, p_session uuid, p_kind text, p_lease uuid)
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
    AND l.status::text<>'draft') THEN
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

-- 6b. app.b011_view (S1a, 20261123160000): the same body byte for byte except the refund entries, which now carry the
-- recorded paid_on date (MGT-107-AC6 日期) instead of the report date. Same signature, owner, SECURITY DEFINER, search_path and ACL.
CREATE OR REPLACE FUNCTION app.b011_view(p_org uuid, p_live uuid, p_env text, p_session uuid, p_kind text, p_lease uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; staff boolean; h app.deposit_settlement_records; versions jsonb; refunds jsonb; topups jsonb; draft jsonb; agreed bigint;
BEGIN
 PERFORM app.b011_scope(p_org, p_live, p_env);
 SELECT x.user_id INTO actor FROM public.auth_sessions x
 WHERE x.id=p_session AND x.revoked_at IS NULL AND x.expires_at>clock_timestamp() FOR SHARE;
 IF actor IS NULL OR actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_kind IS NULL OR p_kind NOT IN ('staff','tenant','owner') OR p_lease IS NULL THEN
  RAISE EXCEPTION 'Invalid settlement view' USING ERRCODE='22023'; END IF;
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
    AND l.status::text<>'draft') THEN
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
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.status<>'void';
 IF h.id IS NULL OR (NOT staff AND h.sent_version = 0) THEN RETURN NULL; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('versionNo',v.version_no,'sentAt',v.sent_at,'depositMinor',v.deposit_held_minor::text,
   'totalMinor',v.total_deduction_minor::text,'refundDueMinor',v.refund_due_minor::text,'topupDueMinor',v.topup_due_minor::text,
   'lines',v.lines,'removed',v.removed) ORDER BY v.version_no),'[]'::jsonb)
 INTO versions FROM app.deposit_settlement_versions v WHERE v.org_id=p_org AND v.lease_id=p_lease AND v.settlement_id=h.id;
 SELECT coalesce(jsonb_agg(CASE WHEN staff THEN jsonb_build_object('amountMinor',p.amount_minor::text,'paidOn',p.paid_on::text,'method',p.method)
   ELSE jsonb_build_object('amountMinor',p.amount_minor::text,'paidOn',p.paid_on::text) END ORDER BY p.reported_at,p.id),'[]'::jsonb)
 INTO refunds FROM app.deposit_settlement_payments p
 WHERE p.org_id=p_org AND p.lease_id=p_lease AND p.settlement_id=h.id AND p.direction='refund';
 SELECT coalesce(jsonb_agg(jsonb_build_object('amountMinor',t.amount_minor::text,'receivedOn',t.received_on::text)
   ORDER BY t.received_on,t.created_at,t.id),'[]'::jsonb)
 INTO topups FROM app.deposit_settlement_topups t WHERE t.org_id=p_org AND t.lease_id=p_lease AND t.settlement_id=h.id;
 IF staff THEN
  SELECT l.deposit_amount_minor INTO agreed FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease;
  IF h.draft_version IS NOT NULL THEN
   draft := jsonb_build_object('versionNo',h.draft_version,'revision',h.document_revision)
    || jsonb_build_object('snapshot',app.b011_snapshot(h.id,h.draft_version));
  END IF;
 END IF;
 RETURN jsonb_build_object('settlementId',h.id,'leaseId',p_lease,'status',h.status,'currency',btrim(h.currency),'minorUnit',h.minor_unit,
  'sentVersion',h.sent_version,'revision',CASE WHEN staff THEN h.document_revision END,
  'agreedDepositMinor',CASE WHEN staff THEN agreed::text END,'versions',versions,'position',app.b011_position(h.id),
  'refunds',refunds,'topups',topups,'draft',draft,'canEdit',staff);
END $$;

-- 7. ACL. New gateways: service_role only; the helper: no application EXECUTE. The MF-3 entry points are closed.
REVOKE ALL ON FUNCTION app.b011_money(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b011_record_refund(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text),
 app.b011_record_topup(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text),
 app.b011_topup_view(uuid,uuid,text,uuid,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b011_record_refund(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text),
 app.b011_record_topup(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text),
 app.b011_topup_view(uuid,uuid,text,uuid,text,uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION app.mf3_topup_record(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text),
 app.mf3_topup_view(uuid,uuid,text,uuid,text,uuid) FROM service_role;
COMMIT;
