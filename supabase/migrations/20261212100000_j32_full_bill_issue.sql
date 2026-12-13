-- J3 step 2 S2a (MGT-169-AC6 amended, AC7): the complete monthly bill writer. One service-only command,
-- app.j32_full_bill_issue, issues one lease's bill for one month from the S1 planner (app.j32_full_bill_plan,
-- unchanged) under locks, only when the planner's digest equals the one the viewer saw. Behind billing_previews,
-- monthly_rent_posting AND full_bill_v1 (seeded OFF in S1). Nothing calls it from the UI yet (S2c).
-- Rules (Ron 2026-12-06 Q1–Q11; CoS answers 1–9): one bill per lease per month; only ready parts are written;
-- 下期列入 and 待確認 parts stay off the bill; a voided or written-off month is never regenerated (the planner refuses).
-- Ledger, as the existing writers do it:
--   rent, deposit and fixed other charges: one invoice transaction (tenant_receivable / rental_income,
--   deposits_held, other_income), as move-in and B-008 do;
--   each electricity line: its own transaction from utility_allocation_lines with the allocation line's posting
--   pointers set, exactly as utility posting does, so the existing posting-proof readers keep working.
-- Locks, in this order everywhere: request, then the lease (the same monthly-rent:{lease} key B-008 uses, so the two
-- writers serialize), then each touched utility-post:{run} key in uuid order, then the electricity source rows, then
-- the shared invoice-seq key. The plan is read only after the last wait.
-- Idempotency: the same request with the same intent replays; with a different intent it is a conflict; a second
-- request for an issued month gets already_issued and writes nothing. Occurrences survive a later void.
-- New private tables only; no existing object, grant, policy or data changes; no outbound, no notification.

