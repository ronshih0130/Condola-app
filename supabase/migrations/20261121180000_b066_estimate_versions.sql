-- B-066 / VF-2 (estimate versions; VEN-19-AC2, AC4, AC8, AC10, AC11, AC12; MGT-123-AC1, AC6, AC7). Design note r3.1,
-- Codex r4 PASS. Reader changes in place: three CREATE OR REPLACE FUNCTIONs, each an exact copy of its only
-- definition plus enumerated additions (src/server/b066-estimate-versions.test.ts removes each exactly once
-- and compares the rest byte for byte). Same signatures, return type, owner, SECURITY DEFINER, search_path and
-- grants (restated verbatim). No table, column, constraint, policy, trigger, grant, flag seed or data change.
--  * app.b026_vendor_estimate_context (from 20261106190000:185-204): adds 'timezone' and 'versions' (this vendor
--    job's own versions only; per-job number; no threshold, owner identity, ticket-level number or decided_by;
--    the owner's reason only on a returned head, VEN-19-AC11).
--  * app.b026_manager_estimates (from 20261106190000:206-241): adds 'submittedAt', 'timezone', 'jobVersionNo',
--    'vendorJobId' and 'vendorName' per row (MGT-123-AC1, AC6).
--  * app.b105_vendor_case (from 20261116160000:78-115): adds one variable, one logic block and the key 'estimate'
--    (this job's own latest version on an open case; NULL when closed, EST off or none; 'workAllowed' is
--    app.b013_dispatch_allowed, the work guard's own predicate).
-- New aliases never reuse a declared variable, parameter or existing alias (design note section 2.0).
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE OR REPLACE FUNCTION app.b026_vendor_estimate_context(p_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE j public.repair_vendor_jobs; result jsonb;
BEGIN
 SELECT * INTO j FROM public.repair_vendor_jobs WHERE token_hash=p_hash;
 IF NOT FOUND OR NOT app.b026_estimates_enabled(j.org_id) THEN RETURN NULL; END IF;
 j:=app.b026_estimate_job(p_hash);
 SELECT jsonb_build_object('headId',h.current_version_id,'currency',btrim(p.currency::text),
 'minorUnit',r.minor_unit,'photos',coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id))
 FROM public.ticket_attachments a WHERE a.org_id=j.org_id AND a.ticket_id=j.ticket_id
 AND a.vendor_job_id=j.id AND NOT a.is_internal),'[]'::jsonb),'timezone',p.timezone,
 'versions',(SELECT coalesce(jsonb_agg(jsonb_build_object('jobVersionNo',(SELECT count(*) FROM app.b026_vendor_estimates xb2 JOIN app.b013_estimate_versions xv2 ON xv2.id=xb2.version_id WHERE xb2.vendor_job_id=xb.vendor_job_id AND xv2.org_id=xv.org_id AND xv2.ticket_id=xv.ticket_id AND xv2.version_no<=xv.version_no)::text,
 'amountMinor',xv.amount_minor::text,'currency',btrim(xv.currency::text),'minorUnit',xv.minor_unit,
 'workScope',xv.work_scope,'submittedAt',xv.submitted_at,'isCurrent',xh.current_version_id=xv.id,
 'state',CASE WHEN xh.current_version_id<>xv.id THEN 'superseded' WHEN xd.decision IS NOT NULL THEN xd.decision
 WHEN xv.requires_owner_decision THEN 'pending_approval' ELSE 'policy_qualified' END,
 'returnReason',CASE WHEN xh.current_version_id=xv.id AND xd.decision IN ('rejected','more_information') THEN xd.reason END)
 ORDER BY xv.version_no DESC),'[]'::jsonb)
 FROM app.b026_vendor_estimates xb JOIN app.b013_estimate_versions xv ON xv.id=xb.version_id
 JOIN app.b013_estimate_heads xh ON xh.org_id=xv.org_id AND xh.ticket_id=xv.ticket_id
 LEFT JOIN app.b013_estimate_decisions xd ON xd.org_id=xv.org_id AND xd.version_id=xv.id
 WHERE xb.vendor_job_id=j.id AND xv.org_id=j.org_id AND xv.ticket_id=j.ticket_id)) INTO result
 FROM public.maintenance_tickets t JOIN public.properties p ON p.id=t.property_id AND p.org_id=t.org_id
 JOIN public.organizations o ON o.id=t.org_id
 JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency
 LEFT JOIN app.b013_estimate_heads h ON h.org_id=t.org_id AND h.ticket_id=t.id
 WHERE t.org_id=j.org_id AND t.id=j.ticket_id AND p.archived_at IS NULL;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.b026_vendor_estimate_context(text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b026_vendor_estimate_context(text) TO service_role;

CREATE OR REPLACE FUNCTION app.b026_manager_estimates(p_org uuid,p_live uuid,p_env text,p_session uuid,p_ticket uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE result jsonb; actor_scope record;
BEGIN
 -- Preserve the B-013 scope/session/member contract without executing its
 -- complete estimate-history reader, including for direct OFF-path calls.
 IF NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id=p_live AND live.environment='live' AND live.live_org_id IS NULL
  WHERE o.id=p_org AND o.environment::text=p_env AND
   ((p_env='live' AND o.id=p_live AND o.live_org_id IS NULL)
    OR (p_env='sandbox' AND o.live_org_id=p_live))
 ) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT * INTO actor_scope FROM app.b013_actor(p_org,p_session);
 IF actor_scope.member_role IS NULL OR actor_scope.member_role NOT IN ('admin','manager') THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.maintenance_tickets WHERE id=p_ticket AND org_id=p_org) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT app.b026_estimates_enabled(p_org) THEN RETURN '[]'; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('versionId',v.id,'versionNo',v.version_no::text,
 'amountMinor',v.amount_minor::text,'currency',btrim(v.currency::text),'minorUnit',v.minor_unit,
 'workScope',v.work_scope,'isCurrent',h.current_version_id=v.id,
 'state',CASE WHEN h.current_version_id<>v.id THEN 'superseded' WHEN d.decision IS NOT NULL THEN d.decision
 WHEN v.requires_owner_decision THEN 'pending_approval' ELSE 'policy_qualified' END,
 'photos',coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id))
 FROM jsonb_array_elements(v.evidence_snapshot) e JOIN public.ticket_attachments a ON a.id::text=e->>'id'
 WHERE a.org_id=v.org_id AND a.ticket_id=v.ticket_id AND a.vendor_job_id=b.vendor_job_id
 AND NOT a.is_internal),'[]'::jsonb),'submittedAt',v.submitted_at,
 'timezone',(SELECT mp.timezone FROM public.properties mp WHERE mp.org_id=v.org_id AND mp.id=v.property_id),
 'jobVersionNo',(SELECT count(*) FROM app.b026_vendor_estimates mb2 JOIN app.b013_estimate_versions mv2 ON mv2.id=mb2.version_id WHERE mb2.vendor_job_id=b.vendor_job_id AND mv2.org_id=v.org_id AND mv2.ticket_id=v.ticket_id AND mv2.version_no<=v.version_no)::text,
 'vendorJobId',b.vendor_job_id,'vendorName',(SELECT mj.vendor_name FROM public.repair_vendor_jobs mj
 WHERE mj.id=b.vendor_job_id AND mj.org_id=v.org_id)) ORDER BY v.version_no DESC),'[]'::jsonb) INTO result
 FROM app.b026_vendor_estimates b JOIN app.b013_estimate_versions v ON v.id=b.version_id
 JOIN app.b013_estimate_heads h ON h.org_id=v.org_id AND h.ticket_id=v.ticket_id
 LEFT JOIN app.b013_estimate_decisions d ON d.org_id=v.org_id AND d.version_id=v.id
 WHERE v.org_id=p_org AND v.ticket_id=p_ticket;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.b026_manager_estimates(uuid,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b026_manager_estimates(uuid,uuid,text,uuid,uuid) TO service_role;

CREATE OR REPLACE FUNCTION app.b105_vendor_case(p_token_hash text,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE j public.repair_vendor_jobs; t public.maintenance_tickets;
 d app.b105_vendor_job_decisions; head uuid; v app.b013_estimate_versions;
 closed boolean; wait_version bigint; photos jsonb; company text; est jsonb;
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
 RETURN jsonb_build_object('company',coalesce(company,''),'closed',closed,
  'decision',d.decision,'agreedCompletionOn',d.agreed_completion_on,'scheduledOn',t.scheduled_on,
  'ownerWaitVersion',wait_version,'estimates',coalesce(app.b026_estimates_enabled(j.org_id),false),'photos',photos,'estimate',est);
END $$;
REVOKE ALL ON FUNCTION app.b105_vendor_case(text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b105_vendor_case(text,boolean) TO service_role;
COMMIT;
