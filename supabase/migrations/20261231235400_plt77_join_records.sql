-- PLT-77 B1 (AC1, AC3, AC4, AC7, AC9). Who joined which contact, who cancelled a wrong join,
-- and the one gate for inviting again. Nothing here cancels a join. No page or route uses it yet.
-- The gate and the records are triggers, so the previous Worker follows them too.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- user_id, cancelled_by and invitation history are evidence, not grants. Accounts may be removed
-- later (contacts.user_id is ON DELETE SET NULL), so they carry no foreign key to auth.users.
CREATE TABLE app.plt77_contact_joins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  user_id uuid NOT NULL,
  -- 'account': an existing login used a room link. 'unknown': joined before joins were recorded.
  method text NOT NULL CHECK (method IN ('line','email','account','unknown')),
  source text NOT NULL CHECK (source IN ('invitation','unit_link','legacy')),
  invitation_id uuid REFERENCES public.invitations(id) ON DELETE SET NULL,
  joined_at timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id, contact_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES public.contacts(org_id, id) ON DELETE CASCADE,
  CHECK (joined_at IS NOT NULL OR method = 'unknown')
);
CREATE INDEX plt77_contact_joins_contact_idx ON app.plt77_contact_joins(org_id, contact_id, recorded_at DESC);
CREATE INDEX plt77_contact_joins_invitation_idx ON app.plt77_contact_joins(invitation_id) WHERE invitation_id IS NOT NULL;

CREATE TABLE app.plt77_join_cancellations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  join_id uuid NOT NULL UNIQUE,
  user_id uuid NOT NULL,
  cancelled_by uuid NOT NULL,
  reason text NOT NULL CHECK (reason = btrim(reason) AND length(reason) BETWEEN 1 AND 2000),
  cancelled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_id uuid NOT NULL,
  -- What the account had left on this contact at that moment (AC9). Any kind closes inviting again.
  left_kinds text[] NOT NULL CHECK (array_position(left_kinds, NULL) IS NULL AND left_kinds <@ ARRAY[
    'message','repair','id','payment','renewal','handover','signature','statement','owner_setting','payee']),
  -- The leases this contact opened for the account, by role. A later party or owner change
  -- must not reopen them for the account that was detached.
  tenant_lease_ids uuid[] NOT NULL DEFAULT '{}',
  owner_lease_ids uuid[] NOT NULL DEFAULT '{}',
  UNIQUE (org_id, request_id),
  FOREIGN KEY (org_id, contact_id) REFERENCES public.contacts(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, contact_id, join_id) REFERENCES app.plt77_contact_joins(org_id, contact_id, id) ON DELETE CASCADE
);
CREATE INDEX plt77_join_cancellations_contact_idx ON app.plt77_join_cancellations(org_id, contact_id, cancelled_at DESC);
CREATE INDEX plt77_join_cancellations_user_idx ON app.plt77_join_cancellations(user_id, org_id);

-- Private: only the owner's functions below read or write them. No role may edit or delete a record.
ALTER TABLE app.plt77_contact_joins ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.plt77_join_cancellations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.plt77_contact_joins, app.plt77_join_cancellations FROM PUBLIC, anon, authenticated, service_role;

