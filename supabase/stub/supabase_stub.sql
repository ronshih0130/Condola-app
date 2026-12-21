-- Plain-Postgres stand-in for Supabase Auth and the API roles.
-- Do NOT run this on hosted Supabase or `supabase start` (those already
-- provide auth, anon, authenticated and service_role).
--
-- Adaptation vs schema.sql: the schema calls auth.uid() and GRANTs to
-- authenticated / service_role / anon, and it uses citext. Supabase creates
-- those for you. This stub is the only extra DDL, and it is not part of the
-- Supabase migration history.

-- Extension placement mirrors hosted Supabase: pgcrypto and uuid-ossp live in
-- the `extensions` schema, btree_gist and citext in public. A schema-qualified
-- public.digest() therefore fails here exactly as it does on staging (pin 30,
-- 2026-12-20). Supabase sets search_path "$user", public, extensions on the
-- postgres login role for all databases (pg_db_role_setting, read 2026-12-20),
-- so unqualified crypt()/gen_salt() resolve there. Two settings give the same
-- result locally:
--   * on this database, so a login with no search_path of its own resolves
--     them (db-setup.sh applies the stub as postgres and seeds as condola);
--     a role-level search_path outranks a database one, so a login that has
--     its own must list extensions itself;
--   * on the role that applies the stub, because CREATE DATABASE ... TEMPLATE
--     clones do not copy database settings and the tests seed clones as that
--     role. A role setting lasts after its database is dropped and holds in
--     every database on the cluster, so it is written only when the role has
--     no all-database search_path yet or already has this one; a role with a
--     different custom default keeps it.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS citext;
DO $stub_search_path$
DECLARE
  wanted constant text := 'search_path="$user", public, extensions';
  existing text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_database d
             WHERE d.datname = current_database()
               AND (pg_catalog.pg_has_role(current_user, d.datdba, 'USAGE')
                    OR (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user))) THEN
    EXECUTE format('ALTER DATABASE %I SET search_path = "$user", public, extensions', current_database());
  ELSE
    RAISE NOTICE 'stub: % cannot set search_path on database %; logins other than the role below need it set', current_user, current_database();
  END IF;
  SELECT c INTO existing
    FROM pg_catalog.pg_db_role_setting s, unnest(s.setconfig) c
   WHERE s.setdatabase = 0 AND s.setrole = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
     AND c LIKE 'search_path=%';
  IF existing IS NULL OR existing = wanted THEN
    EXECUTE format('ALTER ROLE %I SET search_path = "$user", public, extensions', current_user);
  ELSE
    RAISE NOTICE 'stub: role % keeps its own search_path (%); it must list extensions for seed.ts', current_user, existing;
  END IF;
END
$stub_search_path$;
SET search_path = "$user", public, extensions;

CREATE SCHEMA IF NOT EXISTS auth;

-- Hosted GoTrue: id has no default, and token columns are text GoTrue scans.
-- Empty-string defaults here keep older local inserts working. The provision
-- function still writes them explicitly, because hosted columns may not default.
CREATE TABLE IF NOT EXISTS auth.users (
  instance_id uuid,
  id uuid PRIMARY KEY,
  aud text,
  role text,
  email text UNIQUE,
  encrypted_password text,
  email_confirmed_at timestamptz,
  last_sign_in_at timestamptz,
  raw_app_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  raw_user_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  phone text,
  confirmation_token text NOT NULL DEFAULT '',
  recovery_token text NOT NULL DEFAULT '',
  email_change_token_new text NOT NULL DEFAULT '',
  email_change text NOT NULL DEFAULT '',
  email_change_token_current text NOT NULL DEFAULT '',
  email_change_confirm_status smallint NOT NULL DEFAULT 0,
  phone_change text NOT NULL DEFAULT '',
  phone_change_token text NOT NULL DEFAULT '',
  reauthentication_token text NOT NULL DEFAULT '',
  is_sso_user boolean NOT NULL DEFAULT false,
  is_anonymous boolean NOT NULL DEFAULT false
);

-- Minimal GoTrue provider identity shape used by the PLT-59 eligibility guard.
CREATE TABLE IF NOT EXISTS auth.identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider text NOT NULL,
  provider_id text NOT NULL,
  identity_data jsonb NOT NULL,
  created_at timestamptz,
  updated_at timestamptz,
  last_sign_in_at timestamptz,
  UNIQUE (provider_id, provider)
);

-- Same contract as Supabase: auth.uid() reads the JWT sub claim that PostgREST
-- sets. The demo app sets request.jwt.claim.sub for the selected persona.
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce(NULLIF(current_setting('request.jwt.claim.role', true), ''), 'anon');
$$;

CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
$$;

DO $$ BEGIN CREATE ROLE anon NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
-- authenticated may read auth tables. service_role gets no table grants.
-- Portal users are created by app.provision_portal_user (SECURITY DEFINER).
GRANT SELECT ON auth.users TO authenticated;
GRANT SELECT ON auth.identities TO authenticated;
