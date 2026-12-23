-- PLT-77 B2 (AC3, AC4, AC7, AC8). Access follows the contact. Detaches one contact's account; the
-- rules for repairs, signings, files and notices follow the contact as well.
-- Service only, and no page or route calls it yet. With no cancellation recorded, every rule below
-- answers as before. LINE bindings and notices (B3) and voiding a signing (B4) come next.
-- Replaced functions and origins (the check below stops on any other body):
--   app.tenant_owns_ticket: 20261023150000_repair_records.sql:149
--   public.esign_can_read: 20261030150900_esign_core.sql:367
--   app.esign_can_read, app.esign_can_read_version: 20261124110000_b001_s3a_esign.sql:662, :679
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $preflight$
BEGIN
  IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid = 'app.tenant_owns_ticket(uuid)'::regprocedure)
    IS DISTINCT FROM 'ff46ce8f3831f6b26a8fe56122736193' THEN
    RAISE EXCEPTION 'PLT-77 preflight: app.tenant_owns_ticket changed' USING ERRCODE = '23514';
  END IF;
  IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid = 'public.esign_can_read(uuid)'::regprocedure)
    IS DISTINCT FROM 'c062827b14b65238d9a694c3078b5dfe' THEN
    RAISE EXCEPTION 'PLT-77 preflight: public.esign_can_read changed' USING ERRCODE = '23514';
  END IF;
  IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid = 'app.esign_can_read(uuid)'::regprocedure)
    IS DISTINCT FROM 'fd602cda12164b1f44ede2ec9d584b47' THEN
    RAISE EXCEPTION 'PLT-77 preflight: app.esign_can_read changed' USING ERRCODE = '23514';
  END IF;
  IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid = 'app.esign_can_read_version(uuid)'::regprocedure)
    IS DISTINCT FROM 'a514449aab967fb6800233e91b16d7d4' THEN
    RAISE EXCEPTION 'PLT-77 preflight: app.esign_can_read_version changed' USING ERRCODE = '23514';
  END IF;
END $preflight$;

-- The account was detached from this contact and does not hold it now. Joining it again ends this.
CREATE FUNCTION app.plt77_detached(p_org uuid, p_contact uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.plt77_join_cancellations x
      WHERE x.org_id = p_org AND x.contact_id = p_contact AND x.user_id = p_user)
    AND NOT EXISTS (SELECT 1 FROM public.contacts c
      WHERE c.org_id = p_org AND c.id = p_contact AND c.user_id = p_user)
