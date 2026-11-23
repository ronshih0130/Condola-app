-- B-117 R8-REPORT-EDIT (TEN-53-AC8, TEN-53-AC9a–c; Round 10 batch 2 Q35–Q40; Ron 2026-11-21): a tenant edits (修改)
-- or withdraws (撤回) their own pending (`submitted`) payment report. Uses the payment_status values added by
-- 20261121230000 (a separate transaction). Design note r3 (Codex r3 PASS).
--   * payments: two nullable columns (replaces_payment_id, tenant_changed_at) with constraints, and an add-only guard
--     trigger so only the gateway below can enter the terminal states or set the link.
--   * app.b010_guard_payment_transition: CREATE OR REPLACE with the 20261104120300 body (lines 11-78) plus ONE branch
--     letting submitted -> withdrawn/replaced through without a payment-result event.
--   * app.b117_report_changes (idempotency), app.b117_report_captures / _capture_rows + app.b117_event_seq (row
--     attribution, ordered under the B-087 lease lock), tables with RLS on and no grants; the sequence has no grants.
--   * Service-only SECURITY DEFINER gateways with a pinned search_path: app.b117_change_report (writer) and
--     app.b117_withdrawn_notices (staff 收款-row reader). Internal definer helpers have no EXECUTE grants.
--   * Gate (CEO 2026-11-21 16:55 PST, Q6; PR-008 pattern; payment review 2 / PR-056 a): the app's EFFECTIVE Brand 3 rule,
--     exactly as b087Enabled: brand v2 effective (the BRAND_V2 environment switch, passed in as p_env_v2, OR the org's
--     brand_v2) AND the org's brand_v3, AND the item flag tenant_report_edit (org override + platform_settings enabled with
--     the org in allowed_org_ids). Same shape as B-088's app.b088_enabled(p_org, p_env_v2). No platform_settings row is
--     seeded: missing is OFF. OFF = no write and no capture. Readers are not gated (PR-061 a, Ron 「A」): every reader
--     shows withdrawn/replaced reports truthfully with neutral labels whatever the flag, and never counts them. The capture trigger decides from database
--     facts only (org brand_v2 AND brand_v3 AND the item flag); it reads no session setting, so nothing a client can set
--     changes it (PR-058 a). For an org where only the server's BRAND_V2 makes Brand 3 effective, the server calls the
--     service-only app.b117_capture_report in the same transaction right after inserting the report.
-- No policy, seed or existing flag change. Nothing is sent outside the app.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Columns and constraints. No existing row has the new statuses, a link or a change time.
ALTER TABLE public.payments ADD COLUMN replaces_payment_id uuid, ADD COLUMN tenant_changed_at timestamptz;
ALTER TABLE public.payments ADD CONSTRAINT payments_replaces_fk FOREIGN KEY (org_id, replaces_payment_id)
  REFERENCES public.payments(org_id, id) NOT VALID;
ALTER TABLE public.payments ADD CONSTRAINT payments_tenant_change_ck
  CHECK ((status IN ('withdrawn','replaced')) = (tenant_changed_at IS NOT NULL)) NOT VALID;
ALTER TABLE public.payments ADD CONSTRAINT payments_tenant_change_shape_ck
  CHECK (status NOT IN ('withdrawn','replaced') OR (source = 'tenant_portal' AND confirmed_by IS NULL AND confirmed_at IS NULL
    AND bank_transaction_id IS NULL AND ledger_transaction_id IS NULL)) NOT VALID;
ALTER TABLE public.payments ADD CONSTRAINT payments_replaces_ck
  CHECK (replaces_payment_id IS NULL OR (source = 'tenant_portal' AND replaces_payment_id <> id)) NOT VALID;
ALTER TABLE public.payments VALIDATE CONSTRAINT payments_replaces_fk;
ALTER TABLE public.payments VALIDATE CONSTRAINT payments_tenant_change_ck;
ALTER TABLE public.payments VALIDATE CONSTRAINT payments_tenant_change_shape_ck;
ALTER TABLE public.payments VALIDATE CONSTRAINT payments_replaces_ck;
CREATE UNIQUE INDEX payments_replaces_uniq ON public.payments(replaces_payment_id) WHERE replaces_payment_id IS NOT NULL;
CREATE INDEX payments_withdrawn_idx ON public.payments(org_id, lease_id, tenant_changed_at) WHERE status = 'withdrawn';

