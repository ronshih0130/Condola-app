-- OPR-AC1–AC6. Private two-stage schedule; delivery integration is separate.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

INSERT INTO public.platform_settings(key,value) VALUES
 ('owner_payment_reminders','{"enabled":false,"allowed_org_ids":[],"expires_at":"2027-02-01T07:59:59Z"}'::jsonb)
 ON CONFLICT(key) DO NOTHING;

CREATE TABLE app.owner_payment_reminders (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL,
 report_id uuid NOT NULL,
 payment_id uuid NOT NULL,
 owner_contact_id uuid NOT NULL,
 stage text NOT NULL CHECK(stage IN ('reported','day3')),
 reported_at timestamptz NOT NULL,
 due_at timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','claimed','completed','suppressed')),
 claim_id uuid,
 attempted_at timestamptz,
 retry_after timestamptz,
 completed_at timestamptz,
 reason text,
 UNIQUE(org_id,report_id,stage),
 UNIQUE(org_id,payment_id,stage),
 FOREIGN KEY(org_id,report_id) REFERENCES public.payments(org_id,id) ON DELETE CASCADE,
 FOREIGN KEY(org_id,payment_id) REFERENCES public.payments(org_id,id) ON DELETE CASCADE,
 FOREIGN KEY(org_id,owner_contact_id) REFERENCES public.contacts(org_id,id),
 CHECK(due_at=reported_at+CASE stage WHEN 'reported' THEN interval '0 hours' ELSE interval '72 hours' END),
 CHECK((state='claimed')=(claim_id IS NOT NULL))
);
ALTER TABLE app.owner_payment_reminders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.owner_payment_reminders FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX owner_payment_reminders_due_idx ON app.owner_payment_reminders(org_id,due_at)
 WHERE state='pending';
COMMENT ON TABLE app.owner_payment_reminders IS
 'One logical stage per original report; B117 successors preserve stage identity and elapsed deadline. No delivery or historical backfill.';

CREATE FUNCTION app.owner_payment_reminders_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v jsonb; f jsonb;
BEGIN
 SELECT s.value,o.feature_flags INTO v,f FROM public.organizations o
 JOIN public.platform_settings s ON s.key='owner_payment_reminders' WHERE o.id=p_org;
 IF jsonb_typeof(v->'allowed_org_ids') IS DISTINCT FROM 'array'
    OR jsonb_typeof(v->'expires_at') IS DISTINCT FROM 'string'
    OR v->>'expires_at' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$' THEN RETURN false; END IF;
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(v->'allowed_org_ids') x
   WHERE jsonb_typeof(x)<>'string' OR x#>>'{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN RETURN false; END IF;
 RETURN coalesce(f->'owner_payment_reminders'='true'::jsonb
   AND v->'enabled'='true'::jsonb
   AND jsonb_typeof(v->'allowed_org_ids')='array'
   AND v->'allowed_org_ids' @> jsonb_build_array(p_org::text)
   AND (v->>'expires_at')::timestamptz>clock_timestamp()
   AND clock_timestamp()<'2027-02-01T08:00:00Z'::timestamptz,false);
EXCEPTION WHEN OTHERS THEN RETURN false;
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminders_enabled(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Same current collector authority as B062 (B010's session wrapper cannot
-- be called from a background claim). Check owner membership on local date.
CREATE FUNCTION app.owner_payment_reminder_recipient(p_org uuid,p_payment uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT c.id FROM public.payments p
 JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id AND l.property_id=p.property_id
 JOIN public.properties pr ON pr.org_id=p.org_id AND pr.id=p.property_id AND pr.archived_at IS NULL
 JOIN public.organizations o ON o.id=p.org_id
 CROSS JOIN LATERAL app.m176_lease_collector(p.org_id,p.lease_id) lc
 JOIN public.contacts c ON c.org_id=p.org_id AND c.id=lc.owner_contact_id AND c.is_owner AND c.archived_at IS NULL
 WHERE p.org_id=p_org AND p.id=p_payment AND p.status='submitted' AND p.source='tenant_portal'
   AND NOT p.is_deposit AND lc.collector='owner'
   AND EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=p.org_id
      AND po.property_id=p.property_id AND po.owner_contact_id=c.id
      AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date
      AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date))
