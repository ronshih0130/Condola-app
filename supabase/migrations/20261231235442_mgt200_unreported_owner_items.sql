-- MGT-200-AC8 (CoS 2026-12-22): money already saved that is in no owner's report. Staff see it in a list and choose the month it counts in.
-- Example: a payment of 28 November saved while the property had no owner; the owner is added on 20 December.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Set when staff place a payment from the list: the day that decides its turn on its bill. An issued report already shared the bill between
-- its payments, so this one must stand where those reports had it: at its real date, or right after a payment reported before this one was confirmed.
ALTER TABLE public.payments ADD COLUMN bill_turn_on date,
  ADD CONSTRAINT payments_bill_turn_check CHECK (bill_turn_on IS NULL OR (report_month IS NOT NULL AND bill_turn_on >= paid_on));

-- One row per payment or expense that no owner's report holds and none will. `month` is the first month that can still take it.
-- p_item: only this one. Left out: money no bill used yet, and properties without an owner. `turn`: what bill_turn_on becomes (payments only).
-- `amount` is the whole payment on its bills; how much of it is the owner's (not a deposit) is worked out by the server, like in the report.
CREATE FUNCTION app.unreported_owner_items(p_org uuid, p_item uuid DEFAULT NULL)
RETURNS TABLE (kind text, item uuid, property_id uuid, unit_id uuid, day date, currency text, amount bigint, text text, category text, owners uuid[], month date, turn date)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF NOT (coalesce(app.has_role(p_org, ARRAY['admin','manager','accountant']::public.org_role[]), false)
      OR coalesce(auth.role(), '') = 'service_role') THEN
    RAISE EXCEPTION 'Owner items unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH documents AS MATERIALIZED (
    -- What each report says now: its latest version, else the original.
    SELECT s.owner_contact_id, s.currency::text AS currency, s.period_start, coalesce(latest.created_at, s.issued_at) AS at, d.detail
      FROM public.owner_statements s
      LEFT JOIN LATERAL (SELECT v.id, v.created_at FROM app.b014_statement_versions v WHERE v.org_id = s.org_id AND v.statement_id = s.id
        ORDER BY v.version_no DESC LIMIT 1) latest ON true
      LEFT JOIN app.owner_statement_details d ON d.org_id = s.org_id AND d.statement_id = s.id AND d.version_id IS NOT DISTINCT FROM latest.id
     WHERE s.org_id = p_org AND s.status IN ('draft','issued')
  ), shown AS MATERIALIZED (
    SELECT (r->>'payment_id')::uuid AS id, d.at FROM documents d CROSS JOIN LATERAL jsonb_array_elements(d.detail->'receipts') r
    UNION SELECT (l->>'expense_id')::uuid, d.at FROM documents d CROSS JOIN LATERAL jsonb_array_elements(d.detail->'lines') l WHERE l->>'expense_id' IS NOT NULL
  ), undetailed AS MATERIALIZED (
    -- Reports from before details were kept can't be read back, so their month counts as reported.
    SELECT po.property_id, d.currency, d.period_start, min(d.at) AS at FROM documents d
      JOIN public.property_owners po ON po.org_id = p_org AND po.owner_contact_id = d.owner_contact_id WHERE d.detail IS NULL GROUP BY 1, 2, 3
  ), items AS MATERIALIZED (
    SELECT 'payment'::text AS kind, p.id, p.property_id, l.unit_id, p.paid_on AS day, p.currency::text AS currency, a.amount,
           NULL::text AS text, NULL::text AS category, p.report_month, coalesce(p.report_month, date_trunc('month', p.paid_on::timestamp)::date) AS own
      FROM public.payments p JOIN public.leases l ON l.org_id = p.org_id AND l.id = p.lease_id
      JOIN LATERAL (SELECT sum(x.amount_minor)::bigint AS amount FROM public.payment_allocations x WHERE x.org_id = p.org_id AND x.payment_id = p.id) a ON a.amount > 0
     WHERE p.org_id = p_org AND p.status = 'confirmed' AND NOT p.is_deposit AND (p_item IS NULL OR p.id = p_item)
    UNION ALL
    SELECT 'expense', e.id, e.property_id, e.unit_id, e.incurred_on, e.currency::text, e.amount_minor, e.description, e.category, e.report_month,
           coalesce(e.report_month, date_trunc('month', e.incurred_on::timestamp)::date)
      FROM public.expenses e
     WHERE e.org_id = p_org AND e.status IN ('approved','posted') AND e.bill_to = 'owner' AND (p_item IS NULL OR e.id = p_item)
  ), waiting AS MATERIALIZED (
    SELECT i.* FROM items i
      -- The first close that covers the month. Who came later was not asked about it when it was closed.
      LEFT JOIN LATERAL (SELECT min(m.created_at) AS at FROM public.month_closes m WHERE m.org_id = p_org AND date_trunc('month', m.period_month) >= i.own) closed ON true
     WHERE NOT EXISTS (SELECT 1 FROM shown WHERE shown.id = i.id)
       AND NOT EXISTS (SELECT 1 FROM undetailed u WHERE u.property_id = i.property_id AND u.currency = i.currency AND u.period_start = i.own)
       -- Somebody's report for its month is still to be made and will hold it.
       AND NOT EXISTS (SELECT 1 FROM public.property_owners po
         JOIN public.contacts c ON c.org_id = po.org_id AND c.id = po.owner_contact_id AND c.is_owner AND c.archived_at IS NULL
        WHERE po.org_id = p_org AND po.property_id = i.property_id
          AND (closed.at IS NULL OR po.created_at <= closed.at)
          AND NOT EXISTS (SELECT 1 FROM public.owner_statements s WHERE s.owner_contact_id = po.owner_contact_id AND s.currency = i.currency::bpchar
            AND s.period_start = i.own AND s.status IN ('draft','issued'))
          AND CASE WHEN i.report_month IS NULL THEN app.owned_in_month(po.effective_from, po.effective_to, i.own)
            ELSE po.owner_contact_id IN (SELECT app.property_owners_on(p_org, i.property_id, i.day)) END)
  ), placed AS MATERIALIZED (
    SELECT w.*, app.payment_report_month(p_org, w.property_id, w.currency, w.day) AS month FROM waiting w
  )
  SELECT p.kind, p.id, p.property_id, p.unit_id, p.day, p.currency, p.amount, p.text, p.category,
         ARRAY(SELECT o.id FROM app.property_owners_on(p_org, p.property_id, p.day) AS o(id) ORDER BY o.id), p.month,
         CASE WHEN p.kind = 'payment' THEN greatest(p.day, (
           SELECT max(coalesce(q.bill_turn_on, q.report_month, q.paid_on)) + 1
             FROM public.payments self
             JOIN public.payment_allocations mine ON mine.org_id = p_org AND mine.payment_id = self.id
             JOIN public.payment_allocations other ON other.org_id = p_org AND other.invoice_id = mine.invoice_id AND other.payment_id <> self.id
             JOIN public.payments q ON q.org_id = p_org AND q.id = other.payment_id AND q.status = 'confirmed'
            WHERE self.org_id = p_org AND self.id = p.id
              AND (EXISTS (SELECT 1 FROM shown WHERE shown.id = q.id AND shown.at < self.confirmed_at)
                OR EXISTS (SELECT 1 FROM undetailed u WHERE u.property_id = q.property_id AND u.currency = q.currency::text AND u.at < self.confirmed_at
                  AND u.period_start = coalesce(q.report_month, date_trunc('month', q.paid_on::timestamp)::date))))) END
    FROM placed p WHERE p.month > p.own;
