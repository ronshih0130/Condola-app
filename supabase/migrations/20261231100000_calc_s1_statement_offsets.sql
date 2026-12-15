-- CALC-S1 / MGT-60-AC2, MGT-62-AC1…5, MGT-27. No historical backfill.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE app.owner_statement_offsets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  version_id uuid, -- NULL = issued original, otherwise the admitted B014 revision
  expense_id uuid, -- NULL = the single management fee, including a zero assessment
  currency char(3) NOT NULL REFERENCES public.currencies(code),
  minor_unit smallint NOT NULL CHECK (minor_unit BETWEEN 0 AND 4),
  assessed_minor bigint NOT NULL,
  applied_minor bigint NOT NULL,
  open_minor bigint GENERATED ALWAYS AS (assessed_minor - applied_minor) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, statement_id, version_id, expense_id),
  FOREIGN KEY (org_id, statement_id) REFERENCES public.owner_statements(org_id, id),
  FOREIGN KEY (org_id, statement_id, version_id) REFERENCES app.b014_statement_versions(org_id, statement_id, id),
  FOREIGN KEY (org_id, expense_id) REFERENCES public.expenses(org_id, id),
  -- A signed owner adjustment is already a credit. Never turn it into debt.
  CHECK ((assessed_minor >= 0 AND applied_minor BETWEEN 0 AND assessed_minor)
      OR (expense_id IS NOT NULL AND assessed_minor < 0 AND applied_minor = assessed_minor))
);
ALTER TABLE app.owner_statement_offsets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.owner_statement_offsets FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER owner_statement_offsets_no_change
  BEFORE UPDATE OR DELETE ON app.owner_statement_offsets
  FOR EACH ROW EXECUTE FUNCTION app.b014_history_immutable();
CREATE TRIGGER owner_statement_offsets_no_truncate
  BEFORE TRUNCATE ON app.owner_statement_offsets
  FOR EACH STATEMENT EXECUTE FUNCTION app.b014_history_immutable();

-- ADR-112 denies direct table/column grants. Like B014, expose only a scoped
-- reader. Resolve the version BEFORE selecting sources: an omitted expense
-- must never reappear from an older version, even with the ledger UI off.
-- CALC-S1 / MGT-62: P0S01 means the current S1 set is incomplete. Callers
-- must fail closed. Only an admitted read may disclose missing history.
CREATE FUNCTION app.current_owner_statement_offsets(p_statement uuid)
RETURNS TABLE(version_id uuid, expense_id uuid, currency char(3), minor_unit smallint,
              assessed_minor bigint, applied_minor bigint, open_minor bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org_id uuid;
  v_version_id uuid;
BEGIN
  -- A correction can introduce S1, and staff can edit the issue snapshot.
  -- Any offset in this statement's history establishes S1 for the checks below.
  SELECT s.org_id, latest.id INTO v_org_id, v_version_id
    FROM public.owner_statements s
    LEFT JOIN LATERAL (
      SELECT v.id FROM app.b014_statement_versions v
       WHERE v.org_id = s.org_id AND v.statement_id = s.id
       ORDER BY v.version_no DESC LIMIT 1
    ) latest ON true
   WHERE s.id = p_statement AND s.status = 'issued'
     AND s.org_id::text = current_setting('app.active_org_id', true)
     AND app.has_role(s.org_id, '{admin,manager,accountant}'::public.org_role[])
     AND (s.fee_rule_snapshot->>'calculation_policy' = 'calc-s1-v1'
          OR EXISTS (
            SELECT 1 FROM app.owner_statement_offsets h
             WHERE h.org_id = s.org_id AND h.statement_id = s.id
          ));
  IF NOT FOUND THEN RETURN; END IF;

  -- The writer atomically includes exactly one fee row, even in a vacant month.
  -- NULL version_id denotes the original, never a fallback for a correction.
  IF NOT EXISTS (
    SELECT 1 FROM app.owner_statement_offsets a
     WHERE a.org_id = v_org_id AND a.statement_id = p_statement
       AND a.version_id IS NOT DISTINCT FROM v_version_id
       AND a.expense_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Statement offsets incomplete' USING ERRCODE = 'P0S01';
  END IF;

  RETURN QUERY
    SELECT a.version_id, a.expense_id, a.currency, a.minor_unit,
           a.assessed_minor, a.applied_minor, a.open_minor
      FROM app.owner_statement_offsets a
     WHERE a.org_id = v_org_id AND a.statement_id = p_statement
       AND a.version_id IS NOT DISTINCT FROM v_version_id
       AND (a.expense_id IS NOT NULL OR a.assessed_minor <> 0);
END;
$$;
REVOKE ALL ON FUNCTION app.current_owner_statement_offsets(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.current_owner_statement_offsets(uuid) TO authenticated;

COMMIT;
