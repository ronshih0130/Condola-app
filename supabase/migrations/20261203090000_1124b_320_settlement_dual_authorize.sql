-- 1124b #320, Ron 2026-12-02 「Split by duty」: opening, editing and sending a settlement require pay.record AND leases.edit.
-- Also evidence prepare/upload-bytes/attach/change (terms). Recording refund/top-up money (b011_record_refund[_with_proof], b011_record_topup)
-- and refund-proof upload stay pay.record only and are not touched here.
-- Preserve the existing flag gate, lock order, signatures and grants.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE OR REPLACE FUNCTION app.b011_open(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid, p_deposit_minor bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; l record; unit smallint; existing uuid; sid uuid; payload jsonb; prior jsonb; answer jsonb; source record; legacy app.b011_requests;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- Locks (design §6), all before admission.
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org::text||'/'||p_request::text,0)); END IF;
 PERFORM 1 FROM public.platform_settings f WHERE f.key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 PERFORM app.b011_scope(p_org,p_live,p_env); -- scope/pin mismatch stays 42501, as in b011_admit
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org::text||'/'||p_lease::text,0)); END IF;
 SELECT x.status::text AS status, btrim(x.currency) AS currency INTO l FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease FOR KEY SHARE;
 PERFORM 1 FROM app.deposit_receipt_state WHERE org_id=p_org AND lease_id=p_lease FOR SHARE;
 PERFORM 1 FROM app.deposit_receipt_heads WHERE org_id=p_org AND lease_id=p_lease ORDER BY receipt_id FOR SHARE;
 SELECT c.minor_unit INTO unit FROM public.currencies c WHERE c.code=l.currency FOR KEY SHARE;
 SELECT r.id INTO existing FROM app.deposit_settlement_records r WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.status<>'void' FOR UPDATE;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'leases.edit', false);
 IF p_request IS NULL OR p_lease IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 payload := jsonb_build_object('lease',p_lease);
 SELECT * INTO legacy FROM app.b011_requests WHERE org_id=p_org AND request_id=p_request;
 IF legacy.request_id IS NOT NULL AND legacy.op='open' AND legacy.payload ? 'deposit' THEN
  IF legacy.settlement_id IS NOT NULL OR legacy.actor_user_id<>a.actor OR legacy.payload->>'lease' IS DISTINCT FROM p_lease::text
    OR (p_deposit_minor IS NOT NULL AND legacy.payload->>'deposit' IS DISTINCT FROM p_deposit_minor::text)
  THEN RETURN '{"status":"conflict"}'; END IF;
  RETURN legacy.answer||'{"replayed":true}'::jsonb;
 END IF;
 -- The legacy signature is replay-only when an amount is supplied.
 IF p_deposit_minor IS NOT NULL THEN RETURN '{"status":"invalid"}'; END IF;
 prior := app.b011_replay(p_org, p_request, 'open', a.actor, NULL, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 SELECT * INTO source FROM app.b011_receipt_total(p_org,p_lease);
 p_deposit_minor:=source.amount;
 IF l.status IS NULL OR unit IS NULL THEN
  RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF l.status NOT IN ('active','ended','terminated') THEN RETURN '{"status":"state"}'::jsonb; END IF;
 IF existing IS NOT NULL THEN RETURN jsonb_build_object('status','exists','settlementId',existing); END IF;
 INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,created_by,
  document_revision,sent_version,draft_version,draft_deposit_minor,minor_unit,receipt_source_revision)
 VALUES (p_org,p_lease,'move_out','draft',p_deposit_minor,l.currency,a.actor,1,0,1,p_deposit_minor,unit,source.revision) RETURNING id INTO sid;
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
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'leases.edit', false);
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

