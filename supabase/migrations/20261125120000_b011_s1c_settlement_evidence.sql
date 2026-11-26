-- B-011 S1c; MGT-107-AC7, MGT-131-AC6, OWN-22, TEN-48. DESIGN-r2.md.
-- Build option a-prime; PR-091 pending. No flag changes, outbound or production deletion.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
LOCK TABLE app.deposit_settlement_evidence IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM app.deposit_settlement_evidence) THEN
  RAISE EXCEPTION 'B011 S1c requires reconciliation of legacy evidence';
 END IF;
END $$;
ALTER TABLE app.b011_requests DROP CONSTRAINT b011_requests_op_check,
 ADD CONSTRAINT b011_requests_op_check CHECK(op IN ('open','save_line','remove_line','set_deposit','begin_correction','send','record_refund','record_topup','prepare_evidence','attach_evidence'));
ALTER TABLE app.deposit_settlement_lines ADD CONSTRAINT b011_line_full_identity UNIQUE(org_id,lease_id,settlement_id,version_no,id);
CREATE TABLE app.b011_settlement_upload_intents (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, lease_id uuid NOT NULL,
 settlement_id uuid NOT NULL, version_no int NOT NULL, line_id uuid NOT NULL,
 actor_id uuid NOT NULL, session_id uuid NOT NULL, file_name text NOT NULL CHECK(length(file_name) BETWEEN 1 AND 180),
 mime text NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp','application/pdf')),
 size_bytes int NOT NULL CHECK(size_bytes BETWEEN 1 AND 5242880),
 storage_path text NOT NULL UNIQUE, status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','uploaded','attached')),
 sha256 text CHECK(sha256 ~ '^[0-9a-f]{64}$'), verified_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 hour',
 UNIQUE(org_id,lease_id,settlement_id,id),
 CHECK(storage_path='org/'||org_id||'/settlements/'||settlement_id||'/lines/'||line_id||'/'||id||'/sealed'),
 CHECK((status='pending' AND sha256 IS NULL AND verified_at IS NULL) OR (status IN ('uploaded','attached') AND sha256 IS NOT NULL AND verified_at IS NOT NULL)),
 FOREIGN KEY(org_id,lease_id,settlement_id,version_no,line_id) REFERENCES app.deposit_settlement_lines(org_id,lease_id,settlement_id,version_no,id)
);
CREATE INDEX b011_intent_line ON app.b011_settlement_upload_intents(line_id,status,expires_at);
CREATE TABLE app.b011_evidence_assets (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, lease_id uuid NOT NULL, settlement_id uuid NOT NULL,
 origin_line_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('settlement_upload','handover_attachment')),
 upload_intent_id uuid UNIQUE, handover_record_id uuid, handover_version_id uuid, handover_attachment_id uuid,
 file_name text NOT NULL CHECK(length(file_name) BETWEEN 1 AND 180), mime text NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp','application/pdf')),
 size_bytes int NOT NULL CHECK(size_bytes BETWEEN 1 AND 5242880), sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 storage_path text NOT NULL, created_by uuid NOT NULL, created_at timestamptz NOT NULL, verified_at timestamptz NOT NULL,
 UNIQUE(org_id,lease_id,settlement_id,id), UNIQUE(settlement_id,handover_version_id,handover_attachment_id),
 CHECK((kind='settlement_upload' AND upload_intent_id IS NOT NULL AND handover_record_id IS NULL AND handover_version_id IS NULL AND handover_attachment_id IS NULL
   AND storage_path='org/'||org_id||'/settlements/'||settlement_id||'/lines/'||origin_line_id||'/'||upload_intent_id||'/sealed')
  OR (kind='handover_attachment' AND upload_intent_id IS NULL AND handover_record_id IS NOT NULL AND handover_version_id IS NOT NULL AND handover_attachment_id IS NOT NULL)),
 FOREIGN KEY(org_id,lease_id,settlement_id,origin_line_id) REFERENCES app.deposit_settlement_lines(org_id,lease_id,settlement_id,id),
 FOREIGN KEY(org_id,lease_id,settlement_id,upload_intent_id) REFERENCES app.b011_settlement_upload_intents(org_id,lease_id,settlement_id,id),
 FOREIGN KEY(org_id,lease_id,handover_version_id) REFERENCES app.handover_versions(org_id,lease_id,id),
 FOREIGN KEY(org_id,lease_id,handover_attachment_id) REFERENCES app.handover_attachments(org_id,lease_id,id),
 FOREIGN KEY(handover_version_id,handover_attachment_id) REFERENCES app.handover_version_attachments(version_id,attachment_id)
);
CREATE UNIQUE INDEX b011_uploaded_path ON app.b011_evidence_assets(storage_path) WHERE kind='settlement_upload';
ALTER TABLE app.deposit_settlement_evidence
 DROP CONSTRAINT deposit_settlement_evidence_check,
 ALTER COLUMN line_id SET NOT NULL,
 ADD COLUMN asset_id uuid NOT NULL,
 ADD COLUMN version_no int NOT NULL,
 ADD COLUMN copied_from_evidence_id uuid REFERENCES app.deposit_settlement_evidence(id),
 ADD CONSTRAINT b011_evidence_source CHECK(storage_path IS NULL AND sha256 IS NULL AND mime IS NULL AND
  ((kind='handover_attachment' AND handover_attachment_id IS NOT NULL) OR (kind='settlement_upload' AND handover_attachment_id IS NULL))),
 ADD CONSTRAINT b011_evidence_line FOREIGN KEY(org_id,lease_id,settlement_id,version_no,line_id) REFERENCES app.deposit_settlement_lines(org_id,lease_id,settlement_id,version_no,id),
 ADD CONSTRAINT b011_evidence_asset FOREIGN KEY(org_id,lease_id,settlement_id,asset_id) REFERENCES app.b011_evidence_assets(org_id,lease_id,settlement_id,id),
 ADD CONSTRAINT b011_evidence_once UNIQUE(line_id,asset_id);
