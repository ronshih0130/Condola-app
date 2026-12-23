-- PLT-77 B5. Three reads for the pages after a join was cancelled. No table, no write.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- AC5: an account that lost its last access reads which company to ask, and nothing else. NULL when it was never
-- removed or can still open something: then it lands where it always did.
CREATE FUNCTION app.plt77_removed_company(p_user uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.name FROM app.plt77_join_cancellations x
    JOIN public.organizations o ON o.id = x.org_id
  WHERE x.user_id = p_user
    AND NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.user_id = p_user AND c.archived_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.user_id = p_user AND m.status = 'active')
    AND NOT EXISTS (SELECT 1 FROM app.b026_vendor_accounts v WHERE v.user_id = p_user)
  ORDER BY x.cancelled_at DESC, x.id DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.plt77_removed_company(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_removed_company(uuid) TO service_role;

-- AC9: a record that began as a room QR application stays with the applicant's account
-- (applicant_identity_conflict), so the page must not promise that inviting again works.
CREATE FUNCTION app.plt77_join_stays_refused(p_org uuid, p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.b005_unit_qr_applicants a WHERE a.org_id = p_org AND a.contact_id = p_contact)
$$;
REVOKE ALL ON FUNCTION app.plt77_join_stays_refused(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_join_stays_refused(uuid,uuid) TO service_role;

-- The repair page: who answered the current estimate, when that account is no longer joined to the owner it answered
-- for. Read only: the answer itself stays as it was given. confirm: it was an approval and the repair is not closed or
-- cancelled, so staff ask the owner again. NULL in every other case, and while approvals are off.
CREATE FUNCTION app.plt77_estimate_answer(p_org uuid, p_live uuid, p_env text, p_session uuid, p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Administrators and managers, like the estimates on that page.
  PERFORM app.b026_account_staff(p_org, p_live, p_env, p_session);
  IF NOT app.b013_approvals_enabled(p_org) THEN RETURN NULL; END IF;
  RETURN (SELECT jsonb_build_object('name', c.display_name, 'confirm', d.decision = 'approved' AND t.status::text NOT IN ('closed','cancelled'))
    FROM app.b013_estimate_heads h
    JOIN public.maintenance_tickets t ON t.org_id = h.org_id AND t.id = h.ticket_id
    JOIN app.b013_estimate_versions v ON v.org_id = h.org_id AND v.ticket_id = h.ticket_id AND v.id = h.current_version_id
    JOIN app.b013_estimate_decisions d ON d.org_id = v.org_id AND d.ticket_id = v.ticket_id AND d.version_id = v.id
    JOIN public.contacts c ON c.org_id = v.org_id AND c.id = v.designated_contact_id
    WHERE h.org_id = p_org AND h.ticket_id = p_ticket AND app.plt77_detached(v.org_id, v.designated_contact_id, d.decided_by));
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_estimate_answer(uuid,uuid,text,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_estimate_answer(uuid,uuid,text,uuid,uuid) TO service_role;
COMMIT;
