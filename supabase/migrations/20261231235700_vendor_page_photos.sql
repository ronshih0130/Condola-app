-- The vendor's page and its photos (VEN-29-AC4a; CoS and Design, 2026-12-23):
-- * A photo of the finished work belongs to the vendor alone until 「送出完工」, or until the reported cost or the completion of an
--   approved estimate, which finish the vendor's job too. Tenant, owner and staff don't get it, on any page or in any answer,
--   wherever it was added. Photos from before the work are visible at once, as before.
-- * While the job is theirs the vendor can remove such a photo. The picture is deleted; the record keeps that a photo was
--   removed, and when. Every photo that was never sent goes the same way once the job has ended.
-- * Once the vendor has reported and no step is left that would send a photo, none can be added, from before the work either.
-- * Photos on the vendor's page, their own and the ones staff ticked, end with a decline and with closing.
-- * The tenant's phone is on the vendor's page only while that tenant lives there (app.b088_lives_there).
--
-- Changed functions, each compared by MD5 before the change (signature, owner, grants and settings stay; two readers have one more
-- field per photo, `removable`):
--   app.b105_vendor_case: 20261208100000_b119_vendor_read.sql; app.b105_vendor_attach_photo: 20261116160000_b105_vendor_case.sql
--   app.b097_vendor_done_view, app.b098_vendor_tenant_phone: 20261116250000_b097_vendor_close.sql
--   app.b027_ticket_attachment_count: 20261106232000_b027_ticket_photo_member_read.sql
--   app.b110_share_view: 20261231209000_f18_case_share_tighten.sql; app.b110_share_photo: 20261116210000_b110_case_share.sql
--   app.b026_vendor_estimate_context, app.b026_manager_estimates: 20261121180000_b066_estimate_versions.sql
--   app.b026_submit_vendor_estimate: 20261107170000_s3_b026_photo_refs.sql
--   app.b028_repair_photo_refs: 20261107120000_b028_repair_context_integrity.sql
--   20261121190000_b077_today_snooze.sql for app.b077_source_token; app.b013_record_vendor_appointment: 20261123120000_b095_ven_visit.sql
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Photos of the finished work that were sent other than by 「送出完工」 (which names its photos in app.b097_completions): with the
-- reported cost, with the completion of an approved estimate, or before this rule began. Written once, in the step's transaction.
CREATE TABLE app.b097_sent_photos (
 attachment_id uuid PRIMARY KEY REFERENCES public.ticket_attachments(id) ON DELETE CASCADE,
 sent_with text NOT NULL CHECK (sent_with IN ('cost','completion','earlier')),
 sent_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- That a photo was removed or refused, and when. storage_path only until the picture itself is gone. file_id: the same upload is
-- never attached again. A refused upload was never a photo of the repair: attachment_id is its file_id.
CREATE TABLE app.b097_removed_photos (
 attachment_id uuid PRIMARY KEY,
 file_id uuid NOT NULL UNIQUE,
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 ticket_id uuid NOT NULL,
 vendor_job_id uuid NOT NULL,
 removed_by text NOT NULL CHECK (removed_by IN ('vendor','job_ended','refused')),
 removed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 storage_path text,
 FOREIGN KEY (org_id,ticket_id) REFERENCES public.maintenance_tickets(org_id,id) ON DELETE CASCADE
);
CREATE INDEX b097_removed_photos_waiting ON app.b097_removed_photos(removed_at) WHERE storage_path IS NOT NULL;
ALTER TABLE app.b097_sent_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b097_removed_photos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b097_sent_photos,app.b097_removed_photos FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX b097_completions_job ON app.b097_completions(vendor_job_id);
CREATE INDEX b013_appointments_completion_job ON app.b013_repair_appointments(repair_vendor_job_id) WHERE event_kind='vendor_completion_submitted';
CREATE INDEX IF NOT EXISTS ticket_attachments_file ON public.ticket_attachments(file_id);

-- THE rule: whether anybody but the vendor may have this photo. Only a photo of the finished work (phase 'after', which only a
-- vendor job adds) waits until it is sent; one that was sent stays, also after 「重開」.
CREATE FUNCTION app.b097_photo_shown(p_attachment uuid,p_job uuid,p_phase text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN p_phase IS DISTINCT FROM 'after' OR p_job IS NULL THEN true
  ELSE EXISTS(SELECT 1 FROM app.b097_completions c WHERE c.vendor_job_id=p_job AND p_attachment=ANY(c.after_photo_ids))
   OR EXISTS(SELECT 1 FROM app.b097_sent_photos s WHERE s.attachment_id=p_attachment) END
$$;
REVOKE ALL ON FUNCTION app.b097_photo_shown(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b097_photo_shown(uuid,uuid,text) TO authenticated,service_role;
-- The same for the file behind it.
CREATE FUNCTION app.b097_file_shown(p_file uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT NOT EXISTS(SELECT 1 FROM public.ticket_attachments a WHERE a.file_id=p_file AND NOT app.b097_photo_shown(a.id,a.vendor_job_id,a.phase))
$$;
REVOKE ALL ON FUNCTION app.b097_file_shown(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b097_file_shown(uuid) TO authenticated;
-- Every signed-in reader, tenant or staff. No sublink: on these tables one makes the portal policies recurse (see B-017, B-059).
CREATE POLICY b097_unsent_photo ON public.ticket_attachments AS RESTRICTIVE FOR SELECT TO authenticated
 USING (app.b097_photo_shown(id,vendor_job_id,phase));
CREATE POLICY b097_unsent_photo ON public.files AS RESTRICTIVE FOR SELECT TO authenticated
 USING (CASE WHEN storage_bucket='ticket-photos-private' THEN app.b097_file_shown(id) ELSE true END);

-- Whether the vendor's page has photos (their own and the ticked ones): the repair is open and the vendor hasn't declined.
CREATE FUNCTION app.b097_photos_open(p_job uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.repair_vendor_jobs j JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
  WHERE j.id=p_job AND t.status::text IN ('open','triaged','assigned','in_progress','on_hold','resolved')
   AND NOT EXISTS(SELECT 1 FROM app.b105_vendor_job_decisions d WHERE d.vendor_job_id=j.id AND d.decision='declined'))
$$;
REVOKE ALL ON FUNCTION app.b097_photos_open(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b097_photos_open(uuid) TO service_role;
-- Whether the vendor can't come back to the job (internal): closed or cancelled, declined, given to another vendor, or the link
-- stopped or expired. A switch that is off for a while ends nothing.
CREATE FUNCTION app.b097_job_ended(p_job uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT NOT app.b097_photos_open(p_job) OR NOT EXISTS(SELECT 1 FROM public.repair_vendor_jobs j
  JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
  WHERE j.id=p_job AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp()
   AND j.vendor_contact_id IS NOT DISTINCT FROM t.assigned_vendor_contact_id)
$$;
REVOKE ALL ON FUNCTION app.b097_job_ended(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The two older steps that finish the vendor's job send the photos that are there at that moment, in their own transaction: when the
-- step fails nothing is sent, and a photo added later waits again (internal; the caller holds the repair's or the job's lock).
CREATE FUNCTION app.b097_send_photos(p_job uuid,p_with text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 INSERT INTO app.b097_sent_photos(attachment_id,sent_with) SELECT a.id,p_with FROM public.ticket_attachments a
  WHERE a.vendor_job_id=p_job AND a.phase='after' AND NOT app.b097_photo_shown(a.id,a.vendor_job_id,a.phase)
 ON CONFLICT (attachment_id) DO NOTHING
$$;
REVOKE ALL ON FUNCTION app.b097_send_photos(uuid,text) FROM PUBLIC,anon,authenticated,service_role;
-- The reported cost: always together with "the work is done", and it resolves the repair. A trigger, so that it also holds for the
-- app version that runs while this migration is new. The completion of an approved estimate is in the function patched below.
CREATE FUNCTION app.b097_cost_sends_photos() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN PERFORM app.b097_send_photos(NEW.id,'cost'); RETURN NULL; END $$;
REVOKE ALL ON FUNCTION app.b097_cost_sends_photos() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b097_cost_sends_photos AFTER UPDATE OF reported_at ON public.repair_vendor_jobs FOR EACH ROW
 WHEN (OLD.reported_at IS NULL AND NEW.reported_at IS NOT NULL) EXECUTE FUNCTION app.b097_cost_sends_photos();

-- Photos that are there when this begins. They count as sent, so they stay visible and aren't cleaned up, on a job that has ended,
-- on one whose report, cost or completed estimate was sent already (also the photos added after that step), and when an estimate
-- names them. On a job that has sent nothing yet the rule applies: they wait for the next step. The locks taken above (policy,
-- indexes, trigger) keep new photos and new steps out until this is committed.
INSERT INTO app.b097_sent_photos(attachment_id,sent_with)
 SELECT a.id,'earlier' FROM public.ticket_attachments a
  WHERE a.phase='after' AND a.vendor_job_id IS NOT NULL AND NOT app.b097_photo_shown(a.id,a.vendor_job_id,a.phase)
   AND (app.b097_job_ended(a.vendor_job_id)
    OR EXISTS(SELECT 1 FROM app.b097_completions c WHERE c.vendor_job_id=a.vendor_job_id)
    OR EXISTS(SELECT 1 FROM public.repair_vendor_jobs j WHERE j.id=a.vendor_job_id AND j.reported_at IS NOT NULL)
    OR EXISTS(SELECT 1 FROM app.b013_repair_appointments r WHERE r.repair_vendor_job_id=a.vendor_job_id AND r.event_kind='vendor_completion_submitted')
    OR EXISTS(SELECT 1 FROM app.b013_estimate_versions v
     WHERE v.org_id=a.org_id AND v.ticket_id=a.ticket_id AND v.evidence_snapshot @> jsonb_build_array(jsonb_build_object('id',a.id))));

-- Whether the vendor has reported and no step is left that would send a photo: then no more can be added. Returns the company to ask,
-- NULL while photos can be added. The cost is a step until it is reported (also after a completed estimate), and 「送出完工」 while the
-- repair is open; after 「重開」 it is there again. NULL too for a link that isn't this vendor's any more: that is refused elsewhere.
CREATE FUNCTION app.b097_upload_over(p_token_hash text,p_env_v2 boolean) RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT org.name FROM app.open_vendor_job(p_token_hash) o JOIN public.repair_vendor_jobs j ON j.id=o.job_id
  JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id JOIN public.organizations org ON org.id=j.org_id
  WHERE (j.vendor_contact_id IS NULL OR j.vendor_contact_id=t.assigned_vendor_contact_id)
   AND NOT EXISTS(SELECT 1 FROM app.b105_vendor_job_decisions d WHERE d.vendor_job_id=j.id AND d.decision='declined')
   AND (j.reported_at IS NOT NULL
    OR EXISTS(SELECT 1 FROM app.b097_completions c WHERE c.vendor_job_id=j.id AND c.reopened_at IS NULL AND c.superseded_at IS NULL)
    OR EXISTS(SELECT 1 FROM app.b013_repair_appointments r WHERE r.repair_vendor_job_id=j.id AND r.event_kind='vendor_completion_submitted'))
   AND NOT (t.status::text IN ('open','triaged','assigned','in_progress','on_hold','resolved')
    AND (j.reported_at IS NULL OR app.b105_enabled(j.org_id,p_env_v2)))
$$;
REVOKE ALL ON FUNCTION app.b097_upload_over(text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b097_upload_over(text,boolean) TO service_role;
-- The same for one upload that has arrived, on the locked repair: a step that is being sent at that moment comes first or after it,
-- never in between. A refused upload is noted, so that its picture is deleted, by the daily run at the latest, and never attached.
-- Returns the company when it is refused; the caller must commit. NULL: not refused here (the usual checks follow).
CREATE FUNCTION app.b097_refuse_upload(p_token_hash text,p_env_v2 boolean,p_file uuid,p_path text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE o record; company text;
BEGIN
 SELECT * INTO o FROM app.open_vendor_job(p_token_hash);
 IF NOT FOUND OR p_file IS NULL OR p_path IS NULL
  OR p_path !~* ('^org/'||o.org_id::text||'/tickets/'||o.ticket_id::text||'/'||p_file::text||'\.(jpg|png|webp)$') THEN RETURN NULL; END IF;
 PERFORM 1 FROM public.maintenance_tickets t WHERE t.org_id=o.org_id AND t.id=o.ticket_id FOR UPDATE;
 PERFORM 1 FROM public.repair_vendor_jobs x WHERE x.org_id=o.org_id AND x.ticket_id=o.ticket_id ORDER BY x.id FOR UPDATE;
 -- Saved before: the same answer as then.
 IF EXISTS(SELECT 1 FROM public.files f WHERE f.storage_path=p_path OR f.id=p_file) THEN RETURN NULL; END IF;
 company:=app.b097_upload_over(p_token_hash,p_env_v2);
 IF company IS NULL THEN
  IF EXISTS(SELECT 1 FROM app.b097_removed_photos r WHERE r.file_id=p_file) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  RETURN NULL;
 END IF;
 INSERT INTO app.b097_removed_photos(attachment_id,file_id,org_id,ticket_id,vendor_job_id,removed_by,storage_path)
 VALUES (p_file,p_file,o.org_id,o.ticket_id,o.job_id,'refused',p_path) ON CONFLICT DO NOTHING;
 RETURN company;
END $$;
REVOKE ALL ON FUNCTION app.b097_refuse_upload(text,boolean,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b097_refuse_upload(text,boolean,uuid,text) TO service_role;

-- Take one photo away (internal; the caller holds the repair's lock and has decided). Returns where the picture is, for the caller to delete.
CREATE FUNCTION app.b097_drop_photo(p_attachment uuid,p_by text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a record;
BEGIN
 SELECT x.id,x.org_id,x.ticket_id,x.vendor_job_id,x.file_id,f.storage_path INTO STRICT a FROM public.ticket_attachments x
  JOIN public.files f ON f.org_id=x.org_id AND f.id=x.file_id WHERE x.id=p_attachment;
 INSERT INTO app.b097_removed_photos(attachment_id,file_id,org_id,ticket_id,vendor_job_id,removed_by,storage_path)
 VALUES (a.id,a.file_id,a.org_id,a.ticket_id,a.vendor_job_id,p_by,a.storage_path);
 DELETE FROM public.ticket_attachments x WHERE x.id=a.id;
 DELETE FROM public.files f WHERE f.org_id=a.org_id AND f.id=a.file_id;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
 VALUES (a.org_id,NULL,CASE WHEN p_by='vendor' THEN 'vendor' ELSE 'system' END,'maintenance_tickets',a.ticket_id::text,'update','repair_photo_removed',
  jsonb_build_object('vendorJobId',a.vendor_job_id));
 RETURN a.storage_path;
END $$;
REVOKE ALL ON FUNCTION app.b097_drop_photo(uuid,text) FROM PUBLIC,anon,authenticated,service_role;

-- 「移除」: this bearer's own photo of the finished work, while the job is theirs, accepted and open, and no report has sent it.
-- Sent again after it was removed: the same answer, with the path while the picture is still there.
CREATE FUNCTION app.b097_vendor_remove_photo(p_token_hash text,p_env_v2 boolean,p_photo uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE j public.repair_vendor_jobs; a public.ticket_attachments; gone app.b097_removed_photos;
BEGIN
 j:=app.b105_vendor_write_job(p_token_hash,p_env_v2);
 IF NOT EXISTS(SELECT 1 FROM app.b105_vendor_job_decisions d WHERE d.vendor_job_id=j.id AND d.decision='accepted')
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT r.* INTO gone FROM app.b097_removed_photos r WHERE r.attachment_id=p_photo AND r.vendor_job_id=j.id;
 IF gone.attachment_id IS NOT NULL THEN RETURN jsonb_build_object('status','removed','replayed',true,'path',gone.storage_path); END IF;
 SELECT x.* INTO a FROM public.ticket_attachments x WHERE x.org_id=j.org_id AND x.ticket_id=j.ticket_id AND x.vendor_job_id=j.id
  AND x.id=p_photo AND NOT x.is_internal FOR UPDATE;
 IF a.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF app.b097_photo_shown(a.id,a.vendor_job_id,a.phase) THEN RETURN '{"status":"rejected_state"}'::jsonb; END IF;
 RETURN jsonb_build_object('status','removed','replayed',false,'path',app.b097_drop_photo(a.id,'vendor'));
END $$;
REVOKE ALL ON FUNCTION app.b097_vendor_remove_photo(text,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b097_vendor_remove_photo(text,boolean,uuid) TO service_role;

-- The daily clean-up: when the job has ended every photo that was never sent goes, also when others on it were sent. Only a photo
-- without the mark of being sent, never by date. A repair somebody is working on is left for the next run. Returns the pictures
-- still to be deleted, earlier ones too.
CREATE FUNCTION app.b097_sweep_photos(p_limit integer) RETURNS TABLE(attachment_id uuid,storage_path text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE x record;
BEGIN
 FOR x IN SELECT a.id,a.org_id,a.ticket_id,a.vendor_job_id FROM public.ticket_attachments a
   WHERE a.phase='after' AND a.vendor_job_id IS NOT NULL AND NOT app.b097_photo_shown(a.id,a.vendor_job_id,a.phase) AND app.b097_job_ended(a.vendor_job_id)
   ORDER BY a.created_at,a.id LIMIT p_limit LOOP
  PERFORM 1 FROM public.maintenance_tickets t WHERE t.org_id=x.org_id AND t.id=x.ticket_id FOR UPDATE SKIP LOCKED;
  IF FOUND AND EXISTS(SELECT 1 FROM public.ticket_attachments a WHERE a.id=x.id AND NOT app.b097_photo_shown(a.id,a.vendor_job_id,a.phase))
   AND app.b097_job_ended(x.vendor_job_id) THEN PERFORM app.b097_drop_photo(x.id,'job_ended'); END IF;
 END LOOP;
 RETURN QUERY SELECT r.attachment_id,r.storage_path FROM app.b097_removed_photos r WHERE r.storage_path IS NOT NULL ORDER BY r.removed_at,r.attachment_id LIMIT p_limit;
END $$;
REVOKE ALL ON FUNCTION app.b097_sweep_photos(integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b097_sweep_photos(integer) TO service_role;
-- The picture itself is gone: the record forgets where it was.
CREATE FUNCTION app.b097_photo_deleted(p_attachment uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 UPDATE app.b097_removed_photos SET storage_path=NULL WHERE attachment_id=p_attachment
$$;
REVOKE ALL ON FUNCTION app.b097_photo_deleted(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b097_photo_deleted(uuid) TO service_role;

-- Dollar-quoted text pairs: what stands in the function now, and what replaces it.
DO $patch$
DECLARE r record; fn regprocedure; body text; amended text; i int;
BEGIN
 FOR r IN SELECT * FROM (VALUES
   ('app.b105_vendor_case(text,boolean)','7e6eacfad91414b752c8777505488e04','f6a2958ec7bb015a8451cb1ec00b2629',ARRAY[ARRAY[$o$ -- viewable mirrors the existing byte route: own uploads while open, otherwise only staff-shared photos.
$o$,$n$ -- viewable mirrors the byte route: own uploads while open. removable: a photo of the finished work that no report has sent.
$n$],
    ARRAY[$o$   'viewable',NOT closed OR EXISTS(SELECT 1 FROM public.repair_vendor_job_shared_photos s
     WHERE s.org_id=a.org_id AND s.job_id=j.id AND s.attachment_id=a.id))
$o$,$n$   'viewable',app.b097_photos_open(j.id),
   'removable',NOT closed AND coalesce(d.decision='accepted',false) AND NOT app.b097_photo_shown(a.id,a.vendor_job_id,a.phase))
$n$]]),
   ('app.b097_vendor_done_view(text,boolean)','83212fb4cdd35b6935beb3f898f88f4d','83c5ab97ea73589526fa8bc27dfd2219',ARRAY[ARRAY[$o$jsonb_build_object('id',a.id,'name',f.file_name)$o$,$n$jsonb_build_object('id',a.id,'name',f.file_name,'removable',NOT app.b097_photo_shown(a.id,a.vendor_job_id,a.phase))$n$]]),
   ('app.b098_vendor_tenant_phone(text,boolean)','ef2ef73cb4ff7a942c5ad6d0c292688d','73df9d1fff91308376893ba82df43edc',ARRAY[ARRAY[$o$   AND c.phone_e164 IS NOT NULL LIMIT 1;$o$,$n$   AND c.phone_e164 IS NOT NULL AND app.b088_lives_there(t.org_id,t.lease_id,c.id) LIMIT 1;$n$]]),
   ('app.b105_vendor_attach_photo(text,boolean,uuid,text,text,text,bigint,text)','6f97181e7d9d4d5559c7d29167b44416','9798b3a8d3f9264daddad2f179522153',ARRAY[ARRAY[$o$attachment uuid;
BEGIN
$o$,$n$attachment uuid; refused text;
BEGIN
 refused:=app.b097_refuse_upload(p_token_hash,p_env_v2,p_file,p_path);
 IF refused IS NOT NULL THEN RETURN jsonb_build_object('status','rejected_reported','company',refused); END IF;
$n$],
    ARRAY[$o$ IF EXISTS(SELECT 1 FROM public.files f WHERE f.storage_path=p_path OR f.id=p_file)
$o$,$n$ IF EXISTS(SELECT 1 FROM public.files f WHERE f.storage_path=p_path OR f.id=p_file) OR EXISTS(SELECT 1 FROM app.b097_removed_photos r WHERE r.file_id=p_file)
$n$]]),
   ('app.b027_ticket_attachment_count(uuid)','1175fd7439ed9b47430c56506d91ca92','6f191aa184f6e8172edfdcc12aa2831b',ARRAY[ARRAY[$o$   WHERE a.ticket_id=p_ticket AND app.is_member(t.org_id)
$o$,$n$   WHERE a.ticket_id=p_ticket AND app.is_member(t.org_id) AND app.b097_photo_shown(a.id,a.vendor_job_id,a.phase)
$n$]]),
   ('app.b110_share_view(text,boolean)','1861abb66c2dd25a5e3f9c953e14b879','1c8aa07cc0a82678962d751d56c00b89',ARRAY[ARRAY[$o$      AND a.vendor_job_id IS NOT NULL AND a.phase='after'
$o$,$n$      AND a.vendor_job_id IS NOT NULL AND a.phase='after' AND app.b097_photo_shown(a.id,a.vendor_job_id,a.phase)
$n$]]),
   ('app.b110_share_photo(text,boolean,uuid)','d7394e41cd97d43e4b418b4f67eabdf7','a7127b43498d10d82105bbe93aa8d4eb',ARRAY[ARRAY[$o$    AND a.vendor_job_id IS NOT NULL AND a.phase='after'
$o$,$n$    AND a.vendor_job_id IS NOT NULL AND a.phase='after' AND app.b097_photo_shown(a.id,a.vendor_job_id,a.phase)
$n$]]),
   ('app.b026_vendor_estimate_context(text)','e116cc1ed40895cf32fc1f21ee578ccf','f7dfd0b1992d73f847fe9db6a79daf5d',ARRAY[ARRAY[$o$ AND a.vendor_job_id=j.id AND NOT a.is_internal),'[]'::jsonb),'timezone'$o$,$n$ AND a.vendor_job_id=j.id AND NOT a.is_internal AND app.b097_photo_shown(a.id,a.vendor_job_id,a.phase)),'[]'::jsonb),'timezone'$n$]]),
   ('app.b026_submit_vendor_estimate(text,uuid,uuid,bigint,text,smallint,text,jsonb)','70949a5563c6a56ae9226299249381b7','bdf0bdc56fb364b64c41d756251a76dc',ARRAY[ARRAY[$o$    AND a.vendor_job_id=j.id AND NOT a.is_internal)) THEN
$o$,$n$    AND a.vendor_job_id=j.id AND NOT a.is_internal AND app.b097_photo_shown(a.id,a.vendor_job_id,a.phase))) THEN
$n$]]),
   ('app.b026_manager_estimates(uuid,uuid,text,uuid,uuid)','37819b7f1e003657ab01f7de598a0496','3294c06b49bac327934890e159c51456',ARRAY[ARRAY[$o$ AND NOT a.is_internal),'[]'::jsonb),'submittedAt'$o$,$n$ AND NOT a.is_internal AND app.b097_photo_shown(a.id,a.vendor_job_id,a.phase)),'[]'::jsonb),'submittedAt'$n$]]),
   ('app.b028_repair_photo_refs(uuid,uuid,jsonb,integer)','ad86e70ed0845b827cf15c77a3198071','205bfb4a205ef07c93ea772e4508f7d3',ARRAY[ARRAY[$o$   AND NOT a.is_internal AND f.storage_bucket='ticket-photos-private'
$o$,$n$   AND NOT a.is_internal AND f.storage_bucket='ticket-photos-private' AND app.b097_photo_shown(a.id,a.vendor_job_id,a.phase)
$n$]]),
   ('app.b077_source_token(uuid,text,uuid)','e8fa89d6425dd10cd8d045dd284b9b8d','fb18ec2bbcb0d55583bd49c725cf82a1',ARRAY[ARRAY[$o$     FROM public.ticket_attachments x WHERE x.org_id=p_org AND x.ticket_id=target),
$o$,$n$     FROM public.ticket_attachments x WHERE x.org_id=p_org AND x.ticket_id=target AND app.b097_photo_shown(x.id,x.vendor_job_id,x.phase)),
$n$]]),
   ('app.b013_record_vendor_appointment(uuid,uuid,text,uuid,uuid,text,timestamptz,timestamptz,timestamptz,timestamptz,text,bytea)','65e9c76aaede3892016dfce86f11f689','b1976ec9f07d94a041587d9d4e974ecf',ARRAY[ARRAY[$o$p_confirmed_start,p_confirmed_end,p_response_reason,actor) RETURNING id INTO appointment_id;
$o$,$n$p_confirmed_start,p_confirmed_end,p_response_reason,actor) RETURNING id INTO appointment_id;
  -- VEN-29-AC4a: the completion sends the photos of the finished work that are there.
  IF p_event_kind='vendor_completion_submitted' THEN PERFORM app.b097_send_photos(p_job,'completion'); END IF;
$n$]])
  ) AS v(signature,before_md5,after_md5,edits) LOOP
  fn:=r.signature::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
  IF md5(body)<>r.before_md5 THEN RAISE EXCEPTION 'vendor photos: % changed',r.signature USING ERRCODE='23514'; END IF;
  amended:=body;
  FOR i IN 1..array_length(r.edits,1) LOOP amended:=replace(amended,r.edits[i][1],r.edits[i][2]); END LOOP;
  IF md5(amended)<>r.after_md5 THEN RAISE EXCEPTION 'vendor photos: % patch failed',r.signature USING ERRCODE='23514'; END IF;
  EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);
 END LOOP;
END $patch$;
COMMIT;
