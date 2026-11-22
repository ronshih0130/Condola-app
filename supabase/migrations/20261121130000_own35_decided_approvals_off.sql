-- OWN-35-AC4 (Brand 3.0 Round 9, LPQ-20 = A; Ron 2026-11-21 「A」, story 「核准」; DECISIONS 2026-11-21 round 9).
-- With repair approvals OFF for the company, 核准紀錄 still lists the owner's OWN past decisions read only and opens
-- their read-only view; with none, the page shows the company sentence. The list result gains 'approvals' (the
-- current app.b013_approvals_enabled) so the page can tell the two empty states apart.
-- Changes exactly two objects, both CREATE OR REPLACE with the same signature, owner, SECURITY DEFINER,
-- search_path and grants: app.b093_owner_decided (approvals short-circuit removed; 'approvals' added to the result)
-- and app.b093_owner_decided_ticket (approvals short-circuit removed). Admission is unchanged: selected env/live
-- tuple, app.b013_actor, the org-local current property-owner predicate, and decider = this actor. Other owners'
-- and other companies' records stay 42501 / NULL (OWN-35-AC3). No table, policy, grant, flag or data change.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE OR REPLACE FUNCTION app.b093_owner_decided(p_org uuid,p_live uuid,p_env text,p_session uuid,
 p_after jsonb DEFAULT NULL,p_limit integer DEFAULT 20)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a record; page_limit integer:=greatest(1,least(50,coalesce(p_limit,20)));
 cursor_at timestamptz; cursor_id uuid; result jsonb;
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
   OR current_setting('app.env',true) IS DISTINCT FROM p_env
   OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id=p_live AND live.environment='live' AND live.live_org_id IS NULL
  WHERE o.id=p_org AND o.environment::text=p_env AND
   ((p_env='live' AND o.id=p_live AND o.live_org_id IS NULL)
    OR (p_env='sandbox' AND o.live_org_id=p_live))
 ) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT * INTO a FROM app.b013_actor(p_org,p_session);
 IF p_after IS NOT NULL THEN
  IF jsonb_typeof(p_after)<>'object' OR NOT p_after ?& ARRAY['decidedAt','versionId']
    OR p_after - ARRAY['decidedAt','versionId'] <> '{}'::jsonb
    OR jsonb_typeof(p_after->'decidedAt') IS DISTINCT FROM 'string'
    OR jsonb_typeof(p_after->'versionId') IS DISTINCT FROM 'string' THEN
   RAISE EXCEPTION 'Invalid decided cursor' USING ERRCODE='22023'; END IF;
  BEGIN
   cursor_at:=(p_after->>'decidedAt')::timestamptz; cursor_id:=(p_after->>'versionId')::uuid;
  EXCEPTION WHEN data_exception THEN
   RAISE EXCEPTION 'Invalid decided cursor' USING ERRCODE='22023';
  END;
  IF NOT isfinite(cursor_at) THEN RAISE EXCEPTION 'Invalid decided cursor' USING ERRCODE='22023'; END IF;
 END IF;
 -- OWN-35-AC4 (LPQ-20 = A): approvals OFF no longer hides the owner's own past decisions; the page is told the state.
 WITH decided AS MATERIALIZED (
  SELECT v.id version_id,v.ticket_id,v.currency,v.minor_unit,v.amount_minor,d.decision,d.decided_at,
   (d.decided_at AT TIME ZONE org.timezone)::date decided_on,pr.name property,t.title item,
   row_number() OVER (ORDER BY d.decided_at DESC,v.id DESC) rn
  FROM app.b013_estimate_versions v
  JOIN app.b013_estimate_decisions d ON d.org_id=v.org_id AND d.ticket_id=v.ticket_id AND d.version_id=v.id
  JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id AND t.property_id=v.property_id
  JOIN public.properties pr ON pr.org_id=v.org_id AND pr.id=v.property_id
  JOIN public.organizations org ON org.id=v.org_id
  WHERE v.org_id=p_org AND v.designated_principal_id=a.actor AND d.decided_by=a.actor
   AND EXISTS (
   SELECT 1 FROM public.property_owners po
   JOIN public.contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
   JOIN public.organizations o ON o.id=po.org_id
   WHERE po.org_id=v.org_id AND po.property_id=v.property_id
    AND c.user_id=a.actor AND c.is_owner AND c.archived_at IS NULL
    AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
    AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)
  )
   AND (p_after IS NULL OR (d.decided_at,v.id) < (cursor_at,cursor_id))
  ORDER BY d.decided_at DESC,v.id DESC
  LIMIT page_limit+1
 )
 SELECT jsonb_build_object(
  'rows',coalesce((SELECT jsonb_agg(jsonb_build_object('ticketId',x.ticket_id,'versionId',x.version_id,
     'property',x.property,'item',x.item,'currency',btrim(x.currency::text),'minorUnit',x.minor_unit,
     'amountMinor',x.amount_minor::text,'decision',x.decision,'decidedAt',x.decided_at,
     'decidedOn',x.decided_on::text) ORDER BY x.rn) FROM decided x WHERE x.rn<=page_limit),'[]'::jsonb),
  'next',CASE WHEN EXISTS (SELECT 1 FROM decided x WHERE x.rn>page_limit) THEN
   (SELECT jsonb_build_object('decidedAt',x.decided_at,'versionId',x.version_id) FROM decided x WHERE x.rn=page_limit) END,
  'approvals',app.b013_approvals_enabled(p_org))
 INTO result;
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION app.b093_owner_decided_ticket(p_org uuid,p_live uuid,p_env text,p_session uuid,p_ticket uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a record; result jsonb;
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
   OR current_setting('app.env',true) IS DISTINCT FROM p_env
   OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id=p_live AND live.environment='live' AND live.live_org_id IS NULL
  WHERE o.id=p_org AND o.environment::text=p_env AND
   ((p_env='live' AND o.id=p_live AND o.live_org_id IS NULL)
    OR (p_env='sandbox' AND o.live_org_id=p_live))
 ) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT * INTO a FROM app.b013_actor(p_org,p_session);
 IF p_ticket IS NULL THEN RAISE EXCEPTION 'Invalid decided ticket' USING ERRCODE='22023'; END IF;
 -- OWN-35-AC4: approvals OFF still shows the owner's own decided ticket read only (OWN-35-AC2); admission unchanged.
 SELECT jsonb_build_object('ticketId',t.id,'property',pr.name,'item',t.title,'status',t.status::text,
   'versions',jsonb_agg(jsonb_build_object('versionId',v.id,'versionNo',v.version_no::text,
     'currency',btrim(v.currency::text),'minorUnit',v.minor_unit,'amountMinor',v.amount_minor::text,
     'workScope',v.work_scope,'decision',d.decision,'reason',d.reason,'decidedAt',d.decided_at,
     'decidedOn',(d.decided_at AT TIME ZONE org.timezone)::date::text) ORDER BY v.version_no DESC))
 INTO result
 FROM app.b013_estimate_versions v
 JOIN app.b013_estimate_decisions d ON d.org_id=v.org_id AND d.ticket_id=v.ticket_id AND d.version_id=v.id
 JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id AND t.property_id=v.property_id
 JOIN public.properties pr ON pr.org_id=v.org_id AND pr.id=v.property_id
 JOIN public.organizations org ON org.id=v.org_id
 WHERE v.org_id=p_org AND v.ticket_id=p_ticket AND v.designated_principal_id=a.actor AND d.decided_by=a.actor
  AND EXISTS (
   SELECT 1 FROM public.property_owners po
   JOIN public.contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
   JOIN public.organizations o ON o.id=po.org_id
   WHERE po.org_id=v.org_id AND po.property_id=v.property_id
    AND c.user_id=a.actor AND c.is_owner AND c.archived_at IS NULL
    AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
    AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)
  )
 GROUP BY t.id,pr.name,t.title,t.status;
 RETURN result;
END $$;

COMMIT;