-- The current account's join that has not been cancelled. NULL for a legacy join nobody recorded.
CREATE FUNCTION app.plt77_current_join(p_org uuid, p_contact uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT j.id FROM app.plt77_contact_joins j
    JOIN public.contacts c ON c.org_id = j.org_id AND c.id = j.contact_id AND c.user_id = j.user_id
   WHERE j.org_id = p_org AND j.contact_id = p_contact
     AND NOT EXISTS (SELECT 1 FROM app.plt77_join_cancellations x WHERE x.join_id = j.id)
   ORDER BY j.recorded_at DESC, j.id LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.plt77_current_join(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Accepting a second invitation, for example for a signing, is not a second join.
CREATE FUNCTION app.plt77_record_join(p_org uuid, p_contact uuid, p_user uuid, p_method text, p_source text,
  p_invitation uuid, p_joined_at timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.org_id = p_org AND c.id = p_contact AND c.user_id = p_user) THEN
    RETURN NULL;
  END IF;
  v_id := app.plt77_current_join(p_org, p_contact);
  IF v_id IS NULL THEN
    INSERT INTO app.plt77_contact_joins(org_id, contact_id, user_id, method, source, invitation_id, joined_at)
    VALUES (p_org, p_contact, p_user, p_method, p_source, p_invitation, p_joined_at) RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_record_join(uuid,uuid,uuid,text,text,uuid,timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- app.b033_link writes the LINE link in the same transaction as the acceptance, or names the invitation.
CREATE FUNCTION app.plt77_invitation_method(p_org uuid, p_contact uuid, p_invitation uuid, p_accepted_at timestamptz) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN EXISTS (SELECT 1 FROM public.line_account_links l
    WHERE l.org_id = p_org AND l.contact_id = p_contact AND l.persona IN ('tenant','owner')
      AND (l.invitation_id = p_invitation OR l.linked_at = p_accepted_at)) THEN 'line' ELSE 'email' END
$$;
REVOKE ALL ON FUNCTION app.plt77_invitation_method(uuid,uuid,uuid,timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- Leases a contact opens, by role.
CREATE FUNCTION app.plt77_contact_leases(p_org uuid, p_contact uuid) RETURNS TABLE(lease_id uuid, party_role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT lp.lease_id, 'tenant' FROM public.lease_parties lp WHERE lp.org_id = p_org AND lp.contact_id = p_contact
  UNION
  SELECT l.id, 'owner' FROM public.property_owners po
    JOIN public.leases l ON l.org_id = po.org_id AND l.property_id = po.property_id
   WHERE po.org_id = p_org AND po.owner_contact_id = p_contact
$$;
REVOKE ALL ON FUNCTION app.plt77_contact_leases(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- AC9. What one account left on one contact before p_until that the next account on that contact would see.
-- Status never matters: a returned ID, a rejected payment, a closed repair and a message in a cancelled lease
-- all count. A message or ID without an author counts too. Rows that name only a login and a lease or repair
-- are not counted for a login that is also staff here: those are its work.
CREATE FUNCTION app.plt77_left_data(p_org uuid, p_contact uuid, p_user uuid, p_until timestamptz) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH leases AS MATERIALIZED (SELECT h.lease_id, h.party_role FROM app.plt77_contact_leases(p_org, p_contact) h),
  who AS MATERIALIZED (SELECT EXISTS (SELECT 1 FROM public.organizations o
      JOIN public.org_members m ON m.org_id = coalesce(o.live_org_id, o.id)
      WHERE o.id = p_org AND m.user_id = p_user) AS staff),
  tickets AS MATERIALIZED (SELECT t.id, t.reported_by_user, t.reported_by_contact_id, t.created_at FROM public.maintenance_tickets t
    WHERE t.org_id = p_org AND (t.reported_by_contact_id = p_contact
      OR t.lease_id IN (SELECT l.lease_id FROM leases l WHERE l.party_role = 'tenant')))
  SELECT coalesce(array_agg(k.kind ORDER BY k.kind), '{}') FROM (
    SELECT 'message' AS kind WHERE EXISTS (SELECT 1 FROM public.messages m
        WHERE m.org_id = p_org AND m.sender_contact_id = p_contact AND m.created_at < p_until
          AND (m.sender_user_id = p_user OR m.sender_user_id IS NULL))
      -- An owner's written objection to a statement is a message to the company.
      OR EXISTS (SELECT 1 FROM app.b022_report_replies r WHERE r.org_id = p_org AND r.owner_contact_id = p_contact
        AND r.actor_user_id = p_user AND r.body IS NOT NULL AND r.created_at < p_until)
    UNION ALL
    SELECT 'statement' WHERE EXISTS (SELECT 1 FROM app.b022_report_replies r WHERE r.org_id = p_org
        AND r.owner_contact_id = p_contact AND r.actor_user_id = p_user AND r.body IS NULL AND r.created_at < p_until)
    UNION ALL
    -- A repair it reported, or its comment, photo, visit choice or time answer on another repair of the lease.
    SELECT 'repair' WHERE EXISTS (SELECT 1 FROM tickets t WHERE t.created_at < p_until AND (
          (t.reported_by_contact_id = p_contact AND (t.reported_by_user = p_user OR t.reported_by_user IS NULL))
          OR (t.reported_by_contact_id IS NULL AND t.reported_by_user = p_user AND NOT (SELECT w.staff FROM who w))))
      OR EXISTS (SELECT 1 FROM tickets t JOIN app.b088_visit_events e ON e.org_id = p_org AND e.ticket_id = t.id
        WHERE e.actor_contact_id = p_contact AND e.actor_user_id = p_user AND e.occurred_at < p_until)
      OR EXISTS (SELECT 1 FROM tickets t JOIN app.b088_time_responses e ON e.org_id = p_org AND e.ticket_id = t.id
        WHERE e.actor_contact_id = p_contact AND e.actor_user_id = p_user AND e.occurred_at < p_until)
      OR (NOT (SELECT w.staff FROM who w) AND (
        EXISTS (SELECT 1 FROM tickets t JOIN public.ticket_comments c ON c.org_id = p_org AND c.ticket_id = t.id
          WHERE c.author_user_id = p_user AND c.created_at < p_until)
        OR EXISTS (SELECT 1 FROM tickets t JOIN public.ticket_attachments a ON a.org_id = p_org AND a.ticket_id = t.id
          JOIN public.files f ON f.org_id = p_org AND f.id = a.file_id
          WHERE f.uploaded_by = p_user AND a.created_at < p_until)))
    UNION ALL
    SELECT 'id' WHERE EXISTS (SELECT 1 FROM public.identity_documents d
        WHERE d.org_id = p_org AND d.contact_id = p_contact AND d.created_at < p_until
          AND (d.created_by = p_user OR d.created_by IS NULL))
      OR EXISTS (SELECT 1 FROM public.id_document_consents k
        WHERE k.org_id = p_org AND k.contact_id = p_contact AND k.accepted_by = p_user AND k.accepted_at < p_until)
    UNION ALL
    SELECT 'payment' WHERE EXISTS (SELECT 1 FROM public.payments p
        WHERE p.org_id = p_org AND p.source = 'tenant_portal' AND p.submitted_by = p_user AND p.submitted_at < p_until
          AND (p.payer_contact_id = p_contact OR (p.payer_contact_id IS NULL
            AND p.lease_id IN (SELECT l.lease_id FROM leases l WHERE l.party_role = 'tenant'))))
    UNION ALL
    -- Renew or not, and the move-out date. The next account would read it as its own answer.
    SELECT 'renewal' WHERE EXISTS (SELECT 1 FROM app.lease_party_intent_versions i
        WHERE i.org_id = p_org AND i.recorder_user_id = p_user AND i.recorded_at < p_until
          AND ((i.source = 'tenant_app' AND i.lease_id IN (SELECT l.lease_id FROM leases l WHERE l.party_role = 'tenant'))
            OR (i.source = 'owner_app' AND i.party_key = 'owner:' || p_contact::text)))
    UNION ALL
    -- Its answer to the handover record, and the photos it added to it.
    SELECT 'handover' WHERE EXISTS (SELECT 1 FROM app.handover_replies r
        WHERE r.org_id = p_org AND r.actor_kind = 'tenant' AND r.actor_id = p_user AND r.created_at < p_until
          AND r.lease_id IN (SELECT l.lease_id FROM leases l WHERE l.party_role = 'tenant'))
      OR (NOT (SELECT w.staff FROM who w) AND EXISTS (SELECT 1 FROM app.handover_attachments a
        WHERE a.org_id = p_org AND a.created_by = p_user AND a.created_at < p_until
          AND a.lease_id IN (SELECT l.lease_id FROM leases l WHERE l.party_role = 'tenant')))
    UNION ALL
    -- A contract everyone signed, with this account as the signer. A voided one is not shown to the next signer.
    SELECT 'signature' WHERE EXISTS (SELECT 1 FROM public.esign_cases c
        JOIN public.esign_versions v ON v.case_id = c.id AND v.status = 'fully_signed'
        JOIN public.esign_signers s ON s.version_id = v.id
        JOIN leases l ON l.lease_id = c.lease_id AND l.party_role = s.party_role
        WHERE c.org_id = p_org AND s.id = p_user AND s.signed_at < p_until)
      OR EXISTS (SELECT 1 FROM public.lease_signatures g
        JOIN public.lease_signature_events e ON e.org_id = p_org AND e.signature_id = g.id AND e.event = 'signed'
        WHERE g.org_id = p_org AND g.contact_id = p_contact AND g.status = 'signed'
          AND e.actor_user_id = p_user AND e.occurred_at < p_until)
    UNION ALL
    -- What an owner set: receipt title, renewal rule and the repair amount that needs asking first.
    SELECT 'owner_setting' WHERE EXISTS (SELECT 1 FROM app.b022_receipt_title_revisions r
        WHERE r.org_id = p_org AND r.owner_contact_id = p_contact AND r.actor_user_id = p_user AND r.created_at < p_until)
      OR EXISTS (SELECT 1 FROM app.b091_owner_rule_revisions r
        WHERE r.org_id = p_org AND r.owner_contact_id = p_contact AND r.created_by = p_user AND r.created_at < p_until)
      OR EXISTS (SELECT 1 FROM app.b013_override_revisions r JOIN public.property_owners po
          ON po.org_id = p_org AND po.id = r.ownership_id AND po.owner_contact_id = p_contact
        WHERE r.org_id = p_org AND r.principal_id = p_user AND r.recorded_at < p_until)
    UNION ALL
    -- A bank account it added, or the choice of the account tenants pay into. Only the audit names who added one.
    SELECT 'payee' WHERE EXISTS (SELECT 1 FROM app.m176_selections m
        WHERE m.org_id = p_org AND m.owner_contact_id = p_contact AND m.actor_id = p_user AND m.actor_role = 'owner'
          AND m.changed_at < p_until)
      OR (NOT (SELECT w.staff FROM who w) AND EXISTS (SELECT 1 FROM public.bank_accounts b
        JOIN public.audit_log a ON a.table_name = 'bank_accounts' AND a.row_id = b.id::text AND a.action = 'insert'
        WHERE b.org_id = p_org AND b.owner_contact_id = p_contact AND a.actor_user_id = p_user AND a.occurred_at < p_until))
  ) k
$$;
REVOKE ALL ON FUNCTION app.plt77_left_data(uuid,uuid,uuid,timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- The gate. Read live as well as from the record: a write already under way when the join was
-- cancelled may commit after it. It stops at the next join, whose own data never closes the gate.
CREATE FUNCTION app.plt77_reinvite_closed(p_org uuid, p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.plt77_join_cancellations x
    WHERE x.org_id = p_org AND x.contact_id = p_contact
      AND (x.left_kinds <> '{}' OR app.plt77_left_data(x.org_id, x.contact_id, x.user_id, coalesce(
        (SELECT min(j.recorded_at) FROM app.plt77_contact_joins j
          WHERE j.org_id = x.org_id AND j.contact_id = x.contact_id AND j.recorded_at > x.cancelled_at), 'infinity')) <> '{}'))
$$;
REVOKE ALL ON FUNCTION app.plt77_reinvite_closed(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_reinvite_closed(uuid,uuid) TO service_role;

-- Staff projection for the page. Callers admit staff first. No account id leaves it.
CREATE FUNCTION app.plt77_join_state(p_org uuid, p_contact uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object(
    'joined', app.mgt172_contact_joined(c.org_id, c.id),
    'method', CASE WHEN app.mgt172_contact_joined(c.org_id, c.id) THEN coalesce(j.method, 'unknown') END,
    'joinedAt', CASE WHEN app.mgt172_contact_joined(c.org_id, c.id) THEN j.joined_at END,
    'left', CASE WHEN c.user_id IS NOT NULL THEN to_jsonb(app.plt77_left_data(c.org_id, c.id, c.user_id, 'infinity')) END,
    'inviteClosed', app.plt77_reinvite_closed(c.org_id, c.id),
    'cancellations', coalesce((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'by', x.cancelled_by, 'at', x.cancelled_at,
        'reason', x.reason) ORDER BY x.cancelled_at DESC, x.id)
      FROM app.plt77_join_cancellations x WHERE x.org_id = c.org_id AND x.contact_id = c.id), '[]'::jsonb))
  FROM public.contacts c
  LEFT JOIN app.plt77_contact_joins j ON j.id = app.plt77_current_join(c.org_id, c.id)
  WHERE c.org_id = p_org AND c.id = p_contact
$$;
REVOKE ALL ON FUNCTION app.plt77_join_state(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_join_state(uuid,uuid) TO service_role;

-- Every way in goes through one of three rows: the invitation (issued or accepted), the contact's
-- account (accepted, or attached when a lease is created) and the room link binding.
CREATE FUNCTION app.plt77_join_gate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_contact uuid;
BEGIN
  IF TG_TABLE_NAME = 'contacts' THEN v_contact := NEW.id; ELSE v_contact := NEW.contact_id; END IF;
  IF app.plt77_reinvite_closed(NEW.org_id, v_contact) THEN
    RAISE EXCEPTION 'errors.joinInviteClosed' USING ERRCODE = 'P0077';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_join_gate() FROM PUBLIC, anon, authenticated, service_role;
-- Named to run after the signing guard, which may already have turned a pending row into a revoked one.
CREATE TRIGGER plt77_invitation_issue_gate BEFORE INSERT ON public.invitations
  FOR EACH ROW WHEN (NEW.kind IN ('owner','tenant') AND NEW.status IN ('pending','accepted'))
  EXECUTE FUNCTION app.plt77_join_gate();
CREATE TRIGGER plt77_invitation_accept_gate BEFORE UPDATE ON public.invitations
  FOR EACH ROW WHEN (NEW.kind IN ('owner','tenant') AND NEW.status IN ('pending','accepted')
    AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.contact_id IS DISTINCT FROM OLD.contact_id))
  EXECUTE FUNCTION app.plt77_join_gate();
CREATE TRIGGER plt77_contact_join_gate BEFORE UPDATE OF user_id ON public.contacts
  FOR EACH ROW WHEN (NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id)
  EXECUTE FUNCTION app.plt77_join_gate();
CREATE TRIGGER plt77_unit_binding_gate BEFORE INSERT ON app.unit_bindings
  FOR EACH ROW WHEN (NEW.contact_id IS NOT NULL AND NEW.status IN ('pending','lease_linked'))
  EXECUTE FUNCTION app.plt77_join_gate();

CREATE FUNCTION app.plt77_join_recorder() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'invitations' THEN
    PERFORM app.plt77_record_join(NEW.org_id, NEW.contact_id, NEW.accepted_by,
      app.plt77_invitation_method(NEW.org_id, NEW.contact_id, NEW.id, coalesce(NEW.accepted_at, now())),
      'invitation', NEW.id, coalesce(NEW.accepted_at, now()));
  ELSE
    -- The room link stores this fixed digest when an existing login, not LINE, opened it.
    PERFORM app.plt77_record_join(NEW.org_id, NEW.contact_id, NEW.user_id,
      CASE WHEN NEW.line_identity_hash = encode(sha256(convert_to('existing-login:' || NEW.user_id::text, 'UTF8')), 'hex')
        THEN 'account' ELSE 'line' END, 'unit_link', NULL, NEW.bound_at);
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_join_recorder() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER plt77_invitation_join AFTER INSERT OR UPDATE OF status ON public.invitations
  FOR EACH ROW WHEN (NEW.kind IN ('owner','tenant') AND NEW.status = 'accepted' AND NEW.accepted_by IS NOT NULL)
  EXECUTE FUNCTION app.plt77_join_recorder();
CREATE TRIGGER plt77_unit_binding_join AFTER INSERT ON app.unit_bindings
  FOR EACH ROW WHEN (NEW.contact_id IS NOT NULL AND NEW.status IN ('pending','lease_linked'))
  EXECUTE FUNCTION app.plt77_join_recorder();

-- Existing joins: only what the rows prove. The first acceptance by the account the contact has now,
-- else its first live room link. A join with neither keeps method 'unknown', written when it is cancelled.
INSERT INTO app.plt77_contact_joins(org_id, contact_id, user_id, method, source, invitation_id, joined_at)
SELECT DISTINCT ON (c.org_id, c.id) c.org_id, c.id, c.user_id,
  app.plt77_invitation_method(c.org_id, c.id, i.id, i.accepted_at), 'invitation', i.id, i.accepted_at
FROM public.contacts c JOIN public.invitations i ON i.org_id = c.org_id AND i.contact_id = c.id
WHERE i.kind IN ('owner','tenant') AND i.status = 'accepted' AND i.accepted_by = c.user_id AND i.accepted_at IS NOT NULL
ORDER BY c.org_id, c.id, i.accepted_at, i.id;

INSERT INTO app.plt77_contact_joins(org_id, contact_id, user_id, method, source, joined_at)
SELECT DISTINCT ON (c.org_id, c.id) c.org_id, c.id, c.user_id,
  CASE WHEN b.line_identity_hash = encode(sha256(convert_to('existing-login:' || b.user_id::text, 'UTF8')), 'hex')
    THEN 'account' ELSE 'line' END, 'unit_link', b.bound_at
FROM public.contacts c JOIN app.unit_bindings b ON b.org_id = c.org_id AND b.contact_id = c.id AND b.user_id = c.user_id
WHERE b.status IN ('pending','lease_linked')
  AND NOT EXISTS (SELECT 1 FROM app.plt77_contact_joins j WHERE j.org_id = c.org_id AND j.contact_id = c.id)
ORDER BY c.org_id, c.id, b.bound_at, b.id;
COMMIT;
