-- MGT-198-AC8 (CoS 2026-12-23): a wrong expense on an issued owner report. The expense and the report stay as they are. The correction is
-- stored beside the expense, and the difference goes on the owner's next report as a line of its own, whichever property it is for.
-- The app works the amounts out (src/server/statement-corrections.ts), like it does for the report itself; the functions below read and store.
-- An older app reads none of this, and without the new app there is nothing in these tables.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- What the expense should have been. The latest one counts; zero means it should not have been there.
CREATE TABLE app.expense_corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  org_id uuid NOT NULL,
  expense_id uuid NOT NULL,
  amount_minor bigint NOT NULL,
  bill_to public.cost_bearer NOT NULL CHECK (bill_to IN ('owner','manager')),
  was_minor bigint NOT NULL, -- what counted before this correction
  was_bill_to public.cost_bearer NOT NULL,
  counts_in date NOT NULL CHECK (extract(day FROM counts_in) = 1), -- the month whose report the expense belongs to
  booked_month date NOT NULL CHECK (extract(day FROM booked_month) = 1), -- the month of its line in the income report and the books; never a closed one
  reason text NOT NULL CHECK (reason = btrim(reason) AND length(reason) BETWEEN 1 AND 500),
  request_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, request_id),
  FOREIGN KEY (org_id, expense_id) REFERENCES public.expenses (org_id, id)
);
CREATE INDEX expense_corrections_latest ON app.expense_corrections (org_id, expense_id, seq DESC);

-- One row for each issued report the correction reaches, also when nothing changes for that report: the row says that the report was made
-- before the correction. When a later version of a report leaves too much deducted, that adds a row too (follows_version).
CREATE TABLE app.expense_correction_differences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  org_id uuid NOT NULL,
  correction_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  version_id uuid, -- the version of the report this was worked out from; NULL = the original
  target_minor bigint NOT NULL, -- what the report's month should have deducted in total, under that report's own limit
  amount_minor bigint NOT NULL, -- for the owner's next report: above zero is a charge, below zero goes back to the owner
  freed jsonb NOT NULL DEFAULT '[]'::jsonb, -- other expenses of that report that now get more: [{"id", "amount"}]
  follows_version boolean NOT NULL DEFAULT false CHECK (NOT follows_version OR amount_minor < 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, correction_id) REFERENCES app.expense_corrections (org_id, id),
  FOREIGN KEY (org_id, statement_id) REFERENCES public.owner_statements (org_id, id),
  FOREIGN KEY (org_id, statement_id, version_id) REFERENCES app.b014_statement_versions (org_id, statement_id, id)
);
CREATE UNIQUE INDEX expense_correction_differences_once ON app.expense_correction_differences (org_id, correction_id, statement_id) WHERE NOT follows_version;
CREATE INDEX expense_correction_differences_statement ON app.expense_correction_differences (org_id, statement_id, seq DESC);

-- What a later report, or a corrected version of it, deducted or gave back for a difference. Like app.owner_statement_offsets.
CREATE TABLE app.expense_correction_offsets (
  org_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  version_id uuid,
  difference_id uuid NOT NULL,
  assessed_minor bigint NOT NULL,
  applied_minor bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, difference_id, statement_id, version_id),
  FOREIGN KEY (org_id, statement_id) REFERENCES public.owner_statements (org_id, id),
  FOREIGN KEY (org_id, statement_id, version_id) REFERENCES app.b014_statement_versions (org_id, statement_id, id),
  FOREIGN KEY (org_id, difference_id) REFERENCES app.expense_correction_differences (org_id, id),
  CHECK ((assessed_minor >= 0 AND applied_minor BETWEEN 0 AND assessed_minor) OR (assessed_minor < 0 AND applied_minor = assessed_minor))
);
CREATE INDEX expense_correction_offsets_statement ON app.expense_correction_offsets (org_id, statement_id);

-- Settled by hand, once: the owner has no next report, or paid what a report left open. It moves no money.
CREATE TABLE app.expense_correction_settlements (
  org_id uuid NOT NULL,
  difference_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  settled_on date NOT NULL,
  note text NOT NULL CHECK (note = btrim(note) AND length(note) BETWEEN 1 AND 500),
  request_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, difference_id),
  FOREIGN KEY (org_id, difference_id) REFERENCES app.expense_correction_differences (org_id, id)
);
CREATE INDEX expense_correction_settlements_request ON app.expense_correction_settlements (org_id, request_id);

