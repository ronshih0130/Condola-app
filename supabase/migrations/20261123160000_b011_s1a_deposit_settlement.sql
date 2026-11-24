-- B-011 S1a: deposit-settlement writers, part 1 (schema, open / edit draft / send, reader). Back end only.
-- Design: hub 20-build/receipts/b011/design-note-r3.md (Codex r3: R01/R08/R09 resolved; QA #3 and #7 closed by design).
-- Ron 2026-11-23: G7 (deductions above the deposit are 應補, never rejected; the refund is never negative);
-- PR-071 (recorded refunds/top-ups stay; the remaining 應退/應補 is shown net of them, never negative; no owner-report
-- or ledger posting); PR-072 (a) (build S1a now; deposit_settlement stays OFF).
-- Stories: MGT-107-AC1/AC3/AC4/AC5/AC7, OWN-22-AC1/AC3/AC4/AC5, TEN-48-AC1/AC2/AC4/AC5. QA B-011 blockers #1 (S1a part),
-- #3, #4 (cross-basis), #7 (S1a gateways).
-- * Gateways (service_role EXECUTE only; SECURITY DEFINER, search_path pinned): app.b011_open, app.b011_edit_draft
--   (save_line / remove_line / set_deposit / begin_correction), app.b011_send, and the reader app.b011_view.
-- * Admission: locks first (request, flag row, org, lease, header, lines, FK targets), then authority
--   (b017_authorize 'pay.record'), then the session and live-org membership rows FOR SHARE by key, then evaluation,
--   then the writes, then a closing recheck that rolls the whole call back if the actor lost authority or expired.
--   app.active_org_id / app.env / auth.uid() can only refuse, never admit.
-- * Every settlement table: direct grants revoked; app.b011_write_guard admits writes only from inside a definer
--   function owned by the gateways' owner and enforces the immutability invariants for every caller.
-- * Refunds, top-ups and evidence are S1b / S1c. No ledger, owner-report, prepayment, notification or outbox write.
-- * Flag: the existing default-OFF deposit_settlement (org flag + platform enabled + allowlist). No flag change.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- 0. Fence the settlement tables, then require them empty (no writer has ever existed; flag never ON).
LOCK TABLE app.deposit_settlement_records, app.deposit_settlement_lines, app.deposit_settlement_evidence,
  app.deposit_settlement_confirmations, app.deposit_settlement_payments, app.deposit_settlement_revisions,
  app.deposit_settlement_topups IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM app.deposit_settlement_records) OR EXISTS (SELECT 1 FROM app.deposit_settlement_lines)
   OR EXISTS (SELECT 1 FROM app.deposit_settlement_evidence) OR EXISTS (SELECT 1 FROM app.deposit_settlement_confirmations)
   OR EXISTS (SELECT 1 FROM app.deposit_settlement_payments) OR EXISTS (SELECT 1 FROM app.deposit_settlement_revisions)
   OR EXISTS (SELECT 1 FROM app.deposit_settlement_topups) THEN
  RAISE EXCEPTION 'B011-S1a: deposit settlement tables must be empty before this migration';
 END IF;
END $$;

