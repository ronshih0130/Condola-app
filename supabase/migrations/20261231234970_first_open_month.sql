-- Which month an item counts in when its own month is already closed or reported (CoS 2026-12-22, MGT-198-AC4).
-- One rule for a late payment, a late Taipower bill and a wrong expense: the first month, starting with the item's own,
-- that is not closed for the company and for which that owner has no issued report in that currency.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- One row per company. Whoever places an item, issues a report or closes a month changes this row first. A plain
-- advisory lock is not enough: a report is calculated on a snapshot taken before it could wait for the lock, and would
-- miss an item that was placed in the meantime. A changed row makes that transaction fail and start again.
CREATE TABLE app.owner_month_guards (
  org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  seq bigint NOT NULL DEFAULT 1
);
ALTER TABLE app.owner_month_guards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE app.owner_month_guards FROM PUBLIC, anon, authenticated, service_role;

-- A stalled holder must not hang every report and closing of the company: after 5 seconds the caller gets 55P03.
CREATE FUNCTION app.lock_owner_months(p_org uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '5s' AS $$
BEGIN
  IF NOT (coalesce(app.has_role(p_org, ARRAY['admin','manager','accountant']::public.org_role[]), false)
      OR coalesce(auth.role(), '') = 'service_role') THEN
    RAISE EXCEPTION 'Owner months unavailable' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.owner_month_guards AS g (org_id) VALUES (p_org)
    ON CONFLICT (org_id) DO UPDATE SET seq = g.seq + 1;
END $$;
REVOKE ALL ON FUNCTION app.lock_owner_months(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.lock_owner_months(uuid) TO authenticated, service_role;

-- Returns the first day of the month and stores nothing: enough for a note on a page (MGT-200). Without the lock the
-- answer can change before anything is saved.
CREATE FUNCTION app.preview_open_month(p_org uuid, p_owner uuid, p_currency text, p_day date) RETURNS date
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_month date;
BEGIN
  IF NOT (coalesce(app.has_role(p_org, ARRAY['admin','manager','accountant']::public.org_role[]), false)
      OR coalesce(auth.role(), '') = 'service_role') THEN
    RAISE EXCEPTION 'Owner months unavailable' USING ERRCODE = '42501';
  END IF;
  -- An unknown currency would match no report and silently give a month that is already reported.
  IF p_day IS NULL OR NOT EXISTS (SELECT 1 FROM public.currencies u WHERE u.code::text = p_currency) OR NOT EXISTS (
    SELECT 1 FROM public.contacts c WHERE c.org_id = p_org AND c.id = p_owner AND c.is_owner) THEN
    RAISE EXCEPTION 'Owner month input' USING ERRCODE = '22023';
  END IF;
  -- Closing a month closes every month before it (the same reading as fn_expense_locks).
  SELECT greatest(date_trunc('month', p_day)::date, (max(date_trunc('month', m.period_month)) + interval '1 month')::date)
    INTO v_month FROM public.month_closes m WHERE m.org_id = p_org;
  -- Anything but a voided report keeps its month, exactly what stops generateStatement from issuing a second one.
  WHILE EXISTS (SELECT 1 FROM public.owner_statements s WHERE s.org_id = p_org AND s.owner_contact_id = p_owner
      AND s.currency = p_currency AND s.period_start = v_month AND s.status IN ('draft','issued')) LOOP
    v_month := (v_month + interval '1 month')::date;
  END LOOP;
  RETURN v_month;
END $$;
REVOKE ALL ON FUNCTION app.preview_open_month(uuid, uuid, text, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.preview_open_month(uuid, uuid, text, date) TO authenticated, service_role;

-- The same answer for the moment an item is saved: it takes the lock first, so the month holds until the caller commits.
-- Two statements on purpose: the month is read on a snapshot taken after the wait for the lock.
CREATE FUNCTION app.first_open_month(p_org uuid, p_owner uuid, p_currency text, p_day date) RETURNS date
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.lock_owner_months(p_org);
  RETURN app.preview_open_month(p_org, p_owner, p_currency, p_day);
END $$;
REVOKE ALL ON FUNCTION app.first_open_month(uuid, uuid, text, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.first_open_month(uuid, uuid, text, date) TO authenticated, service_role;
COMMIT;
