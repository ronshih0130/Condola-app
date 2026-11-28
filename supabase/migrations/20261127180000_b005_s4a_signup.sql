-- MGT-159 AC1-5/7, MGT-161 AC1; S4-DESIGN-r3 + S4A-AMENDMENTS.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
INSERT INTO public.platform_settings(key,value) VALUES
 ('brand_v3_signup','{"enabled":false,"allowed_org_ids":[]}'::jsonb) ON CONFLICT(key) DO NOTHING;
ALTER TABLE public.organizations ADD COLUMN signup_admission_state text DEFAULT NULL
 CHECK (signup_admission_state IN ('pending','enabled'));
CREATE TABLE app.b005_signup_cohorts (
 user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE RESTRICT,
 created_at timestamptz NOT NULL DEFAULT now(),
 flow text NOT NULL DEFAULT 'company_s4a' CHECK(flow='company_s4a'),
 live_org_id uuid UNIQUE REFERENCES public.organizations(id) ON DELETE RESTRICT
);
CREATE TABLE app.b005_firm_admissions (
 org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE RESTRICT,
 signup_user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE RESTRICT,
 created_at timestamptz NOT NULL DEFAULT now(), enabled_at timestamptz, enable_event_id uuid,
 CHECK ((enabled_at IS NULL) = (enable_event_id IS NULL))
);
CREATE TABLE app.b005_firm_admission_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL REFERENCES app.b005_firm_admissions(org_id) ON DELETE RESTRICT,
 request_id uuid NOT NULL UNIQUE, from_status text, to_status text NOT NULL,
 occurred_at timestamptz NOT NULL DEFAULT now(), executor text NOT NULL,
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
 authorization_ref text NOT NULL CHECK(length(btrim(authorization_ref)) BETWEEN 1 AND 500),
 ac7_evidence_ref text, reviewed_sha text,
 UNIQUE(org_id,id),
 CHECK ((from_status IS NULL AND to_status='pending') OR
        (from_status IS NOT NULL AND from_status='pending' AND to_status='enabled' AND ac7_evidence_ref IS NOT NULL AND reviewed_sha IS NOT NULL AND
         length(btrim(ac7_evidence_ref)) > 0 AND reviewed_sha ~ '^[0-9a-f]{40}$'))
);
CREATE UNIQUE INDEX b005_one_initial_event ON app.b005_firm_admission_events(org_id) WHERE from_status IS NULL;
CREATE UNIQUE INDEX b005_one_enable_event ON app.b005_firm_admission_events(org_id) WHERE to_status='enabled';
ALTER TABLE app.b005_firm_admissions ADD CONSTRAINT b005_enable_event_same_org
 FOREIGN KEY(org_id,enable_event_id) REFERENCES app.b005_firm_admission_events(org_id,id)
 ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE app.b005_signup_cohorts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b005_firm_admissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b005_firm_admission_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b005_signup_cohorts,app.b005_firm_admissions,app.b005_firm_admission_events FROM PUBLIC,anon,authenticated,service_role;

-- Invoker trigger: current_user is the calling definer owner inside the enable function.
-- No session GUC can spoof authorization. B-056 runs the hosted app as the owning
-- login: this is NOT role separation between the runtime and enable-function owner.
-- Only app.b005_enable_firm and the v3 createFirm pending write may change admission,
-- enforced by code ownership plus this owner-context/transition trigger. The owning
-- login can issue SQL directly; the trigger does not authenticate a call site.
CREATE FUNCTION app.b005_protect_admission() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 v_old text;
BEGIN
 IF TG_OP = 'UPDATE' THEN v_old := OLD.signup_admission_state; END IF;
 IF NEW.signup_admission_state IS DISTINCT FROM v_old THEN
  IF current_user <> pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid='app.b005_enable_firm(uuid,uuid,text,text,text,text,boolean)'::regprocedure)) THEN
   RAISE EXCEPTION 'admission owner required' USING ERRCODE='42501';
  END IF;
  IF ((v_old IS NULL AND NEW.signup_admission_state='pending') OR
      (v_old='pending' AND NEW.signup_admission_state='enabled')) IS NOT TRUE THEN
   RAISE EXCEPTION 'invalid admission transition' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER b005_protect_admission BEFORE INSERT OR UPDATE ON public.organizations
 FOR EACH ROW EXECUTE FUNCTION app.b005_protect_admission();