-- 1. Header: versions, draft deposit, minor unit; one live settlement per lease across bases (#4).
ALTER TABLE app.deposit_settlement_records
 DROP CONSTRAINT deposit_settlement_records_org_id_lease_id_basis_key,
 ADD COLUMN sent_version int NOT NULL DEFAULT 0 CHECK (sent_version >= 0),
 ADD COLUMN draft_version int,
 ADD COLUMN draft_deposit_minor bigint CHECK (draft_deposit_minor IS NULL OR draft_deposit_minor BETWEEN 0 AND 1000000000000000),
 ADD COLUMN minor_unit smallint NOT NULL CHECK (minor_unit BETWEEN 0 AND 4),
 ADD CONSTRAINT b011_draft_version_next CHECK (draft_version IS NULL OR draft_version = sent_version + 1),
 ADD CONSTRAINT b011_draft_deposit_with_draft CHECK ((draft_version IS NULL) = (draft_deposit_minor IS NULL)),
 ADD CONSTRAINT b011_status_versions CHECK ((status <> 'draft' OR sent_version = 0) AND (status <> 'confirmed' OR sent_version > 0)),
 ADD CONSTRAINT b011_confirmed_figures CHECK (status <> 'confirmed' OR (confirmed_total_deduction_minor IS NOT NULL AND confirmed_at IS NOT NULL)),
 ADD CONSTRAINT b011_header_caps CHECK (deposit_held_minor <= 1000000000000000
   AND (confirmed_total_deduction_minor IS NULL OR confirmed_total_deduction_minor <= 1000000000000000)),
 ADD CONSTRAINT b011_header_currency CHECK (currency ~ '^[A-Z]{3}$');
CREATE UNIQUE INDEX b011_one_live_settlement ON app.deposit_settlement_records (org_id, lease_id) WHERE status <> 'void';

-- 2. Lines: one row set per version; corrections copy version N into N+1; removal is soft.
ALTER TABLE app.deposit_settlement_lines
 DROP CONSTRAINT deposit_settlement_lines_settlement_id_seq_key,
 ADD COLUMN version_no int NOT NULL CHECK (version_no > 0),
 ADD COLUMN copied_from_line_id uuid,
 ADD COLUMN removed_at timestamptz,
 ADD CONSTRAINT b011_line_version_seq_uq UNIQUE (settlement_id, version_no, seq),
 ADD CONSTRAINT b011_line_copied_from_fk FOREIGN KEY (org_id, lease_id, settlement_id, copied_from_line_id)
   REFERENCES app.deposit_settlement_lines (org_id, lease_id, settlement_id, id) MATCH SIMPLE,
 ADD CONSTRAINT b011_line_amount_cap CHECK (amount_minor <= 1000000000000000),
 ADD CONSTRAINT b011_line_category CHECK (item_key = btrim(item_key)),
 ADD CONSTRAINT b011_line_currency CHECK (currency ~ '^[A-Z]{3}$');

-- 3. Sent versions: immutable; what tenant, owner and staff read (MGT-107-AC3/AC5).
CREATE TABLE app.deposit_settlement_versions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL,
 lease_id uuid NOT NULL,
 settlement_id uuid NOT NULL,
 version_no int NOT NULL CHECK (version_no > 0),
 deposit_held_minor bigint NOT NULL CHECK (deposit_held_minor BETWEEN 0 AND 1000000000000000),
 total_deduction_minor bigint NOT NULL CHECK (total_deduction_minor BETWEEN 0 AND 1000000000000000),
 refund_due_minor bigint NOT NULL CHECK (refund_due_minor >= 0),
 topup_due_minor bigint NOT NULL CHECK (topup_due_minor >= 0),
 currency char(3) NOT NULL REFERENCES public.currencies(code),
 minor_unit smallint NOT NULL CHECK (minor_unit BETWEEN 0 AND 4),
 line_count int NOT NULL CHECK (line_count BETWEEN 0 AND 200),
 lines jsonb NOT NULL,
 removed jsonb NOT NULL DEFAULT '[]'::jsonb,
 request_id uuid NOT NULL,
 sent_by uuid NOT NULL,
 sent_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (org_id, lease_id, settlement_id, version_no),
 UNIQUE (org_id, request_id),
 CHECK (refund_due_minor = 0 OR topup_due_minor = 0),
 CHECK (refund_due_minor - topup_due_minor = deposit_held_minor - total_deduction_minor),
 CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) = line_count),
 CHECK (jsonb_typeof(removed) = 'array'),
 FOREIGN KEY (org_id, lease_id, settlement_id) REFERENCES app.deposit_settlement_records (org_id, lease_id, id)
);
ALTER TABLE app.deposit_settlement_versions ENABLE ROW LEVEL SECURITY;

-- 4. Revisions: one snapshot per accepted mutation, of one fixed shape.
ALTER TABLE app.deposit_settlement_revisions
 DROP CONSTRAINT deposit_settlement_revisions_operation_check,
 ADD COLUMN version_no int NOT NULL CHECK (version_no > 0),
 ADD CONSTRAINT b011_revision_operation CHECK (operation IN ('open','save_line','remove_line','set_deposit','begin_correction',
   'send','record_refund','record_topup','attach_evidence','add_line','update_line')),
 ADD CONSTRAINT b011_revision_snapshot_shape CHECK (snapshot ?& ARRAY['status','sentVersion','draftVersion','depositHeldMinor',
   'draftDepositMinor','lines','removed','totals']);

-- 5. One request ledger for every B-011 writer (replay / conflict).
CREATE TABLE app.b011_requests (
 org_id uuid NOT NULL,
 request_id uuid NOT NULL,
 op text NOT NULL CHECK (op IN ('open','save_line','remove_line','set_deposit','begin_correction','send','record_refund','record_topup')),
 actor_user_id uuid NOT NULL,
 settlement_id uuid,
 payload jsonb NOT NULL,
 answer jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (org_id, request_id)
);
ALTER TABLE app.b011_requests ENABLE ROW LEVEL SECURITY;

