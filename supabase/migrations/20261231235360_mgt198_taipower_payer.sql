-- MGT-198-AC1 to AC4b (Ron 2026-12-22: "每個物件不同"). Who pays the Taipower bill is answered once per property. When the
-- company pays, the whole bill is one owner expense; it can cover several months and count in a later month.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Its own table, not a column on properties: an answer must not make a prepared or issued report look changed.
CREATE TABLE app.property_taipower_payers (
  org_id uuid NOT NULL,
  property_id uuid NOT NULL,
  payer text NOT NULL CHECK (payer IN ('company','owner')),
  set_by uuid NOT NULL,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, property_id),
  FOREIGN KEY (org_id, property_id) REFERENCES public.properties(org_id, id) ON DELETE CASCADE
);
ALTER TABLE app.property_taipower_payers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE app.property_taipower_payers FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app.taipower_payer(p_org uuid, p_property uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT coalesce(app.has_role(p_org, ARRAY['admin','manager','accountant','maintenance']::public.org_role[]), false) THEN
    RAISE EXCEPTION 'Taipower payer unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN (SELECT t.payer FROM app.property_taipower_payers t WHERE t.org_id = p_org AND t.property_id = p_property);
END $$;
REVOKE ALL ON FUNCTION app.taipower_payer(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.taipower_payer(uuid, uuid) TO authenticated;

-- p_change false: the first answer, by whoever may register electricity. It never replaces an answer; the stored one is
-- returned, so the caller sees a colleague's different answer. p_change true: an administrator on the property page.
CREATE FUNCTION app.set_taipower_payer(p_org uuid, p_property uuid, p_payer text, p_change boolean) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_payer text;
  v_before text;
  v_written boolean;
BEGIN
  IF auth.uid() IS NULL OR p_change IS NULL OR NOT coalesce(app.has_role(p_org,
      CASE WHEN p_change THEN ARRAY['admin'] ELSE ARRAY['admin','manager'] END::public.org_role[]), false) THEN
    RAISE EXCEPTION 'Taipower payer unavailable' USING ERRCODE = '42501';
  END IF;
  IF p_payer IS NULL OR p_payer NOT IN ('company','owner') OR NOT EXISTS (SELECT 1 FROM public.properties p
      WHERE p.org_id = p_org AND p.id = p_property AND p.archived_at IS NULL) THEN
    RAISE EXCEPTION 'Taipower payer input' USING ERRCODE = '22023';
  END IF;
  SELECT t.payer INTO v_before FROM app.property_taipower_payers t WHERE t.org_id = p_org AND t.property_id = p_property;
  IF p_change THEN
    INSERT INTO app.property_taipower_payers AS t (org_id, property_id, payer, set_by) VALUES (p_org, p_property, p_payer, auth.uid())
      ON CONFLICT (org_id, property_id) DO UPDATE SET payer = EXCLUDED.payer, set_by = EXCLUDED.set_by, set_at = clock_timestamp()
      WHERE t.payer IS DISTINCT FROM EXCLUDED.payer;
  ELSE
    INSERT INTO app.property_taipower_payers (org_id, property_id, payer, set_by) VALUES (p_org, p_property, p_payer, auth.uid())
      ON CONFLICT (org_id, property_id) DO NOTHING;
  END IF;
  v_written := FOUND;
  SELECT t.payer INTO v_payer FROM app.property_taipower_payers t WHERE t.org_id = p_org AND t.property_id = p_property;
  IF v_written THEN
    INSERT INTO public.audit_log (org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, old_row, new_row, reason)
    VALUES (p_org, auth.uid(), 'app', 'property_taipower_payers', p_property::text, 
      (CASE WHEN v_before IS NULL THEN 'insert' ELSE 'update' END)::public.audit_action,
      'taipower_payer', CASE WHEN v_before IS NULL THEN NULL ELSE jsonb_build_object('payer', v_before) END, jsonb_build_object('payer', v_payer), 'taipower_payer');
  END IF;
  RETURN v_payer;
END $$;
REVOKE ALL ON FUNCTION app.set_taipower_payer(uuid, uuid, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.set_taipower_payer(uuid, uuid, text, boolean) TO authenticated;

-- A row with a period IS a Taipower bill: its text and category can be edited, its period can't. One bill per unit and day.
-- incurred_on stays the real date. report_month is set only when the item counts in a LATER month than its own
-- (app.first_open_month); empty means its own month, which is every row that exists today.
ALTER TABLE public.expenses
  ADD COLUMN period_start date,
  ADD COLUMN period_end date,
  ADD COLUMN report_month date,
  ADD CONSTRAINT expenses_period_chk CHECK ((period_start IS NULL) = (period_end IS NULL) AND (period_start IS NULL OR period_start <= period_end)),
  ADD CONSTRAINT expenses_report_month_chk CHECK (report_month IS NULL OR (report_month > incurred_on AND extract(day FROM report_month) = 1)),
  ADD CONSTRAINT expenses_period_unit_chk CHECK (period_start IS NULL OR unit_id IS NOT NULL),
  ADD CONSTRAINT expenses_taipower_bill_excl EXCLUDE USING gist (org_id WITH =, unit_id WITH =, daterange(period_start, period_end, '[]') WITH &&)
    WHERE (period_start IS NOT NULL AND status <> 'void');

-- Same trigger, with one change: "its month" is the month it counts in. That month, and not the real date, must be open.
CREATE OR REPLACE FUNCTION public.fn_expense_locks() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  closed date;
  issued boolean;
  org uuid;
  counts date;
BEGIN
  IF TG_OP = 'DELETE' THEN
    org := OLD.org_id;
    counts := coalesce(OLD.report_month, OLD.incurred_on);
  ELSE
    org := NEW.org_id;
    counts := coalesce(NEW.report_month, NEW.incurred_on);
  END IF;

  -- Lock the close row this check uses so a concurrent close cannot move under us.
  SELECT period_month INTO closed
    FROM month_closes
   WHERE org_id = org
   ORDER BY period_month DESC
   LIMIT 1
   FOR SHARE;

  IF closed IS NOT NULL AND to_char(counts, 'YYYY-MM') <= to_char(closed, 'YYYY-MM') THEN
    RAISE EXCEPTION 'month is closed' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE'
     AND closed IS NOT NULL
     AND to_char(coalesce(OLD.report_month, OLD.incurred_on), 'YYYY-MM') <= to_char(closed, 'YYYY-MM') THEN
    RAISE EXCEPTION 'month is closed' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    SELECT EXISTS (
      SELECT 1
        FROM owner_statement_lines l
        JOIN owner_statements s ON s.id = l.statement_id
       WHERE l.expense_id = NEW.id
         AND s.org_id = NEW.org_id
         AND s.status <> 'void'
    ) INTO issued;
    IF issued AND (
      NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
      OR NEW.incurred_on IS DISTINCT FROM OLD.incurred_on
      OR NEW.report_month IS DISTINCT FROM OLD.report_month
      OR NEW.period_start IS DISTINCT FROM OLD.period_start
      OR NEW.period_end IS DISTINCT FROM OLD.period_end
      OR NEW.property_id IS DISTINCT FROM OLD.property_id
      OR (NEW.period_start IS NOT NULL AND NEW.unit_id IS DISTINCT FROM OLD.unit_id)
      OR NEW.currency IS DISTINCT FROM OLD.currency
      OR NEW.bill_to IS DISTINCT FROM OLD.bill_to
      OR (NEW.status = 'void' AND OLD.status IS DISTINCT FROM 'void')
    ) THEN
      RAISE EXCEPTION 'expense is on an issued statement' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
COMMIT;