CREATE TABLE app.j32_full_bill_occurrences (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  org_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  month_start date NOT NULL CHECK (pg_catalog.isfinite(month_start) AND extract(day FROM month_start) = 1),
  invoice_id uuid NOT NULL,
  ledger_transaction_id uuid NOT NULL,
  plan_digest text NOT NULL CHECK (plan_digest ~ '^[0-9a-f]{64}$'),
  total_minor bigint NOT NULL CHECK (total_minor > 0),
  currency char(3) NOT NULL REFERENCES public.currencies(code),
  issuer_user_id uuid NOT NULL,
  snapshot jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(snapshot) = 'object'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT j32_occ_org_id_key UNIQUE (org_id, id),
  CONSTRAINT j32_occ_month_key UNIQUE (org_id, lease_id, month_start),
  CONSTRAINT j32_occ_invoice_key UNIQUE (org_id, invoice_id),
  FOREIGN KEY (org_id, lease_id) REFERENCES public.leases(org_id, id),
  FOREIGN KEY (org_id, invoice_id) REFERENCES public.invoices(org_id, id)
);
CREATE TABLE app.j32_full_bill_commands (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  org_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  request_id uuid NOT NULL,
  intent_digest text NOT NULL CHECK (intent_digest ~ '^[0-9a-f]{64}$'),
  occurrence_id uuid NOT NULL,
  result_kind text NOT NULL CHECK (result_kind IN ('created', 'already_issued')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT j32_cmd_request_key UNIQUE (org_id, actor_user_id, request_id),
  FOREIGN KEY (org_id, occurrence_id) REFERENCES app.j32_full_bill_occurrences(org_id, id)
);
ALTER TABLE app.j32_full_bill_occurrences ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.j32_full_bill_commands ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.j32_full_bill_occurrences, app.j32_full_bill_commands FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app.j32_issue_append_only() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'complete-bill receipts are append-only' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER j32_full_bill_occurrences_append_only BEFORE UPDATE OR DELETE ON app.j32_full_bill_occurrences
  FOR EACH ROW EXECUTE FUNCTION app.j32_issue_append_only();
CREATE TRIGGER j32_full_bill_occurrences_no_truncate BEFORE TRUNCATE ON app.j32_full_bill_occurrences
  FOR EACH STATEMENT EXECUTE FUNCTION app.j32_issue_append_only();
CREATE TRIGGER j32_full_bill_commands_append_only BEFORE UPDATE OR DELETE ON app.j32_full_bill_commands
  FOR EACH ROW EXECUTE FUNCTION app.j32_issue_append_only();
CREATE TRIGGER j32_full_bill_commands_no_truncate BEFORE TRUNCATE ON app.j32_full_bill_commands
  FOR EACH STATEMENT EXECUTE FUNCTION app.j32_issue_append_only();
REVOKE ALL ON FUNCTION app.j32_issue_append_only() FROM PUBLIC, anon, authenticated, service_role;

-- The command's answer: never tenant names or other plan detail.
CREATE FUNCTION app.j32_issue_result(p_kind text, p_occurrence uuid, p_invoice uuid, p_request uuid, p_digest text,
  p_total bigint, p_replay boolean) RETURNS jsonb
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.jsonb_build_object('status', p_kind, 'occurrenceId', p_occurrence, 'invoiceId', p_invoice,
    'requestId', p_request, 'planDigest', p_digest, 'amountMinor', p_total::text, 'replay', p_replay);
$$;

-- Session, scope and authority, checked on entry and again after every lock wait. Raises 42501.
CREATE FUNCTION app.j32_issue_authority(p_org uuid, p_live uuid, p_env text, p_session uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_actor uuid; v_role text;
BEGIN
  PERFORM app.b011_scope(p_org, p_live, p_env);
  SELECT s.user_id INTO v_actor FROM public.auth_sessions s WHERE s.id = p_session;
  IF v_actor IS NULL OR v_actor IS DISTINCT FROM auth.uid() OR app.b056_member_paused(p_org, v_actor) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  v_role := app.b011_recheck(p_live, p_session, v_actor);
  IF v_role IS NULL OR v_role NOT IN ('admin', 'accountant') OR NOT coalesce('stmt.generate' = ANY(app.b017_effective(p_live, v_actor)), false) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN v_actor;
END $$;

CREATE FUNCTION app.j32_issue_flags_on(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT app.j32_flag_on(p_org, 'billing_previews') AND app.j32_flag_on(p_org, 'monthly_rent_posting') AND app.j32_flag_on(p_org, 'full_bill_v1');
$$;

/*
 * 「產生 {月} 月帳單」 for one lease: P-ADM / P-ACC with effective stmt.generate, pinned org/env/live tuple, a live session
 * that is the signed-in user, an active unpaused member, and all three flags. One transaction per lease and month, so
 * some leases can succeed while others are retried (AC7).
 */
CREATE FUNCTION app.j32_full_bill_issue(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid,
  p_lease uuid, p_month date, p_digest text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor uuid; v_intent text; v_cmd record; v_occ record; v_tz text; v_today date; v_taipei date; v_plan jsonb;
  v_part jsonb; v_run uuid; v_invoice uuid := pg_catalog.gen_random_uuid(); v_tx uuid := pg_catalog.gen_random_uuid();
  v_number text; v_ym text; v_seq bigint; v_line_no integer := 0; v_line uuid; v_etx uuid; v_alloc uuid;
  v_rent bigint := 0; v_deposit bigint := 0; v_other bigint := 0; v_elec bigint := 0; v_amount bigint;
  v_total bigint; v_currency text; v_payer uuid; v_property uuid; v_occ_id uuid := pg_catalog.gen_random_uuid();
  v_rows integer; v_check record; v_runs uuid[] := '{}';
BEGIN
  v_actor := app.j32_issue_authority(p_org, p_live, p_env, p_session);
  IF NOT app.j32_issue_flags_on(p_org) THEN RETURN '{"status":"rejected_disabled"}'::jsonb; END IF;
  IF p_request IS NULL OR p_lease IS NULL OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' OR p_month IS NULL
     OR NOT pg_catalog.isfinite(p_month) OR extract(day FROM p_month) <> 1
     OR p_month < DATE '2000-01-01' OR p_month > DATE '2999-12-01' THEN
    RETURN '{"status":"rejected_invalid"}'::jsonb;
  END IF;
  v_intent := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('version', 'j32-issue-v1',
    'orgId', p_org, 'environment', p_env, 'leaseId', p_lease, 'month', p_month, 'digest', p_digest)::text, 'UTF8')), 'hex');

  -- Locks (see header). The utility-post keys are the touched runs of this lease's unconsumed registrations.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('j32:issue:request:' || p_org::text || ':' || v_actor::text || ':' || p_request::text, 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_org::text), pg_catalog.hashtext('monthly-rent:' || p_lease::text));
  FOR v_run IN SELECT DISTINCT g.run_id FROM app.j32_electricity_registrations g
                WHERE g.org_id = p_org AND g.lease_id = p_lease AND g.period_end < p_month
                  AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = g.org_id AND il.allocation_line_id = g.allocation_line_id)
                ORDER BY g.run_id LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('utility-post:' || v_run::text));
    v_runs := v_runs || v_run;
  END LOOP;
  -- A pause, role change or flag OFF while this request waited stops every later write (checked again after the
  -- last wait below).
  PERFORM app.j32_issue_authority(p_org, p_live, p_env, p_session);
  IF NOT app.j32_issue_flags_on(p_org) THEN RETURN '{"status":"rejected_disabled"}'::jsonb; END IF;

  SELECT c.intent_digest, c.result_kind, o.id AS occurrence_id, o.invoice_id, o.plan_digest, o.total_minor INTO v_cmd
    FROM app.j32_full_bill_commands c JOIN app.j32_full_bill_occurrences o ON o.org_id = c.org_id AND o.id = c.occurrence_id
   WHERE c.org_id = p_org AND c.actor_user_id = v_actor AND c.request_id = p_request;
  IF FOUND THEN
    IF v_cmd.intent_digest <> v_intent THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
    RETURN app.j32_issue_result(v_cmd.result_kind, v_cmd.occurrence_id, v_cmd.invoice_id, p_request, v_cmd.plan_digest, v_cmd.total_minor, true);
  END IF;
  SELECT o.* INTO v_occ FROM app.j32_full_bill_occurrences o WHERE o.org_id = p_org AND o.lease_id = p_lease AND o.month_start = p_month;
  IF FOUND THEN
    INSERT INTO app.j32_full_bill_commands(org_id, actor_user_id, request_id, intent_digest, occurrence_id, result_kind)
      VALUES (p_org, v_actor, p_request, v_intent, v_occ.id, 'already_issued');
    RETURN app.j32_issue_result('already_issued', v_occ.id, v_occ.invoice_id, p_request, v_occ.plan_digest, v_occ.total_minor, false);
  END IF;

  -- Every remaining wait happens before the plan is read. The electricity source rows of this lease's unconsumed
  -- registrations are row-locked under their run locks (the order utility posting uses), then the firm's one monthly
  -- invoice series lock that move-in, B-008 and utility invoices share. Only after the last wait: authority, flags,
  -- the org's today and the plan, so a stop, void, rent edit or another writer's bill committed while this request
  -- waited is seen by the planner and the digest check.
  PERFORM 1 FROM public.utility_allocation_lines al
    JOIN app.j32_electricity_registrations g ON g.org_id = al.org_id AND g.allocation_line_id = al.id
   WHERE g.org_id = p_org AND g.lease_id = p_lease AND g.period_end < p_month
     AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = g.org_id AND il.allocation_line_id = g.allocation_line_id)
   ORDER BY al.id FOR UPDATE OF al;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('invoice-seq'), pg_catalog.hashtext(p_org::text));
  PERFORM app.j32_issue_authority(p_org, p_live, p_env, p_session);
  IF NOT app.j32_issue_flags_on(p_org) THEN RETURN '{"status":"rejected_disabled"}'::jsonb; END IF;

  SELECT o.timezone INTO v_tz FROM public.organizations o WHERE o.id = p_org;
  IF v_tz IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = v_tz) THEN RETURN '{"status":"unsupported"}'::jsonb; END IF;
  v_today := (pg_catalog.clock_timestamp() AT TIME ZONE v_tz)::date;
  v_plan := app.j32_full_bill_plan(p_org, p_lease, p_month, v_today);
  IF v_plan IS NULL OR v_plan ->> 'environment' IS DISTINCT FROM p_env THEN RETURN '{"status":"unsupported"}'::jsonb; END IF;
  -- Another writer (move-in, the rent-only pilot) already carries this month: nothing new, no receipt of ours.
  IF v_plan ->> 'state' = 'generated' THEN RETURN '{"status":"already_issued"}'::jsonb; END IF;
  IF v_plan ->> 'state' <> 'ready' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unsupported', 'reason', v_plan ->> 'reason');
  END IF;
  IF v_plan ->> 'digest' IS DISTINCT FROM p_digest THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;

  v_currency := v_plan ->> 'currency';
  v_payer := (v_plan ->> 'payerId')::uuid;
  v_property := (v_plan ->> 'propertyId')::uuid;
  v_total := (v_plan ->> 'totalMinor')::bigint;
  IF v_payer IS NULL OR v_property IS NULL OR v_total IS NULL OR v_total <= 0 OR v_plan ->> 'dueDate' IS NULL THEN
    RETURN '{"status":"unsupported"}'::jsonb;
  END IF;

  -- Each ready electricity source is one of the rows locked above, still unconsumed and unposted.
  FOR v_part IN SELECT p FROM pg_catalog.jsonb_array_elements(v_plan -> 'parts') p WHERE p ->> 'kind' = 'electricity' AND p ->> 'state' = 'ready' LOOP
    v_alloc := (v_part -> 'calculation' ->> 'allocationLineId')::uuid;
    -- Only a run this request locked: a registration a confirm added after the run locks were taken is billed next time.
    IF NOT coalesce((v_part -> 'calculation' ->> 'runId')::uuid = ANY(v_runs), false) THEN
      RETURN '{"status":"rejected_conflict"}'::jsonb;
    END IF;
    PERFORM 1 FROM public.utility_allocation_lines al
      JOIN app.j32_electricity_registrations g ON g.org_id = al.org_id AND g.allocation_line_id = al.id
     WHERE al.org_id = p_org AND al.id = v_alloc AND g.lease_id = p_lease AND g.period_end < p_month
       AND al.posted_invoice_id IS NULL AND al.posted_invoice_line_id IS NULL AND al.posted_ledger_transaction_id IS NULL
       AND al.posted_amount_minor IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.allocation_line_id = al.id);
    IF NOT FOUND THEN RETURN '{"status":"rejected_conflict"}'::jsonb; END IF;
  END LOOP;

  v_taipei := (pg_catalog.clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  v_ym := pg_catalog.to_char(v_taipei, 'YYYYMM');
  SELECT coalesce(pg_catalog.max((pg_catalog.regexp_match(i.invoice_number, '^INV-' || v_ym || '-([0-9]+)$'))[1]::bigint), 0) + 1
    INTO v_seq FROM public.invoices i WHERE i.org_id = p_org AND i.invoice_number LIKE 'INV-' || v_ym || '-%';
  IF v_seq > 1000000 THEN RAISE EXCEPTION 'invoice series exhausted' USING ERRCODE = 'P0001'; END IF;
  v_number := 'INV-' || v_ym || '-' || CASE WHEN pg_catalog.length(v_seq::text) >= 4 THEN v_seq::text ELSE pg_catalog.lpad(v_seq::text, 4, '0') END;

  INSERT INTO public.invoices (id, org_id, property_id, lease_id, bill_to_contact_id, invoice_number, currency, issue_date,
      due_date, period_start, period_end, total_minor, status, source, created_by, einvoice_status)
    VALUES (v_invoice, p_org, v_property, p_lease, v_payer, v_number, v_currency, v_today, (v_plan ->> 'dueDate')::date,
      (v_plan ->> 'periodStart')::date, (v_plan ->> 'periodEnd')::date, 0, 'open', 'recurring', v_actor, 'not_applicable');

  FOR v_part IN SELECT p FROM pg_catalog.jsonb_array_elements(v_plan -> 'parts') WITH ORDINALITY AS t(p, n)
                 WHERE p ->> 'state' = 'ready' ORDER BY CASE p ->> 'kind' WHEN 'rent' THEN 1 WHEN 'electricity' THEN 2 WHEN 'deposit' THEN 3 ELSE 4 END, n LOOP
    v_amount := (v_part ->> 'amountMinor')::bigint;
    IF v_amount IS NULL OR v_amount < 0 THEN RAISE EXCEPTION 'j32 ready part without amount' USING ERRCODE = 'P0001'; END IF;
    IF (v_part ->> 'periodStart' IS NULL) <> (v_part ->> 'periodEnd' IS NULL)
       OR (v_part ->> 'kind' IN ('rent', 'electricity') AND v_part ->> 'periodStart' IS NULL) THEN
      RAISE EXCEPTION 'j32 ready part with a half-open period' USING ERRCODE = 'P0001';
    END IF;
    v_line_no := v_line_no + 1;
    v_line := pg_catalog.gen_random_uuid();
    IF v_part ->> 'kind' = 'rent' THEN
      v_rent := v_rent + v_amount;
      INSERT INTO public.invoice_lines (id, org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor, service_period)
        VALUES (v_line, p_org, v_invoice, v_line_no, 'rent', 'rent', 1, v_amount, v_amount,
          pg_catalog.daterange((v_part ->> 'periodStart')::date, (v_part ->> 'periodEnd')::date + 1, '[)'));
    ELSIF v_part ->> 'kind' = 'electricity' THEN
      v_elec := v_elec + v_amount;
      v_alloc := (v_part -> 'calculation' ->> 'allocationLineId')::uuid;
      v_etx := pg_catalog.gen_random_uuid();
      INSERT INTO public.invoice_lines (id, org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor,
          allocation_line_id, service_period)
        VALUES (v_line, p_org, v_invoice, v_line_no, 'utility', '電費', 1, v_amount, v_amount, v_alloc,
          pg_catalog.daterange((v_part ->> 'periodStart')::date, (v_part ->> 'periodEnd')::date + 1, '[)'));
      IF v_amount > 0 THEN
        INSERT INTO public.ledger_transactions (id, org_id, property_id, lease_id, kind, currency, effective_date, description, source_table, source_id, created_by)
          VALUES (v_etx, p_org, v_property, p_lease, 'invoice', v_currency, v_today, '電費', 'utility_allocation_lines', v_alloc, v_actor);
        INSERT INTO public.ledger_entries (org_id, transaction_id, account, amount_minor, currency, contact_id, property_id, lease_id, invoice_id, memo)
          VALUES (p_org, v_etx, 'tenant_receivable', v_amount, v_currency, v_payer, v_property, p_lease, v_invoice, '電費'),
                 (p_org, v_etx, 'other_income', -v_amount, v_currency, v_payer, v_property, p_lease, v_invoice, '電費');
        UPDATE public.utility_allocation_lines al SET posted_invoice_id = v_invoice, posted_invoice_line_id = v_line,
            posted_ledger_transaction_id = v_etx, posted_amount_minor = v_amount, posted_description = '電費'
          WHERE al.org_id = p_org AND al.id = v_alloc AND al.posted_invoice_id IS NULL;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows <> 1 THEN RAISE EXCEPTION 'j32 electricity source changed' USING ERRCODE = '40001'; END IF;
      END IF;
      -- A zero line keeps its posting pointers empty, as utility posting leaves a settled zero line; the bill line's
      -- allocation_line_id alone marks it used.
    ELSIF v_part ->> 'kind' = 'deposit' THEN
      v_deposit := v_deposit + v_amount;
      INSERT INTO public.invoice_lines (id, org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor)
        VALUES (v_line, p_org, v_invoice, v_line_no, 'deposit', 'deposit', 1, v_amount, v_amount);
    ELSIF v_part ->> 'kind' = 'other' THEN
      v_other := v_other + v_amount;
      INSERT INTO public.invoice_lines (id, org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor,
          lease_charge_id, service_period)
        VALUES (v_line, p_org, v_invoice, v_line_no, 'add_on', coalesce(nullif(pg_catalog.btrim(v_part -> 'calculation' ->> 'label'), ''), 'add_on'),
          1, v_amount, v_amount, (v_part ->> 'sourceId')::uuid,
          CASE WHEN v_part ->> 'periodStart' IS NOT NULL THEN pg_catalog.daterange((v_part ->> 'periodStart')::date, (v_part ->> 'periodEnd')::date + 1, '[)') END);
    ELSE
      RAISE EXCEPTION 'j32 unknown part kind' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  -- The invoice's own transaction: rent, deposit and fixed other charges (rent is always > 0: zero rent is refused).
  INSERT INTO public.ledger_transactions (id, org_id, property_id, lease_id, kind, currency, effective_date, description, source_table, source_id, created_by)
    VALUES (v_tx, p_org, v_property, p_lease, 'invoice', v_currency, v_today, v_number, 'invoices', v_invoice, v_actor);
  INSERT INTO public.ledger_entries (org_id, transaction_id, account, amount_minor, currency, contact_id, property_id, lease_id, invoice_id, memo)
    SELECT p_org, v_tx, x.account, x.amount, v_currency, v_payer, v_property, p_lease, v_invoice, x.memo
      FROM (VALUES ('tenant_receivable'::public.ledger_account, v_rent + v_deposit + v_other, 'invoice'),
                   ('rental_income'::public.ledger_account, -v_rent, 'rent'),
                   ('deposits_held'::public.ledger_account, -v_deposit, 'deposit'),
                   ('other_income'::public.ledger_account, -v_other, 'add_on')) AS x(account, amount, memo)
     WHERE x.amount <> 0;
  UPDATE public.invoices SET ledger_transaction_id = v_tx WHERE org_id = p_org AND id = v_invoice;

  -- What was written is exactly what was shown.
  SELECT i.total_minor,
         (SELECT coalesce(pg_catalog.sum(e.amount_minor), 0) FROM public.ledger_entries e WHERE e.org_id = p_org AND e.invoice_id = v_invoice) AS net,
         (SELECT coalesce(pg_catalog.sum(e.amount_minor), 0) FROM public.ledger_entries e WHERE e.org_id = p_org AND e.invoice_id = v_invoice
            AND e.account = 'tenant_receivable') AS receivable
    INTO v_check FROM public.invoices i WHERE i.org_id = p_org AND i.id = v_invoice;
  IF v_rent <= 0 OR v_check.total_minor <> v_total OR v_rent + v_elec + v_deposit + v_other <> v_total
     OR v_check.net <> 0 OR v_check.receivable <> v_total THEN
    RAISE EXCEPTION 'j32 issued bill differs from its plan' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO app.j32_full_bill_occurrences(id, org_id, lease_id, month_start, invoice_id, ledger_transaction_id, plan_digest,
      total_minor, currency, issuer_user_id, snapshot)
    VALUES (v_occ_id, p_org, p_lease, p_month, v_invoice, v_tx, p_digest, v_total, v_currency, v_actor,
      pg_catalog.jsonb_build_object('version', 'j32-issue-v1', 'invoiceNumber', v_number, 'plan', v_plan - 'tenant' - 'place'));
  INSERT INTO app.j32_full_bill_commands(org_id, actor_user_id, request_id, intent_digest, occurrence_id, result_kind)
    VALUES (p_org, v_actor, p_request, v_intent, v_occ_id, 'created');
  RETURN app.j32_issue_result('created', v_occ_id, v_invoice, p_request, p_digest, v_total, false);
END $$;

REVOKE ALL ON FUNCTION app.j32_issue_result(text, uuid, uuid, uuid, text, bigint, boolean),
  app.j32_issue_authority(uuid, uuid, text, uuid), app.j32_issue_flags_on(uuid),
  app.j32_full_bill_issue(uuid, uuid, text, uuid, uuid, uuid, date, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.j32_full_bill_issue(uuid, uuid, text, uuid, uuid, uuid, date, text) TO service_role;
