-- #320: deposit-settlement writers require pay.record AND leases.edit.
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

-- Legacy SQL wrapper delegates admission to b011_record_refund_with_proof below.

CREATE OR REPLACE FUNCTION app.b011_record_refund(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_settlement uuid,p_amount_minor bigint,p_paid_on date,p_method text)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.b011_record_refund_with_proof(p_org,p_live,p_env,p_session,p_request,p_lease,p_settlement,p_amount_minor,p_paid_on,p_method,NULL)
$$;

CREATE OR REPLACE FUNCTION app.b011_record_refund_with_proof(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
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
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'leases.edit', false);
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

CREATE OR REPLACE FUNCTION app.b011_record_topup(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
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
 PERFORM public.b017_authorize(p_org, a.actor, p_session, 'leases.edit', false);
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

COMMIT;
