-- MGT-228 / MGT-198-AC8m: the expense page asked for each of its expenses, twice, which reports hold it, and each time went through every issued
-- report of the company: about 5 seconds for 300 expenses and 480 reports. Now one pass for the whole page: what names one of the expenses
-- (a deduction, a line, a correction), the reports behind that, their latest versions, and only then the join. An expense that nothing names
-- costs nothing further. Same answer as before, same checks, same grants. app.expense_correction_held stays for the page of one expense.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Only a function we know is replaced: the one of 20261231235675, or this one when the file runs a second time.
DO $preflight$
DECLARE body text;
BEGIN
  SELECT f.prosrc INTO body FROM pg_catalog.pg_proc f WHERE f.oid = to_regprocedure('app.expense_corrections_overview(uuid,uuid[])');
  IF body IS NULL THEN RAISE EXCEPTION 'expense overview: the function is missing' USING ERRCODE = '23514'; END IF;
  IF md5(body) NOT IN ('8197a0c16a852ba7dbd4edda45509731', '9399ff043b19b351705bcb1f97c7429c') THEN RAISE EXCEPTION 'expense overview: the function has changed' USING ERRCODE = '23514'; END IF;
END $preflight$;

CREATE OR REPLACE FUNCTION app.expense_corrections_overview(p_org uuid, p_expenses uuid[]) RETURNS TABLE (expense_id uuid, overview jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'exp.add');
  RETURN QUERY
  WITH corrected AS MATERIALIZED (SELECT c.* FROM app.expense_corrections c WHERE c.org_id = p_org AND c.expense_id = ANY (p_expenses)),
  reached AS MATERIALIZED (SELECT d.*, c.expense_id FROM app.expense_correction_differences d JOIN corrected c ON c.id = d.correction_id WHERE d.org_id = p_org),
  named AS MATERIALIZED (
    SELECT o.expense_id, o.statement_id, 'deducted' AS how, o.version_id FROM app.owner_statement_offsets o WHERE o.org_id = p_org AND o.expense_id = ANY (p_expenses)
    UNION ALL
    SELECT l.expense_id, l.statement_id, 'line', NULL FROM public.owner_statement_lines l WHERE l.org_id = p_org AND l.expense_id = ANY (p_expenses)
    UNION ALL
    SELECT r.expense_id, r.statement_id, 'corrected', NULL FROM reached r),
  latest AS MATERIALIZED (SELECT DISTINCT ON (v.statement_id) v.statement_id, v.id FROM app.b014_statement_versions v
     WHERE v.org_id = p_org AND v.statement_id = ANY (ARRAY(SELECT n.statement_id FROM named n)) ORDER BY v.statement_id, v.version_no DESC),
  reports AS MATERIALIZED (SELECT st.id, to_char(st.period_start, 'YYYY-MM') AS month, latest.id AS version_id
      FROM public.owner_statements st LEFT JOIN latest ON latest.statement_id = st.id
     WHERE st.org_id = p_org AND st.status = 'issued' AND st.id = ANY (ARRAY(SELECT n.statement_id FROM named n))),
  -- The reports that have the stored deductions a correction needs, fee included (AC8n).
  complete AS MATERIALIZED (SELECT DISTINCT r.id FROM reports r
      JOIN app.owner_statement_details d ON d.org_id = p_org AND d.statement_id = r.id AND d.version_id IS NOT DISTINCT FROM r.version_id
      JOIN app.owner_statement_offsets f ON f.org_id = p_org AND f.statement_id = r.id AND f.version_id IS NOT DISTINCT FROM r.version_id AND f.expense_id IS NULL),
  -- A deduction counts in the latest version only, a line only while there is no other version.
  held AS MATERIALIZED (SELECT n.expense_id, jsonb_agg(DISTINCT r.month) AS months, jsonb_agg(DISTINCT r.month) FILTER (WHERE complete.id IS NULL) AS older
      FROM named n JOIN reports r ON r.id = n.statement_id LEFT JOIN complete ON complete.id = r.id
     WHERE CASE n.how WHEN 'deducted' THEN n.version_id IS NOT DISTINCT FROM r.version_id WHEN 'line' THEN r.version_id IS NULL ELSE true END
     GROUP BY n.expense_id),
  company AS MATERIALIZED (SELECT o.timezone FROM public.organizations o WHERE o.id = p_org),
  steps AS MATERIALIZED (SELECT c.expense_id, jsonb_agg(jsonb_build_object('id', c.id, 'on', (c.created_at AT TIME ZONE company.timezone)::date, 'by', coalesce(btrim(who.display_name), ''),
        'was', c.was_minor::text, 'wasOwner', c.was_bill_to = 'owner', 'now', c.amount_minor::text, 'nowOwner', c.bill_to = 'owner', 'reason', c.reason) ORDER BY c.seq) AS list
      FROM corrected c CROSS JOIN company LEFT JOIN public.profiles who ON who.id = c.actor_user_id GROUP BY c.expense_id),
  behind AS MATERIALIZED (SELECT st.id, to_char(st.period_start, 'YYYY-MM') AS month, st.owner_contact_id, ow.display_name, to_char(app.expense_correction_next(p_org, st.id), 'YYYY-MM') AS next
      FROM public.owner_statements st JOIN public.contacts ow ON ow.org_id = st.org_id AND ow.id = st.owner_contact_id
     WHERE st.org_id = p_org AND st.id = ANY (ARRAY(SELECT r.statement_id FROM reached r))),
  differences AS MATERIALIZED (SELECT d.expense_id, jsonb_agg(jsonb_build_object('id', d.id, 'correctionId', d.correction_id, 'on', (d.created_at AT TIME ZONE company.timezone)::date,
        'month', behind.month, 'ownerId', behind.owner_contact_id, 'owner', behind.display_name, 'amount', d.amount_minor::text, 'follows', d.follows_version,
        'held', to_char(report.period_start, 'YYYY-MM'), 'next', behind.next,
        'settled', CASE WHEN z.difference_id IS NOT NULL THEN jsonb_build_object('request', z.request_id, 'amount', z.amount_minor::text, 'on', z.settled_on, 'by', coalesce(btrim(by_who.display_name), ''), 'note', z.note) END) ORDER BY d.seq) AS list
      FROM reached d CROSS JOIN company JOIN behind ON behind.id = d.statement_id
      LEFT JOIN LATERAL app.expense_correction_on_report(p_org, d.id) held ON true
      LEFT JOIN public.owner_statements report ON report.org_id = p_org AND report.id = held.statement_id
      LEFT JOIN app.expense_correction_settlements z ON z.org_id = p_org AND z.difference_id = d.id
      LEFT JOIN public.profiles by_who ON by_who.id = z.actor_user_id
     GROUP BY d.expense_id)
  SELECT e.id, jsonb_build_object('reported', coalesce(held.months, '[]'::jsonb), 'older', coalesce(held.older, '[]'::jsonb),
      'steps', coalesce(steps.list, '[]'::jsonb), 'differences', coalesce(differences.list, '[]'::jsonb))
    FROM public.expenses e LEFT JOIN held ON held.expense_id = e.id LEFT JOIN steps ON steps.expense_id = e.id LEFT JOIN differences ON differences.expense_id = e.id
   WHERE e.org_id = p_org AND e.id = ANY (p_expenses);
END $$;
REVOKE ALL ON FUNCTION app.expense_corrections_overview(uuid, uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.expense_corrections_overview(uuid, uuid[]) TO authenticated;
COMMIT;