CREATE OR REPLACE FUNCTION app.b011_send(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
 p_settlement uuid, p_expected_revision bigint, p_expected_deposit_minor bigint, p_expected_total_minor bigint, p_expected_line_count int, p_expected_source_revision bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; h app.deposit_settlement_records; payload jsonb; prior jsonb; answer jsonb; v int; rev bigint;
 d bigint; t numeric; n int; lines jsonb; removed jsonb; source record;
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
 PERFORM 1 FROM public.currencies c WHERE c.code=btrim(h.currency) FOR KEY SHARE;
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'leases.edit', false);
 IF p_request IS NULL OR p_lease IS NULL OR p_settlement IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 payload := jsonb_build_object('lease',p_lease,'expectedRevision',p_expected_revision::text,'deposit',p_expected_deposit_minor::text,
  'total',p_expected_total_minor::text,'lineCount',p_expected_line_count,'receiptSourceRevision',p_expected_source_revision::text);
 prior := app.b011_replay(p_org, p_request, 'send', a.actor, p_settlement, payload);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 SELECT * INTO source FROM app.b011_receipt_total(p_org,p_lease);
 IF h.id IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 IF h.draft_version IS NULL THEN RETURN '{"status":"state"}'::jsonb; END IF;
 v := h.draft_version; d := h.draft_deposit_minor;
 SELECT coalesce(sum(x.amount_minor),0), count(*) INTO t, n FROM app.deposit_settlement_lines x
  WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL;
 IF t > 1000000000000000 THEN RETURN jsonb_build_object('status','invalid','reason','total_cap'); END IF;
 IF p_expected_source_revision IS DISTINCT FROM source.revision OR h.receipt_source_revision IS DISTINCT FROM source.revision OR d IS DISTINCT FROM source.amount OR p_expected_revision IS DISTINCT FROM h.document_revision OR p_expected_deposit_minor IS DISTINCT FROM d
   OR p_expected_total_minor IS DISTINCT FROM t::bigint OR p_expected_line_count IS DISTINCT FROM n THEN
  RETURN jsonb_build_object('status','stale','revision',h.document_revision,'depositMinor',d::text,'totalMinor',t::text,'lineCount',n);
 END IF;
 rev := h.document_revision + 1;
 lines := app.b011_lines_json(h.id, v, false); removed := app.b011_lines_json(h.id, v, true);
 INSERT INTO app.deposit_settlement_versions(org_id,lease_id,settlement_id,version_no,deposit_held_minor,total_deduction_minor,
  refund_due_minor,topup_due_minor,currency,minor_unit,line_count,lines,removed,request_id,sent_by,receipt_source_revision)
 VALUES (p_org,p_lease,h.id,v,d,t::bigint,greatest(d - t::bigint,0),greatest(t::bigint - d,0),btrim(h.currency),h.minor_unit,n,lines,removed,
  p_request,a.actor,source.revision);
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


-- 1124b #320 「Split by duty」: evidence prepare/attach/detach/restore change settlement terms (TS TERMS_ACTIONS), so they also
-- need leases.edit. Body is pg_get_functiondef of the current definition at main 92644ed2 plus the one PERFORM line.
CREATE OR REPLACE FUNCTION app.b011_prepare_evidence_upload(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid, p_settlement uuid, p_revision bigint, p_line uuid, p_name text, p_mime text, p_size integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '3s'
AS $function$
DECLARE a record; h app.deposit_settlement_records; payload jsonb; prior jsonb; answer jsonb; uid uuid:=gen_random_uuid(); n int;
BEGIN
 PERFORM app.b011_evidence_lock(p_org,p_live,p_env,p_session,p_request,p_lease,p_settlement,p_line);
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'leases.edit', false);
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
END $function$;

-- 1124b #320 「Split by duty」: evidence prepare/attach/detach/restore change settlement terms (TS TERMS_ACTIONS), so they also
-- need leases.edit. Body is pg_get_functiondef of the current definition at main 92644ed2 plus the one PERFORM line.
CREATE OR REPLACE FUNCTION app.b011_attach_evidence(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid, p_settlement uuid, p_revision bigint, p_line uuid, p_evidence uuid, p_kind text, p_intent uuid, p_record uuid, p_version uuid, p_attachment uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '3s'
AS $function$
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
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'leases.edit', false);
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
 -- LPQ-75 / MGT-168-AC3: picker re-attach restores only this line's handover link.
 IF existing.id IS NOT NULL AND existing.detached_at IS NOT NULL THEN
  IF p_kind<>'handover_attachment' THEN RETURN '{"status":"state"}'; END IF;
  SELECT (SELECT count(*) FROM app.deposit_settlement_evidence WHERE line_id=p_line AND detached_at IS NULL)
   +(SELECT count(*) FROM app.b011_settlement_upload_intents WHERE line_id=p_line AND status<>'attached' AND expires_at>clock_timestamp()) INTO n;
  IF n>=8 THEN RETURN '{"status":"limit"}'; END IF;
  UPDATE app.deposit_settlement_evidence SET detached_at=NULL WHERE id=existing.id;
  rev:=h.document_revision+1;
  UPDATE app.deposit_settlement_records SET document_revision=rev WHERE id=h.id;
  INSERT INTO app.deposit_settlement_revisions(org_id,lease_id,settlement_id,revision,operation,snapshot,created_by,version_no)
  VALUES(p_org,p_lease,h.id,rev,'attach_evidence',app.b011_snapshot(h.id,h.draft_version),a.actor,h.draft_version);
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id,occurred_at)
  VALUES(p_org,a.actor,a.native_role,'deposit_settlement_evidence',existing.id::text,'update','deposit_settlement_evidence_restored',
   jsonb_build_object('detachedAt',existing.detached_at),jsonb_build_object('settlementId',h.id,'lineId',p_line,'evidenceId',existing.id,'assetId',asset.id,'version',h.draft_version,'revision',rev,'detachedAt',NULL),p_request::text,clock_timestamp());
 ELSIF existing.id IS NULL THEN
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
END $function$;

