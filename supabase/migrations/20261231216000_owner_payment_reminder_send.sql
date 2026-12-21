-- OPR-AC1–AC6, PLT-55-AC3, RD-08: the LINE-only B-137 owner reminder lane.
-- Keep the 3A schedule private. Use the same B-033 channel and org budget
-- counters as every other push, without manufacturing an inbox notification
-- or a B-033 reservation that could enqueue Email on expiry.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.owner_payment_reminder_finish(uuid,uuid,uuid,text)'::regprocedure)
   IS DISTINCT FROM '2e1049ec7788bca9b21d9af9ef4bd7a3' THEN
  RAISE EXCEPTION 'owner reminder send preflight: finish changed' USING ERRCODE='23514';
 END IF;
END $preflight$;

-- A quota hold belongs to the attempt, even if a payment decision suppresses
-- the stage between provider submission and settlement. No destination data.
ALTER TABLE app.owner_payment_reminders
 ADD COLUMN line_quota_claim_id uuid,
 ADD COLUMN line_quota_channel_id uuid,
 ADD COLUMN line_quota_month date,
 ADD COLUMN line_quota_unknown boolean NOT NULL DEFAULT false,
 ADD CONSTRAINT owner_payment_reminder_line_quota_check CHECK (
  num_nonnulls(line_quota_claim_id,line_quota_channel_id,line_quota_month) IN (0,3)
  AND (line_quota_claim_id IS NULL OR attempted_at IS NOT NULL)
  AND (NOT line_quota_unknown OR line_quota_claim_id IS NOT NULL)) NOT VALID;
CREATE INDEX owner_payment_reminder_line_hold_idx ON app.owner_payment_reminders(org_id,attempted_at,id)
 WHERE line_quota_claim_id IS NOT NULL;

