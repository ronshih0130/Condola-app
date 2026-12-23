-- MGT-200-AC7 (CoS 2026-12-22): money dated before the owner's first report counts in the first report that can still change.
-- Example: an owner added by the import on 20 December isn't on November's list, so a payment dated 28 November counts in December.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- When an owner is on a month's report list. The list (statementRoster) and the rule below both ask this function, so they can't drift apart.
CREATE FUNCTION app.owned_in_month(p_from date, p_to date, p_month date) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_from < p_month + interval '1 month' AND (p_to IS NULL OR p_to > p_month)
$$;
REVOKE ALL ON FUNCTION app.owned_in_month(date, date, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.owned_in_month(date, date, date) TO authenticated, service_role;

-- The first month, from the day's own month on, for which this owner is on the list in this currency. NULL: none.
-- Whoever had a property on that day gets the day's own month, so this only moves money from before the owner came to Condola.
CREATE FUNCTION app.owner_report_start(p_org uuid, p_owner uuid, p_currency text, p_day date) RETURNS date
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT min(m.month) FROM public.property_owners po
    JOIN public.properties p ON p.org_id = po.org_id AND p.id = po.property_id AND p.currency::text = p_currency
    CROSS JOIN LATERAL (SELECT greatest(date_trunc('month', po.effective_from::timestamp), date_trunc('month', p_day::timestamp))::date AS month) m
   WHERE po.org_id = p_org AND po.owner_contact_id = p_owner AND app.owned_in_month(po.effective_from, po.effective_to, m.month)
$$;
REVOKE ALL ON FUNCTION app.owner_report_start(uuid, uuid, text, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.owner_report_start(uuid, uuid, text, date) TO authenticated, service_role;

-- The body of app.preview_open_month with the start added. p_from: not before this month (used for several owners); the start is always
-- that of the item's real date.
CREATE FUNCTION app.open_month_from(p_org uuid, p_owner uuid, p_currency text, p_day date, p_from date) RETURNS date
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_month date;
BEGIN
  IF NOT (coalesce(app.has_role(p_org, ARRAY['admin','manager','accountant']::public.org_role[]), false)
      OR coalesce(auth.role(), '') = 'service_role') THEN
    RAISE EXCEPTION 'Owner months unavailable' USING ERRCODE = '42501';
  END IF;
  IF p_day IS NULL OR p_from IS NULL OR NOT EXISTS (SELECT 1 FROM public.currencies u WHERE u.code::text = p_currency) OR NOT EXISTS (
    SELECT 1 FROM public.contacts c WHERE c.org_id = p_org AND c.id = p_owner AND c.is_owner) THEN
    RAISE EXCEPTION 'Owner month input' USING ERRCODE = '22023';
  END IF;
  -- Closing a month closes every month before it (the same reading as fn_expense_locks).
  SELECT greatest(date_trunc('month', p_day)::date, date_trunc('month', p_from)::date, app.owner_report_start(p_org, p_owner, p_currency, p_day),
      (max(date_trunc('month', m.period_month)) + interval '1 month')::date)
    INTO v_month FROM public.month_closes m WHERE m.org_id = p_org;
  -- Anything but a voided report keeps its month, exactly what stops generateStatement from issuing a second one.
  WHILE EXISTS (SELECT 1 FROM public.owner_statements s WHERE s.org_id = p_org AND s.owner_contact_id = p_owner
      AND s.currency = p_currency AND s.period_start = v_month AND s.status IN ('draft','issued')) LOOP
    v_month := (v_month + interval '1 month')::date;
  END LOOP;
  RETURN v_month;
END $$;
REVOKE ALL ON FUNCTION app.open_month_from(uuid, uuid, text, date, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.open_month_from(uuid, uuid, text, date, date) TO authenticated, service_role;

-- Same name, answer and rights; app.first_open_month asks it as before.
CREATE OR REPLACE FUNCTION app.preview_open_month(p_org uuid, p_owner uuid, p_currency text, p_day date) RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT app.open_month_from(p_org, p_owner, p_currency, p_day, p_day)
$$;

-- As before, with the real date kept through the search for a month that is open for all owners.
CREATE OR REPLACE FUNCTION app.payment_report_month(p_org uuid, p_property uuid, p_currency text, p_day date) RETURNS date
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
    SELECT max(app.open_month_from(p_org, o.id, p_currency, p_day, v_month)) INTO v_next FROM unnest(v_owners) AS o(id);
    EXIT WHEN v_next = v_month;
    v_month := v_next;
  END LOOP;
  RETURN nullif(v_month, v_own);
END $$;

-- What an issued report holds from before that owner's first one, for the line under those items. Only for the owner of the report.
-- The server matches the text and the amount with the report's lines; the text itself is never sent on, it can hold a hidden name.
CREATE FUNCTION app.owner_first_report_items(p_statement uuid) RETURNS TABLE (payment text, text text, amount text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT i.payment, i.text, i.amount
    FROM public.owner_statements s CROSS JOIN LATERAL (
      SELECT p.id::text AS payment, NULL::text AS text, p.amount_minor::text AS amount, p.paid_on AS day, p.property_id FROM public.payments p
       WHERE p.org_id = s.org_id AND p.report_month = s.period_start AND p.currency = s.currency AND p.status = 'confirmed'
      UNION ALL SELECT NULL, coalesce(nullif(btrim(e.description), ''), e.category), e.amount_minor::text, e.incurred_on, e.property_id FROM public.expenses e
       WHERE e.org_id = s.org_id AND e.report_month = s.period_start AND e.currency = s.currency AND e.status IN ('approved','posted') AND e.bill_to = 'owner'
    ) i
   WHERE s.id = p_statement AND s.status = 'issued' AND app.is_my_contact(s.owner_contact_id)
     AND s.owner_contact_id IN (SELECT app.property_owners_on(s.org_id, i.property_id, i.day))
     AND i.day < app.owner_report_start(s.org_id, s.owner_contact_id, s.currency::text, i.day)
$$;
REVOKE ALL ON FUNCTION app.owner_first_report_items(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.owner_first_report_items(uuid) TO authenticated, service_role;
COMMIT;
