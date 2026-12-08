-- MGT-172 AC2/AC5. Registration only: no activation, no new grants or policies.
-- Keep the existing invitations RLS and contact-wide pending unique index.
ALTER TABLE public.invitations
  ADD COLUMN target_room_id uuid,
  ADD COLUMN target_unit_id uuid,
  ADD CONSTRAINT invitations_room_target_fk FOREIGN KEY (org_id, target_room_id)
    REFERENCES public.rooms(org_id, id),
  ADD CONSTRAINT invitations_unit_target_fk FOREIGN KEY (org_id, target_unit_id)
    REFERENCES public.units(org_id, id),
  ADD CONSTRAINT invitations_tenant_target_check CHECK (
    (kind = 'tenant' AND num_nonnulls(lease_id, target_room_id, target_unit_id) = 1)
    OR (kind <> 'tenant' AND target_room_id IS NULL AND target_unit_id IS NULL)
  );

INSERT INTO public.platform_settings(key,value)
VALUES ('room_invite_v1','{"enabled":false,"allowed_org_ids":[]}'::jsonb)
ON CONFLICT(key) DO NOTHING;

-- AC7/AC10: the create receipt and per-invitation delivery claims are private
-- server state, not client-editable fields on invitations or the lease.
CREATE TABLE app.mgt172_create_signing (
  org_id uuid NOT NULL,
  lease_id uuid PRIMARY KEY,
  request_id uuid NOT NULL,
  input_digest text NOT NULL CHECK (input_digest ~ '^[0-9a-f]{64}$'),
  started_at timestamptz NOT NULL,
  outcome text CHECK (outcome IN ('email','link','notified','send_failed','unavailable')),
  settled_at timestamptz,
  case_id uuid,
  version_id uuid,
  joined_count integer NOT NULL DEFAULT 0 CHECK (joined_count >= 0),
  UNIQUE (org_id, request_id),
  UNIQUE (org_id, lease_id),
  FOREIGN KEY (org_id, lease_id) REFERENCES public.leases(org_id, id) ON DELETE CASCADE,
  CHECK ((case_id IS NULL) = (version_id IS NULL)),
  CHECK ((outcome IS NULL) = (settled_at IS NULL)),
  CHECK (version_id IS NOT NULL OR outcome IS NULL OR outcome = 'unavailable')
);
CREATE TABLE app.mgt172_invite_delivery (
  org_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  invitation_id uuid PRIMARY KEY REFERENCES public.invitations(id) ON DELETE CASCADE,
  state text NOT NULL CHECK (state IN ('link','queued','sending','accepted','rejected','unknown','paused')),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempt_id uuid,
  attempt_ids uuid[] NOT NULL DEFAULT '{}',
  FOREIGN KEY (org_id, lease_id) REFERENCES app.mgt172_create_signing(org_id, lease_id) ON DELETE CASCADE
);
ALTER TABLE app.mgt172_create_signing ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.mgt172_create_signing FORCE ROW LEVEL SECURITY;
ALTER TABLE app.mgt172_invite_delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.mgt172_invite_delivery FORCE ROW LEVEL SECURITY;
REVOKE ALL ON app.mgt172_create_signing, app.mgt172_invite_delivery FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.mgt172_create_signing, app.mgt172_invite_delivery TO service_role;

-- A pre-provisioned wizard contact may already have user_id but not have joined.
-- Return a scoped boolean only, never auth.users records or credentials.
CREATE FUNCTION app.mgt172_contact_joined(p_org uuid, p_contact uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.contacts c
    WHERE c.org_id=p_org AND c.id=p_contact AND c.archived_at IS NULL AND c.user_id IS NOT NULL
      AND (
        EXISTS (SELECT 1 FROM auth.users u WHERE u.id=c.user_id
          AND ((u.encrypted_password IS NOT NULL AND btrim(u.encrypted_password)<>'') OR u.last_sign_in_at IS NOT NULL))
        OR EXISTS (SELECT 1 FROM public.invitations i WHERE i.org_id=c.org_id AND i.contact_id=c.id
          AND i.status='accepted' AND i.accepted_by=c.user_id)
        OR app.b001s3a_line_linked(c.org_id,c.user_id)
      )
  )
$$;
REVOKE ALL ON FUNCTION app.mgt172_contact_joined(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt172_contact_joined(uuid,uuid) TO service_role;

-- Existing B005 QR applicants are private. Expose only the contact id for the
-- staff room-state projection, not their submitted identity data.
CREATE FUNCTION app.mgt172_unit_qr_joined(p_org uuid,p_unit uuid)
RETURNS TABLE(contact_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.contact_id FROM app.b005_unit_qr_applicants a
  JOIN public.contacts c ON c.org_id=a.org_id AND c.id=a.contact_id AND c.user_id=a.user_id
  WHERE a.org_id=p_org AND a.unit_id=p_unit AND a.status='pending' AND c.is_tenant AND c.archived_at IS NULL
$$;
REVOKE ALL ON FUNCTION app.mgt172_unit_qr_joined(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.mgt172_unit_qr_joined(uuid,uuid) TO service_role;

-- Generic invite delivery may be claimed directly or by an immutable B028
-- event. Identify room targets before the old brand fallback, even if brand_v3
-- has since been disabled. This returns only a scoped boolean, never a link.
CREATE FUNCTION app.mgt172_room_invitation_source(p_org uuid,p_kind text,p_source uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.invitations i WHERE i.org_id=p_org AND i.kind='tenant'
      AND (i.target_room_id IS NOT NULL OR i.target_unit_id IS NOT NULL)
      AND ((p_kind='invitation' AND i.id=p_source) OR (p_kind='b028_event' AND EXISTS (
        SELECT 1 FROM app.b028_notification_events e WHERE e.org_id=i.org_id AND e.id=p_source
          AND e.kind='invite_issued' AND e.source_table='invitations' AND e.source_id=i.id)))
  )
$$;
REVOKE ALL ON FUNCTION app.mgt172_room_invitation_source(uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.mgt172_room_invitation_source(uuid,text,uuid) TO service_role;
