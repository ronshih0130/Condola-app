-- MGT-168-AC5/AC6: R30-MO-CORR and R30-MO-REFUND. Backend only; flags unchanged.
-- Cancellation snapshots the discarded draft before releasing draft-only links.
-- Sent versions, revisions, refunds and shared sent assets are never deleted.
-- Proof I/O runs between two short authorization transactions, never under DB locks.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
-- Superset of 20261127100000_b011_mgt110_receipts.sql (receipt ops) plus R3-MO cancel/detach/restore/refund-proof ops.
ALTER TABLE app.b011_requests DROP CONSTRAINT b011_requests_op_check,
 ADD CONSTRAINT b011_requests_op_check CHECK(op IN ('open','save_line','remove_line','set_deposit','begin_correction','send','record_refund','record_topup','prepare_evidence','attach_evidence','record_deposit_receipt','correct_deposit_receipt','void_deposit_receipt','refresh_deposit','prepare_receipt_proof','cancel_correction','detach_evidence','restore_evidence','prepare_refund_proof'));
ALTER TABLE app.deposit_settlement_revisions DROP CONSTRAINT b011_revision_operation,
 ADD CONSTRAINT b011_revision_operation CHECK(operation IN ('open','save_line','remove_line','set_deposit','begin_correction','send','record_refund','record_topup','attach_evidence','add_line','update_line','record_deposit_receipt','correct_deposit_receipt','void_deposit_receipt','refresh_deposit','cancel_correction','detach_evidence','restore_evidence'));
ALTER TABLE app.deposit_settlement_evidence ADD COLUMN detached_at timestamptz;
CREATE INDEX b011_evidence_asset_links ON app.deposit_settlement_evidence(asset_id);
-- Private release ledger: storage deletion is deliberately not performed in a transaction.
-- It records only draft-owned uploads; shared handover objects remain owned by handover.
CREATE TABLE app.b011_cancelled_uploads (
 id uuid PRIMARY KEY, org_id uuid NOT NULL, settlement_id uuid NOT NULL,
 storage_path text NOT NULL UNIQUE, released_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE app.b011_cancelled_uploads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b011_cancelled_uploads FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.b011_cancelling(p_org uuid,p_settlement uuid,p_version int) RETURNS boolean
LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.deposit_settlement_records h
 JOIN app.deposit_settlement_revisions r ON r.settlement_id=h.id AND r.revision=h.document_revision+1
 WHERE h.org_id=p_org AND h.id=p_settlement AND h.sent_version>0 AND h.draft_version=p_version
 AND p_version>h.sent_version AND r.org_id=p_org AND r.operation='cancel_correction' AND r.version_no=p_version)
