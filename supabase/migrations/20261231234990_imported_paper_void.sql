-- MGT-158-AC25 for an imported lease (CoS, 2026-12-22): an admin can void a wrong signed file on it too.
-- The lease stays 「imported」. Everything else in app.b001s3b_paper_void is unchanged: admin only, a reason, the kept file,
-- the audit row, and nothing for the tenant or the owner. Ownership and grants stay with CREATE OR REPLACE.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $pre$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b001s3b_paper_void(uuid,uuid,text,uuid,uuid,uuid,uuid,text)'::regprocedure)
    IS DISTINCT FROM 'a4611a77b850e97d842f51930b115884' THEN RAISE EXCEPTION 'imported paper void preflight: b001s3b_paper_void changed'; END IF;
END $pre$;

CREATE OR REPLACE FUNCTION app.b001s3b_paper_void(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_contract uuid,p_reason text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '5s' AS $$
DECLARE a record; closing record; ancestry jsonb; v_lease public.leases; v_contract app.lease_paper_contracts;
  prior app.lease_paper_contracts; sig public.lease_signatures; ev public.lease_signature_events; v_at timestamptz;
BEGIN
  -- Scope before business locks. Lock keys/order exactly match record-archive-admission.ts.
  PERFORM app.b001s3b_scope(p_org,p_live,p_env);
  ancestry:=app.b001s3b_void_ancestry(p_org,p_lease);
  IF ancestry IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('condola:record-archive:'||lower(p_org::text)||':property:'||(ancestry->>'property'),0));
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('condola:record-archive:'||lower(p_org::text)||':unit:'||(ancestry->>'unit'),0));
    IF ancestry->>'room' IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock_shared(hashtextextended('condola:record-archive:'||lower(p_org::text)||':room:'||(ancestry->>'room'),0));
    END IF;
  END IF;
  IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b001s3b/void/'||p_org::text||'/'||p_request::text,0)); END IF;
  PERFORM 1 FROM public.organizations WHERE id=p_org FOR SHARE;
  SELECT * INTO v_lease FROM public.leases WHERE org_id=p_org AND id=p_lease FOR UPDATE;
  SELECT * INTO v_contract FROM app.lease_paper_contracts WHERE org_id=p_org AND lease_id=p_lease AND id=p_contract FOR UPDATE;
  PERFORM 1 FROM public.lease_signatures WHERE org_id=p_org AND lease_id=p_lease ORDER BY id FOR UPDATE;
  SELECT * INTO a FROM app.b001s3b_admit(p_org,p_live,p_env,p_session);
  IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
  IF a.native_role IS DISTINCT FROM 'admin' THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  IF p_request IS NULL OR p_lease IS NULL OR p_contract IS NULL OR NOT app.b001s3b_void_reason_valid(p_reason) THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
  -- Replay searches all history and precedes mutable signing/ancestry eligibility. It never touches a replacement.
  SELECT * INTO prior FROM app.lease_paper_contracts WHERE org_id=p_org AND void_request_id=p_request;
  IF FOUND THEN
    IF prior.lease_id IS DISTINCT FROM p_lease OR prior.id IS DISTINCT FROM p_contract
      OR prior.voided_by IS DISTINCT FROM a.actor OR prior.void_reason IS DISTINCT FROM p_reason THEN RETURN '{"status":"conflict"}'::jsonb; END IF;
    SELECT * INTO closing FROM app.b001s3b_admit(p_org,p_live,p_env,p_session);
    IF closing.actor IS DISTINCT FROM a.actor OR closing.native_role IS DISTINCT FROM 'admin' THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
    RETURN jsonb_build_object('status','voided','contractId',prior.id,'voidedAt',prior.voided_at,'replayed',true);
  END IF;
  IF v_lease.id IS NULL OR v_contract.id IS NULL THEN RETURN '{"status":"not_found"}'::jsonb; END IF;
  IF v_contract.voided_at IS NOT NULL THEN RETURN '{"status":"already_voided"}'::jsonb; END IF;
  IF ancestry IS NULL OR ancestry->>'eligible' IS DISTINCT FROM 'true'
    OR ancestry IS DISTINCT FROM app.b001s3b_void_ancestry(p_org,p_lease)
    OR v_lease.status::text<>'active' OR v_lease.esign_status::text NOT IN ('fully_signed','imported')
    OR EXISTS(SELECT 1 FROM public.lease_signed_pdfs WHERE org_id=p_org AND lease_id=p_lease)
    OR EXISTS(SELECT 1 FROM public.esign_versions v JOIN public.esign_cases c ON c.id=v.case_id
      WHERE c.org_id=p_org AND c.lease_id=p_lease AND v.status IN ('fully_signed','superseded'))
    OR app.b001s3b_online_open(p_org,p_lease) THEN RETURN '{"status":"state_conflict"}'::jsonb; END IF;
  -- Validate ALL signed rows before any mutation. Event id is the causal order, never occurred_at.
  FOR sig IN SELECT * FROM public.lease_signatures WHERE org_id=p_org AND lease_id=p_lease AND status='signed' ORDER BY id LOOP
    SELECT * INTO ev FROM public.lease_signature_events WHERE org_id=p_org AND signature_id=sig.id
      AND event IN ('signed','declined','voided') ORDER BY id DESC LIMIT 1;
    IF sig.consent_text_key IS DISTINCT FROM 'lease.paper' OR ev.event IS DISTINCT FROM 'signed'
      OR ev.details->>'medium' IS DISTINCT FROM 'paper_v3' OR ev.details->>'contractId' IS DISTINCT FROM p_contract::text THEN
      RETURN '{"status":"state_conflict"}'::jsonb;
    END IF;
  END LOOP;
  INSERT INTO app.lease_paper_void_signature_snapshots(org_id,contract_id,signature_id,signature_before)
    SELECT p_org,p_contract,s.id,to_jsonb(s) FROM public.lease_signatures s WHERE s.org_id=p_org AND s.lease_id=p_lease AND s.status='signed';
  INSERT INTO public.lease_signature_events(org_id,signature_id,event,actor_user_id,details)
    SELECT p_org,s.id,'voided',a.actor,jsonb_build_object('medium','paper_v3','contractId',p_contract)
      FROM public.lease_signatures s WHERE s.org_id=p_org AND s.lease_id=p_lease AND s.status='signed';
  UPDATE public.lease_signatures SET status='pending',signed_at=NULL,signed_name=NULL,document_sha256=NULL,consent_text_key=NULL
    WHERE org_id=p_org AND lease_id=p_lease AND status='signed';
  UPDATE app.lease_paper_contracts SET voided_at=clock_timestamp(),voided_by=a.actor,void_reason=p_reason,void_request_id=p_request
    WHERE org_id=p_org AND id=p_contract RETURNING voided_at INTO v_at;
  -- V1/V3: do not write status or signed_at, or touch any financial table. V5: no usage write.
  -- An imported lease stays imported: its terms were already in force before the file was added.
  UPDATE public.leases SET esign_status='not_sent' WHERE org_id=p_org AND id=p_lease AND esign_status<>'imported';
  -- Reason is private. Never put it into app.change_reason/app.request_id or public audit projections.
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
    VALUES(p_org,a.actor,a.native_role,'lease_paper_contracts',p_contract::text,'update','paper_contract_voided',
      jsonb_build_object('leaseId',p_lease,'contractId',p_contract,'reasonPresent',true,'voidedAt',v_at),p_request::text,v_at);
  SELECT * INTO closing FROM app.b001s3b_admit(p_org,p_live,p_env,p_session);
  IF closing.actor IS DISTINCT FROM a.actor OR closing.native_role IS DISTINCT FROM 'admin'
    OR ancestry IS DISTINCT FROM app.b001s3b_void_ancestry(p_org,p_lease)
    OR NOT EXISTS(SELECT 1 FROM public.leases WHERE org_id=p_org AND id=p_lease AND status='active'
      AND esign_status::text=CASE WHEN v_lease.esign_status::text='imported' THEN 'imported' ELSE 'not_sent' END
      AND signed_at IS NOT DISTINCT FROM v_lease.signed_at)
    OR NOT EXISTS(SELECT 1 FROM app.lease_paper_contracts WHERE org_id=p_org AND id=p_contract AND void_request_id=p_request AND voided_at=v_at) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('status','voided','contractId',p_contract,'voidedAt',v_at,'replayed',false);
END $$;

COMMIT;
