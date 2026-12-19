-- Gate 4B / MED2: independent continuation for scoped LINE discovery.
-- The discovery transaction commits before any context savepoint or provider call.
CREATE TABLE app.b120_line_cursors (
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  allowed_kinds text[] NOT NULL,
  env_v2 boolean NOT NULL,
  after_attempted_at timestamptz,
  after_admitted_at timestamptz,
  after_claim_id uuid,
  PRIMARY KEY (org_id, allowed_kinds, env_v2)
);
ALTER TABLE app.b120_line_cursors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b120_line_cursors FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app.b120_pending_line(p_org uuid, p_env_v2 boolean, p_allowed_kinds text[], p_limit integer DEFAULT 25)
RETURNS TABLE(claim_id uuid, recipient_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  kinds text[];
  cursor_row app.b120_line_cursors%ROWTYPE;
  item record;
  page_size integer := greatest(1, least(p_limit, 100));
  found_page boolean;
BEGIN
  SELECT array_agg(DISTINCT k ORDER BY k) INTO kinds
  FROM unnest(p_allowed_kinds) AS allowed(k) WHERE k IS NOT NULL;
  IF kinds IS NULL OR p_env_v2 IS NULL OR app.b120_enabled(p_org, p_env_v2) IS NOT TRUE THEN RETURN; END IF;

  INSERT INTO app.b120_line_cursors(org_id, allowed_kinds, env_v2)
  VALUES (p_org, kinds, p_env_v2) ON CONFLICT DO NOTHING;
  -- Serialize page allocation for concurrent runners of the same org/lane.
  SELECT * INTO cursor_row FROM app.b120_line_cursors c
  WHERE c.org_id=p_org AND c.allowed_kinds=kinds AND c.env_v2=p_env_v2 FOR UPDATE;

  FOR pass IN 1..2 LOOP
    found_page := false;
    FOR item IN
      SELECT d.claim_id, d.recipient_id, d.attempted_at, e.admitted_at
      FROM app.b120_handoff_deliveries d
      JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
      JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
      WHERE d.org_id=p_org AND d.status='pending' AND e.kind=ANY(kinds)
        AND app.b120_authorized(p_org,r.id,p_env_v2)
        AND (cursor_row.after_claim_id IS NULL OR
          (d.attempted_at IS NOT NULL, coalesce(d.attempted_at, '-infinity'::timestamptz), e.admitted_at, d.claim_id) >
          (cursor_row.after_attempted_at IS NOT NULL, coalesce(cursor_row.after_attempted_at, '-infinity'::timestamptz), cursor_row.after_admitted_at, cursor_row.after_claim_id))
      ORDER BY d.attempted_at IS NOT NULL, coalesce(d.attempted_at, '-infinity'::timestamptz), e.admitted_at, d.claim_id
      LIMIT page_size
    LOOP
      found_page := true;
      cursor_row.after_attempted_at := item.attempted_at;
      cursor_row.after_admitted_at := item.admitted_at;
      cursor_row.after_claim_id := item.claim_id;
      claim_id := item.claim_id;
      recipient_id := item.recipient_id;
      RETURN NEXT;
    END LOOP;
    EXIT WHEN found_page OR cursor_row.after_claim_id IS NULL;
    -- End of cycle: reconsider skipped rows from the start, even on a one-row queue.
    cursor_row.after_attempted_at := NULL;
    cursor_row.after_admitted_at := NULL;
    cursor_row.after_claim_id := NULL;
  END LOOP;

  UPDATE app.b120_line_cursors c SET
    after_attempted_at=cursor_row.after_attempted_at,
    after_admitted_at=cursor_row.after_admitted_at,
    after_claim_id=cursor_row.after_claim_id
  WHERE c.org_id=p_org AND c.allowed_kinds=kinds AND c.env_v2=p_env_v2;
END $$;
REVOKE ALL ON FUNCTION app.b120_pending_line(uuid,boolean,text[],integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.b120_pending_line(uuid,boolean,text[],integer) TO service_role;