-- 2. Guard: terminal states are final; entering one, or linking a successor, is admitted only INSIDE the gateway
-- app.b117_change_report (PR-062 a): the trigger runs as the statement's current_user, which inside that SECURITY
-- DEFINER function is its owner. The owner is looked up from pg_proc by the function's OID at run time (portable; no
-- role name is hard-coded). No session setting is authority: the gateway's row tie (app.b117_change, which the gateway
-- sets itself right before its write) is read only after the owner check, so a caller who sets it gains nothing.
-- Not SECURITY DEFINER (current_user must stay the caller's); firing a trigger needs no EXECUTE.
CREATE FUNCTION app.b117_payment_change_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE v_tie uuid; v_in_gateway boolean := false;
BEGIN
  -- Which row this statement may change or link, if any; the authority check runs only when one is needed.
  IF TG_OP = 'INSERT' THEN v_tie := NEW.replaces_payment_id;
  ELSIF NEW.status IN ('withdrawn','replaced') AND NEW.status IS DISTINCT FROM OLD.status THEN v_tie := OLD.id;
  END IF;
  IF v_tie IS NOT NULL THEN
    -- Authority: current_user is the owner of app.b117_change_report (looked up by OID), i.e. inside that gateway.
    SELECT pg_catalog.pg_get_userbyid(p.proowner) = current_user INTO v_in_gateway FROM pg_catalog.pg_proc p
     WHERE p.oid = pg_catalog.to_regprocedure('app.b117_change_report(uuid,uuid,text,uuid,uuid,uuid,text,bigint,date,text,text,boolean)');
    -- Row tie only, read after the owner check (never authority): the gateway sets it to the row it locked.
    v_in_gateway := coalesce(v_in_gateway, false)
      AND nullif(current_setting('app.b117_change', true), '') IS NOT DISTINCT FROM v_tie::text;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IN ('withdrawn','replaced') OR NEW.tenant_changed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Payment change unavailable' USING ERRCODE = '23514';
    END IF;
    IF NEW.replaces_payment_id IS NOT NULL AND NOT v_in_gateway THEN
      RAISE EXCEPTION 'Payment change unavailable' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.replaces_payment_id IS DISTINCT FROM OLD.replaces_payment_id THEN
    RAISE EXCEPTION 'Payment change unavailable' USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('withdrawn','replaced')
     AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.tenant_changed_at IS DISTINCT FROM OLD.tenant_changed_at) THEN
    RAISE EXCEPTION 'Payment change unavailable' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IN ('withdrawn','replaced') AND NEW.status IS DISTINCT FROM OLD.status
     AND (OLD.status <> 'submitted' OR OLD.source <> 'tenant_portal' OR NOT v_in_gateway) THEN
    RAISE EXCEPTION 'Payment change unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b117_payment_change_guard() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER b117_payment_change_guard BEFORE INSERT OR UPDATE OF status, replaces_payment_id, tenant_changed_at
  ON public.payments FOR EACH ROW EXECUTE FUNCTION app.b117_payment_change_guard();

-- 3. B-010 transition guard: the 20261104120300 body, byte for byte, plus the one submitted -> withdrawn/replaced
-- branch (a tenant change is not a payment result; the PLT-55 manager notice is B-120).
CREATE OR REPLACE FUNCTION app.b010_guard_payment_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE
  v_kind text;
  v_enabled boolean;
  v_actor uuid:=auth.uid();
  v_attempt integer;
  v_deadline timestamptz;
  v_remaining double precision;