-- 1124b #320 「Split by duty」: evidence prepare/attach/detach/restore change settlement terms (TS TERMS_ACTIONS), so they also
-- need leases.edit. Body is pg_get_functiondef of the current definition at main 92644ed2 plus the one PERFORM line.
CREATE OR REPLACE FUNCTION app.b011_change_evidence(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid, p_settlement uuid, p_revision bigint, p_line uuid, p_evidence uuid, p_op text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '3s'
AS $function$
DECLARE a record; h app.deposit_settlement_records; e app.deposit_settlement_evidence; payload jsonb; prior jsonb; answer jsonb; rev bigint; n int; old_detached timestamptz;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 PERFORM app.b011_evidence_lock(p_org,p_live,p_env,p_session,p_request,p_lease,p_settlement,p_line);
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'leases.edit', false);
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
END $function$;


-- 1124b #320 review r2 (Gemini): the byte-upload verifier is part of the evidence upload (terms), so it also needs leases.edit,
-- matching the TS termsScope on uploadSettlementEvidenceBytes. Body = pg_get_functiondef at main 92644ed2 plus the one PERFORM line.
CREATE OR REPLACE FUNCTION app.b011_evidence_bytes(p_org uuid, p_live uuid, p_env text, p_session uuid, p_lease uuid, p_settlement uuid, p_line uuid, p_intent uuid, p_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET lock_timeout TO '3s'
AS $function$
DECLARE a record; i app.b011_settlement_upload_intents; h app.deposit_settlement_records;
BEGIN
 PERFORM app.b011_evidence_lock(p_org,p_live,p_env,p_session,NULL,p_lease,p_settlement,p_line);
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 SELECT * INTO i FROM app.b011_settlement_upload_intents WHERE org_id=p_org AND lease_id=p_lease AND settlement_id=p_settlement AND line_id=p_line AND id=p_intent FOR UPDATE;
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'leases.edit', false);
 SELECT * INTO h FROM app.deposit_settlement_records WHERE id=p_settlement;
 IF i.id IS NULL OR i.actor_id<>a.actor OR i.session_id<>p_session OR i.expires_at<=clock_timestamp() OR i.version_no IS DISTINCT FROM h.draft_version
  OR NOT EXISTS(SELECT 1 FROM app.deposit_settlement_lines WHERE id=p_line AND removed_at IS NULL) THEN RAISE EXCEPTION 'Upload unavailable' USING ERRCODE='42501'; END IF;
 IF p_hash IS NOT NULL THEN
  IF p_hash !~ '^[0-9a-f]{64}$' OR (i.sha256 IS NOT NULL AND i.sha256<>p_hash) THEN RAISE EXCEPTION 'Upload hash conflict' USING ERRCODE='23514'; END IF;
  IF i.status='pending' THEN
   UPDATE app.b011_settlement_upload_intents SET status='uploaded',sha256=p_hash,verified_at=clock_timestamp() WHERE id=i.id;
   INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,occurred_at)
   VALUES(p_org,a.actor,a.native_role,'b011_settlement_upload_intents',i.id::text,'update','deposit_settlement_evidence_verified',
    jsonb_build_object('settlementId',p_settlement,'leaseId',p_lease,'lineId',p_line,'version',i.version_no,'intentId',i.id),clock_timestamp());
  END IF;
 END IF;
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN jsonb_build_object('status','ready','intentId',i.id,'fileName',i.file_name,'mime',i.mime,'size',i.size_bytes,'path',i.storage_path,'sha256',coalesce(i.sha256,p_hash));
END $function$;

COMMIT;
