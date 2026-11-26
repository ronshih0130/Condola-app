-- LPQ-69; MGT-107-AC7, MGT-131-AC6, OWN-22, TEN-48.
-- Forward-only correction. Existing gateway signatures, ACLs and flag state stay unchanged.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Call NULL-hash authorization and hash sealing in SEPARATE short transactions.
-- All storage I/O belongs between them. Both calls recheck line/session/intent state;
-- the locked intent and create-only storage preserve first-hash-wins retries.
CREATE OR REPLACE FUNCTION app.b011_evidence_bytes(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_settlement uuid,p_line uuid,p_intent uuid,p_hash text)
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

-- Redact only the portal projection; immutable sent snapshots retain staff provenance.
CREATE FUNCTION app.b011_portal_evidence_lines(p_lines jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(CASE WHEN line ? 'evidence' THEN jsonb_set(line,'{evidence}',
   (SELECT coalesce(jsonb_agg(evidence - ARRAY['createdBy','handoverRecordId','handoverVersionId','handoverAttachmentId'] ORDER BY e_ord),'[]'::jsonb)
    FROM jsonb_array_elements(line->'evidence') WITH ORDINALITY e(evidence,e_ord)))
   ELSE line END ORDER BY l_ord),'[]'::jsonb)
 FROM jsonb_array_elements(p_lines) WITH ORDINALITY l(line,l_ord)
$$;
REVOKE ALL ON FUNCTION app.b011_portal_evidence_lines(jsonb) FROM PUBLIC,anon,authenticated,service_role;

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
   'lines',CASE WHEN staff THEN v.lines ELSE app.b011_portal_evidence_lines(v.lines) END,
   'removed',CASE WHEN staff THEN v.removed ELSE app.b011_portal_evidence_lines(v.removed) END) ORDER BY v.version_no),'[]'::jsonb)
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
 IF e.id IS NULL THEN RETURN NULL; END IF;
 IF NOT (coalesce((p_kind='staff' AND (view->'draft'->>'versionNo')::int=p_version AND EXISTS(SELECT 1 FROM app.deposit_settlement_lines WHERE id=p_line AND removed_at IS NULL)),false)
  OR EXISTS(SELECT 1 FROM app.deposit_settlement_versions v, LATERAL jsonb_array_elements(v.lines) l, LATERAL jsonb_array_elements(coalesce(l->'evidence','[]'::jsonb)) ev
   WHERE v.org_id=p_org AND v.lease_id=p_lease AND v.settlement_id=p_settlement AND v.version_no=p_version AND l->>'lineId'=p_line::text AND ev->>'evidenceId'=p_evidence::text)) THEN RETURN NULL; END IF;
 SELECT * INTO a FROM app.b011_evidence_assets WHERE id=e.asset_id;
 RETURN jsonb_build_object('path',a.storage_path,'mime',a.mime,'size',a.size_bytes,'sha256',a.sha256,'fileName',a.file_name,'kind',a.kind,'originLineId',a.origin_line_id,'intentId',a.upload_intent_id);
END $$;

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

-- New attaches use the same latest move-out version eligibility as the picker.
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

COMMIT;