-- 6. No direct application access to any settlement table (QA #3: the service_role grants were the gap).
REVOKE ALL ON app.deposit_settlement_records, app.deposit_settlement_lines, app.deposit_settlement_evidence,
  app.deposit_settlement_confirmations, app.deposit_settlement_payments, app.deposit_settlement_revisions,
  app.deposit_settlement_versions, app.b011_requests FROM PUBLIC, anon, authenticated, service_role;

-- 7. Write guard. Runs as the statement's current_user, which inside a SECURITY DEFINER gateway is its owner; the owner is
-- looked up from pg_proc at run time (no role name, no session setting). The invariants below hold for every caller.
CREATE FUNCTION app.b011_write_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE h record; v_owner boolean := false;
BEGIN
 SELECT pg_catalog.pg_get_userbyid(p.proowner) = current_user INTO v_owner
   FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regproc('app.b011_open');
 IF NOT coalesce(v_owner, false) THEN
  RAISE EXCEPTION 'Deposit settlement write unavailable' USING ERRCODE='42501';
 END IF;
 IF TG_OP = 'TRUNCATE' THEN RAISE EXCEPTION 'Deposit settlement history is append-only' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME = 'deposit_settlement_records' THEN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Deposit settlement history is append-only' USING ERRCODE='23514'; END IF;
  IF TG_OP = 'INSERT' THEN
   IF NEW.status <> 'draft' OR NEW.sent_version <> 0 OR NEW.draft_version IS DISTINCT FROM 1 OR NEW.document_revision <> 1
     OR NEW.confirmed_total_deduction_minor IS NOT NULL OR NEW.confirmed_at IS NOT NULL OR NEW.basis <> 'move_out'
     OR NEW.draft_deposit_minor IS DISTINCT FROM NEW.deposit_held_minor THEN
    RAISE EXCEPTION 'Deposit settlement must start as a draft' USING ERRCODE='23514';
   END IF;
   RETURN NEW;
  END IF;
  IF NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.lease_id <> OLD.lease_id OR NEW.basis <> OLD.basis
    OR NEW.currency <> OLD.currency OR NEW.minor_unit <> OLD.minor_unit OR NEW.created_by <> OLD.created_by
    OR NEW.created_at <> OLD.created_at OR NEW.source_handover_record_id IS DISTINCT FROM OLD.source_handover_record_id
    OR NEW.document_revision <= OLD.document_revision
    OR NOT (NEW.status = OLD.status OR (OLD.status = 'draft' AND NEW.status = 'confirmed'))
    OR NOT (NEW.sent_version = OLD.sent_version OR NEW.sent_version = OLD.sent_version + 1) THEN
   RAISE EXCEPTION 'Deposit settlement header change refused' USING ERRCODE='23514';
  END IF;
  IF NEW.sent_version <> OLD.sent_version THEN
   IF NEW.status <> 'confirmed' OR NEW.draft_version IS NOT NULL OR NEW.confirmed_at IS NULL OR NOT EXISTS (
     SELECT 1 FROM app.deposit_settlement_versions v
      WHERE v.org_id = NEW.org_id AND v.lease_id = NEW.lease_id AND v.settlement_id = NEW.id AND v.version_no = NEW.sent_version
        AND v.deposit_held_minor = NEW.deposit_held_minor AND v.total_deduction_minor = NEW.confirmed_total_deduction_minor
        AND v.currency = btrim(NEW.currency)) THEN
    RAISE EXCEPTION 'Deposit settlement header must equal its sent version' USING ERRCODE='23514';
   END IF;
  ELSIF NEW.deposit_held_minor <> OLD.deposit_held_minor
    OR NEW.confirmed_total_deduction_minor IS DISTINCT FROM OLD.confirmed_total_deduction_minor
    OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at THEN
   RAISE EXCEPTION 'Deposit settlement sent figures are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END IF;
 IF TG_TABLE_NAME = 'deposit_settlement_lines' THEN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Deposit settlement history is append-only' USING ERRCODE='23514'; END IF;
  SELECT r.draft_version, r.currency INTO h FROM app.deposit_settlement_records r
   WHERE r.org_id = NEW.org_id AND r.lease_id = NEW.lease_id AND r.id = NEW.settlement_id;
  IF TG_OP = 'INSERT' THEN
   IF h.draft_version IS NULL OR NEW.version_no <> h.draft_version OR NEW.currency <> h.currency OR NEW.removed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Deposit settlement lines can only be added to the open draft' USING ERRCODE='23514';
   END IF;
   RETURN NEW;
  END IF;
  IF h.draft_version IS NULL OR OLD.version_no <> h.draft_version OR OLD.removed_at IS NOT NULL
    OR NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.lease_id <> OLD.lease_id OR NEW.settlement_id <> OLD.settlement_id
    OR NEW.version_no <> OLD.version_no OR NEW.seq <> OLD.seq OR NEW.currency <> OLD.currency
    OR NEW.copied_from_line_id IS DISTINCT FROM OLD.copied_from_line_id
    OR NEW.prior_amount_minor IS DISTINCT FROM OLD.prior_amount_minor OR NEW.created_by <> OLD.created_by
    OR NEW.created_at <> OLD.created_at THEN
   RAISE EXCEPTION 'Sent deposit settlement lines are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END IF;
 IF TG_TABLE_NAME = 'deposit_settlement_versions' THEN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Deposit settlement history is append-only' USING ERRCODE='23514'; END IF;
  SELECT r.sent_version, r.draft_version INTO h FROM app.deposit_settlement_records r
   WHERE r.org_id = NEW.org_id AND r.lease_id = NEW.lease_id AND r.id = NEW.settlement_id;
  IF h.draft_version IS NULL OR NEW.version_no <> h.draft_version OR NEW.version_no <> h.sent_version + 1 THEN
   RAISE EXCEPTION 'Deposit settlement version out of order' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END IF;
 -- revisions, requests, evidence, confirmations, payments: append-only.
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Deposit settlement history is append-only' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b011_write_guard() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER b011_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_settlement_records FOR EACH ROW EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_settlement_lines FOR EACH ROW EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_settlement_versions FOR EACH ROW EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_settlement_revisions FOR EACH ROW EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.b011_requests FOR EACH ROW EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_settlement_evidence FOR EACH ROW EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_settlement_confirmations FOR EACH ROW EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_settlement_payments FOR EACH ROW EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard_truncate BEFORE TRUNCATE ON app.deposit_settlement_records FOR EACH STATEMENT EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard_truncate BEFORE TRUNCATE ON app.deposit_settlement_lines FOR EACH STATEMENT EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard_truncate BEFORE TRUNCATE ON app.deposit_settlement_versions FOR EACH STATEMENT EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard_truncate BEFORE TRUNCATE ON app.deposit_settlement_revisions FOR EACH STATEMENT EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard_truncate BEFORE TRUNCATE ON app.b011_requests FOR EACH STATEMENT EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard_truncate BEFORE TRUNCATE ON app.deposit_settlement_evidence FOR EACH STATEMENT EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard_truncate BEFORE TRUNCATE ON app.deposit_settlement_confirmations FOR EACH STATEMENT EXECUTE FUNCTION app.b011_write_guard();
CREATE TRIGGER b011_write_guard_truncate BEFORE TRUNCATE ON app.deposit_settlement_payments FOR EACH STATEMENT EXECUTE FUNCTION app.b011_write_guard();

-- 8. Private helpers (no application EXECUTE).
-- Scope pins and env/live tuple (the mf3 predicate, verbatim). Pins only narrow: a mismatch refuses.
CREATE FUNCTION app.b011_scope(p_org uuid, p_live uuid, p_env text) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL
   OR current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
   OR current_setting('app.env',true) IS DISTINCT FROM p_env
   OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id=p_live AND live.environment='live' AND live.live_org_id IS NULL
  WHERE o.id=p_org AND o.environment::text=p_env AND
   ((p_env='live' AND o.id=p_live AND o.live_org_id IS NULL)
    OR (p_env='sandbox' AND o.live_org_id=p_live))
 ) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
