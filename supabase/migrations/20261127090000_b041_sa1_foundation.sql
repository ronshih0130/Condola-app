-- B-041 S-a1; PLT-34; PR-100 a/a; design r3 §8.1 (r3.1 §8.2 lock amendment).
-- inert: no functions, triggers, inserts, grants, flag rows
-- One transaction-wide bounded lock_timeout covers EVERY FK/ALTER target:
-- public.org_members, public.auth_sessions, auth.users, public.organizations,
-- public.units, public.leases, app.b033_line_flows, app.b033_line_identities,
-- app.b033_line_sessions, public.audit_log and public.auth_challenges, plus
-- the four new app tables (including referenced app.line_identity_owners).
-- FK creation takes SHARE ROW EXCLUSIVE on referencing/referenced relations;
-- ALTER ADD COLUMN takes ACCESS EXCLUSIVE, including audit_log/auth_challenges.
-- Locks are retained until COMMIT: keep the transaction short. On contention,
-- abort and retry the whole migration later; never terminate blocking sessions.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.line_identity_owners (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 provider_namespace text NOT NULL CHECK (length(provider_namespace)>0),
 provider_user_hash text NOT NULL CHECK (provider_user_hash ~ '^[0-9a-f]{64}$'),
 hash_version text NOT NULL CHECK (length(hash_version)>0),
 principal_snapshot uuid NOT NULL, -- immutable history, intentionally NO user FK
 live_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
 state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','retired','released')),
 generation bigint NOT NULL DEFAULT 1 CHECK (generation>0),
 created_at timestamptz NOT NULL DEFAULT now(),
 retired_at timestamptz, released_at timestamptz, retirement_reason text,
 CHECK (live_user_id IS NULL OR live_user_id=principal_snapshot),
 CHECK (state<>'active' OR live_user_id IS NOT NULL),
 CHECK ((state='active' AND retired_at IS NULL AND released_at IS NULL)
     OR (state='retired' AND retired_at IS NOT NULL AND released_at IS NULL)
     OR (state='released' AND retired_at IS NOT NULL AND released_at IS NOT NULL)),
 UNIQUE(provider_namespace,provider_user_hash),
 UNIQUE(id,principal_snapshot),
 UNIQUE(id,provider_namespace,provider_user_hash,principal_snapshot)
);
CREATE INDEX line_identity_owners_user ON app.line_identity_owners(live_user_id);

CREATE TABLE app.staff_line_bindings (
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 member_id uuid NOT NULL,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 owner_id uuid NOT NULL,
 state text NOT NULL DEFAULT 'linked' CHECK (state IN ('linked','replacement_pending','unlinked')),
 generation bigint NOT NULL DEFAULT 1 CHECK (generation>0),
 consent_at timestamptz, notice_opt_in boolean NOT NULL DEFAULT false,
 friend_state boolean NOT NULL DEFAULT false, friend_state_at timestamptz,
 replacement_token_hash text CHECK (replacement_token_hash ~ '^[0-9a-f]{64}$'),
 replacement_expires_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(org_id,member_id),
 FOREIGN KEY(org_id,member_id) REFERENCES public.org_members(org_id,id) ON DELETE CASCADE,
 FOREIGN KEY(owner_id,user_id) REFERENCES app.line_identity_owners(id,principal_snapshot) ON DELETE RESTRICT,
 CHECK ((replacement_token_hash IS NULL)=(replacement_expires_at IS NULL)),
 CHECK (NOT notice_opt_in OR consent_at IS NOT NULL)
);
CREATE INDEX staff_line_bindings_owner ON app.staff_line_bindings(owner_id);
CREATE INDEX staff_line_bindings_user ON app.staff_line_bindings(user_id);
CREATE UNIQUE INDEX staff_line_replacement_token ON app.staff_line_bindings(replacement_token_hash)
 WHERE replacement_token_hash IS NOT NULL;