$$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_recipient(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.owner_payment_reminder_capture() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE recipient uuid; reported timestamptz;
BEGIN
 IF TG_OP='UPDATE' THEN
   IF NEW.status NOT IN ('submitted','replaced') THEN
     UPDATE app.owner_payment_reminders SET state='suppressed',claim_id=NULL,
       completed_at=clock_timestamp(),reason='report_closed'
     WHERE org_id=NEW.org_id AND payment_id=NEW.id AND state IN ('pending','claimed');
   END IF;
   RETURN NEW;
 END IF;
 IF NEW.source<>'tenant_portal' OR NEW.status<>'submitted' THEN RETURN NEW; END IF;
 IF NEW.replaces_payment_id IS NULL AND NOT app.owner_payment_reminders_enabled(NEW.org_id) THEN RETURN NEW; END IF;
 recipient:=app.owner_payment_reminder_recipient(NEW.org_id,NEW.id);
 IF NEW.replaces_payment_id IS NOT NULL THEN
   -- Preserve the logical stage and any uncertain claim. An old payment ID
   -- can no longer be authorized, and an unresolved outcome is reconciled by ID.
   UPDATE app.owner_payment_reminders SET payment_id=NEW.id,
     state=CASE WHEN owner_contact_id IS DISTINCT FROM recipient AND state IN ('pending','claimed') THEN 'suppressed' ELSE state END,
     claim_id=CASE WHEN owner_contact_id IS DISTINCT FROM recipient THEN NULL ELSE claim_id END,
     completed_at=CASE WHEN owner_contact_id IS DISTINCT FROM recipient AND state IN ('pending','claimed') THEN clock_timestamp() ELSE completed_at END,
     reason=CASE WHEN owner_contact_id IS DISTINCT FROM recipient AND state IN ('pending','claimed') THEN 'collector_changed' ELSE reason END
   WHERE org_id=NEW.org_id AND payment_id=NEW.replaces_payment_id;
   RETURN NEW;
 END IF;
 IF recipient IS NULL OR NOT app.owner_payment_reminders_enabled(NEW.org_id) THEN RETURN NEW; END IF;
 reported:=clock_timestamp();
 INSERT INTO app.owner_payment_reminders(org_id,report_id,payment_id,owner_contact_id,stage,reported_at,due_at)
 VALUES (NEW.org_id,NEW.id,NEW.id,recipient,'reported',reported,reported),
        (NEW.org_id,NEW.id,NEW.id,recipient,'day3',reported,reported+interval '72 hours')
 ON CONFLICT(org_id,report_id,stage) DO NOTHING;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_capture() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER owner_payment_reminder_capture AFTER INSERT OR UPDATE OF status ON public.payments
 FOR EACH ROW EXECUTE FUNCTION app.owner_payment_reminder_capture();

-- Changes to leases.payee_bank_account_id can suppress an outstanding cycle
-- even if the account later switches back. For AC4, current collector and
-- ownership eligibility are rechecked at claim and final delivery authorization.
CREATE FUNCTION app.owner_payment_reminder_collector_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 UPDATE app.owner_payment_reminders q SET state='suppressed',claim_id=NULL,
   completed_at=clock_timestamp(),reason='collector_changed'
 FROM public.payments p
 WHERE p.org_id=NEW.org_id AND p.lease_id=NEW.id AND q.org_id=p.org_id
   AND q.payment_id=p.id AND q.state IN ('pending','claimed')
   AND app.owner_payment_reminder_recipient(q.org_id,q.payment_id) IS DISTINCT FROM q.owner_contact_id;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_collector_changed() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER owner_payment_reminder_collector_changed AFTER UPDATE OF payee_bank_account_id ON public.leases
 FOR EACH ROW WHEN (OLD.payee_bank_account_id IS DISTINCT FROM NEW.payee_bank_account_id)
 EXECUTE FUNCTION app.owner_payment_reminder_collector_changed();

-- Scoped candidate IDs only. Claim independently rechecks every candidate.
CREATE FUNCTION app.owner_payment_reminder_due(p_org uuid,p_limit integer) RETURNS SETOF uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT q.id FROM app.owner_payment_reminders q
 WHERE app.owner_payment_reminders_enabled(p_org) AND q.org_id=p_org
   AND q.state='pending' AND q.due_at<=clock_timestamp()
   AND (q.retry_after IS NULL OR q.retry_after<=clock_timestamp())
 ORDER BY q.due_at,q.id LIMIT least(greatest(coalesce(p_limit,0),0),100)
$$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_due(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_reminder_due(uuid,integer) TO service_role;

-- Claim by trusted service org and stage. Payment lock first (same ordering
-- as lifecycle writes). Contending workers skip; a claimed stage is never
-- automatically resent after timeout because provider outcome may be unknown.
CREATE FUNCTION app.owner_payment_reminder_claim(p_org uuid,p_id uuid)
RETURNS TABLE(stage_id uuid,payment_id uuid,owner_contact_id uuid,stage text,claim_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r app.owner_payment_reminders; now_at timestamptz;
BEGIN
 IF NOT app.owner_payment_reminders_enabled(p_org) THEN RETURN; END IF;
 SELECT * INTO r FROM app.owner_payment_reminders q WHERE q.org_id=p_org AND q.id=p_id;
 IF NOT FOUND THEN RETURN; END IF;
 PERFORM 1 FROM public.payments p WHERE p.org_id=p_org AND p.id=r.payment_id FOR UPDATE SKIP LOCKED;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT * INTO r FROM app.owner_payment_reminders q WHERE q.org_id=p_org AND q.id=p_id AND q.payment_id=r.payment_id FOR UPDATE;
 IF NOT FOUND OR r.state<>'pending' OR NOT app.owner_payment_reminders_enabled(p_org) THEN RETURN; END IF;
 now_at:=clock_timestamp();
 IF app.owner_payment_reminder_recipient(p_org,r.payment_id) IS DISTINCT FROM r.owner_contact_id
    OR (r.stage='reported' AND now_at>=r.reported_at+interval '72 hours') THEN
   UPDATE app.owner_payment_reminders q SET state='suppressed',completed_at=now_at,reason='ineligible_or_stale'
     WHERE q.org_id=p_org AND q.id=p_id;
   RETURN;
 END IF;
 IF now_at<r.due_at OR now_at<r.retry_after THEN RETURN; END IF;
 RETURN QUERY UPDATE app.owner_payment_reminders q SET state='claimed',claim_id=gen_random_uuid(),attempted_at=now_at
 WHERE q.org_id=p_org AND q.id=p_id
 RETURNING q.id,q.payment_id,q.owner_contact_id,q.stage,q.claim_id;
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_claim(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_reminder_claim(uuid,uuid) TO service_role;

CREATE FUNCTION app.owner_payment_reminder_authorized(p_org uuid,p_id uuid,p_payment uuid,p_claim uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.owner_payment_reminders_enabled(p_org) AND EXISTS (
  SELECT 1 FROM app.owner_payment_reminders q WHERE q.org_id=p_org AND q.id=p_id
    AND q.payment_id=p_payment AND q.claim_id=p_claim AND q.state='claimed'
    AND q.attempted_at+interval '5 minutes'>clock_timestamp()
    AND (q.stage='day3' OR clock_timestamp()<q.reported_at+interval '72 hours')
    AND app.owner_payment_reminder_recipient(p_org,p_payment)=q.owner_contact_id)
$$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_authorized(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_reminder_authorized(uuid,uuid,uuid,uuid) TO service_role;

-- Only definite pre-send failure may release a claim. A timeout is not
-- evidence of failure. Keep the stable stage ID for provider reconciliation.
-- 3B must use 'suppressed' for permanent failures (e.g. no LINE binding):
-- 'pre_send_failure' permits retries every 5 minutes without a cap.
CREATE FUNCTION app.owner_payment_reminder_finish(p_org uuid,p_id uuid,p_claim uuid,p_outcome text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF p_outcome IS NULL OR p_outcome NOT IN ('delivered','pre_send_failure','suppressed') THEN RETURN false; END IF;
 UPDATE app.owner_payment_reminders q SET
   state=CASE p_outcome WHEN 'delivered' THEN 'completed' WHEN 'pre_send_failure' THEN 'pending' ELSE 'suppressed' END,
   claim_id=NULL,reason=p_outcome,
   retry_after=CASE WHEN p_outcome='pre_send_failure' THEN clock_timestamp()+interval '5 minutes' END,
   completed_at=CASE WHEN p_outcome<>'pre_send_failure' THEN clock_timestamp() END
 WHERE q.org_id=p_org AND q.id=p_id AND q.claim_id=p_claim AND q.state='claimed';
 RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_finish(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_reminder_finish(uuid,uuid,uuid,text) TO service_role;
COMMIT;
