-- B001-S3b-void: MGT-158-AC25 / TEN-60-AC9; PR-080 V1–V5; design-review-r1.
-- Document/signing correction only. ACTIVE, signed_at, all finance and stored_bytes remain intact.
-- No cap-reader changes, new lease column, flags, outbound, evidence deletion or backfill.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $pre$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b001s3b_paper_write_guard()'::regprocedure) IS DISTINCT FROM '7dd12d0a16ecba913acebc3c0e613750' THEN RAISE EXCEPTION 'B001-S3b-void preflight: b001s3b_paper_write_guard changed'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b001s3b_lease_signed(uuid,uuid)'::regprocedure) IS DISTINCT FROM '6088cd6c06cc99ac46e8f99eaef49600' THEN RAISE EXCEPTION 'B001-S3b-void preflight: b001s3b_lease_signed changed'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b001s3b_paper_record(uuid,uuid,text,uuid,uuid,uuid,date,uuid[])'::regprocedure) IS DISTINCT FROM '8d783a165aed7b6b037438630f21ecbd' THEN RAISE EXCEPTION 'B001-S3b-void preflight: b001s3b_paper_record changed'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b001s3b_paper_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure) IS DISTINCT FROM '5ebecdf7d94f6bfd964de0694d08022c' THEN RAISE EXCEPTION 'B001-S3b-void preflight: b001s3b_paper_view changed'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b001s3b_paper_file(uuid,uuid,text,uuid,text,uuid,uuid)'::regprocedure) IS DISTINCT FROM 'a89eb708854d3113793ec9ad95a3a28d' THEN RAISE EXCEPTION 'B001-S3b-void preflight: b001s3b_paper_file changed'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b001s3b_paper_final()'::regprocedure) IS DISTINCT FROM '078d3e91c3b33f022df59d29340d8673' THEN RAISE EXCEPTION 'B001-S3b-void preflight: b001s3b_paper_final changed'; END IF;
  IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint
       WHERE conrelid='app.lease_paper_contracts'::regclass AND conname='lease_paper_contracts_org_id_lease_id_key' AND contype='u')
     IS DISTINCT FROM 'UNIQUE (org_id, lease_id)' THEN
    RAISE EXCEPTION 'B001-S3b-void preflight: lease_paper_contracts_org_id_lease_id_key changed';
  END IF;
END $pre$;