-- Deferred cross-table invariant: no committed pending organization without its complete provenance.
CREATE FUNCTION app.b005_admission_consistent() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 v_orgs uuid[] := ARRAY[]::uuid[];
 v_users uuid[] := ARRAY[]::uuid[];
 v_org uuid;
 v_user uuid;
BEGIN
 -- At most OLD/NEW keys plus their indexed counterpart lookups, never a table scan.
 IF TG_TABLE_NAME = 'organizations' THEN
  IF TG_OP <> 'INSERT' THEN v_orgs := array_append(v_orgs,OLD.id); END IF;
  IF TG_OP <> 'DELETE' THEN v_orgs := array_append(v_orgs,NEW.id); END IF;
 ELSIF TG_TABLE_NAME = 'b005_signup_cohorts' THEN
  IF TG_OP <> 'INSERT' THEN
   v_orgs := array_append(v_orgs,OLD.live_org_id); v_users := array_append(v_users,OLD.user_id);
  END IF;
  IF TG_OP <> 'DELETE' THEN
   v_orgs := array_append(v_orgs,NEW.live_org_id); v_users := array_append(v_users,NEW.user_id);
  END IF;
 ELSIF TG_TABLE_NAME = 'b005_firm_admissions' THEN
  IF TG_OP <> 'INSERT' THEN
   v_orgs := array_append(v_orgs,OLD.org_id); v_users := array_append(v_users,OLD.signup_user_id);
  END IF;
  IF TG_OP <> 'DELETE' THEN
   v_orgs := array_append(v_orgs,NEW.org_id); v_users := array_append(v_users,NEW.signup_user_id);
  END IF;
 ELSE -- admission events
  IF TG_OP <> 'INSERT' THEN v_orgs := array_append(v_orgs,OLD.org_id); END IF;
  IF TG_OP <> 'DELETE' THEN v_orgs := array_append(v_orgs,NEW.org_id); END IF;
 END IF;
 FOREACH v_user IN ARRAY v_users LOOP
  v_orgs := array_append(v_orgs,(SELECT live_org_id FROM app.b005_signup_cohorts WHERE user_id=v_user));
  v_orgs := array_append(v_orgs,(SELECT org_id FROM app.b005_firm_admissions WHERE signup_user_id=v_user));
 END LOOP;
 FOREACH v_org IN ARRAY v_orgs LOOP
  IF v_org IS NULL THEN CONTINUE; END IF;
  IF EXISTS (
   SELECT 1 FROM (SELECT v_org AS id) target
   LEFT JOIN public.organizations o ON o.id=target.id
   LEFT JOIN app.b005_signup_cohorts c ON c.live_org_id=target.id
   LEFT JOIN app.b005_firm_admissions a ON a.org_id=target.id
   -- Sandbox admission is always resolved through its live parent by B-056.
   WHERE o.environment IS DISTINCT FROM 'sandbox'
    AND (o.signup_admission_state IS NOT NULL OR c.live_org_id IS NOT NULL OR a.org_id IS NOT NULL)
    AND (o.id IS NULL OR o.environment <> 'live' OR o.signup_admission_state IS NULL
     OR c.user_id IS NULL OR a.org_id IS NULL OR a.signup_user_id IS DISTINCT FROM c.user_id
     OR NOT EXISTS (SELECT 1 FROM app.b005_firm_admission_events e WHERE e.org_id=target.id AND e.from_status IS NULL AND e.to_status='pending')
     OR (o.signup_admission_state='pending' AND a.enable_event_id IS NOT NULL)
     OR (o.signup_admission_state='enabled' AND (a.enabled_at IS NULL OR NOT EXISTS (
       SELECT 1 FROM app.b005_firm_admission_events e WHERE e.id=a.enable_event_id AND e.org_id=target.id AND e.to_status='enabled'))))
  ) THEN RAISE EXCEPTION 'inconsistent signup admission' USING ERRCODE='23514'; END IF;
 END LOOP;
 RETURN NULL;
