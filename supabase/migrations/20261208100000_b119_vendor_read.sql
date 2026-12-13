-- B-119 B4 (MGT-152-AC4): the vendor page learns that the company recorded its acceptance (only the date).
-- Replaces app.b105_vendor_case (latest body: 20261121180000_b066_estimate_versions.sql); the change is the
-- `proxy` key, present only while a staff-proxy acceptance is in force. 0 outbound.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $b119_read_preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b105_vendor_case(text,boolean)'::regprocedure)
  IS DISTINCT FROM 'd4637e715e3d5b66f87a2ec09cd393e8' THEN RAISE EXCEPTION 'B119 B4 preflight: app.b105_vendor_case changed' USING ERRCODE='23514'; END IF;
END $b119_read_preflight$;

CREATE OR REPLACE FUNCTION app.b105_vendor_case(p_token_hash text,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE j public.repair_vendor_jobs; t public.maintenance_tickets;
 d app.b105_vendor_job_decisions; head uuid; v app.b013_estimate_versions;
 closed boolean; wait_version bigint; photos jsonb; company text; est jsonb; proxy_on text;
BEGIN
 j:=app.b105_read_job(p_token_hash,p_env_v2);
 IF j.id IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO t FROM public.maintenance_tickets WHERE org_id=j.org_id AND id=j.ticket_id;
 closed:=t.status::text NOT IN ('open','triaged','assigned','in_progress','on_hold','resolved');
 SELECT * INTO d FROM app.b105_vendor_job_decisions WHERE vendor_job_id=j.id AND org_id=j.org_id;
 SELECT o.name INTO company FROM public.organizations o WHERE o.id=j.org_id;
 -- GS-26: the current estimate needs the owner and is undecided (R3: not under an emergency authorisation).
 IF NOT closed AND d.decision='accepted' AND app.b013_approvals_enabled(j.org_id) THEN
  SELECT h.current_version_id INTO head FROM app.b013_estimate_heads h WHERE h.org_id=t.org_id AND h.ticket_id=t.id;
  SELECT * INTO v FROM app.b013_estimate_versions x WHERE x.org_id=t.org_id AND x.ticket_id=t.id AND x.id=head;
  IF v.id IS NOT NULL AND v.requires_owner_decision
   AND NOT EXISTS(SELECT 1 FROM app.b013_estimate_decisions x WHERE x.org_id=v.org_id AND x.ticket_id=v.ticket_id AND x.version_id=v.id)
   AND NOT EXISTS(SELECT 1 FROM app.b013_repair_emergencies x WHERE x.org_id=v.org_id AND x.ticket_id=v.ticket_id AND x.version_id=v.id)
  THEN wait_version:=v.version_no; END IF;
 END IF;
 -- This vendor job's own uploads only. Uploads through this case always carry their set (atomic attach);
 -- a NULL phase can only be a pre-B-105 V-TOKEN upload, which GS-27 counts as 處理後.
 -- viewable mirrors the existing byte route: own uploads while open, otherwise only staff-shared photos.
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',a.id,'name',f.file_name,
   'phase',CASE WHEN a.phase='before' THEN 'before' ELSE 'after' END,
   'viewable',NOT closed OR EXISTS(SELECT 1 FROM public.repair_vendor_job_shared_photos s
     WHERE s.org_id=a.org_id AND s.job_id=j.id AND s.attachment_id=a.id))
   ORDER BY a.created_at,a.id),'[]'::jsonb) INTO photos
 FROM public.ticket_attachments a JOIN public.files f ON f.id=a.file_id AND f.org_id=a.org_id
 WHERE a.org_id=t.org_id AND a.ticket_id=t.id AND a.vendor_job_id=j.id AND NOT a.is_internal
  AND (a.phase IS NULL OR a.phase IN ('before','after'));
 -- B-066: this job's own latest estimate version (open cases only; NULL when closed, EST off or none).
 IF NOT closed AND app.b026_estimates_enabled(j.org_id) THEN
  SELECT jsonb_build_object('jobVersionNo',(SELECT count(*) FROM app.b026_vendor_estimates eb2 JOIN app.b013_estimate_versions ev2 ON ev2.id=eb2.version_id WHERE eb2.vendor_job_id=eb.vendor_job_id AND ev2.org_id=ev.org_id AND ev2.ticket_id=ev.ticket_id AND ev2.version_no<=ev.version_no)::text,
   'isCurrent',eh.current_version_id=ev.id,
   'state',CASE WHEN eh.current_version_id<>ev.id THEN 'superseded' WHEN ed.decision IS NOT NULL THEN ed.decision
 WHEN ev.requires_owner_decision THEN 'pending_approval' ELSE 'policy_qualified' END,
   'amountMinor',ev.amount_minor::text,'currency',btrim(ev.currency::text),'minorUnit',ev.minor_unit,
   'submittedAt',ev.submitted_at,
   'timezone',(SELECT ep.timezone FROM public.properties ep WHERE ep.org_id=ev.org_id AND ep.id=ev.property_id),
   'returnReason',CASE WHEN eh.current_version_id=ev.id AND ed.decision IN ('rejected','more_information') THEN ed.reason END,
   'workAllowed',coalesce(app.b013_dispatch_allowed(ev.org_id,ev.id),false)) INTO est
  FROM app.b026_vendor_estimates eb JOIN app.b013_estimate_versions ev ON ev.id=eb.version_id
  JOIN app.b013_estimate_heads eh ON eh.org_id=ev.org_id AND eh.ticket_id=ev.ticket_id
  LEFT JOIN app.b013_estimate_decisions ed ON ed.org_id=ev.org_id AND ed.version_id=ev.id
  WHERE eb.vendor_job_id=j.id AND ev.org_id=j.org_id AND ev.ticket_id=j.ticket_id
  ORDER BY ev.version_no DESC LIMIT 1;
 END IF;
 -- B-119 B4 (MGT-152-AC4): a staff-proxy acceptance still in force adds only its company-local date; no recorder,
 -- source, note or file reaches the vendor. Absent otherwise, so every other read is byte-identical to before.
 IF NOT closed AND d.decision='accepted' AND d.acceptance_origin='staff_proxy' AND d.superseded_at IS NULL THEN
  -- The property's timezone, as the B-120 notice for the same event (Gemini B4 MINOR 1).
  SELECT to_char(e.recorded_at AT TIME ZONE p.timezone,'YYYY-MM-DD') INTO proxy_on
  FROM app.b119_vendor_acceptance_events e JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
  WHERE e.org_id=j.org_id AND e.id=d.proxy_event_id AND e.vendor_job_id=j.id AND e.kind='staff_proxy_accepted';
 END IF;
 RETURN jsonb_build_object('company',coalesce(company,''),'closed',closed,
  'decision',d.decision,'agreedCompletionOn',d.agreed_completion_on,'scheduledOn',t.scheduled_on,
  'ownerWaitVersion',wait_version,'estimates',coalesce(app.b026_estimates_enabled(j.org_id),false),'photos',photos,'estimate',est)
  || CASE WHEN proxy_on IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('proxy',jsonb_build_object('recordedOn',proxy_on)) END;
END $$;
REVOKE ALL ON FUNCTION app.b105_vendor_case(text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b105_vendor_case(text,boolean) TO service_role;
COMMIT;
