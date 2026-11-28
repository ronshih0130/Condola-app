-- LPQ-75 / MGT-168-AC3: re-add a removed picked photo after reload.
-- Based on the exact latest attach/picker definitions in 20261127220000.
-- Same signatures/ACLs; restore the existing link, never duplicate its asset.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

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
END $$;
-- LPQ-75 / MGT-168-AC3: detached links remain eligible for picker re-attach.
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
  AND (h.source_handover_record_id IS NULL OR h.source_handover_record_id=r.id);
 PERFORM app.b011_recheck(p_live,p_session,a.actor);
 RETURN result;
END $$;

COMMIT;