DO $tables$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['expense_corrections','expense_correction_differences','expense_correction_offsets','expense_correction_settlements'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON app.%I FROM PUBLIC, anon, authenticated, service_role', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON app.%I FOR EACH ROW EXECUTE FUNCTION app.b014_history_immutable()', t || '_no_change', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON app.%I FOR EACH STATEMENT EXECUTE FUNCTION app.b014_history_immutable()', t || '_no_truncate', t);
  END LOOP;
END $tables$;

-- The report a difference stands on now: the current version of a report that isn't voided. No row: it waits for the owner's next report.
CREATE FUNCTION app.expense_correction_on_report(p_org uuid, p_difference uuid)
RETURNS TABLE (statement_id uuid, assessed_minor bigint, applied_minor bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.statement_id, o.assessed_minor, o.applied_minor
    FROM app.expense_correction_offsets o
    JOIN public.owner_statements s ON s.org_id = o.org_id AND s.id = o.statement_id AND s.status IN ('draft','issued')
   WHERE o.org_id = p_org AND o.difference_id = p_difference
     AND o.version_id IS NOT DISTINCT FROM (SELECT v.id FROM app.b014_statement_versions v
       WHERE v.org_id = o.org_id AND v.statement_id = o.statement_id ORDER BY v.version_no DESC LIMIT 1);
$$;
REVOKE ALL ON FUNCTION app.expense_correction_on_report(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- An expense with a correction is fixed, also when no report holds the expense itself: the company paid it, and the correction charges the
-- owner. The two readers of this function, the lock and the expense page, stay as they are.
CREATE OR REPLACE FUNCTION app.expense_in_correction(p_org uuid, p_expense uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.owner_statement_offsets o JOIN public.owner_statements s ON s.org_id = o.org_id AND s.id = o.statement_id AND s.status IN ('draft','issued')
    WHERE o.org_id = p_org AND o.expense_id = p_expense AND o.version_id IS NOT NULL
      AND o.version_id = (SELECT v.id FROM app.b014_statement_versions v WHERE v.org_id = o.org_id AND v.statement_id = o.statement_id ORDER BY v.version_no DESC LIMIT 1))
    OR EXISTS (SELECT 1 FROM app.expense_corrections c WHERE c.org_id = p_org AND c.expense_id = p_expense);
$$;
REVOKE ALL ON FUNCTION app.expense_in_correction(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Every function below asks this first: this company, a staff role, and the permission itself (custom roles included). A login that row
-- security still filters would read too little and work out a wrong difference, so it is refused.
CREATE FUNCTION app.expense_correction_admit(p_org uuid, p_permission text) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT coalesce(current_setting('app.active_org_id', true) = p_org::text
      AND app.has_role(p_org, ARRAY['admin','manager','accountant']::public.org_role[])
      AND p_permission = ANY (app.b017_effective((SELECT coalesce(o.live_org_id, o.id) FROM public.organizations o WHERE o.id = p_org), auth.uid())), false)
    OR EXISTS (SELECT 1 FROM unnest(ARRAY['public.owner_statements','public.owner_statement_lines','public.expenses','app.owner_statement_offsets',
      'app.owner_statement_details','app.b014_statement_versions','app.expense_corrections','app.expense_correction_differences',
      'app.expense_correction_offsets','app.expense_correction_settlements']::regclass[]) t WHERE row_security_active(t)) THEN
    RAISE EXCEPTION 'Expense corrections unavailable' USING ERRCODE = '42501';
  END IF;
END $$;
REVOKE ALL ON FUNCTION app.expense_correction_admit(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- The month of the owner's next report after this one: the first later month without a report in which the owner has a property. NULL: there is
-- none, so staff settle a difference themselves. Later items are placed on it by statement-opening.ts, which takes them for any later report.
CREATE FUNCTION app.expense_correction_next(p_org uuid, p_statement uuid) RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT min(m.month) FROM public.owner_statements st
    JOIN public.contacts c ON c.org_id = st.org_id AND c.id = st.owner_contact_id AND c.is_owner AND c.archived_at IS NULL
    CROSS JOIN LATERAL (SELECT x::date AS month FROM generate_series(st.period_start + interval '1 month', interval '1 month' + greatest(st.period_start,
        (SELECT max(o.period_start) FROM public.owner_statements o WHERE o.org_id = st.org_id AND o.owner_contact_id = st.owner_contact_id AND o.status IN ('draft','issued')),
        (SELECT date_trunc('month', max(po.effective_from)::timestamp)::date FROM public.property_owners po WHERE po.org_id = st.org_id AND po.owner_contact_id = st.owner_contact_id)),
        interval '1 month') x) m
   WHERE st.org_id = p_org AND st.id = p_statement
     AND NOT EXISTS (SELECT 1 FROM public.owner_statements o WHERE o.org_id = st.org_id AND o.owner_contact_id = st.owner_contact_id
       AND o.currency = st.currency AND o.period_start = m.month AND o.status IN ('draft','issued'))
     AND EXISTS (SELECT 1 FROM public.property_owners po JOIN public.properties p ON p.org_id = po.org_id AND p.id = po.property_id AND p.currency = st.currency
       WHERE po.org_id = st.org_id AND po.owner_contact_id = st.owner_contact_id AND app.owned_in_month(po.effective_from, po.effective_to, m.month));
$$;
REVOKE ALL ON FUNCTION app.expense_correction_next(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- One issued report as it stands now, for working out a correction of one of its expenses.
--   month     what its current version deducted, as stored: rent, utilities, the fee, its expenses, and the corrections of earlier reports it
--             holds. Null when a report from before those details were kept doesn't have them.
--   right     the expenses of this report that were corrected before, each with its latest correction
--   deducted  what the corrections of this report took or gave back on later reports, and what was settled by hand
--   waiting   their part that waits for the owner's next report
CREATE FUNCTION app.expense_correction_report(p_org uuid, p_statement uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('id', st.id, 'owner_contact_id', st.owner_contact_id, 'month_start', st.period_start, 'version_id', latest.id,
    'next', app.expense_correction_next(p_org, st.id),
    'month', (SELECT jsonb_build_object('rent', d.detail#>>'{snapshot,company_rent_minor}',
        'utility', (SELECT coalesce(sum(r.utility), 0)::text FROM jsonb_to_recordset(d.detail->'receipts') r(collector text, utility numeric) WHERE r.collector = 'company'),
        'fee', jsonb_build_object('assessed', f.assessed_minor::text, 'applied', f.applied_minor::text),
        'costs', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'category', e.category, 'incurred_on', e.incurred_on,
            'utility_run_id', e.utility_run_id, 'amount_minor', o.assessed_minor::text, 'applied', o.applied_minor::text)), '[]'::jsonb)
          FROM app.owner_statement_offsets o JOIN public.expenses e ON e.org_id = o.org_id AND e.id = o.expense_id
         WHERE o.org_id = p_org AND o.statement_id = st.id AND o.version_id IS NOT DISTINCT FROM latest.id),
        'carried', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'reported_id', x.statement_id, 'category', e.category,
            'incurred_on', e.incurred_on, 'amount_minor', o.assessed_minor::text, 'applied', o.applied_minor::text) ORDER BY x.seq), '[]'::jsonb)
          FROM app.expense_correction_offsets o JOIN app.expense_correction_differences x ON x.org_id = o.org_id AND x.id = o.difference_id
          JOIN app.expense_corrections c ON c.org_id = x.org_id AND c.id = x.correction_id
          JOIN public.expenses e ON e.org_id = c.org_id AND e.id = c.expense_id
         WHERE o.org_id = p_org AND o.statement_id = st.id AND o.version_id IS NOT DISTINCT FROM latest.id))
      FROM app.owner_statement_details d
      JOIN app.owner_statement_offsets f ON f.org_id = d.org_id AND f.statement_id = d.statement_id AND f.version_id IS NOT DISTINCT FROM d.version_id
        AND f.expense_id IS NULL
     WHERE d.org_id = p_org AND d.statement_id = st.id AND d.version_id IS NOT DISTINCT FROM latest.id),
    'right', (SELECT coalesce(jsonb_agg(x.fact), '[]'::jsonb) FROM (
       SELECT DISTINCT ON (c.expense_id) jsonb_build_object('amount', c.amount_minor::text, 'owner', c.bill_to = 'owner', 'cost', jsonb_build_object(
           'id', e.id, 'category', e.category, 'incurred_on', e.incurred_on, 'utility_run_id', e.utility_run_id, 'amount_minor', c.amount_minor::text)) AS fact
         FROM app.expense_correction_differences d JOIN app.expense_corrections c ON c.org_id = d.org_id AND c.id = d.correction_id
         JOIN public.expenses e ON e.org_id = c.org_id AND e.id = c.expense_id
        WHERE d.org_id = p_org AND d.statement_id = st.id ORDER BY c.expense_id, c.seq DESC) x),
    'deducted', since.deducted::text, 'waiting', since.waiting::text)
  FROM public.owner_statements st
  LEFT JOIN LATERAL (SELECT v.id FROM app.b014_statement_versions v WHERE v.org_id = st.org_id AND v.statement_id = st.id
    ORDER BY v.version_no DESC LIMIT 1) latest ON true
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(coalesce(held.applied_minor, 0) + coalesce(z.amount_minor, 0)), 0) AS deducted,
           coalesce(sum(d.amount_minor - coalesce(z.amount_minor, 0)) FILTER (WHERE held.statement_id IS NULL), 0) AS waiting
      FROM app.expense_correction_differences d
      LEFT JOIN app.expense_correction_settlements z ON z.org_id = d.org_id AND z.difference_id = d.id
      LEFT JOIN LATERAL app.expense_correction_on_report(d.org_id, d.id) held ON true
     WHERE d.org_id = p_org AND d.statement_id = st.id) since
  WHERE st.org_id = p_org AND st.id = p_statement AND st.status = 'issued';