CREATE TABLE app.session_contexts (
 session_id uuid PRIMARY KEY REFERENCES public.auth_sessions(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 active_role text NOT NULL CHECK (active_role IN ('staff','tenant','owner','vendor')),
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 environment text NOT NULL CHECK (environment IN ('live','sandbox')),
 revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
 member_id uuid, unit_id uuid REFERENCES public.units(id) ON DELETE CASCADE,
 lease_id uuid REFERENCES public.leases(id) ON DELETE CASCADE,
 auth_method text NOT NULL CHECK (auth_method IN ('email','line','google')),
 owner_id uuid REFERENCES app.line_identity_owners(id) ON DELETE RESTRICT,
 owner_generation bigint CHECK (owner_generation>0),
 effective_role text, custom_role_revision bigint CHECK (custom_role_revision>0),
 created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz,
 FOREIGN KEY(org_id,member_id) REFERENCES public.org_members(org_id,id) ON DELETE CASCADE,
 CHECK ((active_role='staff')=(member_id IS NOT NULL)),
 CHECK ((auth_method='line' AND owner_id IS NOT NULL AND owner_generation IS NOT NULL)
     OR (auth_method<>'line' AND owner_id IS NULL AND owner_generation IS NULL))
);
CREATE INDEX session_contexts_member ON app.session_contexts(org_id,member_id) WHERE revoked_at IS NULL;
CREATE INDEX session_contexts_user ON app.session_contexts(user_id);
CREATE INDEX session_contexts_owner ON app.session_contexts(owner_id);
CREATE INDEX session_contexts_unit ON app.session_contexts(unit_id);
CREATE INDEX session_contexts_lease ON app.session_contexts(lease_id);

CREATE TABLE app.account_context_preferences (
 user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
 active_role text NOT NULL CHECK (active_role IN ('staff','tenant','owner','vendor')),
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_context_preferences_org ON app.account_context_preferences(org_id);

ALTER TABLE app.b033_line_identities
 ADD COLUMN owner_id uuid,
 ADD COLUMN provider_namespace text,
 ADD CONSTRAINT b041_projection_owner_tuple CHECK ((owner_id IS NULL)=(provider_namespace IS NULL)),
 ADD CONSTRAINT b041_projection_owner_fk FOREIGN KEY
 (owner_id,provider_namespace,provider_user_hash,user_id)
 REFERENCES app.line_identity_owners(id,provider_namespace,provider_user_hash,principal_snapshot)
 ON DELETE RESTRICT;
CREATE INDEX b041_projection_owner ON app.b033_line_identities(owner_id) WHERE owner_id IS NOT NULL;

ALTER TABLE app.b033_line_flows
 ADD COLUMN staff_org_id uuid,
 ADD COLUMN staff_member_id uuid,
 ADD COLUMN staff_binding_generation bigint CHECK (staff_binding_generation>0),
 ADD CONSTRAINT b041_flow_member_tuple CHECK
 ((staff_org_id IS NULL AND staff_member_id IS NULL AND staff_binding_generation IS NULL)
 OR (staff_org_id IS NOT NULL AND staff_member_id IS NOT NULL AND staff_binding_generation IS NOT NULL)),
 ADD CONSTRAINT b041_flow_member_fk FOREIGN KEY(staff_org_id,staff_member_id)
 REFERENCES public.org_members(org_id,id) ON DELETE CASCADE;
CREATE INDEX b041_flow_member ON app.b033_line_flows(staff_org_id,staff_member_id)
 WHERE staff_member_id IS NOT NULL;


ALTER TABLE app.b033_line_flows
 ADD COLUMN b041_auth_method text CHECK (b041_auth_method IN ('email','line','google')),
 ADD COLUMN b041_owner_id uuid REFERENCES app.line_identity_owners(id) ON DELETE RESTRICT,
 ADD COLUMN b041_owner_generation bigint CHECK (b041_owner_generation>0),
 ADD CONSTRAINT b041_lineage_tuple CHECK
 ((b041_auth_method IS NULL AND b041_owner_id IS NULL AND b041_owner_generation IS NULL)
 OR (b041_auth_method IS NOT NULL AND
   ((b041_auth_method='line' AND b041_owner_id IS NOT NULL AND b041_owner_generation IS NOT NULL)
   OR (b041_auth_method IN ('email','google') AND b041_owner_id IS NULL AND b041_owner_generation IS NULL))));
CREATE INDEX b033_line_flows_b041_owner ON app.b033_line_flows(b041_owner_id) WHERE b041_owner_id IS NOT NULL;
ALTER TABLE app.b033_line_sessions
 ADD COLUMN b041_auth_method text CHECK (b041_auth_method IN ('email','line','google')),
 ADD COLUMN b041_owner_id uuid REFERENCES app.line_identity_owners(id) ON DELETE RESTRICT,
 ADD COLUMN b041_owner_generation bigint CHECK (b041_owner_generation>0),
 ADD CONSTRAINT b041_lineage_tuple CHECK
 ((b041_auth_method IS NULL AND b041_owner_id IS NULL AND b041_owner_generation IS NULL)
 OR (b041_auth_method IS NOT NULL AND
   ((b041_auth_method='line' AND b041_owner_id IS NOT NULL AND b041_owner_generation IS NOT NULL)
   OR (b041_auth_method IN ('email','google') AND b041_owner_id IS NULL AND b041_owner_generation IS NULL))));
CREATE INDEX b033_line_sessions_b041_owner ON app.b033_line_sessions(b041_owner_id) WHERE b041_owner_id IS NOT NULL;
ALTER TABLE public.auth_challenges
 ADD COLUMN b041_auth_method text CHECK (b041_auth_method IN ('email','line','google')),
 ADD COLUMN b041_owner_id uuid REFERENCES app.line_identity_owners(id) ON DELETE RESTRICT,
 ADD COLUMN b041_owner_generation bigint CHECK (b041_owner_generation>0),
 ADD CONSTRAINT b041_lineage_tuple CHECK
 ((b041_auth_method IS NULL AND b041_owner_id IS NULL AND b041_owner_generation IS NULL)
 OR (b041_auth_method IS NOT NULL AND
   ((b041_auth_method='line' AND b041_owner_id IS NOT NULL AND b041_owner_generation IS NOT NULL)
   OR (b041_auth_method IN ('email','google') AND b041_owner_id IS NULL AND b041_owner_generation IS NULL))));
CREATE INDEX auth_challenges_b041_owner ON public.auth_challenges(b041_owner_id) WHERE b041_owner_id IS NOT NULL;
ALTER TABLE public.auth_challenges
 ADD COLUMN b041_flow_id uuid REFERENCES app.b033_line_flows(id) ON DELETE CASCADE;
CREATE INDEX b041_challenge_flow ON public.auth_challenges(b041_flow_id) WHERE b041_flow_id IS NOT NULL;
ALTER TABLE public.audit_log
 ADD COLUMN active_role text CHECK (active_role IN ('staff','tenant','owner','vendor','system','account')),
 ADD COLUMN context_revision bigint CHECK (context_revision>0),
 ADD COLUMN session_id uuid,
 ADD COLUMN auth_method text CHECK (auth_method IN ('email','line','google')),
 ADD COLUMN auth_owner_id uuid,
 ADD COLUMN context_targets jsonb CHECK (jsonb_typeof(context_targets)='object');


ALTER TABLE app.line_identity_owners ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.line_identity_owners FROM PUBLIC, anon, authenticated, service_role;
ALTER TABLE app.staff_line_bindings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.staff_line_bindings FROM PUBLIC, anon, authenticated, service_role;
ALTER TABLE app.session_contexts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.session_contexts FROM PUBLIC, anon, authenticated, service_role;
ALTER TABLE app.account_context_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.account_context_preferences FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