$$;
REVOKE ALL ON FUNCTION app.plt77_detached(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- For rows that name a lease but no contact. Lost only if a cancelled join opened this lease in this
-- role (NULL: either), and no contact the account still holds opens it. Any other lease is untouched.
CREATE FUNCTION app.plt77_lease_lost(p_org uuid, p_lease uuid, p_user uuid, p_role text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.plt77_join_cancellations x
      WHERE x.user_id = p_user AND x.org_id = p_org AND (
        (coalesce(p_role, 'tenant') = 'tenant' AND p_lease = ANY(x.tenant_lease_ids))
        OR (coalesce(p_role, 'owner') = 'owner' AND p_lease = ANY(x.owner_lease_ids))))
    AND NOT EXISTS (SELECT 1 FROM public.contacts c
      CROSS JOIN LATERAL app.plt77_contact_leases(c.org_id, c.id) h
      WHERE c.org_id = p_org AND c.user_id = p_user AND c.archived_at IS NULL
        AND h.lease_id = p_lease AND h.party_role = coalesce(p_role, h.party_role))
$$;
REVOKE ALL ON FUNCTION app.plt77_lease_lost(uuid,uuid,uuid,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_lease_lost(uuid,uuid,uuid,text) TO service_role;

-- Repairs (20261023150000). The reporter keeps a repair only while the contact and the lease it was reported
-- for are theirs. The lease counts also when the repair names a contact, because that name can be filled in later. A detached reporter still counts as another tenant, so a private repair stays private.
-- Photos, comments, uploads and reopening all ask this function.
CREATE OR REPLACE FUNCTION app.tenant_owns_ticket(p_ticket uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM maintenance_tickets t
     WHERE t.id = p_ticket
       AND (
         (t.reported_by_user = auth.uid()
           AND NOT (t.reported_by_contact_id IS NOT NULL AND app.plt77_detached(t.org_id, t.reported_by_contact_id, auth.uid()))
           AND NOT app.plt77_lease_lost(t.org_id, t.lease_id, auth.uid(), NULL))
         OR app.is_my_contact(t.reported_by_contact_id)
         OR (
           t.lease_id IS NOT NULL
           AND app.is_lease_tenant(t.lease_id)
           AND t.reported_by_contact_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM contacts c
              WHERE c.user_id = t.reported_by_user
                AND c.is_tenant
                AND c.archived_at IS NULL
                AND c.user_id IS DISTINCT FROM auth.uid()
           )
           AND NOT EXISTS (
             SELECT 1 FROM app.plt77_join_cancellations x
              WHERE x.org_id = t.org_id AND x.user_id = t.reported_by_user
                AND x.user_id IS DISTINCT FROM auth.uid()
           )
         )
       )
  );
$$;

-- Signing readers (20261030150900, 20261124110000). A signer's access follows the contact as well.
CREATE OR REPLACE FUNCTION public.esign_can_read(p_case uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.esign_cases c WHERE c.id = p_case AND (
      app.is_member(c.org_id) OR EXISTS (
        SELECT 1 FROM public.esign_versions v JOIN public.esign_signers s ON s.version_id = v.id
        WHERE v.case_id = c.id AND s.id = auth.uid()
          AND NOT app.plt77_lease_lost(c.org_id, c.lease_id, s.id, s.party_role)
      )
    )
  );
$$;

CREATE OR REPLACE FUNCTION app.esign_can_read(p_case uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.esign_cases c
    WHERE c.id = p_case AND app.esign_context_matches(c.org_id)
      AND (app.has_role(c.org_id, ARRAY['admin','manager']::public.org_role[]) OR EXISTS (
        SELECT 1 FROM public.esign_versions v
        JOIN public.esign_signers s ON s.version_id = v.id
        WHERE v.case_id = c.id AND s.id = auth.uid() AND s.party_role IN ('owner','tenant')
          AND NOT app.plt77_lease_lost(c.org_id, c.lease_id, s.id, s.party_role)
      ))
  );
$function$;

CREATE OR REPLACE FUNCTION app.esign_can_read_version(p_version uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.esign_versions v
    JOIN public.esign_cases c ON c.id = v.case_id
    WHERE v.id = p_version AND app.esign_context_matches(c.org_id)
      AND (app.esign_is_management(c.id) OR EXISTS (
        SELECT 1 FROM public.esign_signers s
        WHERE s.version_id = v.id AND s.id = auth.uid() AND s.party_role IN ('owner','tenant')
          AND NOT app.plt77_lease_lost(c.org_id, c.lease_id, s.id, s.party_role)
      ))
  );
$function$;

-- Policies that admit "my own user id". The existing policies stay as they are. Each restrictive
-- policy below only takes rows away, only from the caller's own detached access, never from staff.
CREATE FUNCTION app.plt77_row_lost(p_org uuid, p_contact uuid, p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN p_contact IS NOT NULL THEN app.plt77_detached(p_org, p_contact, auth.uid())
      ELSE app.plt77_lease_lost(p_org, p_lease, auth.uid(), NULL) END
    AND app.is_member(p_org) IS NOT TRUE
$$;

CREATE FUNCTION app.plt77_signer_lost(p_version uuid, p_role text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.esign_versions v JOIN public.esign_cases c ON c.id = v.case_id
    WHERE v.id = p_version AND app.plt77_lease_lost(c.org_id, c.lease_id, auth.uid(), p_role)
      AND app.is_member(c.org_id) IS NOT TRUE)
$$;

-- A file names its uploader but not the contact. After a cancellation the uploader keeps what hangs on a
-- repair, payment or message that is still theirs, and what they upload later as a contact they still hold.
CREATE FUNCTION app.plt77_file_lost(p_org uuid, p_file uuid, p_created_at timestamptz) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.plt77_join_cancellations x WHERE x.user_id = auth.uid() AND x.org_id = p_org)
    AND app.is_member(p_org) IS NOT TRUE
    AND NOT (
      EXISTS (SELECT 1 FROM public.contacts c WHERE c.org_id = p_org AND c.user_id = auth.uid() AND c.archived_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM app.plt77_join_cancellations x
        WHERE x.user_id = auth.uid() AND x.org_id = p_org AND x.cancelled_at >= p_created_at))
    AND NOT EXISTS (SELECT 1 FROM public.ticket_attachments a
      WHERE a.org_id = p_org AND a.file_id = p_file AND NOT a.is_internal AND app.tenant_owns_ticket(a.ticket_id))
    AND NOT EXISTS (SELECT 1 FROM public.payments p
      WHERE p.org_id = p_org AND p.proof_file_id = p_file AND app.is_my_contact(p.payer_contact_id))
    AND NOT EXISTS (SELECT 1 FROM public.message_attachments ma
      JOIN public.messages m ON m.org_id = ma.org_id AND m.id = ma.message_id
      WHERE ma.org_id = p_org AND ma.file_id = p_file AND app.is_my_contact(m.sender_contact_id))
$$;
REVOKE ALL ON FUNCTION app.plt77_row_lost(uuid,uuid,uuid), app.plt77_signer_lost(uuid,text),
  app.plt77_file_lost(uuid,uuid,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
-- Row policies run as the reader. These three answer only about the caller's own account.
GRANT EXECUTE ON FUNCTION app.plt77_row_lost(uuid,uuid,uuid), app.plt77_signer_lost(uuid,text),
  app.plt77_file_lost(uuid,uuid,timestamptz) TO authenticated;

CREATE POLICY plt77_files_detached ON public.files AS RESTRICTIVE FOR SELECT TO authenticated
  USING (uploaded_by IS DISTINCT FROM auth.uid() OR NOT app.plt77_file_lost(org_id, id, created_at));
CREATE POLICY plt77_notifications_detached ON public.notifications AS RESTRICTIVE FOR SELECT TO authenticated
  USING (recipient_user_id IS DISTINCT FROM auth.uid() OR NOT app.plt77_row_lost(org_id, recipient_contact_id, lease_id));
CREATE POLICY plt77_channels_detached ON public.contact_channels AS RESTRICTIVE FOR ALL TO authenticated
  USING (user_id IS DISTINCT FROM auth.uid() OR contact_id IS NULL OR NOT app.plt77_row_lost(org_id, contact_id, NULL))
  WITH CHECK (user_id IS DISTINCT FROM auth.uid() OR contact_id IS NULL OR NOT app.plt77_row_lost(org_id, contact_id, NULL));
CREATE POLICY plt77_signers_detached ON public.esign_signers AS RESTRICTIVE FOR SELECT TO authenticated
  USING (id IS DISTINCT FROM auth.uid() OR NOT app.plt77_signer_lost(version_id, party_role));

-- Open signings that wait for this contact or already carry its signature. B4 voids exactly these.
CREATE FUNCTION app.plt77_open_signings(p_org uuid, p_contact uuid)
RETURNS TABLE(lease_id uuid, case_id uuid, version_id uuid, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.lease_id, c.id, v.id, v.status
    FROM public.contacts k
    JOIN public.esign_cases c ON c.org_id = k.org_id
    JOIN public.esign_versions v ON v.case_id = c.id
   WHERE k.org_id = p_org AND k.id = p_contact
     AND c.lease_id IN (SELECT h.lease_id FROM app.plt77_contact_leases(p_org, p_contact) h)
     AND v.status IN ('draft','sent','partially_signed') AND (v.sign_by IS NULL OR v.sign_by > clock_timestamp())
     AND (EXISTS (SELECT 1 FROM public.esign_signers s WHERE s.version_id = v.id AND s.party_role IN ('owner','tenant')
           AND (s.state->>'contactId' = k.id::text OR (s.state->>'contactId' IS NULL AND s.id = k.user_id
             AND EXISTS (SELECT 1 FROM app.plt77_contact_leases(p_org, p_contact) h
               WHERE h.lease_id = c.lease_id AND h.party_role = s.party_role))))
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(v.state->'pendingSigners') = 'array' THEN v.state->'pendingSigners' ELSE '[]'::jsonb END) q
         WHERE q->>'contactId' = k.id::text))
   ORDER BY c.lease_id, c.id, v.id
$$;
REVOKE ALL ON FUNCTION app.plt77_open_signings(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_open_signings(uuid,uuid) TO service_role;

-- AC8. What the administrator saw: the account, the join, the contact and its open signings.
-- NULL when there is no join to cancel. A digest, so no account id reaches a page.
CREATE FUNCTION app.plt77_join_version(p_org uuid, p_contact uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(c.id, c.user_id, app.plt77_current_join(c.org_id, c.id),
      c.is_owner, c.is_tenant, extract(epoch FROM c.updated_at),
      (SELECT jsonb_agg(jsonb_build_array(o.version_id, o.status) ORDER BY o.version_id)
        FROM app.plt77_open_signings(c.org_id, c.id) o))::text, 'UTF8')), 'hex')
    FROM public.contacts c
   WHERE c.org_id = p_org AND c.id = p_contact AND (c.is_owner OR c.is_tenant)
     AND app.mgt172_contact_joined(c.org_id, c.id)