$$;
REVOKE ALL ON FUNCTION app.b011_cancelling(uuid,uuid,int) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION app.b011_write_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE h record; v_owner boolean := false;
BEGIN
 SELECT pg_catalog.pg_get_userbyid(p.proowner) = current_user INTO v_owner
   FROM pg_catalog.pg_proc p WHERE p.oid = 'app.b011_open'::regproc;
 IF NOT coalesce(v_owner, false) THEN
  RAISE EXCEPTION 'Deposit settlement write unavailable' USING ERRCODE='42501';
 END IF;

 IF TG_TABLE_NAME='deposit_settlement_evidence' AND TG_OP='UPDATE' THEN
  IF (to_jsonb(NEW)-'detached_at') IS DISTINCT FROM (to_jsonb(OLD)-'detached_at')
   OR NOT EXISTS(SELECT 1 FROM app.deposit_settlement_records r JOIN app.deposit_settlement_lines l ON l.settlement_id=r.id
    WHERE r.id=OLD.settlement_id AND r.org_id=OLD.org_id AND r.lease_id=OLD.lease_id
     AND r.draft_version=OLD.version_no AND l.id=OLD.line_id AND l.version_no=r.draft_version AND l.removed_at IS NULL)
  THEN RAISE EXCEPTION 'Sent evidence is immutable' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF TG_OP = 'TRUNCATE' THEN RAISE EXCEPTION 'Deposit settlement history is append-only' USING ERRCODE='23514'; END IF;
 IF TG_OP='DELETE' AND TG_TABLE_NAME IN ('deposit_settlement_lines','deposit_settlement_evidence') THEN
  IF app.b011_cancelling(OLD.org_id,OLD.settlement_id,OLD.version_no) THEN RETURN OLD; END IF;
 END IF;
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
CREATE OR REPLACE FUNCTION app.b011_evidence_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE a app.b011_evidence_assets; i app.b011_settlement_upload_intents; h app.deposit_settlement_records; l app.deposit_settlement_lines;
BEGIN
 IF current_user IS DISTINCT FROM (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid='app.b011_open'::regproc)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;

 IF TG_TABLE_NAME='deposit_settlement_evidence' AND TG_OP='UPDATE' THEN
  IF (to_jsonb(NEW)-'detached_at') IS DISTINCT FROM (to_jsonb(OLD)-'detached_at')
   OR NOT EXISTS(SELECT 1 FROM app.deposit_settlement_records r JOIN app.deposit_settlement_lines dl ON dl.settlement_id=r.id
    WHERE r.id=OLD.settlement_id AND r.org_id=OLD.org_id AND r.lease_id=OLD.lease_id
     AND r.draft_version=OLD.version_no AND dl.id=OLD.line_id AND dl.version_no=r.draft_version AND dl.removed_at IS NULL)
  THEN RAISE EXCEPTION 'Sent evidence is immutable' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF TG_OP='DELETE' THEN
  IF TG_TABLE_NAME='b011_evidence_assets' THEN
   SELECT * INTO l FROM app.deposit_settlement_lines WHERE id=OLD.origin_line_id AND settlement_id=OLD.settlement_id;
   IF app.b011_cancelling(OLD.org_id,OLD.settlement_id,l.version_no)
    AND NOT EXISTS(SELECT 1 FROM app.deposit_settlement_evidence WHERE asset_id=OLD.id)
   THEN RETURN OLD; END IF;
  ELSIF app.b011_cancelling(OLD.org_id,OLD.settlement_id,OLD.version_no) THEN RETURN OLD;
  END IF;
 END IF;
 IF TG_OP IN ('DELETE','TRUNCATE') OR (TG_OP='UPDATE' AND TG_TABLE_NAME<>'b011_settlement_upload_intents')
 THEN RAISE EXCEPTION 'Evidence is immutable' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME='b011_settlement_upload_intents' THEN
  IF TG_OP='INSERT' AND NEW.status<>'pending' THEN RAISE EXCEPTION 'Intent must start pending' USING ERRCODE='23514'; END IF;
  IF TG_OP='UPDATE' AND ((to_jsonb(NEW)-ARRAY['status','sha256','verified_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','sha256','verified_at'])
    OR NOT ((OLD.status='pending' AND NEW.status='uploaded') OR (OLD.status='uploaded' AND NEW.status='attached'))
    OR (OLD.status='uploaded' AND (NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.verified_at IS DISTINCT FROM OLD.verified_at)))
  THEN RAISE EXCEPTION 'Invalid evidence transition' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF TG_TABLE_NAME='deposit_settlement_evidence' THEN
  SELECT * INTO a FROM app.b011_evidence_assets WHERE id=NEW.asset_id;
  SELECT * INTO l FROM app.deposit_settlement_lines WHERE id=NEW.line_id;
  SELECT * INTO h FROM app.deposit_settlement_records WHERE id=NEW.settlement_id;
  IF a.id IS NULL OR a.kind IS DISTINCT FROM NEW.kind OR a.handover_attachment_id IS DISTINCT FROM NEW.handover_attachment_id
   OR h.draft_version IS DISTINCT FROM NEW.version_no OR l.removed_at IS NOT NULL THEN
   RAISE EXCEPTION 'Invalid evidence link' USING ERRCODE='23514'; END IF;
  IF NEW.copied_from_evidence_id IS NULL THEN
   IF a.kind='settlement_upload' AND a.origin_line_id<>NEW.line_id THEN RAISE EXCEPTION 'Wrong upload line' USING ERRCODE='23514'; END IF;
  ELSIF NOT EXISTS(SELECT 1 FROM app.deposit_settlement_evidence e WHERE e.id=NEW.copied_from_evidence_id
    AND e.line_id=l.copied_from_line_id AND e.asset_id=NEW.asset_id AND e.settlement_id=NEW.settlement_id AND e.version_no=h.sent_version
    AND EXISTS(SELECT 1 FROM app.deposit_settlement_versions v, LATERAL jsonb_array_elements(v.lines) ln,
      LATERAL jsonb_array_elements(coalesce(ln->'evidence','[]'::jsonb)) ev
      WHERE v.settlement_id=h.id AND v.version_no=h.sent_version AND ln->>'lineId'=e.line_id::text AND ev->>'evidenceId'=e.id::text))
  THEN RAISE EXCEPTION 'Invalid correction lineage' USING ERRCODE='23514'; END IF;
 ELSE
  IF NEW.kind='settlement_upload' THEN
   SELECT * INTO i FROM app.b011_settlement_upload_intents WHERE id=NEW.upload_intent_id;
   IF i.id IS NULL OR i.status<>'uploaded' OR i.line_id<>NEW.origin_line_id OR i.sha256 IS DISTINCT FROM NEW.sha256
    OR i.mime<>NEW.mime OR i.size_bytes<>NEW.size_bytes OR i.file_name<>NEW.file_name OR i.storage_path<>NEW.storage_path
    OR i.actor_id<>NEW.created_by OR i.created_at IS DISTINCT FROM NEW.created_at OR i.verified_at IS DISTINCT FROM NEW.verified_at THEN
    RAISE EXCEPTION 'Unverified upload asset' USING ERRCODE='23514'; END IF;
  ELSIF NOT EXISTS(SELECT 1 FROM app.handover_attachments x JOIN app.handover_versions v ON v.id=NEW.handover_version_id
    JOIN app.handover_records r ON r.id=v.record_id JOIN app.handover_upload_intents u ON u.id=x.intent_id
    WHERE x.id=NEW.handover_attachment_id AND r.id=NEW.handover_record_id AND r.phase='move_out' AND u.status='attached'
    AND x.sha256=NEW.sha256 AND x.mime=NEW.mime AND x.size_bytes=NEW.size_bytes AND x.storage_path=NEW.storage_path
    AND x.file_name=NEW.file_name AND x.created_by=NEW.created_by AND x.created_at=NEW.created_at AND NEW.verified_at=x.created_at
    AND x.storage_path='org/'||NEW.org_id||'/handover/'||r.id||'/'||u.id||'/sealed')
  THEN RAISE EXCEPTION 'Unverified handover asset' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