END $$;
-- WHEN is evaluated before queueing: legacy NULL-state writes must leave no
-- deferred org event behind (backfills may ALTER organizations in the same tx).
-- The check reads org id, environment and admission state, not org live_org_id.
-- All updates with admission state, including id/environment changes, are covered;
-- state removal is covered by IS DISTINCT FROM even when NEW state is NULL.
CREATE CONSTRAINT TRIGGER b005_org_pair_insert AFTER INSERT ON public.organizations
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (NEW.signup_admission_state IS NOT NULL)
 EXECUTE FUNCTION app.b005_admission_consistent();
CREATE CONSTRAINT TRIGGER b005_org_pair_update AFTER UPDATE ON public.organizations
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (OLD.signup_admission_state IS DISTINCT FROM NEW.signup_admission_state
       OR NEW.signup_admission_state IS NOT NULL)
 EXECUTE FUNCTION app.b005_admission_consistent();
CREATE CONSTRAINT TRIGGER b005_org_pair_delete AFTER DELETE ON public.organizations
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (OLD.signup_admission_state IS NOT NULL)
 EXECUTE FUNCTION app.b005_admission_consistent();
CREATE CONSTRAINT TRIGGER b005_cohort_pair AFTER INSERT OR UPDATE OR DELETE ON app.b005_signup_cohorts
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.b005_admission_consistent();
CREATE CONSTRAINT TRIGGER b005_admission_pair AFTER INSERT OR UPDATE OR DELETE ON app.b005_firm_admissions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.b005_admission_consistent();
CREATE CONSTRAINT TRIGGER b005_event_pair AFTER INSERT OR UPDATE OR DELETE ON app.b005_firm_admission_events
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.b005_admission_consistent();
CREATE FUNCTION app.b005_event_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN RAISE EXCEPTION 'admission events are append only' USING ERRCODE='42501'; END $$;
CREATE TRIGGER b005_event_immutable BEFORE UPDATE OR DELETE ON app.b005_firm_admission_events
 FOR EACH ROW EXECUTE FUNCTION app.b005_event_immutable();

