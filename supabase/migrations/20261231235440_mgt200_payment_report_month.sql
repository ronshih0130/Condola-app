-- MGT-200 (CoS 2026-12-22): a payment keeps its real date. When that month is already closed, or the owner's report for it is
-- issued, the money counts in the owner's first open month instead. The month is fixed when the payment is confirmed.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- NULL: the month of the real date. Same meaning as expenses.report_month (MGT-198).
ALTER TABLE public.payments ADD COLUMN report_month date;
ALTER TABLE public.payments ADD CONSTRAINT payments_report_month_check CHECK (report_month IS NULL
  OR (report_month = date_trunc('month', report_month)::date AND report_month >= date_trunc('month', paid_on)::date
      AND status IN ('confirmed','reversed')));
CREATE INDEX payments_report_month_idx ON public.payments (org_id, report_month) WHERE report_month IS NOT NULL;

-- Whose report a day's money belongs to. An owner added with the import starts on the day of the import, so when no
-- ownership covers the day, whoever had it until that day counts, else whoever had it first after it. An archived owner
-- gets no report, and their money isn't given to anybody else.
CREATE FUNCTION app.property_owners_on(p_org uuid, p_property uuid, p_day date) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  WITH held AS (
    SELECT po.owner_contact_id AS id, c.is_owner AND c.archived_at IS NULL AS live, CASE
        WHEN po.effective_from <= p_day AND (po.effective_to IS NULL OR po.effective_to > p_day) THEN date '-infinity'
        WHEN po.effective_from <= p_day THEN p_day ELSE po.effective_from END AS turn
      FROM public.property_owners po
      JOIN public.contacts c ON c.org_id = po.org_id AND c.id = po.owner_contact_id
     WHERE po.org_id = p_org AND po.property_id = p_property AND (po.effective_to IS NULL OR po.effective_to >= p_day)
  )
  SELECT DISTINCT held.id FROM held WHERE held.live AND held.turn = (SELECT min(h.turn) FROM held h)
$$;
REVOKE ALL ON FUNCTION app.property_owners_on(uuid, uuid, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.property_owners_on(uuid, uuid, date) TO authenticated, service_role;

-- NULL when the money counts in the month of its own date, or when nobody gets a report for this property. With several
-- owners it is the first month open for all of them, so that every report shows the payment once.
-- It takes no lock: whoever saves the answer calls app.lock_owner_months before any payment or invoice row is locked.
CREATE FUNCTION app.payment_report_month(p_org uuid, p_property uuid, p_currency text, p_day date) RETURNS date
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_owners uuid[];
  v_own date := date_trunc('month', p_day)::date;
  v_month date := v_own;
  v_next date;
BEGIN
  IF NOT (coalesce(app.has_role(p_org, ARRAY['admin','manager','accountant']::public.org_role[]), false)
      OR coalesce(auth.role(), '') = 'service_role') THEN
    RAISE EXCEPTION 'Owner months unavailable' USING ERRCODE = '42501';
  END IF;
  v_owners := ARRAY(SELECT app.property_owners_on(p_org, p_property, p_day));
  IF p_day IS NULL OR cardinality(v_owners) = 0 THEN RETURN NULL; END IF;
  LOOP
    SELECT max(app.preview_open_month(p_org, o.id, p_currency, v_month)) INTO v_next FROM unnest(v_owners) AS o(id);
    EXIT WHEN v_next = v_month;
    v_month := v_next;
  END LOOP;
  RETURN nullif(v_month, v_own);
END $$;
REVOKE ALL ON FUNCTION app.payment_report_month(uuid, uuid, text, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.payment_report_month(uuid, uuid, text, date) TO authenticated, service_role;

-- The owner's list of payments behind the rent: the payment is found by the month it counts in. Nothing else changes.
DO $patch$
DECLARE
  v_def text := pg_get_functiondef('app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure);
  v_old constant text := 'AND p.paid_on BETWEEN s.period_start AND s.period_end';
  v_new constant text := 'AND coalesce(p.report_month,p.paid_on) BETWEEN s.period_start AND s.period_end';
BEGIN
  IF (length(v_def) - length(replace(v_def, v_old, ''))) <> length(v_old) THEN
    RAISE EXCEPTION 'app.statement_document changed since this migration was written';
  END IF;
  EXECUTE replace(v_def, v_old, v_new);
END $patch$;
COMMIT;