-- Rebased on 20261127100000_b011_mgt110_receipts.sql (receipt-sourced deposit); R3-MO adds cancel_correction
-- and skips detached evidence when copying into a correction.
CREATE OR REPLACE FUNCTION app.b011_edit_draft(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
 p_settlement uuid, p_expected_revision bigint, p_op text, p_line uuid, p_category text, p_amount_minor bigint, p_note text,
 p_source_charge uuid, p_deposit_minor bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; ln app.deposit_settlement_lines; src app.deposit_settlement_lines;
 charge_ok boolean := false; payload jsonb; prior jsonb; answer jsonb; v int; rev bigint; cat text; note text; live_count int;
 new_line uuid; next_seq int; event text; old_row jsonb; new_row jsonb; row_table text := 'deposit_settlement_lines'; row_key text; source record;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 PERFORM 1 FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 PERFORM 1 FROM app.deposit_receipt_state WHERE org_id=p_org AND lease_id=p_lease FOR SHARE;
 PERFORM 1 FROM app.deposit_receipt_heads WHERE org_id=p_org AND lease_id=p_lease ORDER BY receipt_id FOR SHARE;
 SELECT * INTO h FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.id=p_settlement FOR UPDATE;
 IF h.draft_version IS NOT NULL THEN
  PERFORM 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.draft_version ORDER BY x.id FOR UPDATE;
 END IF;
 IF p_op='begin_correction' AND h.sent_version > 0 THEN
  PERFORM 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version ORDER BY x.id FOR KEY SHARE;
  PERFORM 1 FROM public.lease_charges c WHERE c.org_id=p_org AND c.lease_id=p_lease AND c.id IN
   (SELECT x.source_lease_charge_id FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version AND x.removed_at IS NULL)
   ORDER BY c.id FOR KEY SHARE;
 END IF;
 IF p_source_charge IS NOT NULL AND p_op='save_line' THEN
  SELECT true INTO charge_ok FROM public.lease_charges c WHERE c.org_id=p_org AND c.lease_id=p_lease AND c.id=p_source_charge FOR KEY SHARE;
 END IF;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 IF p_request IS NULL OR p_lease IS NULL OR p_settlement IS NULL OR p_op IS NULL
   OR p_op NOT IN ('save_line','remove_line','set_deposit','begin_correction','cancel_correction') THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 cat := btrim(p_category); note := coalesce(btrim(p_note),'');
 payload := jsonb_build_object('lease',p_lease,'expectedRevision',p_expected_revision::text,'line',p_line,'category',cat,
  'amount',p_amount_minor::text,'note',note,'sourceCharge',p_source_charge,'deposit',p_deposit_minor::text);
 prior := app.b011_replay(p_org, p_request, p_op, a.actor, p_settlement, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 SELECT * INTO source FROM app.b011_receipt_total(p_org,p_lease);
 IF p_op='set_deposit' THEN RETURN '{"status":"invalid"}'; END IF;
 IF h.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF p_expected_revision IS DISTINCT FROM h.document_revision THEN
  RETURN jsonb_build_object('status','stale','revision',h.document_revision); END IF;
 rev := h.document_revision + 1;
 IF p_op='cancel_correction' THEN
  IF h.status<>'confirmed' OR h.sent_version<1 OR h.draft_version IS NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
  v:=h.draft_version;
  -- Cancellation revision is append-only and fences the narrowly scoped DELETE triggers below.
  INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
  VALUES(p_org,p_lease,h.id,rev,p_op,app.b011_snapshot(h.id,v),a.actor,v);
  INSERT INTO app.b011_cancelled_uploads(id,org_id,settlement_id,storage_path)
  SELECT id,org_id,settlement_id,storage_path FROM app.b011_settlement_upload_intents
   WHERE org_id=p_org AND settlement_id=h.id AND version_no=v;
  DELETE FROM app.deposit_settlement_evidence WHERE org_id=p_org AND settlement_id=h.id AND version_no=v;
  DELETE FROM app.b011_evidence_assets ea WHERE ea.org_id=p_org AND ea.settlement_id=h.id
   AND EXISTS(SELECT 1 FROM app.deposit_settlement_lines dl WHERE dl.id=ea.origin_line_id AND dl.settlement_id=h.id AND dl.version_no=v);
  DELETE FROM app.b011_settlement_upload_intents WHERE org_id=p_org AND settlement_id=h.id AND version_no=v;
  DELETE FROM app.deposit_settlement_lines WHERE org_id=p_org AND settlement_id=h.id AND version_no=v;
  UPDATE app.deposit_settlement_records SET draft_version=NULL,draft_deposit_minor=NULL,document_revision=rev WHERE id=h.id;
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
  VALUES(p_org,a.actor,a.native_role,'deposit_settlement_records',h.id::text,'update','deposit_settlement_correction_cancelled',
   jsonb_build_object('discardedVersion',v,'sentVersion',h.sent_version,'revision',rev),p_request::text,clock_timestamp());
  answer:=jsonb_build_object('status','saved','settlementId',h.id,'revision',rev,'draftVersion',NULL,'versionNo',h.sent_version,'cancelled',true);
  INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer)
  VALUES(p_org,p_request,p_op,a.actor,h.id,payload,answer);
  PERFORM app.b011_recheck(p_live,p_session,a.actor);
  RETURN answer || '{"replayed":false}'::jsonb;
 ELSIF p_op='begin_correction' THEN
  IF h.status <> 'confirmed' OR h.draft_version IS NOT NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
  v := h.sent_version + 1;
  UPDATE app.deposit_settlement_records SET draft_version=v, draft_deposit_minor=source.amount, receipt_source_revision=source.revision, document_revision=rev
   WHERE id=h.id;
  INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,seq,item_key,amount_minor,currency,reason,
   source_lease_charge_id,prior_amount_minor,created_by,version_no,copied_from_line_id)
  SELECT x.org_id,x.lease_id,x.settlement_id,x.seq,x.item_key,x.amount_minor,x.currency,x.reason,x.source_lease_charge_id,
   x.amount_minor,a.actor,v,x.id
  FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version AND x.removed_at IS NULL ORDER BY x.seq;
  -- Immutable assets are shared; no pre-lock of assets or handover records.
  INSERT INTO app.deposit_settlement_evidence(org_id,lease_id,settlement_id,line_id,version_no,asset_id,kind,handover_attachment_id,created_by,copied_from_evidence_id)
  SELECT l.org_id,l.lease_id,l.settlement_id,l.id,v,e.asset_id,e.kind,e.handover_attachment_id,a.actor,e.id
  FROM app.deposit_settlement_lines l JOIN app.deposit_settlement_evidence e ON e.line_id=l.copied_from_line_id
  WHERE l.settlement_id=h.id AND l.version_no=v AND e.detached_at IS NULL ORDER BY l.id,e.id;
  event := 'deposit_settlement_correction_started'; row_table := 'deposit_settlement_records'; row_key := h.id::text;
  new_row := jsonb_build_object('draftVersion',v,'depositMinor',source.amount::text,'revision',rev);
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