$$;
REVOKE ALL ON FUNCTION app.expense_correction_report(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The expense as it counts now, and the issued reports a correction of it reaches: those that hold it or a correction of it. When the owner
-- should have paid (p_owner), also the report of whoever owned the property on the expense's own date: it can have been made while the
-- company bore the expense, so that nothing on it says so, and with several owners that can be true for one of them only.
-- prior: this press of the button was stored already.
CREATE FUNCTION app.expense_correction_facts(p_org uuid, p_expense uuid, p_owner boolean, p_request uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
  held uuid[];
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'exp.add');
  SELECT x.id, x.category, x.incurred_on, x.amount_minor::text, x.utility_run_id, x.property_id, x.currency::text, x.bill_to::text, x.status::text,
         x.description, x.ledger_transaction_id, coalesce(c.counts_in, x.report_month, date_trunc('month', x.incurred_on::timestamp)::date) AS counts_in,
         coalesce(c.amount_minor, x.amount_minor)::text AS now_amount, coalesce(c.bill_to, x.bill_to)::text AS now_bill_to
    INTO e FROM public.expenses x LEFT JOIN LATERAL (SELECT y.* FROM app.expense_corrections y WHERE y.org_id = x.org_id AND y.expense_id = x.id
      ORDER BY y.seq DESC LIMIT 1) c ON true
   WHERE x.org_id = p_org AND x.id = p_expense;
  IF NOT FOUND THEN RETURN NULL; END IF;
  held := ARRAY(SELECT st.id FROM public.owner_statements st
      LEFT JOIN LATERAL (SELECT v.id FROM app.b014_statement_versions v WHERE v.org_id = st.org_id AND v.statement_id = st.id ORDER BY v.version_no DESC LIMIT 1) latest ON true
     WHERE st.org_id = p_org AND st.status = 'issued' AND (
       EXISTS (SELECT 1 FROM app.owner_statement_offsets o WHERE o.org_id = st.org_id AND o.statement_id = st.id AND o.expense_id = p_expense
         AND o.version_id IS NOT DISTINCT FROM latest.id)
       OR (latest.id IS NULL AND EXISTS (SELECT 1 FROM public.owner_statement_lines l WHERE l.org_id = st.org_id AND l.statement_id = st.id AND l.expense_id = p_expense))
       OR EXISTS (SELECT 1 FROM app.expense_correction_differences d JOIN app.expense_corrections c ON c.org_id = d.org_id AND c.id = d.correction_id
         WHERE d.org_id = st.org_id AND d.statement_id = st.id AND c.expense_id = p_expense)));
  IF p_owner THEN
    held := ARRAY(SELECT h FROM unnest(held) h UNION SELECT st.id FROM public.owner_statements st WHERE st.org_id = p_org AND st.status = 'issued' AND st.currency::text = e.currency
      AND st.period_start = e.counts_in AND st.owner_contact_id IN (SELECT app.property_owners_on(p_org, e.property_id, e.incurred_on)));
  END IF;
  RETURN jsonb_build_object('expense', to_jsonb(e),
    'reports', (SELECT coalesce(jsonb_agg(app.expense_correction_report(p_org, h.id) ORDER BY h.id), '[]'::jsonb) FROM unnest(held) h(id)),
    'prior', (SELECT jsonb_build_object('id', c.id, 'expense_id', c.expense_id, 'amount', c.amount_minor::text, 'bill_to', c.bill_to, 'reason', c.reason, 'mine', c.actor_user_id = auth.uid())
      FROM app.expense_corrections c WHERE c.org_id = p_org AND c.request_id = p_request));
END $$;
REVOKE ALL ON FUNCTION app.expense_correction_facts(uuid, uuid, boolean, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.expense_correction_facts(uuid, uuid, boolean, uuid) TO authenticated;

-- After a new version of a report: the reports with a corrected expense that it changes, itself and the earlier ones whose corrections it holds.
CREATE FUNCTION app.expense_corrections_after_version(p_org uuid, p_statement uuid) RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'stmt.generate');
  RETURN QUERY SELECT app.expense_correction_report(p_org, st.id) FROM public.owner_statements st
    WHERE st.org_id = p_org AND st.status = 'issued' AND EXISTS (SELECT 1 FROM app.expense_correction_differences d
      LEFT JOIN LATERAL app.expense_correction_on_report(d.org_id, d.id) held ON true
     WHERE d.org_id = st.org_id AND d.statement_id = st.id AND (st.id = p_statement OR held.statement_id = p_statement))
    ORDER BY st.period_start, st.id;
END $$;
REVOKE ALL ON FUNCTION app.expense_corrections_after_version(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.expense_corrections_after_version(uuid, uuid) TO authenticated;

-- Stores a correction with its difference for each report. p_reports: [{"reportId", "versionId", "target", "difference", "freed"}]. A report that
-- got another version since the amounts were worked out is refused, so an outdated difference is never stored.
-- MGT-198-AC8m: the correction's own month is fixed here. It is the month of the owner's next report (with several owners the last of them),
-- without one the month of today, and in both cases the first one from there that isn't closed. Closing a month takes the same lock.
CREATE FUNCTION app.record_expense_correction(p_org uuid, p_expense uuid, p_amount bigint, p_bill_to text, p_reason text, p_request uuid, p_reports jsonb)
RETURNS TABLE (correction_id uuid, booked date)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  made uuid;
  v_month date;
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'exp.add');
  PERFORM app.lock_owner_months(p_org);
  SELECT greatest(coalesce((SELECT max(app.expense_correction_next(p_org, (r->>'reportId')::uuid)) FROM jsonb_array_elements(p_reports) r),
           date_trunc('month', clock_timestamp() AT TIME ZONE o.timezone)::date),
         (SELECT (max(date_trunc('month', m.period_month)) + interval '1 month')::date FROM public.month_closes m WHERE m.org_id = p_org))
    INTO v_month FROM public.organizations o WHERE o.id = p_org;
  INSERT INTO app.expense_corrections (org_id, expense_id, amount_minor, bill_to, was_minor, was_bill_to, counts_in, booked_month, reason, request_id, actor_user_id)
  SELECT p_org, e.id, p_amount, p_bill_to::public.cost_bearer, coalesce(c.amount_minor, e.amount_minor), coalesce(c.bill_to, e.bill_to),
         coalesce(c.counts_in, e.report_month, date_trunc('month', e.incurred_on::timestamp)::date), v_month, p_reason, p_request, auth.uid()
    FROM public.expenses e LEFT JOIN LATERAL (SELECT y.counts_in, y.amount_minor, y.bill_to FROM app.expense_corrections y
      WHERE y.org_id = e.org_id AND y.expense_id = e.id ORDER BY y.seq DESC LIMIT 1) c ON true
   WHERE e.org_id = p_org AND e.id = p_expense AND e.status IN ('approved','posted') AND e.amount_minor > 0
  RETURNING id INTO made;
  IF made IS NULL OR jsonb_array_length(p_reports) = 0 THEN RAISE EXCEPTION 'Expense correction refused' USING ERRCODE = '22023'; END IF;
  PERFORM app.expense_correction_store(p_org, made, r, false) FROM jsonb_array_elements(p_reports) r;
  RETURN QUERY SELECT made, v_month;
END $$;
REVOKE ALL ON FUNCTION app.record_expense_correction(uuid, uuid, bigint, text, text, uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.record_expense_correction(uuid, uuid, bigint, text, text, uuid, jsonb) TO authenticated;

-- MGT-198-AC8m: the lines of the income report. The whole difference of the expense, whoever bears it: that report counts whole expenses.
CREATE FUNCTION app.expense_corrections_booked(p_org uuid, p_from date, p_to date) RETURNS TABLE (correction_id uuid, expense_id uuid, booked date, amount_minor bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'stmt.view');
  RETURN QUERY SELECT c.id, c.expense_id, c.booked_month, c.amount_minor - c.was_minor FROM app.expense_corrections c
    WHERE c.org_id = p_org AND c.booked_month BETWEEN p_from AND p_to AND c.amount_minor <> c.was_minor;
END $$;
REVOKE ALL ON FUNCTION app.expense_corrections_booked(uuid, date, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.expense_corrections_booked(uuid, date, date) TO authenticated;
CREATE INDEX expense_corrections_booked ON app.expense_corrections (org_id, booked_month);

CREATE FUNCTION app.expense_correction_store(p_org uuid, p_correction uuid, p_report jsonb, p_follows boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO app.expense_correction_differences (org_id, correction_id, statement_id, version_id, target_minor, amount_minor, freed, follows_version)
  SELECT p_org, p_correction, s.id, latest.id, (p_report->>'target')::bigint, (p_report->>'difference')::bigint, coalesce(p_report->'freed', '[]'::jsonb), p_follows
    FROM public.owner_statements s
    LEFT JOIN LATERAL (SELECT v.id FROM app.b014_statement_versions v WHERE v.org_id = s.org_id AND v.statement_id = s.id ORDER BY v.version_no DESC LIMIT 1) latest ON true
   WHERE s.org_id = p_org AND s.id = (p_report->>'reportId')::uuid AND s.status = 'issued' AND latest.id IS NOT DISTINCT FROM (p_report->>'versionId')::uuid;
  IF NOT FOUND THEN RAISE EXCEPTION 'Expense correction refused' USING ERRCODE = '22023'; END IF;
END $$;
REVOKE ALL ON FUNCTION app.expense_correction_store(uuid, uuid, jsonb, boolean) FROM PUBLIC, anon, authenticated, service_role;

-- What a new version of a report deducted too much goes back too (follows_version). It belongs to the last correction of that report.
CREATE FUNCTION app.record_expense_correction_return(p_org uuid, p_report jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  last uuid;
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'stmt.generate');
  SELECT d.correction_id INTO last FROM app.expense_correction_differences d
   WHERE d.org_id = p_org AND d.statement_id = (p_report->>'reportId')::uuid ORDER BY d.seq DESC LIMIT 1;
  IF last IS NULL THEN RAISE EXCEPTION 'Expense correction refused' USING ERRCODE = '22023'; END IF;
  PERFORM app.expense_correction_store(p_org, last, p_report, true);
END $$;
REVOKE ALL ON FUNCTION app.record_expense_correction_return(uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.record_expense_correction_return(uuid, jsonb) TO authenticated;

-- Staff settled this with the owner themselves; no money moves. What is left of a difference is all of it while no report holds it, else the part
-- that report couldn't deduct. 'recorded' (also for the same press again), 'invalid', or 'changed' when the amount isn't what is left now.
CREATE FUNCTION app.settle_expense_corrections(p_org uuid, p_differences uuid[], p_amount bigint, p_settled_on date, p_note text, p_request uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ids uuid[] := ARRAY(SELECT DISTINCT x FROM unnest(p_differences) x);
  f record;
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'stmt.generate');
  WITH open AS (
    SELECT d.id, st.owner_contact_id::text || ' ' || st.currency::text AS owner, z.difference_id IS NOT NULL AS settled,
           d.amount_minor - coalesce(held.applied_minor, 0) AS amount,
           coalesce(z.request_id = p_request AND z.note = p_note AND z.settled_on = p_settled_on, false) AS mine
      FROM app.expense_correction_differences d JOIN public.owner_statements st ON st.org_id = d.org_id AND st.id = d.statement_id
      LEFT JOIN app.expense_correction_settlements z ON z.org_id = d.org_id AND z.difference_id = d.id
      LEFT JOIN LATERAL app.expense_correction_on_report(d.org_id, d.id) held ON true
     WHERE d.org_id = p_org AND d.id = ANY (ids))
  SELECT count(*) AS n, count(DISTINCT owner) AS owners, bool_and(mine) AS mine, bool_or(settled OR amount = 0) AS gone, sum(amount) AS total INTO f FROM open;
  IF f.n = 0 OR f.n <> cardinality(ids) OR f.owners <> 1 THEN RETURN 'invalid'; END IF;
  IF f.mine THEN RETURN 'recorded'; END IF;
  IF f.gone OR f.total <> p_amount THEN RETURN 'changed'; END IF;
  INSERT INTO app.expense_correction_settlements (org_id, difference_id, amount_minor, settled_on, note, request_id, actor_user_id)
  SELECT p_org, d.id, d.amount_minor - coalesce(held.applied_minor, 0), p_settled_on, p_note, p_request, auth.uid()
    FROM app.expense_correction_differences d LEFT JOIN LATERAL app.expense_correction_on_report(d.org_id, d.id) held ON true
   WHERE d.org_id = p_org AND d.id = ANY (ids);
  RETURN 'recorded';
END $$;
REVOKE ALL ON FUNCTION app.settle_expense_corrections(uuid, uuid[], bigint, date, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.settle_expense_corrections(uuid, uuid[], bigint, date, text, uuid) TO authenticated;

-- MGT-198-AC8h: a report's document also returns its corrections of earlier reports, those without an amount included, with the facts their
-- sentences need. Only those keys, and a tenant's name in another expense's text is hidden from the owner like in the line's own text.
DO $patch$
DECLARE
  v_def text := pg_get_functiondef('app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure);
  v_line constant text := $old$      WHERE e.org_id=s.org_id AND e.id=(l->>'expense_id')::uuid)))
    ORDER BY$old$;
  v_line_new constant text := $new$      WHERE e.org_id=s.org_id AND e.id=(l->>'expense_id')::uuid)))
    || CASE WHEN jsonb_typeof(l->'correction')='object' THEN jsonb_build_object('due',l->>'due','correction',
      (SELECT jsonb_object_agg(k,l->'correction'->k) FROM unnest(ARRAY['month','expense','order','follows','was','wasOwner','now','nowOwner','readBefore',
         'target','difference','returned','byHand','property','unit','company','bill']) k)
      || jsonb_build_object('others',(SELECT coalesce(jsonb_agg(jsonb_build_object('amount',o->>'amount','name',CASE WHEN p_kind='owner' AND NOT show_names AND EXISTS (
           SELECT 1 FROM public.contacts t WHERE t.org_id=s.org_id AND t.is_tenant AND length(btrim(t.display_name))>=2
             AND strpos(o->>'name',btrim(t.display_name))>0) THEN NULL ELSE o->>'name' END) ORDER BY n),'[]'::jsonb)
         FROM jsonb_array_elements(l#>'{correction,others}') WITH ORDINALITY x(o,n)))) ELSE '{}'::jsonb END
    ORDER BY$new$;
  v_zero constant text := $old$    WHERE l->>'line_type'<>'expense' OR (l->>'amount')::numeric<>0;$old$;
  v_zero_new constant text := $new$    WHERE l->>'line_type'<>'expense' OR (l->>'amount')::numeric<>0 OR l ? 'correction';$new$;
BEGIN
  IF (length(v_def) - length(replace(v_def, v_line, ''))) <> length(v_line) OR (length(v_def) - length(replace(v_def, v_zero, ''))) <> length(v_zero) THEN
    RAISE EXCEPTION 'app.statement_document changed since this migration was written';
  END IF;
  EXECUTE replace(replace(v_def, v_line, v_line_new), v_zero, v_zero_new);
END $patch$;
COMMIT;