-- Explicit ECMAScript whitespace set, identical to paperVoidReasonValid in TS. No trimming or truncation.
CREATE FUNCTION app.b001s3b_void_reason_valid(p_reason text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(char_length(p_reason) BETWEEN 1 AND 2000
    AND length(translate(p_reason, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF', '')) > 0, false)
$$;
REVOKE ALL ON FUNCTION app.b001s3b_void_reason_valid(text) FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE app.lease_paper_contracts
  ADD COLUMN voided_at timestamptz,
  ADD COLUMN voided_by uuid REFERENCES auth.users(id),
  ADD COLUMN void_reason text,
  ADD COLUMN void_request_id uuid,
  ADD CONSTRAINT b001s3b_void_metadata CHECK (
    num_nonnulls(voided_at,voided_by,void_reason,void_request_id)=0 OR
    (num_nonnulls(voided_at,voided_by,void_reason,void_request_id)=4 AND app.b001s3b_void_reason_valid(void_reason)));
ALTER TABLE app.lease_paper_contracts DROP CONSTRAINT lease_paper_contracts_org_id_lease_id_key;
CREATE UNIQUE INDEX lease_paper_contracts_live_key ON app.lease_paper_contracts(org_id,lease_id) WHERE voided_at IS NULL;
CREATE UNIQUE INDEX lease_paper_contracts_void_request_key ON app.lease_paper_contracts(org_id,void_request_id) WHERE void_request_id IS NOT NULL;
CREATE INDEX lease_paper_contracts_void_history_idx ON app.lease_paper_contracts(org_id,lease_id,voided_at DESC,id DESC) WHERE voided_at IS NOT NULL;
COMMENT ON TABLE app.lease_paper_contracts IS
  'B001-S3b-void: one live paper contract per lease; retained evidence permits only one live-to-void metadata transition. Never deleted or swept.';

CREATE TABLE app.lease_paper_void_signature_snapshots (
  org_id uuid NOT NULL,
  contract_id uuid NOT NULL,
  signature_id uuid NOT NULL,
  signature_before jsonb NOT NULL CHECK (jsonb_typeof(signature_before)='object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,contract_id,signature_id),
  FOREIGN KEY(org_id,contract_id) REFERENCES app.lease_paper_contracts(org_id,id),
  FOREIGN KEY(org_id,signature_id) REFERENCES public.lease_signatures(org_id,id)
);
ALTER TABLE app.lease_paper_void_signature_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.lease_paper_void_signature_snapshots FORCE ROW LEVEL SECURITY;
REVOKE ALL ON app.lease_paper_void_signature_snapshots FROM PUBLIC, anon, authenticated, service_role;

-- Migration-owner-only INVOKER guard; one narrow metadata transition, no GUC bypass.
CREATE OR REPLACE FUNCTION app.b001s3b_paper_write_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_owner name;
BEGIN
  SELECT pg_get_userbyid(c.relowner) INTO v_owner FROM pg_class c WHERE c.oid=TG_RELID;
  IF v_owner IS NULL OR current_user<>v_owner THEN
    RAISE EXCEPTION 'Paper contract data is protected' USING ERRCODE='42501';
  END IF;
  IF TG_TABLE_NAME='lease_paper_staged_files' THEN
    IF TG_OP IN ('UPDATE','TRUNCATE') THEN RAISE EXCEPTION 'Staged paper files cannot be changed' USING ERRCODE='42501'; END IF;
  ELSIF TG_TABLE_NAME='lease_paper_contracts' AND TG_OP='UPDATE' THEN
    IF num_nonnulls(OLD.voided_at,OLD.voided_by,OLD.void_reason,OLD.void_request_id)<>0
      OR num_nonnulls(NEW.voided_at,NEW.voided_by,NEW.void_reason,NEW.void_request_id)<>4
      OR NOT app.b001s3b_void_reason_valid(NEW.void_reason)
      OR NEW.voided_by IS DISTINCT FROM auth.uid()
      OR (to_jsonb(NEW)-ARRAY['voided_at','voided_by','void_reason','void_request_id'])
         IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['voided_at','voided_by','void_reason','void_request_id']) THEN
      RAISE EXCEPTION 'Paper contracts cannot be changed' USING ERRCODE='42501';
    END IF;
    NEW.voided_at:=clock_timestamp();
    RETURN NEW;
  ELSIF TG_OP<>'INSERT' THEN
    RAISE EXCEPTION 'Paper contracts cannot be changed' USING ERRCODE='42501';
  END IF;
  IF TG_TABLE_NAME='lease_paper_contracts' AND TG_OP='INSERT' THEN
    IF num_nonnulls(NEW.voided_at,NEW.voided_by,NEW.void_reason,NEW.void_request_id)<>0 THEN
      RAISE EXCEPTION 'Paper contracts must start live' USING ERRCODE='42501';
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF TG_OP='INSERT' THEN NEW.created_at:=clock_timestamp(); END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b001s3b_paper_write_guard() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER b001s3b_paper_write_guard BEFORE INSERT OR UPDATE OR DELETE ON app.lease_paper_void_signature_snapshots
  FOR EACH ROW EXECUTE FUNCTION app.b001s3b_paper_write_guard();
CREATE TRIGGER b001s3b_paper_write_guard_truncate BEFORE TRUNCATE ON app.lease_paper_void_signature_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION app.b001s3b_paper_write_guard();

-- Identity + eligibility of the actual lease ancestry; used before locks and again after every wait.
CREATE FUNCTION app.b001s3b_void_ancestry(p_org uuid,p_lease uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('property',p.id,'unit',u.id,'room',r.id,
    'eligible',p.archived_at IS NULL AND u.archived_at IS NULL AND r.archived_at IS NULL
      AND ((l.target_room_id IS NULL AND u.rental_mode='whole_unit') OR (r.id IS NOT NULL AND u.rental_mode='by_room')))
  FROM public.leases l JOIN public.units u ON u.org_id=l.org_id AND u.id=l.unit_id AND u.property_id=l.property_id
  JOIN public.properties p ON p.org_id=u.org_id AND p.id=u.property_id
  LEFT JOIN public.rooms r ON r.org_id=u.org_id AND r.unit_id=u.id AND r.id=l.target_room_id
  WHERE l.org_id=p_org AND l.id=p_lease
$$;
REVOKE ALL ON FUNCTION app.b001s3b_void_ancestry(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app.b001s3b_paper_void(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_contract uuid,p_reason text)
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
    OR v_lease.status::text<>'active' OR v_lease.esign_status::text<>'fully_signed'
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
  UPDATE public.leases SET esign_status='not_sent' WHERE org_id=p_org AND id=p_lease;
  -- Reason is private. Never put it into app.change_reason/app.request_id or public audit projections.
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,request_id,occurred_at)
    VALUES(p_org,a.actor,a.native_role,'lease_paper_contracts',p_contract::text,'update','paper_contract_voided',
      jsonb_build_object('leaseId',p_lease,'contractId',p_contract,'reasonPresent',true,'voidedAt',v_at),p_request::text,v_at);
  SELECT * INTO closing FROM app.b001s3b_admit(p_org,p_live,p_env,p_session);
  IF closing.actor IS DISTINCT FROM a.actor OR closing.native_role IS DISTINCT FROM 'admin'
    OR ancestry IS DISTINCT FROM app.b001s3b_void_ancestry(p_org,p_lease)
    OR NOT EXISTS(SELECT 1 FROM public.leases WHERE org_id=p_org AND id=p_lease AND status='active' AND esign_status='not_sent'
      AND signed_at IS NOT DISTINCT FROM v_lease.signed_at)
    OR NOT EXISTS(SELECT 1 FROM app.lease_paper_contracts WHERE org_id=p_org AND id=p_contract AND void_request_id=p_request AND voided_at=v_at) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('status','voided','contractId',p_contract,'voidedAt',v_at,'replayed',false);
END $$;

CREATE FUNCTION app.b001s3b_paper_void_history(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_cursor_time timestamptz,p_cursor_id uuid,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '5s' AS $$
DECLARE a record; items jsonb; total integer;
BEGIN
  PERFORM app.b001s3b_scope(p_org,p_live,p_env);
  SELECT * INTO a FROM app.b001s3b_admit(p_org,p_live,p_env,p_session);
  IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
  IF NOT app.b001s3b_reader_ok(p_org,p_live,p_session,a.actor,'staff',p_lease) THEN RETURN '{"status":"not_found"}'::jsonb; END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR num_nonnulls(p_cursor_time,p_cursor_id) NOT IN (0,2)
    OR (p_cursor_time IS NOT NULL AND NOT isfinite(p_cursor_time)) THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
  SELECT count(*) INTO total FROM app.lease_paper_contracts WHERE org_id=p_org AND lease_id=p_lease AND voided_at IS NOT NULL;
  SELECT coalesce(jsonb_agg(item ORDER BY voided_at DESC,id DESC),'[]'::jsonb) INTO items FROM (
    SELECT p.voided_at,p.id,jsonb_build_object('contractId',p.id,'voidedAt',p.voided_at,
      'voidedBy',jsonb_build_object('id',p.voided_by,'name',(SELECT display_name FROM public.profiles WHERE id=p.voided_by)),
      'reason',p.void_reason,'signedOn',p.signed_on,'recordedAt',p.created_at,
      'files',(SELECT jsonb_agg(jsonb_build_object('id',f.id,'name',f.file_name,'mime',f.mime_type,'size',f.size_bytes) ORDER BY f.position)
        FROM app.lease_paper_contract_files f WHERE f.org_id=p.org_id AND f.contract_id=p.id)) item
    FROM app.lease_paper_contracts p WHERE p.org_id=p_org AND p.lease_id=p_lease AND p.voided_at IS NOT NULL
      AND (p_cursor_time IS NULL OR (p.voided_at,p.id)<(p_cursor_time,p_cursor_id))
    ORDER BY p.voided_at DESC,p.id DESC LIMIT p_limit+1) page;
  -- No parent-lease FOR SHARE reader locks; authority locks remain. Committed-snapshot reads do not block activation.
  PERFORM app.b001s3b_staff_recheck(p_live,p_session,a.actor);
  RETURN jsonb_build_object('status','ok','total',total,'items',items);
END $$;
REVOKE ALL ON FUNCTION app.b001s3b_paper_void(uuid,uuid,text,uuid,uuid,uuid,uuid,text),
  app.b001s3b_paper_void_history(uuid,uuid,text,uuid,uuid,timestamptz,uuid,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b001s3b_paper_void(uuid,uuid,text,uuid,uuid,uuid,uuid,text),
  app.b001s3b_paper_void_history(uuid,uuid,text,uuid,uuid,timestamptz,uuid,integer) TO service_role;

CREATE OR REPLACE FUNCTION app.b001s3b_lease_signed(p_org uuid, p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.lease_paper_contracts p WHERE p.org_id = p_org AND p.lease_id = p_lease AND p.voided_at IS NULL)
      OR EXISTS (SELECT 1 FROM public.lease_signed_pdfs s WHERE s.org_id = p_org AND s.lease_id = p_lease)
      OR EXISTS (SELECT 1 FROM public.leases l WHERE l.org_id = p_org AND l.id = p_lease AND l.esign_status::text = 'fully_signed')
      OR EXISTS (SELECT 1 FROM public.esign_versions v JOIN public.esign_cases c ON c.id=v.case_id
                  WHERE c.org_id=p_org AND c.lease_id=p_lease AND v.status IN ('fully_signed','superseded'))
$$;

CREATE OR REPLACE FUNCTION app.b001s3b_paper_record(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
  p_signed_on date, p_staged uuid[])
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE a record; v_lease uuid; v_prior app.lease_paper_contracts; v_today date; v_n integer; v_found integer; v_id uuid;
  v_digest text; v_sizes jsonb;
BEGIN
  IF p_org IS NULL OR p_live IS NULL OR p_env IS NULL OR p_session IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b001s3b/request/' || p_org::text || '/' || p_request::text, 0)); END IF;
  -- The org row FOR SHARE (a flag change waits for this call), then the lease row: every e-sign version write locks it
  -- (a_b001_parent_before_version), so record and send serialise.
  PERFORM 1 FROM public.organizations o WHERE o.id = p_org FOR SHARE;
  SELECT l.id INTO v_lease FROM public.leases l WHERE l.org_id = p_org AND l.id = p_lease FOR UPDATE;
  PERFORM 1 FROM app.lease_paper_staged_files s
   WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.id = ANY (coalesce(p_staged, ARRAY[]::uuid[])) ORDER BY s.id FOR UPDATE;
  SELECT * INTO a FROM app.b001s3b_admit(p_org, p_live, p_env, p_session);
  IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
  IF p_request IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
  SELECT * INTO v_prior FROM app.lease_paper_contracts p WHERE p.org_id = p_org AND p.request_id = p_request;
  IF FOUND THEN
    IF v_prior.lease_id = p_lease AND v_prior.uploaded_by = a.actor AND v_prior.signed_on = p_signed_on
      AND v_prior.source_staged_ids = p_staged THEN
      PERFORM app.b001s3b_staff_recheck(p_live, p_session, a.actor);
      RETURN jsonb_build_object('status', 'saved', 'contractId', v_prior.id, 'voided', v_prior.voided_at IS NOT NULL, 'replayed', true);
    END IF;
    RETURN '{"status":"conflict"}'::jsonb;
  END IF;
  IF v_lease IS NULL THEN RETURN '{"status":"not_found"}'::jsonb; END IF;
  v_today := app.b001s3b_org_today(p_org);
  IF p_signed_on IS NULL OR v_today IS NULL OR p_signed_on > v_today OR p_signed_on < DATE '1900-01-01' THEN
    RETURN '{"status":"invalid"}'::jsonb;
  END IF;
  IF app.b001s3b_lease_signed(p_org, p_lease) THEN RETURN '{"status":"signed"}'::jsonb; END IF;
  IF app.b001s3b_online_open(p_org, p_lease) THEN RETURN '{"status":"open"}'::jsonb; END IF;
  v_n := coalesce(cardinality(p_staged), 0);
  IF v_n NOT BETWEEN 1 AND 20 OR array_position(p_staged, NULL) IS NOT NULL
    OR (SELECT count(DISTINCT x) FROM unnest(p_staged) x) <> v_n THEN
    RETURN '{"status":"invalid"}'::jsonb;
  END IF;
  SELECT count(*) INTO v_found FROM app.lease_paper_staged_files s
   WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.uploaded_by = a.actor AND s.id = ANY (p_staged);
  IF v_found <> v_n THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
  SELECT encode(sha256(convert_to(string_agg(s.sha256, ',' ORDER BY x.ord), 'UTF8')), 'hex'),
         jsonb_agg(s.size_bytes ORDER BY x.ord)
    INTO v_digest, v_sizes
    FROM unnest(p_staged) WITH ORDINALITY x(id, ord) JOIN app.lease_paper_staged_files s ON s.id = x.id;
  INSERT INTO app.lease_paper_contracts (org_id, lease_id, signed_on, uploaded_by, request_id, source_staged_ids, file_count, digest)
  VALUES (p_org, p_lease, p_signed_on, a.actor, p_request, p_staged, v_n, v_digest)
  RETURNING id INTO v_id;
  INSERT INTO app.lease_paper_contract_files (org_id, contract_id, position, file_name, mime_type, size_bytes, sha256, content)
  SELECT p_org, v_id, x.ord, s.file_name, s.mime_type, s.size_bytes, s.sha256, s.content
    FROM unnest(p_staged) WITH ORDINALITY x(id, ord) JOIN app.lease_paper_staged_files s ON s.id = x.id
   ORDER BY x.ord;
  DELETE FROM app.lease_paper_staged_files s WHERE s.org_id = p_org AND s.id = ANY (p_staged);
  -- Audit without file names or hashes (B-004 reason_no_pii lesson; S3B-R01).
  INSERT INTO public.audit_log (org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, new_row, request_id, occurred_at)
  VALUES (p_org, a.actor, a.native_role, 'lease_paper_contracts', v_id::text, 'insert', 'paper_contract_recorded',
    jsonb_build_object('leaseId', p_lease, 'contractId', v_id, 'fileCount', v_n, 'sizes', v_sizes,
      'signedOn', p_signed_on), p_request::text, clock_timestamp());
  PERFORM app.b001s3b_staff_recheck(p_live, p_session, a.actor);
  -- File ids and sizes for the caller's usage events (service_role has no grant on these tables).
  RETURN jsonb_build_object('status', 'saved', 'contractId', v_id, 'voided', false, 'replayed', false,
    'recordedAt', (SELECT p.created_at FROM app.lease_paper_contracts p WHERE p.id = v_id),
    'files', (SELECT jsonb_agg(jsonb_build_object('id', f.id, 'size', f.size_bytes) ORDER BY f.position)
                FROM app.lease_paper_contract_files f WHERE f.org_id = p_org AND f.contract_id = v_id));
END $$;

CREATE OR REPLACE FUNCTION app.b001s3b_paper_view(p_org uuid, p_live uuid, p_env text, p_session uuid, p_persona text, p_lease uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE v_actor uuid; v_contract jsonb; v_legacy jsonb;
BEGIN
  PERFORM app.b001s3b_scope(p_org, p_live, p_env);
  v_actor := app.b001s3b_session_actor(p_session);
  IF NOT app.b001s3b_enabled(p_org) THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
  IF NOT app.b001s3b_reader_ok(p_org, p_live, p_session, v_actor, p_persona, p_lease) THEN RETURN '{"status":"not_found"}'::jsonb; END IF;
  SELECT jsonb_build_object('id', p.id, 'signedOn', p.signed_on, 'uploadedAt', p.created_at,
           'uploadedBy', jsonb_build_object('id', p.uploaded_by,
             'name', (SELECT pr.display_name FROM public.profiles pr WHERE pr.id = p.uploaded_by)),
           'files', (SELECT jsonb_agg(jsonb_build_object('id', f.id, 'name', f.file_name, 'mime', f.mime_type, 'size', f.size_bytes)
                                      ORDER BY f.position)
                       FROM app.lease_paper_contract_files f WHERE f.org_id = p.org_id AND f.contract_id = p.id))
    INTO v_contract
    FROM app.lease_paper_contracts p WHERE p.org_id = p_org AND p.lease_id = p_lease AND p.voided_at IS NULL;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', 'signed-lease-' || s.id::text || '.pdf',
           'uploadedAt', s.created_at, 'size', octet_length(s.content)) ORDER BY s.created_at, s.id), '[]'::jsonb)
    INTO v_legacy
    FROM public.lease_signed_pdfs s WHERE s.org_id = p_org AND s.lease_id = p_lease;
  RETURN jsonb_build_object('status', 'ok', 'contract', v_contract, 'legacy', v_legacy)
    || CASE WHEN p_persona='staff' THEN jsonb_build_object('voidedCount',
      (SELECT count(*) FROM app.lease_paper_contracts WHERE org_id=p_org AND lease_id=p_lease AND voided_at IS NOT NULL)) ELSE '{}'::jsonb END;
END $$;

CREATE OR REPLACE FUNCTION app.b001s3b_paper_file(p_org uuid, p_live uuid, p_env text, p_session uuid, p_persona text, p_lease uuid, p_file uuid)
RETURNS TABLE (status text, file_name text, mime_type text, content bytea)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE v_actor uuid;
BEGIN
  PERFORM app.b001s3b_scope(p_org, p_live, p_env);
  v_actor := app.b001s3b_session_actor(p_session);
  IF NOT app.b001s3b_enabled(p_org) THEN RETURN QUERY SELECT 'disabled'::text, NULL::text, NULL::text, NULL::bytea; RETURN; END IF;
  IF p_file IS NULL OR NOT app.b001s3b_reader_ok(p_org, p_live, p_session, v_actor, p_persona, p_lease) THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text, NULL::bytea; RETURN;
  END IF;
  RETURN QUERY
    SELECT 'ok'::text, f.file_name, f.mime_type, f.content
      FROM app.lease_paper_contract_files f JOIN app.lease_paper_contracts p ON p.org_id = f.org_id AND p.id = f.contract_id
     WHERE f.org_id = p_org AND p.lease_id = p_lease AND f.id = p_file AND (p.voided_at IS NULL OR p_persona='staff')
    UNION ALL
    SELECT 'ok'::text, 'signed-lease-' || s.id::text || '.pdf', 'application/pdf', s.content
      FROM public.lease_signed_pdfs s WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.id = p_file;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text, NULL::bytea; END IF;
END $$;

CREATE OR REPLACE FUNCTION app.b001s3b_paper_final() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_org uuid; v_lease uuid;
BEGIN
  SELECT c.org_id, c.lease_id INTO v_org, v_lease FROM public.esign_cases c WHERE c.id = NEW.case_id;
  IF EXISTS (SELECT 1 FROM app.lease_paper_contracts p WHERE p.org_id = v_org AND p.lease_id = v_lease AND p.voided_at IS NULL)
    -- On a 3.0 org a legacy B-004 row is 已簽約（紙本） too (MGT-158-AC14), whatever the version type (S3B-R02).
    OR (app.org_brand_v3_effective(v_org)
        AND EXISTS (SELECT 1 FROM public.lease_signed_pdfs s WHERE s.org_id = v_org AND s.lease_id = v_lease)) THEN
    RAISE EXCEPTION 'Paper contract recorded' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

COMMIT;