BEGIN
  IF TG_OP='INSERT' AND NEW.status='submitted' THEN RETURN NEW;
  ELSIF TG_OP='UPDATE' AND OLD.status=NEW.status THEN RETURN NEW;
  ELSIF TG_OP='UPDATE' AND OLD.status='submitted' AND NEW.status IN ('withdrawn','replaced') THEN RETURN NEW;
  ELSIF TG_OP='INSERT' AND NEW.status='confirmed' THEN v_kind:='payment_confirmed';
  ELSIF TG_OP='UPDATE' AND OLD.status='submitted' AND NEW.status='confirmed' THEN v_kind:='payment_confirmed';
  ELSIF TG_OP='UPDATE' AND OLD.status='submitted' AND NEW.status='rejected' THEN v_kind:='payment_rejected';
  ELSIF TG_OP='UPDATE' AND OLD.status='confirmed' AND NEW.status='reversed' THEN v_kind:='payment_reversed';
  ELSE v_kind:='unsupported'; END IF;

  SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='payment_results_v2'
    WHERE o.id=NEW.org_id AND o.feature_flags->'payment_results_v2'='true'::jsonb AND f.value->'enabled'='true'::jsonb
      AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) INTO v_enabled;
  IF NOT v_enabled THEN RETURN NEW; END IF;

  FOR v_attempt IN 1..3 LOOP
    BEGIN
      v_deadline:=clock_timestamp()+interval '2 seconds';
      LOOP
        BEGIN
          LOCK TABLE public.platform_settings IN SHARE MODE NOWAIT;
          PERFORM 1 FROM public.organizations
            WHERE id=NEW.org_id ORDER BY id FOR SHARE NOWAIT;

          SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='payment_results_v2'
            WHERE o.id=NEW.org_id AND o.feature_flags->'payment_results_v2'='true'::jsonb AND f.value->'enabled'='true'::jsonb
              AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) INTO v_enabled;

          IF v_enabled THEN
            IF v_kind='unsupported' THEN
              RAISE EXCEPTION 'Payment transition unavailable' USING ERRCODE='23514';
            END IF;
            PERFORM 1 FROM public.leases
              WHERE id=NEW.lease_id AND org_id=NEW.org_id FOR SHARE NOWAIT;
            IF NOT FOUND OR v_actor IS NULL THEN
              RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
            END IF;
          END IF;
          EXIT;
        EXCEPTION WHEN lock_not_available THEN
          -- The exception subtransaction releases this poll's partial locks.
          v_remaining:=extract(epoch FROM v_deadline-clock_timestamp());
          IF v_remaining<=0 THEN RAISE; END IF;
          PERFORM pg_sleep(least(0.05,v_remaining));
        END;
      END LOOP;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF v_attempt=3 THEN
        RAISE EXCEPTION 'Payment result busy' USING ERRCODE='55P03';
      END IF;
      PERFORM pg_sleep(0.05*v_attempt);
    END;
  END LOOP;

  IF NOT v_enabled THEN RETURN NEW; END IF;
  INSERT INTO app.b010_payment_requirements(tx_id,org_id,lease_id,payment_id,kind,actor_id)
    VALUES(txid_current(),NEW.org_id,NEW.lease_id,NEW.id,v_kind,v_actor);
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION app.b010_guard_payment_transition() FROM PUBLIC, anon, authenticated, service_role;

-- 4. Idempotency per actor and request (one change per report).
CREATE TABLE app.b117_report_changes (
  org_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  request_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('edit','withdraw')),
  digest text NOT NULL,
  new_payment_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, actor_id, request_id),
  UNIQUE (payment_id),
  FOREIGN KEY (org_id, payment_id) REFERENCES public.payments(org_id, id),
  FOREIGN KEY (org_id, new_payment_id) REFERENCES public.payments(org_id, id),
  CHECK ((kind = 'edit') = (new_payment_id IS NOT NULL))
);
ALTER TABLE app.b117_report_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b117_report_changes FROM PUBLIC, anon, authenticated, service_role;

-- 5. Row attribution. One header per capture whatever it found: rows = matched, no rows = 其他回報 (unmatched),
-- no header = not captured. event_seq is drawn under the B-087 lease lock on both sides, so a larger value is the
-- later serialized event (never submitted_at, which is the transaction start).
CREATE SEQUENCE app.b117_event_seq;
REVOKE ALL ON SEQUENCE app.b117_event_seq FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE app.b117_report_captures (
  org_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('sent','withdrawn')),
  lease_id uuid NOT NULL,
  event_seq bigint NOT NULL UNIQUE,
  captured_at timestamptz NOT NULL,
  PRIMARY KEY (payment_id, kind),
  FOREIGN KEY (org_id, payment_id) REFERENCES public.payments(org_id, id)
);
CREATE INDEX b117_report_captures_lease_idx ON app.b117_report_captures(org_id, lease_id, kind, event_seq);
CREATE TABLE app.b117_report_capture_rows (
  org_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  kind text NOT NULL,
  lease_id uuid NOT NULL,
  bill_month date NOT NULL,
  PRIMARY KEY (payment_id, kind, bill_month),
  FOREIGN KEY (payment_id, kind) REFERENCES app.b117_report_captures(payment_id, kind)
);
CREATE INDEX b117_report_capture_rows_month_idx ON app.b117_report_capture_rows(org_id, bill_month, lease_id);
ALTER TABLE app.b117_report_captures ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b117_report_capture_rows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b117_report_captures FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON app.b117_report_capture_rows FROM PUBLIC, anon, authenticated, service_role;

