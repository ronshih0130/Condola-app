-- F18: legal audit decision A (Ron 2026-12-19), superseding the B-110 sliding expiry and title disclosure.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Freeze each legacy deadline before replacing the old expiry function. A link whose
-- old deadline is already earlier (including an expired link) must never gain time.
ALTER TABLE app.case_shares ADD COLUMN expires_at timestamptz;
UPDATE app.case_shares s
 SET expires_at=least(s.created_at+interval '2160 hours',app.b110_expires_at(s));
ALTER TABLE app.case_shares
 ALTER COLUMN expires_at SET NOT NULL,
 ADD CONSTRAINT case_shares_expiry_cap CHECK (expires_at <= created_at+interval '2160 hours');

CREATE OR REPLACE FUNCTION app.b110_expires_at(p_share app.case_shares) RETURNS timestamptz
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT p_share.expires_at
$$;
REVOKE ALL ON FUNCTION app.b110_expires_at(app.case_shares) FROM PUBLIC,anon,authenticated,service_role;

-- Copy remains audited and retains the URL; it never changes the stored deadline.
CREATE OR REPLACE FUNCTION app.b110_share_for(p_org uuid,p_ticket uuid,p_kind text,p_actor uuid,p_job uuid,p_new_token text,p_copy boolean)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s app.case_shares; created boolean:=false; creation_time timestamptz;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('b110/share/'||p_org::text||'/'||p_ticket::text,0));
 SELECT * INTO s FROM app.case_shares x WHERE x.org_id=p_org AND x.ticket_id=p_ticket AND x.revoked_at IS NULL FOR UPDATE;
 IF NOT FOUND THEN
  IF p_new_token IS NULL OR char_length(p_new_token) NOT BETWEEN 43 AND 128 OR p_new_token !~ '^[A-Za-z0-9_-]+$'
  THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
  creation_time:=clock_timestamp();
  INSERT INTO app.case_shares(org_id,ticket_id,vendor_job_id,token_hash,token,created_by_kind,created_by,created_at,expires_at)
  VALUES (p_org,p_ticket,p_job,encode(sha256(convert_to(p_new_token,'UTF8')),'hex'),p_new_token,p_kind,p_actor,creation_time,creation_time+interval '2160 hours')
  RETURNING * INTO s;
  created:=true;
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES (p_org,p_actor,p_kind,'case_shares',s.id::text,'insert','case_share_created',
   jsonb_build_object('ticketId',p_ticket,'vendorJobId',p_job));
 END IF;
 IF p_copy THEN
  UPDATE app.case_shares SET last_copied_at=clock_timestamp() WHERE id=s.id RETURNING * INTO s;
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES (p_org,p_actor,p_kind,'case_shares',s.id::text,'update','case_share_copied',
   jsonb_build_object('ticketId',p_ticket,'lastCopiedAt',s.last_copied_at));
 END IF;
 RETURN jsonb_build_object('status','ready','token',s.token,'expiresAt',app.b110_expires_at(s),'created',created);
END $$;
REVOKE ALL ON FUNCTION app.b110_share_for(uuid,uuid,text,uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b110_staff_revoke(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; s app.case_shares;
BEGIN
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF NOT app.b110_enabled(p_org,p_env_v2) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- F18: staff may stop the share regardless of the case status. Retain the org check and lock order.
 PERFORM 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=p_ticket FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('b110/share/'||p_org::text||'/'||p_ticket::text,0));
 UPDATE app.case_shares SET revoked_at=clock_timestamp(),revoked_by=actor
  WHERE org_id=p_org AND ticket_id=p_ticket AND revoked_at IS NULL RETURNING * INTO s;
 IF NOT FOUND THEN RETURN '{"status":"none"}'::jsonb; END IF;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
 VALUES (p_org,actor,'staff','case_shares',s.id::text,'update','case_share_revoked',jsonb_build_object('ticketId',p_ticket));
 RETURN '{"status":"revoked"}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION app.b110_staff_revoke(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b110_staff_revoke(uuid,uuid,text,uuid,boolean,uuid) TO service_role;

-- Publish only the ticket category enum in place of the free-text title.
-- The existing live predicate, photo admission and document summary projection are retained.
CREATE OR REPLACE FUNCTION app.b110_share_view(p_share_hash text,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s app.case_shares; t public.maintenance_tickets; company text; vendor text; currency text;
BEGIN
 IF p_share_hash IS NULL OR p_share_hash !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
 SELECT * INTO s FROM app.case_shares x WHERE x.token_hash=p_share_hash;
 IF NOT FOUND OR NOT app.b110_enabled(s.org_id,p_env_v2) THEN RETURN NULL; END IF;
 SELECT o.name INTO company FROM public.organizations o WHERE o.id=s.org_id;
 IF s.revoked_at IS NOT NULL THEN RETURN jsonb_build_object('state','revoked','company',coalesce(company,'')); END IF;
 IF NOT app.b110_live(s,clock_timestamp()) THEN RETURN jsonb_build_object('state','expired','company',coalesce(company,'')); END IF;
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=s.org_id AND x.id=s.ticket_id;
 SELECT btrim(coalesce(t.currency,p.currency)) INTO currency FROM public.properties p WHERE p.org_id=t.org_id AND p.id=t.property_id;
 SELECT j.vendor_name INTO vendor FROM public.repair_vendor_jobs j
  WHERE j.org_id=s.org_id AND j.ticket_id=s.ticket_id AND (s.vendor_job_id IS NULL OR j.id=s.vendor_job_id)
  ORDER BY (j.id=s.vendor_job_id) DESC NULLS LAST, j.created_at DESC LIMIT 1;
 RETURN jsonb_build_object('state','ok','company',coalesce(company,''),'category',t.category::text,'status',t.status::text,
  'vendor',vendor,'currency',currency,
  'photos',coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'name',f.file_name) ORDER BY a.created_at,a.id)
    FROM public.ticket_attachments a JOIN public.files f ON f.id=a.file_id AND f.org_id=a.org_id
    WHERE a.org_id=s.org_id AND a.ticket_id=s.ticket_id AND NOT a.is_internal
      AND a.vendor_job_id IS NOT NULL AND a.phase='after'
      AND EXISTS(SELECT 1 FROM public.repair_vendor_job_shared_photos sp JOIN public.repair_vendor_jobs j ON j.id=sp.job_id AND j.org_id=sp.org_id
        WHERE sp.org_id=a.org_id AND sp.attachment_id=a.id AND j.ticket_id=s.ticket_id)),'[]'::jsonb),
  'documents',coalesce((SELECT jsonb_agg(jsonb_build_object('id',d.id,'kind',d.kind,'docNo',d.doc_no,'status',d.status,
      'totalMinor',d.total_minor::text) ORDER BY (d.status='voided'),d.issued_at,d.id)
    FROM public.vendor_documents d WHERE d.org_id=s.org_id AND d.ticket_id=s.ticket_id AND d.status IN ('issued','voided')),'[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION app.b110_share_view(text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b110_share_view(text,boolean) TO service_role;
COMMIT;