END $$;
REVOKE ALL ON FUNCTION app.unreported_owner_items(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.unreported_owner_items(uuid, uuid) TO authenticated, service_role;

-- A closed month refuses every change to its expenses. One exception: an expense from this list moves to its open month, and nothing else on it changes.
DO $patch$
DECLARE
  v_def text := pg_get_functiondef('public.fn_expense_locks()'::regprocedure);
  v_old constant text := $old$<= to_char(closed, 'YYYY-MM') THEN
    RAISE EXCEPTION 'month is closed' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN$old$;
  v_new constant text := $new$<= to_char(closed, 'YYYY-MM')
     AND NOT ((to_jsonb(NEW) - 'report_month' - 'updated_at') = (to_jsonb(OLD) - 'report_month' - 'updated_at')
       AND EXISTS (SELECT 1 FROM app.unreported_owner_items(OLD.org_id, OLD.id) i WHERE i.kind = 'expense' AND i.month = NEW.report_month)) THEN
    RAISE EXCEPTION 'month is closed' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN$new$;
BEGIN
  IF (length(v_def) - length(replace(v_def, v_old, ''))) <> length(v_old) THEN
    RAISE EXCEPTION 'public.fn_expense_locks changed since this migration was written';
  END IF;
  EXECUTE replace(v_def, v_old, v_new);
END $patch$;
COMMIT;
