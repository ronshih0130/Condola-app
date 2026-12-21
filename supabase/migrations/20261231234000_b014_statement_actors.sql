BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE FUNCTION app.b014_statement_actors_for(p_statement uuid)
RETURNS TABLE(version_no int, actor_role text, actor_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
  SELECT a.version_no, m.role::text,
    CASE WHEN pr.display_name !~* '[^[:space:]@]+@[^[:space:]@]+|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}'
      THEN pr.display_name END
  FROM public.owner_statements s
  CROSS JOIN LATERAL (
    SELECT 1 AS version_no, s.issued_by AS user_id
    UNION ALL
    SELECT v.version_no, v.actor_user_id
    FROM app.b014_statement_versions v
    WHERE v.org_id=s.org_id AND v.statement_id=s.id AND v.version_no>=2
  ) a
  LEFT JOIN public.org_members m ON m.org_id=s.org_id AND m.user_id=a.user_id
  LEFT JOIN public.profiles pr ON pr.id=m.user_id
  WHERE s.id=p_statement AND app.b014_flag_on(s.org_id,'owner_net_ledger')
    AND (app.is_member(s.org_id) OR (s.status='issued' AND app.is_my_contact(s.owner_contact_id)))
  ORDER BY a.version_no;
$$;
REVOKE ALL ON FUNCTION app.b014_statement_actors_for(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b014_statement_actors_for(uuid) TO authenticated;

COMMIT;
