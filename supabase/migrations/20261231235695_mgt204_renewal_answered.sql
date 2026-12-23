-- MGT-204-AC10 (Design, 2026-12-23): somebody who has answered about renewing has done something on the lease, so staff can't take
-- them out of it any more. The answers are private to their own functions; this one says yes or no for one person on one lease,
-- to the server only, after it has admitted the staff member. A withdrawn or changed answer counts as well.
-- Additive and read-only: no existing function, row, policy or flag changes. The app version before this one doesn't call it.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE FUNCTION app.mgt204_renewal_answered(p_org uuid, p_lease uuid, p_contact uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.lease_party_intents h JOIN public.contacts c ON c.org_id=h.org_id AND c.id=p_contact
     WHERE h.org_id=p_org AND h.lease_id=p_lease AND h.party_key='tenant'
       AND (h.answerer_contact_id=c.id OR h.answerer_user_id=c.user_id))
$$;
REVOKE ALL ON FUNCTION app.mgt204_renewal_answered(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.mgt204_renewal_answered(uuid,uuid,uuid) TO service_role;
COMMIT;