-- Gate shared by the writer and the capture trigger: effective brand_v3 (b087Enabled: (env BRAND_V2 OR org brand_v2) AND
-- org brand_v3) plus the tenant_report_edit item flag. Missing, malformed or NULL is OFF.
CREATE FUNCTION app.b117_edit_enabled(p_org uuid, p_env_v2 boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key = 'tenant_report_edit'
    WHERE o.id = p_org
      AND (coalesce(p_env_v2, false) OR o.feature_flags->'brand_v2' = 'true'::jsonb)
      AND o.feature_flags->'brand_v3' = 'true'::jsonb AND o.feature_flags->'tenant_report_edit' = 'true'::jsonb
      AND f.value->'enabled' = 'true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids') = 'array'
      AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))
$$;
REVOKE ALL ON FUNCTION app.b117_edit_enabled(uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;

-- 6. The one-report form of the 收款 month attachment rule (src/server/b3-money-month.ts POPULATION_SQL:
-- confirmed_allocations, lease_targets, eligible_leases, eligible_invoices, bill_rows, explicit_targets, attachments).
-- Explicit allocation targets if any, else the oldest unpaid bill row of the same lease and currency.
-- KEEP IN STEP with that SQL: b117-report-change.integration.test.ts compares the two for every pending report.
CREATE FUNCTION app.b117_report_bill_rows(p_org uuid, p_payment uuid)
RETURNS TABLE(lease_id uuid, bill_month date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
WITH pay AS (
  SELECT p.id, p.lease_id, p.currency::text AS currency FROM public.payments p WHERE p.org_id = p_org AND p.id = p_payment
), confirmed_allocations AS (
  SELECT pa.invoice_id, sum(pa.amount_minor) AS confirmed
    FROM public.payment_allocations pa
    JOIN public.payments p ON p.id = pa.payment_id AND p.org_id = p_org AND p.status = 'confirmed'
   WHERE pa.org_id = p_org GROUP BY pa.invoice_id
), lease_targets AS (
  -- B-124 S2a: with lease_end_invoices ON (app.b124_flag_on, the same organization flag the reader uses) ended,
  -- terminated and cancelled leases join the population, as in B124_POPULATION_SQL.
  SELECT l.id AS lease_id, l.property_id AS lease_property_id, r.id AS room_id, l.status::text AS lease_status,
         CASE WHEN r.id IS NOT NULL THEN r.unit_id ELSE l.target_unit_id END AS unit_id
    FROM public.leases l
    LEFT JOIN public.rooms r ON r.id = l.target_room_id AND r.org_id = p_org AND r.archived_at IS NULL
   WHERE l.org_id = p_org AND l.id = (SELECT pay.lease_id FROM pay)
     AND (l.status IN ('pending_signature','active')
          OR (l.status IN ('ended','terminated','cancelled') AND app.b124_flag_on(p_org)))
), eligible_leases AS (
  SELECT t.lease_id, t.lease_status
    FROM lease_targets t
    JOIN public.units u ON u.org_id = p_org AND u.id = t.unit_id
    JOIN public.properties pr ON pr.id = u.property_id AND pr.org_id = p_org AND pr.archived_at IS NULL
    JOIN public.properties lp ON lp.id = t.lease_property_id AND lp.org_id = p_org
   WHERE (t.room_id IS NOT NULL AND u.rental_mode = 'by_room')
      OR (t.room_id IS NULL AND (u.rental_mode = 'whole_unit' OR NOT EXISTS (
            SELECT 1 FROM public.rooms rx WHERE rx.unit_id = u.id AND rx.org_id = p_org AND rx.archived_at IS NULL)))
), eligible_invoices AS (
  SELECT i.id, e.lease_id, date_trunc('month', i.period_start)::date AS month,
         i.currency::text AS currency, i.due_date, i.total_minor, coalesce(a.confirmed, 0) AS confirmed
    FROM public.invoices i
    JOIN eligible_leases e ON e.lease_id = i.lease_id
    LEFT JOIN confirmed_allocations a ON a.invoice_id = i.id
   WHERE i.org_id = p_org
     AND i.status NOT IN ('draft','void','written_off') AND i.total_minor > 0 AND i.period_start IS NOT NULL
     -- B-124 S2a: an ended lease's month counts only while it holds a collectible or a stopped bill (only ON reaches here).
     AND (e.lease_status IN ('pending_signature','active') OR EXISTS (SELECT 1 FROM public.invoices x WHERE x.org_id = p_org AND x.lease_id = i.lease_id
       AND x.period_start IS NOT NULL AND date_trunc('month', x.period_start) = date_trunc('month', i.period_start)
       AND (x.status IN ('void','written_off') OR (x.status IN ('open','partially_paid') AND x.balance_minor > 0))))
), bill_rows AS (
  SELECT lease_id, month, min(currency) AS currency, sum(total_minor) AS total, sum(confirmed) AS confirmed,
         coalesce(min(due_date) FILTER (WHERE confirmed < total_minor), min(due_date)) AS due_date
    FROM eligible_invoices GROUP BY lease_id, month
), explicit AS (
  SELECT DISTINCT i.lease_id, i.month
    FROM public.payment_allocations pa JOIN eligible_invoices i ON i.id = pa.invoice_id
   WHERE pa.org_id = p_org AND pa.payment_id = p_payment
)
SELECT x.lease_id, x.month FROM explicit x
UNION ALL
SELECT o.lease_id, o.month FROM (
  SELECT b.lease_id, b.month FROM bill_rows b JOIN pay ON b.lease_id = pay.lease_id AND b.currency = pay.currency
   WHERE b.confirmed < b.total
   ORDER BY b.due_date, b.month, b.lease_id LIMIT 1
) o
WHERE NOT EXISTS (SELECT 1 FROM public.payment_allocations pa WHERE pa.org_id = p_org AND pa.payment_id = p_payment)
$$;
REVOKE ALL ON FUNCTION app.b117_report_bill_rows(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Writes one capture (header + attributed rows) under the B-087 lease lock (re-entrant for a holder).
CREATE FUNCTION app.b117_capture(p_org uuid, p_payment uuid, p_lease uuid, p_kind text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('b087:' || p_org::text || ':' || p_lease::text, 0));
  INSERT INTO app.b117_report_captures(org_id, payment_id, kind, lease_id, event_seq, captured_at)
    VALUES (p_org, p_payment, p_kind, p_lease, nextval('app.b117_event_seq'), clock_timestamp());
  INSERT INTO app.b117_report_capture_rows(org_id, payment_id, kind, lease_id, bill_month)
    SELECT p_org, p_payment, p_kind, r.lease_id, r.bill_month FROM app.b117_report_bill_rows(p_org, p_payment) r;
END $$;
REVOKE ALL ON FUNCTION app.b117_capture(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- `sent` capture for every tenant report inserted while the gate is ON from database facts alone (env v2 = false here:
-- the org's own brand_v2 AND brand_v3 AND the item flag). No session setting is read (PR-058 a).
CREATE FUNCTION app.b117_capture_sent() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF app.b117_edit_enabled(NEW.org_id, false) THEN
    PERFORM app.b117_capture(NEW.org_id, NEW.id, NEW.lease_id, 'sent');
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b117_capture_sent() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER b117_capture_sent AFTER INSERT ON public.payments
  FOR EACH ROW WHEN (NEW.source = 'tenant_portal' AND NEW.status = 'submitted') EXECUTE FUNCTION app.b117_capture_sent();

-- The server path for an org where only the server's BRAND_V2 makes Brand 3 effective (the trigger, from database facts,
-- skipped it). Service-only (no client role may call it); p_env_v2 is the server's brandV2Enabled(). Captures a pending
-- tenant report of this org exactly once; returns whether it wrote a capture.
CREATE FUNCTION app.b117_capture_report(p_org uuid, p_payment uuid, p_env_v2 boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_lease uuid;
BEGIN
  SELECT p.lease_id INTO v_lease FROM public.payments p
   WHERE p.org_id = p_org AND p.id = p_payment AND p.source = 'tenant_portal' AND p.status = 'submitted';
  IF v_lease IS NULL OR NOT app.b117_edit_enabled(p_org, p_env_v2)
     OR EXISTS (SELECT 1 FROM app.b117_report_captures c WHERE c.payment_id = p_payment AND c.kind = 'sent') THEN
    RETURN false;
  END IF;
  PERFORM app.b117_capture(p_org, p_payment, v_lease, 'sent');
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION app.b117_capture_report(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b117_capture_report(uuid, uuid, boolean) TO service_role;

-- 7. Tenant writer. Results: changed | disabled | invalid | conflict | confirmed | rejected | stale | over_unreported.
-- Denials raise 42501. Lock order: session (share) -> request key -> B-087 lease key -> payment row.
CREATE FUNCTION app.b117_change_report(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_payment uuid,
  p_kind text, p_amount_minor bigint, p_paid_on date, p_last5 text, p_reference text, p_env_v2 boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE
  v_actor uuid; v_lease_id uuid; v_currency text; v_pay record; v_prior record; v_digest text;
  v_balance bigint; v_pending bigint; v_new uuid; v_last5 text := nullif(p_last5, ''); v_ref text := nullif(p_reference, '');
BEGIN
  IF current_setting('app.active_org_id', true) IS DISTINCT FROM p_org::text
     OR current_setting('app.env', true) IS DISTINCT FROM p_env
     OR NOT EXISTS (SELECT 1 FROM public.organizations o
       JOIN public.organizations live ON live.id = p_live AND live.environment = 'live' AND live.live_org_id IS NULL
      WHERE o.id = p_org AND o.environment::text = p_env
        AND ((p_env = 'live' AND o.id = p_live AND o.live_org_id IS NULL) OR (p_env = 'sandbox' AND o.live_org_id = p_live))) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT x.user_id INTO v_actor FROM public.auth_sessions x
   WHERE x.id = p_session AND x.revoked_at IS NULL AND x.expires_at > clock_timestamp() FOR SHARE;
  IF v_actor IS NULL OR v_actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  -- Same rule as the tenant readers: an active live staff membership is not a tenant session.
  IF EXISTS (SELECT 1 FROM public.org_members sm LEFT JOIN public.organizations so ON so.id = sm.org_id
              WHERE sm.user_id = v_actor AND sm.status = 'active' AND (so.id IS NULL OR so.environment = 'live')) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT app.b117_edit_enabled(p_org, p_env_v2) THEN
    RETURN jsonb_build_object('status', 'disabled');
  END IF;
  IF p_request IS NULL OR p_payment IS NULL OR p_kind IS NULL OR p_kind NOT IN ('edit','withdraw')
     OR (p_kind = 'edit' AND (p_amount_minor IS NULL OR p_amount_minor <= 0 OR p_paid_on IS NULL
         OR (v_last5 IS NOT NULL AND v_last5 !~ '^[0-9]{5}$'))) THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  v_digest := md5(jsonb_build_object('kind', p_kind, 'payment', p_payment::text,
    'amount', CASE WHEN p_kind = 'edit' THEN p_amount_minor::text END, 'paidOn', CASE WHEN p_kind = 'edit' THEN p_paid_on::text END,
    'last5', CASE WHEN p_kind = 'edit' THEN v_last5 END, 'reference', CASE WHEN p_kind = 'edit' THEN v_ref END)::text);
  PERFORM pg_advisory_xact_lock(hashtextextended('b117:' || p_org::text || ':' || v_actor::text || ':' || p_request::text, 0));
  SELECT * INTO v_prior FROM app.b117_report_changes c WHERE c.org_id = p_org AND c.actor_id = v_actor AND c.request_id = p_request;
  IF FOUND THEN
    IF v_prior.digest IS DISTINCT FROM v_digest THEN RETURN jsonb_build_object('status', 'conflict'); END IF;
    RETURN jsonb_build_object('status', 'changed', 'kind', v_prior.kind, 'paymentId', v_prior.payment_id,
      'newPaymentId', v_prior.new_payment_id, 'replayed', true);
  END IF;
  SELECT p.lease_id INTO v_lease_id FROM public.payments p WHERE p.org_id = p_org AND p.id = p_payment;
  IF v_lease_id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('b087:' || p_org::text || ':' || v_lease_id::text, 0));
  SELECT p.* INTO v_pay FROM public.payments p WHERE p.org_id = p_org AND p.id = p_payment FOR UPDATE;
  IF NOT FOUND OR v_pay.lease_id IS DISTINCT FROM v_lease_id OR v_pay.source <> 'tenant_portal'
     OR v_pay.submitted_by IS DISTINCT FROM v_actor
     OR (v_pay.payer_contact_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.contacts pc
          WHERE pc.org_id = p_org AND pc.id = v_pay.payer_contact_id AND pc.user_id = v_actor AND pc.is_tenant AND pc.archived_at IS NULL)) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT btrim(l.currency::text) INTO v_currency FROM public.leases l
   WHERE l.org_id = p_org AND l.id = v_lease_id AND l.status IN ('active','pending_signature')
     AND EXISTS (SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
                  WHERE lp.org_id = p_org AND lp.lease_id = l.id AND lp.role IN ('primary','co_tenant','occupant')
                    AND c.user_id = v_actor AND c.is_tenant AND c.archived_at IS NULL);
  IF v_currency IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  IF v_pay.status = 'confirmed' THEN RETURN jsonb_build_object('status', 'confirmed'); END IF;
  IF v_pay.status = 'rejected' THEN RETURN jsonb_build_object('status', 'rejected'); END IF;
  IF v_pay.status <> 'submitted'
     OR EXISTS (SELECT 1 FROM public.payment_allocations pa WHERE pa.org_id = p_org AND pa.payment_id = p_payment) THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  IF p_kind = 'edit' THEN
    IF v_currency = 'TWD' AND v_last5 IS NULL THEN RETURN jsonb_build_object('status', 'invalid'); END IF;
    -- One statement, one snapshot (as B-087): the open balance and every pending tenant report, this one included.
    SELECT (SELECT coalesce(sum(i.balance_minor), 0) FROM public.invoices i
             WHERE i.org_id = p_org AND i.lease_id = v_lease_id AND i.status IN ('open','partially_paid')),
           (SELECT coalesce(sum(q.amount_minor), 0) FROM public.payments q
             WHERE q.org_id = p_org AND q.lease_id = v_lease_id AND q.source = 'tenant_portal' AND q.status = 'submitted')
      INTO v_balance, v_pending;
    IF p_amount_minor > v_balance OR p_amount_minor > v_balance - v_pending + v_pay.amount_minor THEN
      RETURN jsonb_build_object('status', 'over_unreported');
    END IF;
  END IF;
  -- Row tie for the guard, which reads it only after checking that current_user is this function's owner (PR-062 a).
  PERFORM set_config('app.b117_change', p_payment::text, true);
  PERFORM set_config('app.change_reason', CASE p_kind WHEN 'edit' THEN 'b117_tenant_edit' ELSE 'b117_tenant_withdraw' END, true);
  IF p_kind = 'withdraw' THEN
    PERFORM app.b117_capture(p_org, p_payment, v_lease_id, 'withdrawn');
    UPDATE public.payments SET status = 'withdrawn', tenant_changed_at = clock_timestamp() WHERE org_id = p_org AND id = p_payment;
  ELSE
    UPDATE public.payments SET status = 'replaced', tenant_changed_at = clock_timestamp() WHERE org_id = p_org AND id = p_payment;
    INSERT INTO public.payments(org_id, property_id, lease_id, payer_contact_id, currency, amount_minor, paid_on, method,
        payer_account_last5, reference, status, source, submitted_by, replaces_payment_id)
      VALUES (p_org, v_pay.property_id, v_lease_id, v_pay.payer_contact_id, v_pay.currency, p_amount_minor, p_paid_on, v_pay.method,
        v_last5, v_ref, 'submitted', 'tenant_portal', v_actor, p_payment)
      RETURNING id INTO v_new;
    -- This call was admitted under the full gate (p_env_v2 included); the trigger captured the successor only when the
    -- org's own brand_v2 is on, so capture it here otherwise (exactly once).
    IF NOT EXISTS (SELECT 1 FROM app.b117_report_captures c WHERE c.payment_id = v_new AND c.kind = 'sent') THEN
      PERFORM app.b117_capture(p_org, v_new, v_lease_id, 'sent');
    END IF;
  END IF;
  INSERT INTO app.b117_report_changes(org_id, actor_id, request_id, payment_id, kind, digest, new_payment_id)
    VALUES (p_org, v_actor, p_request, p_payment, p_kind, v_digest, v_new);
  PERFORM set_config('app.b117_change', '', true);
  PERFORM set_config('app.change_reason', '', true);
  RETURN jsonb_build_object('status', 'changed', 'kind', p_kind, 'paymentId', p_payment, 'newPaymentId', v_new, 'replayed', false);
END $$;
REVOKE ALL ON FUNCTION app.b117_change_report(uuid, uuid, text, uuid, uuid, uuid, text, bigint, date, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b117_change_report(uuid, uuid, text, uuid, uuid, uuid, text, bigint, date, text, text, boolean) TO service_role;

-- 8. Staff 收款-row reader (TEN-53-AC9b): per lease, the newest withdrawal attributed to p_month within 7 days of
-- p_now, unless a LATER (event_seq) sent capture affirmatively attributed to the same (lease, month) exists.
-- Unmatched or not-captured reports never suppress. Returns no payment id, amount or name.
CREATE FUNCTION app.b117_withdrawn_notices(p_org uuid, p_live uuid, p_env text, p_session uuid, p_month date, p_now timestamptz)
RETURNS TABLE(lease_id uuid, withdrawn_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_actor uuid;
BEGIN
  IF current_setting('app.active_org_id', true) IS DISTINCT FROM p_org::text
     OR current_setting('app.env', true) IS DISTINCT FROM p_env
     OR p_month IS NULL OR p_now IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.organizations o
       JOIN public.organizations live ON live.id = p_live AND live.environment = 'live' AND live.live_org_id IS NULL
      WHERE o.id = p_org AND o.environment::text = p_env
        AND ((p_env = 'live' AND o.id = p_live AND o.live_org_id IS NULL) OR (p_env = 'sandbox' AND o.live_org_id = p_live))) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT x.user_id INTO v_actor FROM public.auth_sessions x
   WHERE x.id = p_session AND x.revoked_at IS NULL AND x.expires_at > clock_timestamp();
  IF v_actor IS NULL OR v_actor IS DISTINCT FROM auth.uid()
     OR app.has_role(p_org, '{admin,manager,accountant}'::public.org_role[]) IS NOT TRUE THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  -- PR-061 a: readers show withdrawn/replaced reports truthfully whatever the flag; only the writes are gated.
  RETURN QUERY
  SELECT DISTINCT ON (w.lease_id) w.lease_id, p.tenant_changed_at
    FROM app.b117_report_captures wc
    JOIN app.b117_report_capture_rows w ON w.payment_id = wc.payment_id AND w.kind = 'withdrawn' AND w.bill_month = p_month
    JOIN public.payments p ON p.org_id = p_org AND p.id = wc.payment_id AND p.status = 'withdrawn'
   WHERE wc.org_id = p_org AND wc.kind = 'withdrawn' AND p.tenant_changed_at > p_now - interval '7 days'
     AND NOT EXISTS (
       SELECT 1 FROM app.b117_report_captures sc
         JOIN app.b117_report_capture_rows sr ON sr.payment_id = sc.payment_id AND sr.kind = 'sent'
        WHERE sc.org_id = p_org AND sc.kind = 'sent' AND sc.lease_id = wc.lease_id AND sc.event_seq > wc.event_seq
          AND sr.lease_id = w.lease_id AND sr.bill_month = w.bill_month)
   ORDER BY w.lease_id, p.tenant_changed_at DESC, p.id DESC;
END $$;
REVOKE ALL ON FUNCTION app.b117_withdrawn_notices(uuid, uuid, text, uuid, date, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b117_withdrawn_notices(uuid, uuid, text, uuid, date, timestamptz) TO service_role;

COMMIT;