END $$;

-- The deposit_settlement predicate of isDepositSettlementEnabled / mf3, verbatim.
CREATE FUNCTION app.b011_enabled(p_org uuid, p_live uuid, p_env text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM public.organizations o
  WHERE o.id=p_org AND o.environment::text=p_env AND coalesce(o.live_org_id,o.id)=p_live
   AND o.feature_flags->'deposit_settlement'='true'::jsonb
   AND EXISTS (SELECT 1 FROM public.platform_settings p
    WHERE p.key='deposit_settlement' AND p.value->'enabled'='true'::jsonb
     AND jsonb_typeof(p.value->'allowed_org_ids')='array'
     AND p.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)))
$$;

-- Evaluation of the already-locked authority rows (design §5.1 step 9 and the step 10 closing recheck). Plain reads of
-- rows this transaction holds FOR SHARE: they never wait. Returns the native role; any failure raises 42501.
CREATE FUNCTION app.b011_recheck(p_live uuid, p_session uuid, p_actor uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE sess record; mem record;
BEGIN
 SELECT s.user_id, s.revoked_at, s.expires_at INTO sess FROM public.auth_sessions s WHERE s.id=p_session;
 SELECT m.role::text AS role, m.status::text AS status INTO mem FROM public.org_members m WHERE m.org_id=p_live AND m.user_id=p_actor;
 IF sess.user_id IS NULL OR sess.user_id IS DISTINCT FROM p_actor OR sess.revoked_at IS NOT NULL
   OR NOT (sess.expires_at > clock_timestamp())
   OR mem.role IS NULL OR mem.role NOT IN ('admin','manager','accountant')
   OR NOT (mem.status = 'active' AND NOT app.b056_member_paused(p_live, p_actor)) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 RETURN mem.role;
END $$;

-- Staff admission, called after every business and FK lock of the gateway. NULL = deposit_settlement OFF.
CREATE FUNCTION app.b011_admit(p_org uuid, p_live uuid, p_env text, p_session uuid, OUT actor uuid, OUT native_role text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.b011_scope(p_org, p_live, p_env);
 IF NOT app.b011_enabled(p_org, p_live, p_env) THEN actor := NULL; native_role := NULL; RETURN; END IF;
 SELECT s.user_id INTO actor FROM public.auth_sessions s WHERE s.id=p_session;
 IF actor IS NULL OR actor IS DISTINCT FROM auth.uid() OR app.b056_member_paused(p_org, actor) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 PERFORM public.b017_authorize(p_org, actor, p_session, 'pay.record', false);
 -- Authority rows, by key only, FOR SHARE: a concurrent revocation or membership change waits for this transaction.
 PERFORM 1 FROM public.auth_sessions s WHERE s.id=p_session FOR SHARE;
 PERFORM 1 FROM public.org_members m WHERE m.org_id=p_live AND m.user_id=actor FOR SHARE;
 -- No lock statement follows: evaluation, then (in the caller) the writes and the closing recheck.
 native_role := app.b011_recheck(p_live, p_session, actor);
END $$;

-- Request ledger lookup: replay the stored answer, or conflict. Legacy MF-3 top-up and payment keys conflict too.
CREATE FUNCTION app.b011_replay(p_org uuid, p_request uuid, p_op text, p_actor uuid, p_settlement uuid, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE q app.b011_requests;
BEGIN
 SELECT * INTO q FROM app.b011_requests r WHERE r.org_id=p_org AND r.request_id=p_request;
 IF FOUND THEN
  IF q.op=p_op AND q.actor_user_id=p_actor AND q.settlement_id IS NOT DISTINCT FROM p_settlement AND q.payload=p_payload THEN
   RETURN q.answer || '{"replayed":true}'::jsonb;
  END IF;
  RETURN '{"status":"conflict"}'::jsonb;
 END IF;
 IF EXISTS (SELECT 1 FROM app.deposit_settlement_topups t WHERE t.org_id=p_org AND t.request_id=p_request)
   OR EXISTS (SELECT 1 FROM app.deposit_settlement_payments t WHERE t.org_id=p_org AND t.request_id=p_request)
   OR EXISTS (SELECT 1 FROM app.deposit_settlement_versions t WHERE t.org_id=p_org AND t.request_id=p_request) THEN
  RETURN '{"status":"conflict"}'::jsonb;
 END IF;
 RETURN NULL;
END $$;

-- Canonical live lines and carried-then-removed lines of one version.
CREATE FUNCTION app.b011_lines_json(p_settlement uuid, p_version int, p_removed boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(CASE WHEN p_removed THEN
   jsonb_build_object('lineId',l.id,'copiedFromLineId',l.copied_from_line_id,'category',l.item_key,
    'priorAmountMinor',l.prior_amount_minor::text,'removedAt',l.removed_at)
  ELSE jsonb_build_object('lineId',l.id,'seq',l.seq,'category',l.item_key,'amountMinor',l.amount_minor::text,'note',l.reason,
    'priorAmountMinor',l.prior_amount_minor::text,'copiedFromLineId',l.copied_from_line_id,'sourceLeaseChargeId',l.source_lease_charge_id)
  END ORDER BY l.seq), '[]'::jsonb)
 FROM app.deposit_settlement_lines l
 WHERE l.settlement_id=p_settlement AND l.version_no=p_version
  AND (CASE WHEN p_removed THEN l.removed_at IS NOT NULL AND l.copied_from_line_id IS NOT NULL ELSE l.removed_at IS NULL END)
$$;

-- Recorded money and the remaining position on the current sent version (design r3 §3; Ron PR-071).
-- R = recorded refunds, P = recorded top-ups; net = (D−T) − R + P; neither remaining figure is ever negative.
CREATE FUNCTION app.b011_position(p_settlement uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r app.deposit_settlement_records; v app.deposit_settlement_versions; refunded numeric; topped numeric; net numeric;
BEGIN
 SELECT * INTO r FROM app.deposit_settlement_records x WHERE x.id=p_settlement;
 IF r.id IS NULL OR r.sent_version = 0 THEN RETURN NULL; END IF;
 SELECT * INTO v FROM app.deposit_settlement_versions x WHERE x.settlement_id=r.id AND x.version_no=r.sent_version;
 SELECT coalesce(sum(p.amount_minor),0) INTO refunded FROM app.deposit_settlement_payments p
  WHERE p.org_id=r.org_id AND p.lease_id=r.lease_id AND p.settlement_id=r.id AND p.direction='refund';
 SELECT coalesce(sum(t.amount_minor),0) INTO topped FROM app.deposit_settlement_topups t
  WHERE t.org_id=r.org_id AND t.lease_id=r.lease_id AND t.settlement_id=r.id;
 net := (v.deposit_held_minor::numeric - v.total_deduction_minor::numeric) - refunded + topped;
 IF abs(net) > 9223372036854775807 OR refunded > 9223372036854775807 OR topped > 9223372036854775807 THEN
  RAISE EXCEPTION 'Deposit settlement position out of range' USING ERRCODE='22003';
 END IF;
 RETURN jsonb_build_object('versionNo',v.version_no,'depositMinor',v.deposit_held_minor::text,'totalMinor',v.total_deduction_minor::text,
  'refundDueMinor',v.refund_due_minor::text,'topupDueMinor',v.topup_due_minor::text,
  'refundedMinor',refunded::bigint::text,'toppedUpMinor',topped::bigint::text,
  'remainingRefundMinor',greatest(net,0)::bigint::text,'remainingTopupMinor',greatest(-net,0)::bigint::text);
END $$;

-- Snapshot of one version's state (revision rows): header figures, live and removed lines, totals.
CREATE FUNCTION app.b011_snapshot(p_settlement uuid, p_version int) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r app.deposit_settlement_records; d bigint; t numeric;
BEGIN
 SELECT * INTO r FROM app.deposit_settlement_records x WHERE x.id=p_settlement;
 d := CASE WHEN r.draft_version = p_version THEN r.draft_deposit_minor ELSE r.deposit_held_minor END;
 SELECT coalesce(sum(l.amount_minor),0) INTO t FROM app.deposit_settlement_lines l
  WHERE l.settlement_id=p_settlement AND l.version_no=p_version AND l.removed_at IS NULL;
 RETURN jsonb_build_object('status',r.status,'sentVersion',r.sent_version,'draftVersion',r.draft_version,
  'depositHeldMinor',r.deposit_held_minor::text,'draftDepositMinor',r.draft_deposit_minor::text,
  'lines',app.b011_lines_json(p_settlement,p_version,false),'removed',app.b011_lines_json(p_settlement,p_version,true),
  'totals',jsonb_build_object('depositMinor',d::text,'totalMinor',t::text,
   'refundDueMinor',greatest(d - t,0)::text,'topupDueMinor',greatest(t - d,0)::text));
END $$;

-- 9. Gateways.
-- MGT-107-AC1/AC7: open the move-out draft (version 1) with the deposit received (OQ-1: staff enter it). Lease must be
-- active, ended or terminated (OQ-5). One live settlement per lease, whatever the basis (#4): a second open → exists.
CREATE FUNCTION app.b011_open(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid, p_deposit_minor bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; l record; unit smallint; existing uuid; sid uuid; payload jsonb; prior jsonb; answer jsonb;
BEGIN
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- Locks (design §6), all before admission.
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 SELECT x.status::text AS status, btrim(x.currency) AS currency INTO l FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 SELECT c.minor_unit INTO unit FROM public.currencies c WHERE c.code=l.currency FOR KEY SHARE;
 SELECT r.id INTO existing FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.status<>'void' FOR UPDATE;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 IF p_request IS NULL OR p_lease IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 payload := jsonb_build_object('lease',p_lease,'deposit',p_deposit_minor::text);
 prior := app.b011_replay(p_org, p_request, 'open', a.actor, NULL, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 IF l.status IS NULL OR unit IS NULL OR p_deposit_minor IS NULL OR p_deposit_minor < 0 OR p_deposit_minor > 1000000000000000 THEN
  RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF l.status NOT IN ('active','ended','terminated') THEN RETURN '{"status":"state"}'::jsonb; END IF;
 IF existing IS NOT NULL THEN RETURN jsonb_build_object('status','exists','settlementId',existing); END IF;
 INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,created_by,
  document_revision,sent_version,draft_version,draft_deposit_minor,minor_unit)
 VALUES (p_org,p_lease,'move_out','draft',p_deposit_minor,l.currency,a.actor,1,0,1,p_deposit_minor,unit) RETURNING id INTO sid;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,sid,1,'open',app.b011_snapshot(sid,1),a.actor,1);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,'deposit_settlement_records',sid::text,'insert','deposit_settlement_opened',
  jsonb_build_object('leaseId',p_lease,'depositMinor',p_deposit_minor::text,'currency',l.currency,'revision',1),p_request::text,clock_timestamp());
 answer := jsonb_build_object('status','saved','settlementId',sid,'revision',1,'draftVersion',1);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES (p_org,p_request,'open',a.actor,NULL,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;

-- MGT-107-AC1/AC5: edit the open draft. p_op: save_line | remove_line | set_deposit | begin_correction.
-- begin_correction (r3 R09 order): header first (draft N+1 and its deposit), then copy version N's live lines.
CREATE FUNCTION app.b011_edit_draft(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
 p_settlement uuid, p_expected_revision bigint, p_op text, p_line uuid, p_category text, p_amount_minor bigint, p_note text,
 p_source_charge uuid, p_deposit_minor bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; ln app.deposit_settlement_lines; src app.deposit_settlement_lines;
 charge_ok boolean := false; payload jsonb; prior jsonb; answer jsonb; v int; rev bigint; cat text; note text; live_count int;
 new_line uuid; next_seq int; event text; old_row jsonb; new_row jsonb; row_table text := 'deposit_settlement_lines'; row_key text;
BEGIN
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_settlement FOR UPDATE;
 IF h.draft_version IS NOT NULL THEN
  PERFORM 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.draft_version ORDER BY x.id FOR UPDATE;
 END IF;
 IF p_op='begin_correction' AND h.sent_version > 0 THEN
  PERFORM 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version ORDER BY x.id FOR KEY SHARE;
 END IF;
 IF p_source_charge IS NOT NULL AND p_op='save_line' THEN
  SELECT true INTO charge_ok FROM public.lease_charges c WHERE c.org_id=p_org AND c.lease_id=p_lease AND c.id=p_source_charge FOR KEY SHARE;
 END IF;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 IF p_request IS NULL OR p_lease IS NULL OR p_settlement IS NULL OR p_op IS NULL
   OR p_op NOT IN ('save_line','remove_line','set_deposit','begin_correction') THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 cat := btrim(p_category); note := coalesce(btrim(p_note),'');
 payload := jsonb_build_object('lease',p_lease,'expectedRevision',p_expected_revision::text,'line',p_line,'category',cat,
  'amount',p_amount_minor::text,'note',note,'sourceCharge',p_source_charge,'deposit',p_deposit_minor::text);
 prior := app.b011_replay(p_org, p_request, p_op, a.actor, p_settlement, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 IF h.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF p_expected_revision IS DISTINCT FROM h.document_revision THEN
  RETURN jsonb_build_object('status','stale','revision',h.document_revision); END IF;
 rev := h.document_revision + 1;
 IF p_op='begin_correction' THEN
  IF h.status <> 'confirmed' OR h.draft_version IS NOT NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
  v := h.sent_version + 1;
  UPDATE app.deposit_settlement_records SET draft_version=v, draft_deposit_minor=h.deposit_held_minor, document_revision=rev
   WHERE id=h.id;
  INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,seq,item_key,amount_minor,currency,reason,
   source_lease_charge_id,prior_amount_minor,created_by,version_no,copied_from_line_id)
  SELECT x.org_id,x.lease_id,x.settlement_id,x.seq,x.item_key,x.amount_minor,x.currency,x.reason,x.source_lease_charge_id,
   x.amount_minor,a.actor,v,x.id
  FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version AND x.removed_at IS NULL ORDER BY x.seq;
  event := 'deposit_settlement_correction_started'; row_table := 'deposit_settlement_records'; row_key := h.id::text;
  new_row := jsonb_build_object('draftVersion',v,'depositMinor',h.deposit_held_minor::text,'revision',rev);
 ELSE
  IF h.draft_version IS NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
  v := h.draft_version;
  IF p_op='set_deposit' THEN
   IF p_deposit_minor IS NULL OR p_deposit_minor < 0 OR p_deposit_minor > 1000000000000000 THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
   UPDATE app.deposit_settlement_records SET draft_deposit_minor=p_deposit_minor, document_revision=rev WHERE id=h.id;
   event := 'deposit_settlement_deposit_set'; row_table := 'deposit_settlement_records'; row_key := h.id::text;
   old_row := jsonb_build_object('depositMinor',h.draft_deposit_minor::text);
   new_row := jsonb_build_object('depositMinor',p_deposit_minor::text,'version',v,'revision',rev);
  ELSIF p_op='remove_line' THEN
   SELECT * INTO ln FROM app.deposit_settlement_lines x WHERE x.id=p_line AND x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
   IF ln.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
   UPDATE app.deposit_settlement_lines SET removed_at=clock_timestamp() WHERE id=ln.id;
   UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
   event := 'deposit_settlement_line_removed'; row_key := ln.id::text;
   old_row := jsonb_build_object('category',ln.item_key,'amountMinor',ln.amount_minor::text);
   new_row := jsonb_build_object('removed',true,'version',v,'revision',rev);
  ELSE -- save_line
   IF cat IS NULL OR char_length(cat) NOT BETWEEN 1 AND 180 OR p_amount_minor IS NULL OR p_amount_minor < 1
     OR p_amount_minor > 1000000000000000 OR char_length(note) > 4000 OR (p_source_charge IS NOT NULL AND NOT coalesce(charge_ok,false)) THEN
    RETURN '{"status":"invalid"}'::jsonb; END IF;
   IF p_line IS NULL THEN
    SELECT count(*) INTO live_count FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
    IF live_count >= 200 THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
    SELECT coalesce(max(x.seq),0)+1 INTO next_seq FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=v;
    INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,seq,item_key,amount_minor,currency,reason,
     source_lease_charge_id,created_by,version_no)
    VALUES (p_org,p_lease,h.id,next_seq,cat,p_amount_minor,h.currency,note,p_source_charge,a.actor,v) RETURNING id INTO new_line;
    event := 'deposit_settlement_line_saved'; row_key := new_line::text;
    new_row := jsonb_build_object('category',cat,'amountMinor',p_amount_minor::text,'note',note,'version',v,'revision',rev);
   ELSE
    SELECT * INTO ln FROM app.deposit_settlement_lines x WHERE x.id=p_line AND x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
    IF ln.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
    SELECT * INTO src FROM app.deposit_settlement_lines x WHERE x.id=ln.copied_from_line_id;
    UPDATE app.deposit_settlement_lines SET item_key=cat, amount_minor=p_amount_minor, reason=note, source_lease_charge_id=p_source_charge,
     corrected_at=CASE WHEN src.id IS NOT NULL AND (src.amount_minor<>p_amount_minor OR src.item_key<>cat OR src.reason<>note
       OR src.source_lease_charge_id IS DISTINCT FROM p_source_charge) THEN clock_timestamp() END
    WHERE id=ln.id;
    new_line := ln.id; event := 'deposit_settlement_line_saved'; row_key := ln.id::text;
    old_row := jsonb_build_object('category',ln.item_key,'amountMinor',ln.amount_minor::text,'note',ln.reason);
    new_row := jsonb_build_object('category',cat,'amountMinor',p_amount_minor::text,'note',note,'version',v,'revision',rev);
   END IF;
   UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
  END IF;
 END IF;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,h.id,rev,p_op,app.b011_snapshot(h.id,v),a.actor,v);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,row_table,row_key,CASE WHEN old_row IS NULL AND p_op='save_line' THEN 'insert' ELSE 'update' END::public.audit_action,
  event,old_row,new_row,p_request::text,clock_timestamp());
 answer := jsonb_build_object('status','saved','settlementId',h.id,'revision',rev,'draftVersion',v,'lineId',new_line);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES (p_org,p_request,p_op,a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;

-- MGT-107-AC3/AC4/AC7: send (「送出給租客和屋主」). Locked recomputation; the client's figures must match (#1);
-- excess deductions are 應補 (G7). Writes the immutable version, then points the header at it. 0 outbound.
CREATE FUNCTION app.b011_send(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
 p_settlement uuid, p_expected_revision bigint, p_expected_deposit_minor bigint, p_expected_total_minor bigint, p_expected_line_count int)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; payload jsonb; prior jsonb; answer jsonb; v int; rev bigint;
 d bigint; t numeric; n int; lines jsonb; removed jsonb;
BEGIN
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_settlement FOR UPDATE;
 IF h.draft_version IS NOT NULL THEN
  PERFORM 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.draft_version ORDER BY x.id FOR UPDATE;
 END IF;
 PERFORM 1 FROM public.currencies c WHERE c.code=btrim(h.currency) FOR KEY SHARE;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 IF p_request IS NULL OR p_lease IS NULL OR p_settlement IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 payload := jsonb_build_object('lease',p_lease,'expectedRevision',p_expected_revision::text,'deposit',p_expected_deposit_minor::text,
  'total',p_expected_total_minor::text,'lineCount',p_expected_line_count);
 prior := app.b011_replay(p_org, p_request, 'send', a.actor, p_settlement, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 IF h.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF h.draft_version IS NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
 v := h.draft_version; d := h.draft_deposit_minor;
 SELECT coalesce(sum(x.amount_minor),0), count(*) INTO t, n FROM app.deposit_settlement_lines x
  WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
 IF t > 1000000000000000 THEN RETURN jsonb_build_object('status','invalid','reason','total_cap'); END IF;
 IF p_expected_revision IS DISTINCT FROM h.document_revision OR p_expected_deposit_minor IS DISTINCT FROM d
   OR p_expected_total_minor IS DISTINCT FROM t::bigint OR p_expected_line_count IS DISTINCT FROM n THEN
  RETURN jsonb_build_object('status','stale','revision',h.document_revision,'depositMinor',d::text,'totalMinor',t::text,'lineCount',n);
 END IF;
 rev := h.document_revision + 1;
 lines := app.b011_lines_json(h.id, v, false); removed := app.b011_lines_json(h.id, v, true);
 INSERT INTO app.deposit_settlement_versions(org_id,lease_id,settlement_id,version_no,deposit_held_minor,total_deduction_minor,
  refund_due_minor,topup_due_minor,currency,minor_unit,line_count,lines,removed,request_id,sent_by)
 VALUES (p_org,p_lease,h.id,v,d,t::bigint,greatest(d - t::bigint,0),greatest(t::bigint - d,0),btrim(h.currency),h.minor_unit,n,lines,removed,
  p_request,a.actor);
 UPDATE app.deposit_settlement_records SET status='confirmed', sent_version=v, draft_version=NULL, deposit_held_minor=d,
  confirmed_total_deduction_minor=t::bigint, confirmed_at=clock_timestamp(), draft_deposit_minor=NULL, document_revision=rev
 WHERE id=h.id;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,h.id,rev,'send',app.b011_snapshot(h.id,v),a.actor,v);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,'deposit_settlement_records',h.id::text,'update','deposit_settlement_sent',
  jsonb_build_object('version',v,'depositMinor',d::text,'totalMinor',t::text,'lineCount',n,'revision',rev),p_request::text,clock_timestamp());
 answer := jsonb_build_object('status','saved','settlementId',h.id,'revision',rev,'versionNo',v,'position',app.b011_position(h.id));
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES (p_org,p_request,'send',a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;

-- Reader (MGT-107-AC3/AC5, OWN-22-AC1/AC3/AC4/AC5, TEN-48-AC1/AC2/AC4/AC5): one sent version history for staff, the tenant
-- and the owner (p_kind is the app the session is in); the draft and the agreed deposit for staff only. NULL when the flag
-- is OFF, there is no settlement, or (tenant / owner) nothing has been sent. Not admitted: 42501.
CREATE FUNCTION app.b011_view(p_org uuid, p_live uuid, p_env text, p_session uuid, p_kind text, p_lease uuid)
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
 SELECT coalesce(jsonb_agg(CASE WHEN staff THEN jsonb_build_object('amountMinor',p.amount_minor::text,'reportedOn',p.reported_at::date::text,'method',p.method)
   ELSE jsonb_build_object('amountMinor',p.amount_minor::text,'reportedOn',p.reported_at::date::text) END ORDER BY p.reported_at,p.id),'[]'::jsonb)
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

-- 10. ACL: the four gateways are service_role only; the helpers have no application EXECUTE at all.
REVOKE ALL ON FUNCTION app.b011_scope(uuid,uuid,text), app.b011_enabled(uuid,uuid,text), app.b011_recheck(uuid,uuid,uuid),
 app.b011_admit(uuid,uuid,text,uuid), app.b011_replay(uuid,uuid,text,uuid,uuid,jsonb), app.b011_lines_json(uuid,int,boolean),
 app.b011_position(uuid), app.b011_snapshot(uuid,int) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b011_open(uuid,uuid,text,uuid,uuid,uuid,bigint),
 app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint),
 app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,int),
 app.b011_view(uuid,uuid,text,uuid,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b011_open(uuid,uuid,text,uuid,uuid,uuid,bigint),
 app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint),
 app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,int),
 app.b011_view(uuid,uuid,text,uuid,text,uuid) TO service_role;
COMMIT;