CREATE FUNCTION app.b005_enable_firm(p_org uuid,p_request uuid,p_reason text,p_authorization text,p_ac7 text,p_sha text,p_apply boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_state text; v_event uuid; v_prior app.b005_firm_admission_events%ROWTYPE; v_user uuid;
BEGIN
 IF p_org IS NULL OR p_request IS NULL OR coalesce(length(btrim(p_reason)),0) NOT BETWEEN 1 AND 500
 OR coalesce(length(btrim(p_authorization)),0) NOT BETWEEN 1 AND 500
 OR coalesce(length(btrim(p_ac7)),0) NOT BETWEEN 1 AND 500 OR coalesce(p_sha,'') !~ '^[0-9a-f]{40}$' THEN
  RAISE EXCEPTION 'named reason, Ron words, AC7 and reviewed SHA required' USING ERRCODE='22023';
 END IF;
 SELECT signup_admission_state INTO v_state FROM public.organizations WHERE id=p_org AND environment='live' FOR UPDATE;
 IF v_state IS NULL THEN RAISE EXCEPTION 'not a signup firm' USING ERRCODE='22023'; END IF;
 SELECT signup_user_id,enable_event_id INTO v_user,v_event FROM app.b005_firm_admissions WHERE org_id=p_org FOR UPDATE;
 IF v_user IS NULL OR NOT EXISTS(SELECT 1 FROM app.b005_signup_cohorts WHERE user_id=v_user AND live_org_id=p_org)
 OR NOT EXISTS(SELECT 1 FROM app.b005_firm_admission_events WHERE org_id=p_org AND from_status IS NULL)
 OR NOT EXISTS(SELECT 1 FROM public.organizations WHERE live_org_id=p_org AND environment='sandbox') THEN
  RAISE EXCEPTION 'incomplete signup provenance' USING ERRCODE='23514';
 END IF;
 SELECT * INTO v_prior FROM app.b005_firm_admission_events WHERE request_id=p_request;
 IF FOUND THEN
  IF v_prior.org_id<>p_org OR v_prior.to_status<>'enabled' OR v_prior.reason<>p_reason
    OR v_prior.authorization_ref<>p_authorization OR v_prior.ac7_evidence_ref IS DISTINCT FROM p_ac7
    OR v_prior.reviewed_sha IS DISTINCT FROM p_sha THEN RAISE EXCEPTION 'request conflict' USING ERRCODE='22023'; END IF;
  RETURN jsonb_build_object('orgId',p_org,'status',v_state,'eventId',v_prior.id);
 END IF;
 IF v_state='enabled' THEN RETURN jsonb_build_object('orgId',p_org,'status',v_state,'eventId',v_event); END IF;
 IF NOT coalesce(p_apply,false) THEN RETURN jsonb_build_object('orgId',p_org,'status',v_state,'dryRun',true); END IF;
 INSERT INTO app.b005_firm_admission_events(org_id,request_id,from_status,to_status,executor,reason,authorization_ref,ac7_evidence_ref,reviewed_sha)
 VALUES(p_org,p_request,'pending','enabled',session_user,p_reason,p_authorization,p_ac7,p_sha) RETURNING id INTO v_event;
 UPDATE app.b005_firm_admissions SET enabled_at=now(),enable_event_id=v_event WHERE org_id=p_org;
 UPDATE public.organizations SET signup_admission_state='enabled' WHERE id=p_org;
 RETURN jsonb_build_object('orgId',p_org,'status','enabled','eventId',v_event);
END $$;
REVOKE ALL ON FUNCTION app.b005_enable_firm(uuid,uuid,text,text,text,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION app.b005_protect_admission(),app.b005_admission_consistent(),app.b005_event_immutable() FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b056_member_paused(p_org uuid, p_user uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org  uuid;
  v_admission text;
  v_ends timestamptz;
  v_paid text;
  v_kept uuid;
BEGIN
  IF p_org IS NULL OR p_user IS NULL THEN
    RETURN false;
  END IF;
  SELECT CASE WHEN o.environment = 'sandbox' THEN o.live_org_id ELSE o.id END,
         o.signup_admission_state INTO v_org, v_admission
    FROM public.organizations o WHERE o.id = p_org;
  IF v_org IS DISTINCT FROM p_org THEN
    SELECT o.signup_admission_state INTO v_admission FROM public.organizations o WHERE o.id = v_org;
  END IF;
  IF v_admission = 'pending' THEN RETURN true; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_settings f
                  WHERE f.key = 'pricing_trial' AND f.value->'enabled' = 'true'::jsonb) THEN
    RETURN false;
  END IF;
  IF v_org IS NULL OR NOT app.b056_enabled(v_org) THEN
    RETURN false;
  END IF;
  SELECT t.trial_ends_at, t.paid_plan, t.kept_member_id
    INTO v_ends, v_paid, v_kept
    FROM app.b056_org_trials t WHERE t.org_id = v_org;
  -- No trial, a paid plan, or still before 00:00 Taipei of the end date: not paused.
  IF v_ends IS NULL OR v_paid IS NOT NULL OR clock_timestamp() < v_ends THEN
    RETURN false;
  END IF;
  IF v_kept IS NULL THEN
    SELECT m.id INTO v_kept FROM public.org_members m
     WHERE m.org_id = v_org AND m.role = 'admin' AND m.status = 'active'
     ORDER BY m.created_at, m.id LIMIT 1;
  END IF;
  RETURN NOT EXISTS (SELECT 1 FROM public.org_members m
                      WHERE m.id = v_kept AND m.org_id = v_org AND m.user_id = p_user);
END $$;

COMMIT;