CREATE FUNCTION app.owner_payment_reminder_line_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF app.owner_payment_reminders_enabled(p_org) IS NOT TRUE THEN RETURN false; END IF;
 RETURN app.b033_push_enabled(p_org) IS TRUE
  AND app.b033_portal_enabled(p_org,'owner') IS TRUE
  AND app.b062_ready(p_org) IS TRUE
  AND app.b120_brand(p_org,current_setting('app.b120_env_v2',true)='true') IS TRUE
  AND EXISTS(SELECT 1 FROM public.organizations WHERE id=p_org AND environment='live');
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_line_enabled(uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.owner_payment_reminder_line_due(p_org uuid,p_limit integer) RETURNS SETOF uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_limit integer:=least(greatest(coalesce(p_limit,0),0),100); v_reconcile integer;
BEGIN
 -- Include closed holds and expired unknown/abandoned attempts even when
 -- new OPR sends are disabled. Discovery is read-only and org scoped.
 RETURN QUERY SELECT q.id FROM app.owner_payment_reminders q
 WHERE q.org_id=p_org AND q.line_quota_claim_id IS NOT NULL
  AND (q.attempted_at<=clock_timestamp()-interval '24 hours'
   OR (q.state='suppressed' AND (q.line_quota_unknown OR q.attempted_at<=clock_timestamp()-interval '5 minutes')))
 ORDER BY q.attempted_at,q.id LIMIT v_limit;
 GET DIAGNOSTICS v_reconcile=ROW_COUNT;
 IF v_reconcile<v_limit AND app.owner_payment_reminder_line_enabled(p_org) IS TRUE THEN
  RETURN QUERY SELECT * FROM app.owner_payment_reminder_due(p_org,v_limit-v_reconcile);
 END IF;
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_line_due(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_reminder_line_due(uuid,integer) TO service_role;

-- Read only after the exact 3A claim has been authorized. No payer identity,
-- account data, screenshot or raw provider destination leaves this gateway.
CREATE FUNCTION app.owner_payment_reminder_line_context(p_org uuid,p_id uuid,p_payment uuid,p_claim uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r record; target record; month_count bigint; missing_periods bigint; non_rent_bills bigint;
 bill_month date; balance numeric; allowed jsonb;
BEGIN
 IF app.owner_payment_reminder_line_enabled(p_org) IS NOT TRUE THEN
  RETURN jsonb_build_object('status','suppressed');
 END IF;
 IF app.owner_payment_reminder_authorized(p_org,p_id,p_payment,p_claim) IS NOT TRUE THEN
  -- AC3: a B117 edit can move an unattempted claim to a successor.
  -- Let the next definite pre-send retry read the successor, never send
  -- the old payment link. A closed/expired/retargeted claim stays suppressed.
  IF EXISTS(SELECT 1 FROM app.owner_payment_reminders q
   WHERE q.org_id=p_org AND q.id=p_id AND q.claim_id=p_claim AND q.payment_id<>p_payment
    AND app.owner_payment_reminder_authorized(p_org,q.id,q.payment_id,p_claim)) THEN
   RETURN jsonb_build_object('status','retry');
  END IF;
  RETURN jsonb_build_object('status','suppressed');
 END IF;
 -- The existing property display label is the name field, separate from the
 -- address and contact fields. The renderer must reject unsafe labels (F15).
 SELECT q.owner_contact_id,q.stage,p.amount_minor,p.currency,p.lease_id,pr.name AS property_label,c.locale
 INTO r FROM app.owner_payment_reminders q
 JOIN public.payments p ON p.org_id=q.org_id AND p.id=q.payment_id
 JOIN public.properties pr ON pr.org_id=p.org_id AND pr.id=p.property_id
 JOIN public.contacts c ON c.org_id=q.org_id AND c.id=q.owner_contact_id
 WHERE q.org_id=p_org AND q.id=p_id AND q.payment_id=p_payment AND q.claim_id=p_claim AND q.state='claimed';
 IF NOT FOUND THEN RETURN jsonb_build_object('status','suppressed'); END IF;
 -- PLT-55-AC8/9: this is a handoff action, scoped to the exact owner
 -- identity. A switch on another contact or organization cannot affect it.
 IF EXISTS(SELECT 1 FROM app.b120_handoff_preferences pref
  WHERE pref.org_id=p_org AND pref.persona='owner' AND pref.contact_id=r.owner_contact_id
   AND NOT pref.handoff_action) THEN RETURN jsonb_build_object('status','suppressed'); END IF;

 -- B-137's recipient restriction applies at final authorization as well as
 -- runner admission. A malformed list cannot silently widen the scope.
 SELECT value->'allowed_contact_ids' INTO allowed FROM public.platform_settings WHERE key='line_push';
 IF jsonb_typeof(allowed) IS DISTINCT FROM 'array' THEN RETURN jsonb_build_object('status','no_recipient'); END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(allowed) x
   WHERE jsonb_typeof(x)<>'string' OR x#>>'{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
    OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(allowed) x WHERE lower(x)=r.owner_contact_id::text)
 THEN RETURN jsonb_build_object('status','no_recipient'); END IF;
 SELECT l.id AS link_id,l.line_channel_id AS channel_id,verified.line_provider_id,verified.provider_user_hash
 INTO target FROM public.line_account_links l
 JOIN app.b033_line_identities i ON i.id=l.login_identity_id AND i.line_channel_id=l.line_channel_id
 CROSS JOIN LATERAL app.b137_recipient_get(l.org_id,l.line_channel_id,l.id,l.contact_id) verified
 WHERE l.org_id=p_org AND l.contact_id=r.owner_contact_id AND l.persona='owner'
  AND l.status='linked' AND l.unlinked_at IS NULL AND l.identity_verified_at IS NOT NULL
  AND l.is_friend AND i.friend_state AND l.notification_opt_in
 ORDER BY l.linked_at DESC,l.id LIMIT 1;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','no_recipient'); END IF;

 -- OWN-38-AC3: the pending report has no allocations yet. Use the same
 -- oldest-bill-first order as lockAllocationInvoices / planPaymentAllocation.
 -- Ron 12/18 approved only a single-month TWD sentence; do not infer the
 -- month from paid_on or invent wording for multi-month/unallocatable reports.
 -- Allocations are invoice-level, so every touched invoice must have rent
 -- lines exclusively. A mixed invoice cannot prove that this payment is rent.
 IF r.currency<>'TWD' OR r.locale<>'zh-TW' THEN RETURN jsonb_build_object('status','suppressed'); END IF;
 WITH open_bills AS (
  SELECT i.id,i.period_start,i.balance_minor,
   coalesce(sum(i.balance_minor) OVER (ORDER BY i.due_date,i.created_at,i.id
     ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS prior_balance
  FROM public.invoices i WHERE i.org_id=p_org AND i.lease_id=r.lease_id
   AND i.status IN ('open','partially_paid') AND i.balance_minor>0
 )
 SELECT count(DISTINCT date_trunc('month',period_start)),count(*) FILTER (WHERE period_start IS NULL),
  count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM public.invoice_lines il
    WHERE il.org_id=p_org AND il.invoice_id=open_bills.id AND il.charge_type='rent')
   OR EXISTS (SELECT 1 FROM public.invoice_lines il
    WHERE il.org_id=p_org AND il.invoice_id=open_bills.id AND il.charge_type<>'rent')),
  min(date_trunc('month',period_start))::date,coalesce(sum(balance_minor),0)
 INTO month_count,missing_periods,non_rent_bills,bill_month,balance
 FROM open_bills WHERE prior_balance<r.amount_minor;
 IF month_count<>1 OR missing_periods<>0 OR non_rent_bills<>0 OR balance<r.amount_minor THEN
  RETURN jsonb_build_object('status','suppressed');
 END IF;
 RETURN jsonb_build_object('status','ready','contactId',r.owner_contact_id,'stage',r.stage,
  'channelId',target.channel_id,'linkId',target.link_id,'providerId',target.line_provider_id,
  'providerHash',target.provider_user_hash,'propertyLabel',r.property_label,'month',extract(month FROM bill_month)::int,
  'amountMinor',r.amount_minor::text);
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_line_context(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_reminder_line_context(uuid,uuid,uuid,uuid) TO service_role;

-- Recheck the exact report, recipient, binding, copy inputs and all switches
-- after recipient and transport credential I/O. Lock quota rows in B-033 order (org budget, then OA).
-- The committed hold is conservative if the worker dies or the provider times out.
CREATE FUNCTION app.owner_payment_reminder_line_reserve(
 p_org uuid,p_id uuid,p_payment uuid,p_claim uuid,p_context jsonb,p_limit integer) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' SET log_parameter_max_length_on_error='0' AS $$
DECLARE v_context jsonb; v_channel uuid; v_month date; v_total integer;
BEGIN
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 180 OR p_context->>'status' IS DISTINCT FROM 'ready'
    OR app.owner_payment_reminder_line_enabled(p_org) IS NOT TRUE THEN RETURN 'suppressed'; END IF;
 PERFORM 1 FROM public.payments WHERE org_id=p_org AND id=p_payment FOR SHARE NOWAIT;
 IF NOT FOUND THEN RETURN 'suppressed'; END IF;
 PERFORM 1 FROM app.owner_payment_reminders WHERE org_id=p_org AND id=p_id
  AND state='claimed' AND claim_id=p_claim AND line_quota_claim_id IS NULL FOR UPDATE NOWAIT;
 IF NOT FOUND THEN RETURN 'suppressed'; END IF;
 v_context:=app.owner_payment_reminder_line_context(p_org,p_id,p_payment,p_claim);
 IF v_context IS DISTINCT FROM p_context THEN
  RETURN CASE v_context->>'status' WHEN 'ready' THEN 'retry' ELSE v_context->>'status' END;
 END IF;
 v_channel:=(v_context->>'channelId')::uuid;
 v_month:=date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
 PERFORM 1 FROM app.b033_org_push_budgets b
  WHERE b.line_channel_id=v_channel AND b.org_id=p_org AND b.period_month=v_month
  AND b.used+b.reserved<b.budget FOR UPDATE;
 IF NOT FOUND THEN RETURN 'retry'; END IF;
 INSERT INTO public.line_push_usage(line_channel_id,period_month) VALUES(v_channel,v_month) ON CONFLICT DO NOTHING;
 UPDATE public.line_push_usage u SET reserved_count=u.reserved_count+1,updated_at=now()
  WHERE u.line_channel_id=v_channel AND u.period_month=v_month AND u.pushed_count+u.reserved_count<p_limit
  RETURNING u.pushed_count+u.reserved_count INTO v_total;
 IF NOT FOUND THEN
  PERFORM app.b033_quota_alert_once(v_channel,v_month);
  RETURN 'retry';
 END IF;
 UPDATE app.b033_org_push_budgets b SET reserved=b.reserved+1
  WHERE b.line_channel_id=v_channel AND b.org_id=p_org AND b.period_month=v_month;
 -- Waiting for a quota lock must not authorize an expired claim, changed
 -- invoice month or revoked recipient. Release the hold on any mismatch;
 -- a disappeared recipient is terminal and a still-current changed report
 -- can retry with its updated inputs.
 v_context:=app.owner_payment_reminder_line_context(p_org,p_id,p_payment,p_claim);
 IF v_context IS DISTINCT FROM p_context THEN
  UPDATE app.b033_org_push_budgets b SET reserved=b.reserved-1
   WHERE b.line_channel_id=v_channel AND b.org_id=p_org AND b.period_month=v_month;
  UPDATE public.line_push_usage u SET reserved_count=u.reserved_count-1,updated_at=now()
   WHERE u.line_channel_id=v_channel AND u.period_month=v_month;
  RETURN CASE v_context->>'status' WHEN 'ready' THEN 'retry' ELSE v_context->>'status' END;
 END IF;
 -- Start the hold's reconciliation clock at reservation, immediately before
 -- bounded transport. Preserve the stable logical stage ID across retries.
 UPDATE app.owner_payment_reminders SET line_quota_claim_id=p_claim,line_quota_channel_id=v_channel,
  line_quota_month=v_month,line_quota_unknown=false,attempted_at=clock_timestamp()
  WHERE org_id=p_org AND id=p_id;
 IF v_total>=p_limit THEN PERFORM app.b033_quota_alert_once(v_channel,v_month); END IF;
 RETURN 'reserved';
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_line_reserve(uuid,uuid,uuid,uuid,jsonb,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_reminder_line_reserve(uuid,uuid,uuid,uuid,jsonb,integer) TO service_role;

-- Preserve 3A's exact outcomes and retry policy. Settle the B-033 hold in
-- the same transaction, even if the business lifecycle closed the stage.
-- Unknown delivery marks the hold without reopening the stage. A business
-- closure that already happened can release a now-finished unknown attempt.
CREATE OR REPLACE FUNCTION app.owner_payment_reminder_finish(p_org uuid,p_id uuid,p_claim uuid,p_outcome text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r app.owner_payment_reminders; quota_settled boolean:=false;
BEGIN
 IF p_claim IS NULL OR p_outcome IS NULL OR p_outcome NOT IN ('delivered','pre_send_failure','suppressed','unknown','unknown_expired','first_release_event_denied') THEN RETURN false; END IF;
 SELECT * INTO r FROM app.owner_payment_reminders q WHERE q.org_id=p_org AND q.id=p_id FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 -- F14 denies new claims before recipient work. Never clear an outstanding
 -- hold with a policy denial in place of settlement or reconciliation.
 IF p_outcome='first_release_event_denied' AND r.line_quota_claim_id IS NOT NULL THEN RETURN false; END IF;
 IF p_outcome='unknown' THEN
  IF r.line_quota_claim_id IS DISTINCT FROM p_claim THEN RETURN false; END IF;
  IF r.state='claimed' AND r.claim_id=p_claim THEN
   UPDATE app.owner_payment_reminders SET line_quota_unknown=true WHERE org_id=p_org AND id=p_id;
   RETURN true;
  END IF;
  IF r.state<>'suppressed' THEN RETURN false; END IF;
  -- The request already ended and the payment closed during transport.
  p_outcome:='suppressed';
 END IF;
 IF r.line_quota_claim_id IS NOT NULL THEN
  IF r.line_quota_claim_id IS DISTINCT FROM p_claim THEN RETURN false; END IF;
  IF r.line_quota_unknown AND p_outcome='pre_send_failure' THEN RETURN false; END IF;
  UPDATE app.b033_org_push_budgets b SET reserved=b.reserved-1,
   used=b.used+CASE WHEN p_outcome='delivered' THEN 1 ELSE 0 END
  WHERE b.line_channel_id=r.line_quota_channel_id AND b.org_id=p_org AND b.period_month=r.line_quota_month;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner reminder quota budget missing'; END IF;
  UPDATE public.line_push_usage u SET reserved_count=u.reserved_count-1,
   pushed_count=u.pushed_count+CASE WHEN p_outcome='delivered' THEN 1 ELSE 0 END,updated_at=now()
  WHERE u.line_channel_id=r.line_quota_channel_id AND u.period_month=r.line_quota_month;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner reminder quota usage missing'; END IF;
  UPDATE app.owner_payment_reminders q SET line_quota_claim_id=NULL,line_quota_channel_id=NULL,line_quota_month=NULL,line_quota_unknown=false
  WHERE q.org_id=p_org AND q.id=p_id;
  quota_settled:=true;
 END IF;
 UPDATE app.owner_payment_reminders q SET
   state=CASE p_outcome WHEN 'delivered' THEN 'completed' WHEN 'pre_send_failure' THEN 'pending' ELSE 'suppressed' END,
   claim_id=NULL,reason=p_outcome,
   retry_after=CASE WHEN p_outcome='pre_send_failure' THEN clock_timestamp()+interval '5 minutes' END,
   completed_at=CASE WHEN p_outcome<>'pre_send_failure' THEN clock_timestamp() END
 WHERE q.org_id=p_org AND q.id=p_id AND
  ((q.claim_id=p_claim AND q.state='claimed')
   -- The provider accepted an already in-flight push while the report was
   -- closed. Record the accepted stage without reopening any suppressed stage.
   OR (quota_settled AND p_outcome='delivered' AND q.state='suppressed'));
 RETURN FOUND OR quota_settled;
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_finish(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_reminder_finish(uuid,uuid,uuid,text) TO service_role;

-- A recorded unknown means the HTTP attempt has ended. Release its hold
-- when the business lifecycle closes the report, even if the LINE runner is
-- disabled. A still in-flight attempt retains its hold for its actual outcome.
CREATE FUNCTION app.owner_payment_reminder_release_closed_hold() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_payment_reminder_finish(NEW.org_id,NEW.id,NEW.line_quota_claim_id,'suppressed');
 RETURN NEW;
EXCEPTION WHEN OTHERS THEN
 -- Keep payment decisions independent of quota availability. The runner
 -- discovers the still-held closed stage and retries cleanup later.
 RAISE WARNING 'owner reminder closed quota cleanup deferred';
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_release_closed_hold() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER owner_payment_reminder_release_closed_hold AFTER UPDATE OF state ON app.owner_payment_reminders
 FOR EACH ROW WHEN (OLD.state='claimed' AND NEW.state='suppressed' AND NEW.line_quota_unknown)
 EXECUTE FUNCTION app.owner_payment_reminder_release_closed_hold();

-- The runner's bounded candidate loop owns reconciliation. A row lock and
-- the exact stored hold ID prevent double release across concurrent runs.
-- Choose release at the 24-hour key boundary: a resend could duplicate an
-- already accepted push. Closed reports need no new transport attempt.
CREATE FUNCTION app.owner_payment_reminder_line_reconcile(p_org uuid,p_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r app.owner_payment_reminders;
BEGIN
 SELECT * INTO r FROM app.owner_payment_reminders q WHERE q.org_id=p_org AND q.id=p_id
  AND q.line_quota_claim_id IS NOT NULL
  AND (q.attempted_at<=clock_timestamp()-interval '24 hours'
   OR (q.state='suppressed' AND (q.line_quota_unknown OR q.attempted_at<=clock_timestamp()-interval '5 minutes')))
 FOR UPDATE SKIP LOCKED;
 IF NOT FOUND THEN RETURN false; END IF;
 RETURN app.owner_payment_reminder_finish(p_org,p_id,r.line_quota_claim_id,'unknown_expired');
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_line_reconcile(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_reminder_line_reconcile(uuid,uuid) TO service_role;
COMMIT;

-- Validate once the ADD CONSTRAINT table lock has been released.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
ALTER TABLE app.owner_payment_reminders VALIDATE CONSTRAINT owner_payment_reminder_line_quota_check;
COMMIT;