ALTER TABLE app.b011_evidence_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b011_settlement_upload_intents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b011_evidence_assets,app.b011_settlement_upload_intents FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE app.handover_gc_tombstones DROP CONSTRAINT handover_gc_tombstones_storage_path_check,
 ADD CONSTRAINT handover_gc_tombstones_storage_path_check CHECK(
 storage_path ~ '^org/[0-9a-f-]{36}/handover/[0-9a-f-]{36}/[0-9a-f-]{36}(/sealed)?$' OR
 storage_path ~ '^org/[0-9a-f-]{36}/settlements/[0-9a-f-]{36}/lines/[0-9a-f-]{36}/[0-9a-f-]{36}/sealed$');

-- One policy switch for a-prime -> a (PR-091). Call only after pay.record admission.
CREATE FUNCTION app.b011_can_bind_handover_evidence(p_role text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$ SELECT p_role IN ('admin','manager') $$;

CREATE FUNCTION app.b011_evidence_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE a app.b011_evidence_assets; i app.b011_settlement_upload_intents; h app.deposit_settlement_records; l app.deposit_settlement_lines;
BEGIN
 IF current_user IS DISTINCT FROM (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid='app.b011_open'::regproc)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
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
CREATE TRIGGER b011_evidence_guard BEFORE INSERT OR UPDATE OR DELETE ON app.deposit_settlement_evidence FOR EACH ROW EXECUTE FUNCTION app.b011_evidence_guard();
CREATE TRIGGER b011_evidence_guard BEFORE INSERT OR UPDATE OR DELETE ON app.b011_evidence_assets FOR EACH ROW EXECUTE FUNCTION app.b011_evidence_guard();
CREATE TRIGGER b011_evidence_guard BEFORE INSERT OR UPDATE OR DELETE ON app.b011_settlement_upload_intents FOR EACH ROW EXECUTE FUNCTION app.b011_evidence_guard();
CREATE TRIGGER b011_evidence_guard_truncate BEFORE TRUNCATE ON app.b011_evidence_assets FOR EACH STATEMENT EXECUTE FUNCTION app.b011_evidence_guard();
CREATE TRIGGER b011_evidence_guard_truncate BEFORE TRUNCATE ON app.b011_settlement_upload_intents FOR EACH STATEMENT EXECUTE FUNCTION app.b011_evidence_guard();

-- Private common writer lock sequence. No source-record/ancestor locks, no new archive gate.
CREATE FUNCTION app.b011_evidence_lock(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_settlement uuid,p_line uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN; END IF;
 IF p_request IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/request/'||p_org||'/'||p_request,0)); END IF;
 PERFORM 1 FROM public.platform_settings WHERE key='deposit_settlement' FOR SHARE;
 PERFORM 1 FROM public.organizations WHERE id=p_org FOR SHARE;
 PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'||p_org||'/'||p_lease,0));
 PERFORM 1 FROM public.leases WHERE org_id=p_org AND id=p_lease FOR KEY SHARE;
 PERFORM 1 FROM app.deposit_settlement_records WHERE org_id=p_org AND lease_id=p_lease AND id=p_settlement FOR UPDATE;
 PERFORM 1 FROM app.deposit_settlement_lines WHERE org_id=p_org AND lease_id=p_lease AND settlement_id=p_settlement AND id=p_line FOR UPDATE;
END $$;

CREATE FUNCTION app.b011_prepare_evidence_upload(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_settlement uuid,p_revision bigint,p_line uuid,p_name text,p_mime text,p_size int)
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
 SELECT (SELECT count(*) FROM app.deposit_settlement_evidence WHERE line_id=p_line)+(SELECT count(*) FROM app.b011_settlement_upload_intents WHERE line_id=p_line AND status<>'attached' AND expires_at>clock_timestamp()) INTO n;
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

-- Adapter calls twice in the SAME service transaction: NULL hash authorizes before I/O,
-- verified hash seals the state afterwards. Locks remain held and deadline is checked again.
CREATE FUNCTION app.b011_evidence_bytes(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_settlement uuid,p_line uuid,p_intent uuid,p_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; i app.b011_settlement_upload_intents; h app.deposit_settlement_records;
BEGIN
 PERFORM app.b011_evidence_lock(p_org,p_live,p_env,p_session,NULL,p_lease,p_settlement,p_line);
 IF NOT app.b011_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'; END IF;
 SELECT * INTO i FROM app.b011_settlement_upload_intents WHERE org_id=p_org AND lease_id=p_lease AND settlement_id=p_settlement AND line_id=p_line AND id=p_intent FOR UPDATE;
 SELECT * INTO a FROM app.b011_admit(p_org,p_live,p_env,p_session);
 IF a.actor IS NULL THEN RETURN '{"status":"disabled"}'; END IF;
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
END $$;

CREATE FUNCTION app.b011_attach_evidence(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_settlement uuid,p_revision bigint,p_line uuid,p_evidence uuid,p_kind text,p_intent uuid,p_record uuid,p_version uuid,p_attachment uuid)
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
    AND (h.source_handover_record_id IS NULL OR h.source_handover_record_id=r.id) AND src.storage_path='org/'||p_org||'/handover/'||r.id||'/'||u.id||'/sealed') THEN RETURN '{"status":"invalid"}'; END IF;
  SELECT * INTO asset FROM app.b011_evidence_assets WHERE settlement_id=h.id AND handover_version_id=p_version AND handover_attachment_id=p_attachment;
 END IF;
 SELECT * INTO existing FROM app.deposit_settlement_evidence WHERE line_id=p_line AND asset_id=asset.id;
 IF existing.id IS NULL THEN
  SELECT coalesce(jsonb_agg(id ORDER BY id),'[]'::jsonb) INTO before_refs FROM app.deposit_settlement_evidence WHERE line_id=p_line;
  SELECT (SELECT count(*) FROM app.deposit_settlement_evidence WHERE line_id=p_line)+(SELECT count(*) FROM app.b011_settlement_upload_intents WHERE line_id=p_line AND status<>'attached' AND expires_at>clock_timestamp() AND id IS DISTINCT FROM p_intent) INTO n;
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

CREATE FUNCTION app.b011_evidence_json(p_line uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('evidenceId',e.id,'assetId',a.id,'kind',a.kind,'fileName',a.file_name,'mime',a.mime,'size',a.size_bytes,
  'originLineId',a.origin_line_id,'createdBy',a.created_by,'createdAt',a.created_at,'handoverRecordId',a.handover_record_id,'handoverVersionId',a.handover_version_id,'handoverAttachmentId',a.handover_attachment_id)
  ORDER BY e.created_at,e.id),'[]'::jsonb) FROM app.deposit_settlement_evidence e JOIN app.b011_evidence_assets a ON a.id=e.asset_id WHERE e.line_id=p_line
$$;

CREATE OR REPLACE FUNCTION app.b011_lines_json(p_settlement uuid, p_version int, p_removed boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(CASE WHEN p_removed THEN
   jsonb_build_object('lineId',l.id,'copiedFromLineId',l.copied_from_line_id,'category',l.item_key,
    'priorAmountMinor',l.prior_amount_minor::text,'removedAt',l.removed_at)
  ELSE jsonb_build_object('lineId',l.id,'seq',l.seq,'category',l.item_key,'amountMinor',l.amount_minor::text,'note',l.reason,
    'priorAmountMinor',l.prior_amount_minor::text,'copiedFromLineId',l.copied_from_line_id,'sourceLeaseChargeId',l.source_lease_charge_id,'evidence',app.b011_evidence_json(l.id))
  END ORDER BY l.seq), '[]'::jsonb)
 FROM app.deposit_settlement_lines l
 WHERE l.settlement_id=p_settlement AND l.version_no=p_version
  AND (CASE WHEN p_removed THEN l.removed_at IS NOT NULL AND l.copied_from_line_id IS NOT NULL ELSE l.removed_at IS NULL END)
$$;

CREATE OR REPLACE FUNCTION app.b011_edit_draft(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_lease uuid,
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
  -- Immutable assets are shared; no pre-lock of assets or handover records.
  INSERT INTO app.deposit_settlement_evidence(org_id,lease_id,settlement_id,line_id,version_no,asset_id,kind,handover_attachment_id,created_by,copied_from_evidence_id)
  SELECT l.org_id,l.lease_id,l.settlement_id,l.id,v,e.asset_id,e.kind,e.handover_attachment_id,a.actor,e.id
  FROM app.deposit_settlement_lines l JOIN app.deposit_settlement_evidence e ON e.line_id=l.copied_from_line_id
  WHERE l.settlement_id=h.id AND l.version_no=v ORDER BY l.id,e.id;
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
 -- Money reader's any-party admission is unchanged; photo descriptors use handover's narrower gate.
 IF p_kind='tenant' AND NOT EXISTS(SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
  WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND c.user_id=actor AND c.is_tenant AND c.archived_at IS NULL AND lp.role IN ('primary','co_tenant')) THEN
  SELECT coalesce(jsonb_agg(jsonb_set(v,'{lines}',(SELECT coalesce(jsonb_agg(l-'evidence'),'[]'::jsonb) FROM jsonb_array_elements(v->'lines') l))),'[]'::jsonb)
   INTO versions FROM jsonb_array_elements(versions) v;
 END IF;
 RETURN jsonb_build_object('settlementId',h.id,'leaseId',p_lease,'status',h.status,'currency',btrim(h.currency),'minorUnit',h.minor_unit,
  'sentVersion',h.sent_version,'revision',CASE WHEN staff THEN h.document_revision END,
  'agreedDepositMinor',CASE WHEN staff THEN agreed::text END,'versions',versions,'position',app.b011_position(h.id),
  'refunds',refunds,'topups',topups,'draft',draft,'canEdit',staff);
END $$;

CREATE FUNCTION app.b011_evidence_read(p_org uuid,p_live uuid,p_env text,p_session uuid,p_kind text,p_lease uuid,p_settlement uuid,p_version int,p_line uuid,p_evidence uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
 IF e.id IS NULL THEN RETURN NULL; END IF;
 IF NOT (coalesce((p_kind='staff' AND (view->'draft'->>'versionNo')::int=p_version AND EXISTS(SELECT 1 FROM app.deposit_settlement_lines WHERE id=p_line AND removed_at IS NULL)),false)
  OR EXISTS(SELECT 1 FROM app.deposit_settlement_versions v, LATERAL jsonb_array_elements(v.lines) l, LATERAL jsonb_array_elements(coalesce(l->'evidence','[]'::jsonb)) ev
   WHERE v.org_id=p_org AND v.lease_id=p_lease AND v.settlement_id=p_settlement AND v.version_no=p_version AND l->>'lineId'=p_line::text AND ev->>'evidenceId'=p_evidence::text)) THEN RETURN NULL; END IF;
 SELECT * INTO a FROM app.b011_evidence_assets WHERE id=e.asset_id;
 RETURN jsonb_build_object('path',a.storage_path,'mime',a.mime,'size',a.size_bytes,'sha256',a.sha256,'fileName',a.file_name,'kind',a.kind,'originLineId',a.origin_line_id,'intentId',a.upload_intent_id);
END $$;

-- Scoped picker uses the same one-line a-prime authority switch as bind.
CREATE FUNCTION app.b011_handover_evidence_picker(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_settlement uuid,p_line uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a record; result jsonb;
BEGIN
 PERFORM app.b011_evidence_lock(p_org,p_live,p_env,p_session,NULL,p_lease,p_settlement,p_line);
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
 WHERE r.org_id=p_org AND r.lease_id=p_lease AND r.phase='move_out' AND x.storage_path='org/'||p_org||'/handover/'||r.id||'/'||i.id||'/sealed'
  AND (h.source_handover_record_id IS NULL OR h.source_handover_record_id=r.id);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.b011_handover_evidence_picker(uuid,uuid,text,uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b011_handover_evidence_picker(uuid,uuid,text,uuid,uuid,uuid,uuid) TO service_role;

-- All new routines are private by default. Only these service gateways are callable.
REVOKE ALL ON FUNCTION app.b011_can_bind_handover_evidence(text),app.b011_evidence_guard(),app.b011_evidence_json(uuid),
 app.b011_evidence_lock(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid),
 app.b011_prepare_evidence_upload(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,uuid,text,text,int),
 app.b011_evidence_bytes(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,text),
 app.b011_attach_evidence(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,uuid,uuid,text,uuid,uuid,uuid,uuid),
 app.b011_evidence_read(uuid,uuid,text,uuid,text,uuid,uuid,int,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b011_prepare_evidence_upload(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,uuid,text,text,int),
 app.b011_evidence_bytes(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,text),
 app.b011_attach_evidence(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,uuid,uuid,text,uuid,uuid,uuid,uuid),
 app.b011_evidence_read(uuid,uuid,text,uuid,text,uuid,uuid,int,uuid,uuid) TO service_role;
COMMIT;