CREATE TABLE app.b011_refund_proofs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, lease_id uuid NOT NULL, settlement_id uuid NOT NULL,
 actor_id uuid NOT NULL, session_id uuid NOT NULL, request_id uuid NOT NULL,
 file_name text NOT NULL CHECK(length(file_name) BETWEEN 1 AND 180),
 mime text NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp','application/pdf')),
 size_bytes int NOT NULL CHECK(size_bytes BETWEEN 1 AND 5242880),
 storage_path text NOT NULL UNIQUE,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','uploaded','attached')),
 sha256 text CHECK(sha256 ~ '^[0-9a-f]{64}$'), verified_at timestamptz,
 payment_id uuid UNIQUE REFERENCES app.deposit_settlement_payments(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 hour',
 UNIQUE(org_id,request_id),
 FOREIGN KEY(org_id,lease_id,settlement_id) REFERENCES app.deposit_settlement_records(org_id,lease_id,id),
 CHECK(storage_path='org/'||org_id||'/settlements/'||settlement_id||'/refunds/'||id||'/sealed'),
 CHECK((status='pending' AND sha256 IS NULL AND verified_at IS NULL AND payment_id IS NULL)
  OR (status='uploaded' AND sha256 IS NOT NULL AND verified_at IS NOT NULL AND payment_id IS NULL)
  OR (status='attached' AND sha256 IS NOT NULL AND verified_at IS NOT NULL AND payment_id IS NOT NULL))
);
CREATE INDEX b011_refund_proofs_settlement ON app.b011_refund_proofs(org_id,settlement_id);
ALTER TABLE app.b011_refund_proofs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b011_refund_proofs FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.b011_refund_proof_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$ BEGIN
 IF current_user IS DISTINCT FROM (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid='app.b011_open'::regproc)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'Proof is immutable' USING ERRCODE='23514'; END IF;
 IF TG_OP='INSERT' AND NEW.status<>'pending' THEN RAISE EXCEPTION 'Proof must start pending' USING ERRCODE='23514'; END IF;
 IF TG_OP='UPDATE' AND ((to_jsonb(NEW)-ARRAY['status','sha256','verified_at','payment_id']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','sha256','verified_at','payment_id'])
  OR NOT ((OLD.status='pending' AND NEW.status='uploaded') OR (OLD.status='uploaded' AND NEW.status='attached'))
  OR (OLD.status='uploaded' AND (NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.verified_at IS DISTINCT FROM OLD.verified_at)))
 THEN RAISE EXCEPTION 'Invalid proof transition' USING ERRCODE='23514'; END IF;
 IF NEW.status='attached' AND NOT EXISTS(SELECT 1 FROM app.deposit_settlement_payments p WHERE p.id=NEW.payment_id
  AND p.org_id=NEW.org_id AND p.lease_id=NEW.lease_id AND p.settlement_id=NEW.settlement_id AND p.direction='refund' AND p.reported_by=NEW.actor_id)
 THEN RAISE EXCEPTION 'Invalid proof payment' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER b011_refund_proof_guard BEFORE INSERT OR UPDATE OR DELETE ON app.b011_refund_proofs FOR EACH ROW EXECUTE FUNCTION app.b011_refund_proof_guard();
CREATE TRIGGER b011_refund_proof_guard_truncate BEFORE TRUNCATE ON app.b011_refund_proofs FOR EACH STATEMENT EXECUTE FUNCTION app.b011_refund_proof_guard();
REVOKE ALL ON FUNCTION app.b011_refund_proof_guard() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.b011_prepare_refund_proof(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_settlement uuid,p_name text,p_mime text,p_size int)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; payload jsonb; prior jsonb; answer jsonb; uid uuid:=gen_random_uuid();
BEGIN
 PERFORM app.b011_evidence_lock(p_org,p_live,p_env,p_session,p_request,p_lease,p_settlement,NULL);
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_request IS NULL OR p_name IS NULL OR length(p_name) NOT BETWEEN 1 AND 180 OR p_mime IS NULL OR p_mime NOT IN ('image/jpeg','image/png','image/webp','application/pdf') OR p_size IS NULL OR p_size NOT BETWEEN 1 AND 5242880 THEN RETURN '{"status":"invalid"}'; END IF;
 payload:=jsonb_build_object('lease',p_lease,'name',p_name,'mime',p_mime,'size',p_size);
 prior:=app.b011_replay(p_org,p_request,'prepare_refund_proof',a.actor,p_settlement,payload);
 IF prior IS NOT NULL THEN PERFORM app.b011_recheck(p_live,p_session,a.actor); RETURN prior; END IF;
 SELECT * INTO h FROM app.deposit_settlement_records WHERE org_id=p_org AND lease_id=p_lease AND id=p_settlement;
 IF h.id IS NULL THEN RETURN '{"status":"invalid"}'; END IF;
 IF h.status<>'confirmed' THEN RETURN '{"status":"state"}'; END IF;
 IF (SELECT count(*) FROM app.b011_refund_proofs WHERE org_id=p_org AND settlement_id=h.id AND status<>'attached' AND expires_at>clock_timestamp())>=100 THEN RETURN '{"status":"limit"}'; END IF;
 INSERT INTO app.b011_refund_proofs(id,org_id,lease_id,settlement_id,actor_id,session_id,request_id,file_name,mime,size_bytes,storage_path)
 VALUES(uid,p_org,p_lease,h.id,a.actor,p_session,p_request,p_name,p_mime,p_size,'org/'||p_org||'/settlements/'||h.id||'/refunds/'||uid||'/sealed');
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
 VALUES(p_org,a.actor,a.native_role,'b011_refund_proofs',uid::text,'insert','deposit_settlement_refund_proof_prepared',jsonb_build_object('settlementId',h.id),p_request::text,clock_timestamp());
 answer:=jsonb_build_object('status','prepared','intentId',uid);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES(p_org,p_request,'prepare_refund_proof',a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN answer||'{"replayed":false}';
END $$;

CREATE FUNCTION app.b011_refund_proof_bytes(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_settlement uuid,p_intent uuid,p_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; i app.b011_refund_proofs;
BEGIN
 PERFORM app.b011_evidence_lock(p_org,p_live,p_env,p_session,NULL,p_lease,p_settlement,NULL);
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
 SELECT * INTO i FROM app.b011_refund_proofs WHERE org_id=p_org AND lease_id=p_lease AND settlement_id=p_settlement AND id=p_intent FOR UPDATE;
 IF i.id IS NULL OR i.actor_id<>a.actor OR i.session_id<>p_session OR i.expires_at<=clock_timestamp() OR i.status='attached'
 THEN RAISE EXCEPTION 'Upload unavailable' USING ERRCODE='42501'; END IF;
 IF p_hash IS NOT NULL THEN
  IF p_hash !~ '^[0-9a-f]{64}$' OR (i.sha256 IS NOT NULL AND i.sha256<>p_hash) THEN RAISE EXCEPTION 'Upload hash conflict' USING ERRCODE='23514'; END IF;
  IF i.status='pending' THEN
   UPDATE app.b011_refund_proofs SET status='uploaded',sha256=p_hash,verified_at=clock_timestamp() WHERE id=i.id;
   INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,occurred_at)
   VALUES(p_org,a.actor,a.native_role,'b011_refund_proofs',i.id::text,'update','deposit_settlement_refund_proof_verified',jsonb_build_object('settlementId',p_settlement),clock_timestamp());
  END IF;
 END IF;
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN jsonb_build_object('status','ready','fileName',i.file_name,'mime',i.mime,'size',i.size_bytes,'path',i.storage_path,'sha256',coalesce(i.sha256,p_hash));
END $$;

CREATE FUNCTION app.b011_refund_proof_read(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_settlement uuid,p_payment uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; i app.b011_refund_proofs;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN NULL; END IF;
 IF NOT EXISTS(SELECT 1 FROM app.deposit_settlement_records WHERE org_id=p_org AND lease_id=p_lease AND id=p_settlement) THEN RETURN NULL; END IF;
 SELECT * INTO i FROM app.b011_refund_proofs WHERE org_id=p_org AND lease_id=p_lease AND settlement_id=p_settlement AND payment_id=p_payment AND status='attached';
 IF i.id IS NULL THEN RETURN NULL; END IF;
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN jsonb_build_object('fileName',i.file_name,'mime',i.mime,'size',i.size_bytes,'path',i.storage_path,'sha256',i.sha256);
END $$;
CREATE FUNCTION app.b011_record_refund_with_proof(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
 p_settlement uuid, p_amount_minor bigint, p_paid_on date, p_method text, p_proof uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; m jsonb; payload jsonb; prior jsonb; answer jsonb; pid uuid; rev bigint; today date; proof app.b011_refund_proofs;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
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
 IF p_proof IS NOT NULL THEN payload:=payload||jsonb_build_object('proof',p_proof); END IF;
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
 IF p_proof IS NOT NULL THEN
  SELECT * INTO proof FROM app.b011_refund_proofs WHERE id=p_proof AND org_id=p_org AND lease_id=p_lease AND settlement_id=h.id FOR UPDATE;
  IF proof.id IS NULL OR proof.actor_id<>a.actor OR proof.session_id<>p_session OR proof.status<>'uploaded' OR proof.expires_at<=clock_timestamp()
   THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 END IF;
 INSERT INTO app.deposit_settlement_payments(org_id,lease_id,settlement_id,direction,amount_minor,currency,method,reported_by,
  request_id,paid_on,version_no,minor_unit)
 VALUES (p_org,p_lease,h.id,'refund',p_amount_minor,btrim(h.currency),p_method,a.actor,p_request,p_paid_on,h.sent_version,h.minor_unit)
 RETURNING id INTO pid;
 IF p_proof IS NOT NULL THEN
  UPDATE app.b011_refund_proofs SET status='attached',payment_id=pid WHERE id=p_proof;
  IF EXISTS(SELECT 1 FROM public.platform_settings f JOIN public.organizations o ON o.id=p_org
   WHERE f.key='usage_events' AND f.value->'enabled'='true'::jsonb AND f.value->'allowed_org_ids' @> jsonb_build_array(p_org::text)
    AND o.feature_flags->'usage_events'='true'::jsonb) THEN
   PERFORM app.prop07_record_usage(p_org,'stored_bytes',proof.size_bytes::bigint,proof.created_at,'b011_refund_proofs',proof.id::text,'stored_bytes:b011_refund_proofs:'||proof.id);
  END IF;
 END IF;
 rev := h.document_revision + 1;
 UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
 INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
 VALUES (p_org,p_lease,h.id,rev,'record_refund',app.b011_snapshot(h.id,h.sent_version)
  || jsonb_build_object('position',app.b011_position(h.id)),a.actor,h.sent_version);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
 VALUES (p_org,a.actor,a.native_role,'deposit_settlement_payments',pid::text,'insert','deposit_settlement_refund_recorded',
  jsonb_build_object('settlementId',h.id,'amountMinor',p_amount_minor::text,'paidOn',p_paid_on::text,'method',p_method,
   'version',h.sent_version,'revision',rev,'proofId',p_proof),p_request::text,clock_timestamp());
 answer := jsonb_build_object('status','recorded','paymentId',pid,'settlementId',h.id,'revision',rev,'position',app.b011_position(h.id),'proofId',p_proof);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer)
 VALUES (p_org,p_request,'record_refund',a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live, p_session, a.actor);
 RETURN answer || '{"replayed":false}'::jsonb;
END $$;
-- Compatible legacy signature; all refunds now use the same replay and attachment contract.
CREATE OR REPLACE FUNCTION app.b011_record_refund(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_settlement uuid,p_amount_minor bigint,p_paid_on date,p_method text)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.b011_record_refund_with_proof(p_org,p_live,p_env,p_session,p_request,p_lease,p_settlement,p_amount_minor,p_paid_on,p_method,NULL)
$$;
REVOKE ALL ON FUNCTION app.b011_prepare_refund_proof(uuid,uuid,text,uuid,uuid,uuid,uuid,text,text,int) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b011_prepare_refund_proof(uuid,uuid,text,uuid,uuid,uuid,uuid,text,text,int) TO service_role;
REVOKE ALL ON FUNCTION app.b011_refund_proof_bytes(uuid,uuid,text,uuid,uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b011_refund_proof_bytes(uuid,uuid,text,uuid,uuid,uuid,uuid,text) TO service_role;
REVOKE ALL ON FUNCTION app.b011_refund_proof_read(uuid,uuid,text,uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b011_refund_proof_read(uuid,uuid,text,uuid,uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION app.b011_record_refund_with_proof(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b011_record_refund_with_proof(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text,uuid) TO service_role;
-- MGT-168-AC3: detached links do not participate in active projections or upload reservations.
CREATE OR REPLACE FUNCTION app.b011_prepare_evidence_upload(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_settlement uuid,p_revision bigint,p_line uuid,p_name text,p_mime text,p_size int)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; payload jsonb; prior jsonb; answer jsonb; uid uuid:=gen_random_uuid(); n int;
BEGIN
 PERFORM app.b011_evidence_lock(p_org,p_live,p_env,p_session,p_request,p_lease,p_settlement,p_line);
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_request IS NULL OR p_name IS NULL OR length(p_name) NOT BETWEEN 1 AND 180 OR p_mime IS NULL OR p_mime NOT IN ('image/jpeg','image/png','image/webp','application/pdf') OR p_size IS NULL OR p_size NOT BETWEEN 1 AND 5242880 THEN RETURN '{"status":"invalid"}'; END IF;
 payload:=jsonb_build_object('lease',p_lease,'line',p_line,'revision',p_revision,'name',p_name,'mime',p_mime,'size',p_size);
 prior:=app.b011_replay(p_org,p_request,'prepare_evidence',a.actor,p_settlement,payload);
 IF prior IS NOT NULL THEN PERFORM app.b011_recheck(p_live,p_session,a.actor); RETURN prior; END IF;
 SELECT * INTO h FROM app.deposit_settlement_records WHERE org_id=p_org AND lease_id=p_lease AND id=p_settlement;
 IF h.id IS NULL THEN RETURN '{"status":"invalid"}'; END IF;
 IF h.document_revision IS DISTINCT FROM p_revision THEN RETURN jsonb_build_object('status','stale','revision',h.document_revision); END IF;
 IF h.draft_version IS NULL OR NOT EXISTS(SELECT 1 FROM app.deposit_settlement_lines WHERE id=p_line AND settlement_id=h.id AND version_no=h.draft_version AND removed_at IS NULL) THEN RETURN '{"status":"state"}'; END IF;
 SELECT (SELECT count(*) FROM app.deposit_settlement_evidence WHERE line_id=p_line AND detached_at IS NULL)+(SELECT count(*) FROM app.b011_settlement_upload_intents WHERE line_id=p_line AND status<>'attached' AND expires_at>clock_timestamp()) INTO n;
 IF n>=8 THEN RETURN '{"status":"limit"}'; END IF;
 INSERT INTO app.b011_settlement_upload_intents(id,org_id,lease_id,settlement_id,version_no,line_id,actor_id,session_id,file_name,mime,size_bytes,storage_path)
 VALUES(uid,p_org,p_lease,h.id,h.draft_version,p_line,a.actor,p_session,p_name,p_mime,p_size,'org/'||p_org||'/settlements/'||h.id||'/lines/'||p_line||'/'||uid||'/sealed');
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
 VALUES(p_org,a.actor,a.native_role,'b011_settlement_upload_intents',uid::text,'insert','deposit_settlement_evidence_prepared',
  jsonb_build_object('settlementId',h.id,'leaseId',p_lease,'lineId',p_line,'version',h.draft_version,'intentId',uid),p_request::text,clock_timestamp());
 answer:=jsonb_build_object('status','prepared','intentId',uid);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES(p_org,p_request,'prepare_evidence',a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN answer||'{"replayed":false}'::jsonb;
END $$;
CREATE OR REPLACE FUNCTION app.b011_attach_evidence(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_settlement uuid,p_revision bigint,p_line uuid,p_evidence uuid,p_kind text,p_intent uuid,p_record uuid,p_version uuid,p_attachment uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; i app.b011_settlement_upload_intents; src app.handover_attachments;
 asset app.b011_evidence_assets; existing app.deposit_settlement_evidence; payload jsonb; prior jsonb; answer jsonb; rev bigint; n int; before_refs jsonb;
BEGIN
 PERFORM app.b011_evidence_lock(p_org,p_live,p_env,p_session,p_request,p_lease,p_settlement,p_line);
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_kind='handover_attachment' THEN
  PERFORM 1 FROM app.handover_versions WHERE org_id=p_org AND lease_id=p_lease AND id=p_version FOR KEY SHARE;
  SELECT * INTO src FROM app.handover_attachments WHERE org_id=p_org AND lease_id=p_lease AND id=p_attachment FOR KEY SHARE;
  PERFORM 1 FROM app.handover_version_attachments WHERE org_id=p_org AND lease_id=p_lease AND version_id=p_version AND attachment_id=p_attachment FOR KEY SHARE;
 ELSE
  SELECT * INTO i FROM app.b011_settlement_upload_intents WHERE org_id=p_org AND lease_id=p_lease AND settlement_id=p_settlement AND id=p_intent FOR UPDATE;
 END IF;
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_kind='handover_attachment' AND NOT app.b011_can_bind_handover_evidence(a.native_role) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NULL OR p_evidence IS NULL OR p_kind IS NULL OR p_kind NOT IN ('handover_attachment','settlement_upload') THEN RETURN '{"status":"invalid"}'; END IF;
 payload:=jsonb_build_object('lease',p_lease,'line',p_line,'revision',p_revision,'evidence',p_evidence,'kind',p_kind,'intent',p_intent,'record',p_record,'version',p_version,'attachment',p_attachment);
 prior:=app.b011_replay(p_org,p_request,'attach_evidence',a.actor,p_settlement,payload);
 IF prior IS NOT NULL THEN PERFORM app.b011_recheck(p_live,p_session,a.actor); RETURN prior; END IF;
 SELECT * INTO h FROM app.deposit_settlement_records WHERE org_id=p_org AND lease_id=p_lease AND id=p_settlement;
 IF h.id IS NULL THEN RETURN '{"status":"invalid"}'; END IF;
 IF h.document_revision IS DISTINCT FROM p_revision THEN RETURN jsonb_build_object('status','stale','revision',h.document_revision); END IF;
 IF h.draft_version IS NULL OR NOT EXISTS(SELECT 1 FROM app.deposit_settlement_lines WHERE id=p_line AND settlement_id=h.id AND version_no=h.draft_version AND removed_at IS NULL) THEN RETURN '{"status":"state"}'; END IF;
 IF p_kind='settlement_upload' THEN
  IF p_record IS NOT NULL OR p_version IS NOT NULL OR p_attachment IS NOT NULL OR i.id IS NULL OR i.line_id<>p_line OR i.version_no<>h.draft_version
   OR i.actor_id<>a.actor OR i.session_id<>p_session OR i.status NOT IN ('uploaded','attached') OR i.expires_at<=clock_timestamp() THEN RETURN '{"status":"invalid"}'; END IF;
  SELECT * INTO asset FROM app.b011_evidence_assets WHERE upload_intent_id=i.id;
 ELSE
  IF p_intent IS NOT NULL OR src.id IS NULL OR NOT EXISTS(SELECT 1 FROM app.handover_versions v JOIN app.handover_records r ON r.id=v.record_id
   JOIN app.handover_version_attachments m ON m.version_id=v.id AND m.attachment_id=src.id
   JOIN app.handover_upload_intents u ON u.id=src.intent_id AND u.status='attached'
   WHERE v.id=p_version AND r.id=p_record AND r.phase='move_out' AND r.org_id=p_org AND r.lease_id=p_lease
    AND NOT EXISTS(SELECT 1 FROM app.handover_versions newer WHERE newer.record_id=r.id AND newer.revision>v.revision)
    AND (h.source_handover_record_id IS NULL OR h.source_handover_record_id=r.id) AND src.storage_path='org/'||p_org||'/handover/'||r.id||'/'||u.id||'/sealed') THEN RETURN '{"status":"invalid"}'; END IF;
  SELECT * INTO asset FROM app.b011_evidence_assets WHERE settlement_id=h.id AND handover_version_id=p_version AND handover_attachment_id=p_attachment;
 END IF;
 SELECT * INTO existing FROM app.deposit_settlement_evidence WHERE line_id=p_line AND asset_id=asset.id;
 IF existing.id IS NOT NULL AND existing.detached_at IS NOT NULL THEN RETURN '{"status":"state"}'; END IF;
 IF existing.id IS NULL THEN
  SELECT coalesce(jsonb_agg(id ORDER BY id),'[]'::jsonb) INTO before_refs FROM app.deposit_settlement_evidence WHERE line_id=p_line AND detached_at IS NULL;
  SELECT (SELECT count(*) FROM app.deposit_settlement_evidence WHERE line_id=p_line AND detached_at IS NULL)+(SELECT count(*) FROM app.b011_settlement_upload_intents WHERE line_id=p_line AND status<>'attached' AND expires_at>clock_timestamp() AND id IS DISTINCT FROM p_intent) INTO n;
  IF n>=8 THEN RETURN '{"status":"limit"}'; END IF;
  IF asset.id IS NULL THEN
   IF p_kind='settlement_upload' THEN
    INSERT INTO app.b011_evidence_assets(org_id,lease_id,settlement_id,origin_line_id,kind,upload_intent_id,file_name,mime,size_bytes,sha256,storage_path,created_by,created_at,verified_at)
    VALUES(p_org,p_lease,h.id,p_line,p_kind,i.id,i.file_name,i.mime,i.size_bytes,i.sha256,i.storage_path,i.actor_id,i.created_at,i.verified_at) RETURNING * INTO asset;
    UPDATE app.b011_settlement_upload_intents SET status='attached' WHERE id=i.id;
    IF EXISTS(SELECT 1 FROM public.platform_settings f JOIN public.organizations o ON o.id=p_org
      WHERE f.key='usage_events' AND f.value->'enabled'='true'::jsonb AND f.value->'allowed_org_ids' @> jsonb_build_array(p_org::text)
      AND o.feature_flags->'usage_events'='true'::jsonb) THEN
     PERFORM app.prop07_record_usage(p_org,'stored_bytes',asset.size_bytes::bigint,asset.created_at,'b011_evidence_assets',asset.id::text,'stored_bytes:b011_evidence_assets:'||asset.id);
    END IF;
   ELSE
    INSERT INTO app.b011_evidence_assets(org_id,lease_id,settlement_id,origin_line_id,kind,handover_record_id,handover_version_id,handover_attachment_id,file_name,mime,size_bytes,sha256,storage_path,created_by,created_at,verified_at)
    VALUES(p_org,p_lease,h.id,p_line,p_kind,p_record,p_version,p_attachment,src.file_name,src.mime,src.size_bytes,src.sha256,src.storage_path,src.created_by,src.created_at,src.created_at) RETURNING * INTO asset;
   END IF;
  END IF;
  INSERT INTO app.deposit_settlement_evidence(id,org_id,lease_id,settlement_id,line_id,version_no,asset_id,kind,handover_attachment_id,created_by)
  VALUES(p_evidence,p_org,p_lease,h.id,p_line,h.draft_version,asset.id,p_kind,asset.handover_attachment_id,a.actor) RETURNING * INTO existing;
  rev:=h.document_revision+1;
  UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
  INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
  VALUES(p_org,p_lease,h.id,rev,'attach_evidence',app.b011_snapshot(h.id,h.draft_version),a.actor,h.draft_version);
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
  VALUES(p_org,a.actor,a.native_role,'deposit_settlement_evidence',existing.id::text,'insert','deposit_settlement_evidence_attached',
   jsonb_build_object('settlementId',h.id,'leaseId',p_lease,'lineId',p_line,'version',h.draft_version,'assetId',asset.id,'evidenceId',existing.id,'kind',p_kind,'revision',rev,'handoverRecordId',asset.handover_record_id,'handoverVersionId',asset.handover_version_id,'handoverAttachmentId',asset.handover_attachment_id,
    'beforeEvidenceIds',before_refs,'afterEvidenceIds',before_refs||jsonb_build_array(existing.id)),p_request::text,clock_timestamp());
 ELSE rev:=h.document_revision;
 END IF;
 answer:=jsonb_build_object('status','saved','settlementId',h.id,'lineId',p_line,'evidenceId',existing.id,'assetId',asset.id,'revision',rev,'draftVersion',h.draft_version);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES(p_org,p_request,'attach_evidence',a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 IF p_kind='settlement_upload' AND i.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Upload expired' USING ERRCODE='42501'; END IF;
 RETURN answer||'{"replayed":false}'::jsonb;
END $$;
-- MGT-168-AC3: a detached link is restored via undo, never by picker attach.
CREATE OR REPLACE FUNCTION app.b011_handover_evidence_picker(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_settlement uuid,p_line uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; result jsonb;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN NULL; END IF;
 IF NOT app.b011_can_bind_handover_evidence(a.native_role) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS(SELECT 1 FROM app.deposit_settlement_records h JOIN app.deposit_settlement_lines l ON l.settlement_id=h.id AND l.version_no=h.draft_version
  WHERE h.org_id=p_org AND h.lease_id=p_lease AND h.id=p_settlement AND l.id=p_line AND l.removed_at IS NULL) THEN RETURN NULL; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('recordId',r.id,'versionId',v.id,'attachmentId',x.id,'fileName',x.file_name,'mime',x.mime,'size',x.size_bytes) ORDER BY v.revision,x.id),'[]'::jsonb)
 INTO result FROM app.handover_records r JOIN app.handover_versions v ON v.record_id=r.id
 JOIN app.handover_version_attachments m ON m.version_id=v.id JOIN app.handover_attachments x ON x.id=m.attachment_id
 JOIN app.handover_upload_intents i ON i.id=x.intent_id AND i.status='attached'
 JOIN app.deposit_settlement_records h ON h.id=p_settlement
 WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.phase='move_out' AND NOT EXISTS(SELECT 1 FROM app.handover_versions newer WHERE newer.record_id=r.id AND newer.revision>v.revision) AND x.storage_path='org/'||p_org||'/handover/'||r.id||'/'||i.id||'/sealed'
  AND (h.source_handover_record_id IS NULL OR h.source_handover_record_id=r.id)
  AND NOT EXISTS(SELECT 1 FROM app.deposit_settlement_evidence e JOIN app.b011_evidence_assets asset ON asset.id=e.asset_id
   WHERE e.org_id=p_org AND e.settlement_id=p_settlement AND e.line_id=p_line AND e.detached_at IS NOT NULL
    AND asset.handover_version_id=v.id AND asset.handover_attachment_id=x.id);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION app.b011_evidence_json(p_line uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('evidenceId',e.id,'assetId',a.id,'kind',a.kind,'fileName',a.file_name,'mime',a.mime,'size',a.size_bytes,
  'originLineId',a.origin_line_id,'createdBy',a.created_by,'createdAt',a.created_at,'handoverRecordId',a.handover_record_id,'handoverVersionId',a.handover_version_id,'handoverAttachmentId',a.handover_attachment_id)
  ORDER BY e.created_at,e.id),'[]'::jsonb) FROM app.deposit_settlement_evidence e JOIN app.b011_evidence_assets a ON a.id=e.asset_id WHERE e.line_id=p_line AND e.detached_at IS NULL
$$;
CREATE OR REPLACE FUNCTION app.b011_evidence_read(p_org uuid,p_live uuid,p_env text,p_session uuid,p_kind text,p_lease uuid,p_settlement uuid,p_version int,p_line uuid,p_evidence uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE view jsonb; e app.deposit_settlement_evidence; a app.b011_evidence_assets;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN NULL; END IF;
 IF p_kind='tenant' AND NOT EXISTS(SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
  JOIN public.auth_sessions ss ON ss.id=p_session AND ss.user_id=c.user_id
  WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND c.is_tenant AND c.archived_at IS NULL AND lp.role IN ('primary','co_tenant'))
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 view:=app.b011_view(p_org,p_live,p_env,p_session,p_kind,p_lease);
 IF view IS NULL OR view->>'settlementId' IS DISTINCT FROM p_settlement::text THEN RETURN NULL; END IF;
 SELECT * INTO e FROM app.deposit_settlement_evidence WHERE org_id=p_org AND lease_id=p_lease AND settlement_id=p_settlement AND version_no=p_version AND line_id=p_line AND id=p_evidence;
 IF e.id IS NULL OR e.detached_at IS NOT NULL THEN RETURN NULL; END IF;
 IF NOT (coalesce((p_kind='staff' AND (view->'draft'->>'versionNo')::int=p_version AND EXISTS(SELECT 1 FROM app.deposit_settlement_lines WHERE id=p_line AND removed_at IS NULL)),false)
  OR EXISTS(SELECT 1 FROM app.deposit_settlement_versions v, LATERAL jsonb_array_elements(v.lines) l, LATERAL jsonb_array_elements(coalesce(l->'evidence','[]'::jsonb)) ev
   WHERE v.org_id=p_org AND v.lease_id=p_lease AND v.settlement_id=p_settlement AND v.version_no=p_version AND l->>'lineId'=p_line::text AND ev->>'evidenceId'=p_evidence::text)) THEN RETURN NULL; END IF;
 SELECT * INTO a FROM app.b011_evidence_assets WHERE id=e.asset_id;
 RETURN jsonb_build_object('path',a.storage_path,'mime',a.mime,'size',a.size_bytes,'sha256',a.sha256,'fileName',a.file_name,'kind',a.kind,'originLineId',a.origin_line_id,'intentId',a.upload_intent_id);
END $$;
-- MGT-168-AC3. Lease advisory -> header -> line -> evidence, as attach.
CREATE FUNCTION app.b011_change_evidence(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_settlement uuid,p_revision bigint,p_line uuid,p_evidence uuid,p_op text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; e app.deposit_settlement_evidence; payload jsonb; prior jsonb; answer jsonb; rev bigint; n int; old_detached timestamptz;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 PERFORM app.b011_evidence_lock(p_org,p_live,p_env,p_session,p_request,p_lease,p_settlement,p_line);
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_request IS NULL OR p_evidence IS NULL OR p_op IS NULL OR p_op NOT IN ('detach_evidence','restore_evidence') THEN RETURN '{"status":"invalid"}'; END IF;
 SELECT * INTO e FROM app.deposit_settlement_evidence WHERE org_id=p_org AND lease_id=p_lease AND settlement_id=p_settlement AND line_id=p_line AND id=p_evidence FOR UPDATE;
 IF e.kind='handover_attachment' AND NOT app.b011_can_bind_handover_evidence(a.native_role) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 payload:=jsonb_build_object('lease',p_lease,'line',p_line,'revision',p_revision,'evidence',p_evidence);
 prior:=app.b011_replay(p_org,p_request,p_op,a.actor,p_settlement,payload);
 IF prior IS NOT NULL THEN PERFORM app.b011_recheck(p_live,p_session,a.actor); RETURN prior; END IF;
 SELECT * INTO h FROM app.deposit_settlement_records WHERE org_id=p_org AND lease_id=p_lease AND id=p_settlement;
 IF h.id IS NULL OR e.id IS NULL THEN RETURN '{"status":"invalid"}'; END IF;
 IF h.document_revision IS DISTINCT FROM p_revision THEN RETURN jsonb_build_object('status','stale','revision',h.document_revision); END IF;
 IF h.draft_version IS NULL OR e.version_no<>h.draft_version OR NOT EXISTS(SELECT 1 FROM app.deposit_settlement_lines WHERE id=p_line AND settlement_id=h.id AND version_no=h.draft_version AND removed_at IS NULL) THEN RETURN '{"status":"state"}'; END IF;
 rev:=h.document_revision;
 IF (p_op='detach_evidence' AND e.detached_at IS NULL) OR (p_op='restore_evidence' AND e.detached_at IS NOT NULL) THEN
  IF p_op='restore_evidence' THEN
   SELECT (SELECT count(*) FROM app.deposit_settlement_evidence WHERE line_id=p_line AND detached_at IS NULL)
    +(SELECT count(*) FROM app.b011_settlement_upload_intents WHERE line_id=p_line AND status<>'attached' AND expires_at>clock_timestamp()) INTO n;
   IF n>=8 THEN RETURN '{"status":"limit"}'; END IF;
  END IF;
  old_detached:=e.detached_at;
  UPDATE app.deposit_settlement_evidence SET detached_at=CASE WHEN p_op='detach_evidence' THEN clock_timestamp() ELSE NULL END WHERE id=e.id RETURNING * INTO e;
  rev:=rev+1;
  UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
  INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
  VALUES(p_org,p_lease,h.id,rev,p_op,app.b011_snapshot(h.id,h.draft_version),a.actor,h.draft_version);
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id,occurred_at)
  VALUES(p_org,a.actor,a.native_role,'deposit_settlement_evidence',e.id::text,'update',
   CASE WHEN p_op='detach_evidence' THEN 'deposit_settlement_evidence_detached' ELSE 'deposit_settlement_evidence_restored' END,
   jsonb_build_object('detachedAt',old_detached),jsonb_build_object('settlementId',h.id,'lineId',p_line,'evidenceId',e.id,'assetId',e.asset_id,'version',h.draft_version,'revision',rev,'detachedAt',e.detached_at),p_request::text,clock_timestamp());
 END IF;
 answer:=jsonb_build_object('status','saved','settlementId',h.id,'lineId',p_line,'evidenceId',e.id,'assetId',e.asset_id,'revision',rev,'draftVersion',h.draft_version);
 INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,settlement_id,payload,answer) VALUES(p_org,p_request,p_op,a.actor,h.id,payload,answer);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN answer||'{"replayed":false}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b011_change_evidence(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b011_change_evidence(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,uuid,uuid,text) TO service_role;

COMMIT;