$$;
REVOKE ALL ON FUNCTION app.plt77_join_version(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_join_version(uuid,uuid) TO service_role;

-- Extension point for B3. It runs inside the detach, after the account is off the contact and with the
-- contact locked: LINE links, group bindings and waiting notices of this contact go here (CREATE OR REPLACE).
CREATE FUNCTION app.plt77_detach_effects(p_org uuid, p_contact uuid, p_user uuid, p_cancellation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN;
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_detach_effects(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- AC3 in the caller's transaction: every refusal raises, so nothing is left half done. Nothing the account
-- left behind refuses this: it is only recorded, and then closes inviting again. An open signing is
-- refused here. B4 voids app.plt77_open_signings first, in the same transaction, after it has compared
-- p_version itself, and then calls this with the version read again after the void.
-- Refusals: 42501 not this company's administrator, or practice mode; P0078 notFound, required, changed or signingOpen.
CREATE FUNCTION app.plt77_detach_contact(p_org uuid, p_live uuid, p_env text, p_session uuid,
  p_contact uuid, p_version text, p_reason text, p_request uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE
  v_actor uuid; v_user uuid; v_join uuid; v_cancel uuid; v_prior app.plt77_join_cancellations%ROWTYPE;
  v_reason text := btrim(p_reason);
  v_was_reason text := current_setting('app.change_reason', true);
  v_was_request text := current_setting('app.request_id', true);
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Retry transaction' USING ERRCODE = '40001';
  END IF;
  -- Live administrator of this company, with the session and membership pinned to the end.
  v_actor := app.b135b_admit_admin(p_org, p_live, p_env, p_session);
  IF p_env <> 'live' THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  PERFORM public.b017_authorize(p_org, v_actor, p_session, 'leases.edit', false);
  IF p_contact IS NULL OR p_request IS NULL OR p_version IS NULL
    OR v_reason IS NULL OR length(v_reason) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'required' USING ERRCODE = 'P0078';
  END IF;

  -- Lease, then the contact's invitation key, invitations and contact. A signing cannot be sent to these
  -- leases, and nobody can invite or join this contact, until this ends.
  PERFORM 1 FROM public.leases l WHERE l.org_id = p_org
    AND l.id IN (SELECT h.lease_id FROM app.plt77_contact_leases(p_org, p_contact) h)
    AND l.status IN ('draft','pending_signature','active') ORDER BY l.id FOR SHARE;
  PERFORM pg_advisory_xact_lock(50052, hashtext('portal-invite:' || p_contact::text));
  PERFORM 1 FROM public.invitations i WHERE i.org_id = p_org AND i.contact_id = p_contact
    AND i.kind IN ('owner','tenant') AND i.status = 'pending' ORDER BY i.id FOR UPDATE;
  -- FOR UPDATE also waits for a message, ID or payment of this contact that is being written now.
  SELECT c.user_id INTO v_user FROM public.contacts c WHERE c.org_id = p_org AND c.id = p_contact
    AND (c.is_owner OR c.is_tenant) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'notFound' USING ERRCODE = 'P0078'; END IF;

  SELECT * INTO v_prior FROM app.plt77_join_cancellations x WHERE x.org_id = p_org AND x.request_id = p_request;
  IF FOUND THEN
    IF v_prior.contact_id <> p_contact OR v_prior.cancelled_by <> v_actor OR v_prior.reason <> v_reason THEN
      RAISE EXCEPTION 'changed' USING ERRCODE = 'P0078';
    END IF;
    RETURN jsonb_build_object('cancellationId', v_prior.id, 'replayed', true,
      'inviteClosed', app.plt77_reinvite_closed(p_org, p_contact));
  END IF;
  IF app.plt77_join_version(p_org, p_contact) IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'changed' USING ERRCODE = 'P0078';
  END IF;
  IF EXISTS (SELECT 1 FROM app.plt77_open_signings(p_org, p_contact)) THEN
    RAISE EXCEPTION 'signingOpen' USING ERRCODE = 'P0078';
  END IF;

  v_join := app.plt77_current_join(p_org, p_contact);
  IF v_join IS NULL THEN
    v_join := app.plt77_record_join(p_org, p_contact, v_user, 'unknown', 'legacy', NULL, NULL);
  END IF;
  INSERT INTO app.plt77_join_cancellations(org_id, contact_id, join_id, user_id, cancelled_by, reason, request_id,
    left_kinds, tenant_lease_ids, owner_lease_ids)
  SELECT p_org, p_contact, v_join, v_user, v_actor, v_reason, p_request,
    app.plt77_left_data(p_org, p_contact, v_user, 'infinity'),
    coalesce(array_agg(h.lease_id ORDER BY h.lease_id) FILTER (WHERE h.party_role = 'tenant'), '{}'),
    coalesce(array_agg(h.lease_id ORDER BY h.lease_id) FILTER (WHERE h.party_role = 'owner'), '{}')
  FROM app.plt77_contact_leases(p_org, p_contact) h
  RETURNING id INTO v_cancel;

  -- The general audit gets a fixed word: the written reason stays in the staff-only record above.
  PERFORM set_config('app.change_reason', 'join_cancelled', true), set_config('app.request_id', 'plt77:' || p_request::text, true);
  UPDATE public.invitations SET status = 'revoked' WHERE org_id = p_org AND contact_id = p_contact
    AND kind IN ('owner','tenant') AND status = 'pending';
  UPDATE app.unit_bindings SET status = 'unlinked', unbound_at = now() WHERE org_id = p_org AND contact_id = p_contact
    AND user_id = v_user AND status IN ('pending','lease_linked');
  -- Only this contact. Never the login, its sessions, staff membership, other contacts or companies.
  UPDATE public.contacts SET user_id = NULL WHERE org_id = p_org AND id = p_contact AND user_id = v_user;
  IF NOT FOUND THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0078'; END IF;
  -- A repair this login reported without naming a tenant is this record's from now on, so it can't be taken for the
  -- next tenant's. Staff entered theirs as work.
  IF NOT EXISTS (SELECT 1 FROM public.organizations o JOIN public.org_members m ON m.org_id = coalesce(o.live_org_id, o.id)
      WHERE o.id = p_org AND m.user_id = v_user) THEN
    PERFORM 1 FROM public.maintenance_tickets t WHERE t.org_id = p_org AND t.reported_by_user = v_user AND t.reported_by_contact_id IS NULL
      AND t.lease_id IN (SELECT h.lease_id FROM app.plt77_contact_leases(p_org, p_contact) h WHERE h.party_role = 'tenant')
      ORDER BY t.id FOR UPDATE;
    UPDATE public.maintenance_tickets t SET reported_by_contact_id = p_contact
     WHERE t.org_id = p_org AND t.reported_by_user = v_user AND t.reported_by_contact_id IS NULL
      AND t.lease_id IN (SELECT h.lease_id FROM app.plt77_contact_leases(p_org, p_contact) h WHERE h.party_role = 'tenant');
  END IF;
  PERFORM app.plt77_detach_effects(p_org, p_contact, v_user, v_cancel);
  PERFORM set_config('app.change_reason', coalesce(v_was_reason, ''), true), set_config('app.request_id', coalesce(v_was_request, ''), true);
  RETURN jsonb_build_object('cancellationId', v_cancel, 'replayed', false,
    'inviteClosed', app.plt77_reinvite_closed(p_org, p_contact));
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_detach_contact(uuid,uuid,text,uuid,uuid,text,text,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_detach_contact(uuid,uuid,text,uuid,uuid,text,text,uuid) TO service_role;
COMMIT;
