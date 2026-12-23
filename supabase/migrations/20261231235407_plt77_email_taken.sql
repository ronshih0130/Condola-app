-- PLT-77-AC4: after a cancelled join, whether the record still names the cancelled login's own Email. It answers only about
-- that login, never whether any other Email has an account. Callers admit staff first. No table, no write.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE FUNCTION app.plt77_email_taken(p_org uuid, p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.contacts c
    JOIN app.plt77_join_cancellations x ON x.org_id = c.org_id AND x.contact_id = c.id
    JOIN auth.users u ON u.id = x.user_id AND lower(u.email::text) = lower(btrim(c.email::text))
    WHERE c.org_id = p_org AND c.id = p_contact AND c.user_id IS NULL)
$$;
REVOKE ALL ON FUNCTION app.plt77_email_taken(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_email_taken(uuid,uuid) TO service_role;
COMMIT;
