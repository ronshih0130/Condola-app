-- B-137 P0 option A (Ron 2.a, hub #383). No backfill, no history, no flag changes.
BEGIN;
SET LOCAL lock_timeout='5s';

-- The parent link supplies the contact, channel, organization and environment
-- scope (sandbox has its own org id). Keep snapshots to refuse a retargeted link.
CREATE TABLE app.b137_line_recipients (
 link_id uuid PRIMARY KEY REFERENCES public.line_account_links(id) ON DELETE CASCADE,
 identity_id uuid NOT NULL REFERENCES app.b033_line_identities(id) ON DELETE CASCADE,
 provider_user_hash text NOT NULL,
 provider_id text NOT NULL,
 recipient_id text NOT NULL CHECK(recipient_id ~ '^v1:[A-Za-z0-9_-]{82}$')
);
ALTER TABLE app.b137_line_recipients ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b137_line_recipients FROM PUBLIC,anon,authenticated,service_role;
-- Only the scoped gateways below need access. No direct table grants, even to service_role.
CREATE INDEX b137_recipients_identity_idx ON app.b137_line_recipients(identity_id);

-- Staff-only membership exclusion, not recipient history. Portal personas
-- keep their own independent contact bindings after a staff exit.
-- No provider identifier or destination is stored here.
CREATE TABLE app.b137_member_exits (
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 PRIMARY KEY(org_id,user_id)
);
ALTER TABLE app.b137_member_exits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b137_member_exits FROM PUBLIC,anon,authenticated,service_role;
LOCK TABLE public.org_members IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO app.b137_member_exits(org_id,user_id)
 SELECT org_id,user_id FROM public.org_members WHERE status IS DISTINCT FROM 'active';

-- The channel-selection part of B033, independent of request scope and flags.
-- Purge triggers must not invoke the flag-locking/session-scoped selector.
CREATE FUNCTION app.b137_channel_active(p_org uuid,p_channel uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (
  SELECT 1 FROM public.organizations o JOIN public.line_channels ch ON ch.id=p_channel
  WHERE o.id=p_org AND ch.is_active IS TRUE AND ch.tenant_config_verified_at IS NOT NULL
  AND ch.id=coalesce(
   (SELECT assigned.id FROM public.line_channels assigned WHERE assigned.id=o.line_channel_id
    AND assigned.is_active IS TRUE AND ((assigned.mode='org_owned' AND assigned.org_id=o.id) OR assigned.mode='platform_default')),
   (SELECT fallback.id FROM public.line_channels fallback WHERE fallback.mode='platform_default' AND fallback.is_active IS TRUE)
  )
 )
$$;
REVOKE ALL ON FUNCTION app.b137_channel_active(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Private predicate shared by the write and read gateways. A B041 owner, if
-- present, must still belong to the same principal. Never use the legacy address.
CREATE FUNCTION app.b137_binding_active(p_link uuid,p_identity uuid,p_hash text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (
  SELECT 1 FROM public.line_account_links l
  JOIN app.b033_line_identities i ON i.id=l.login_identity_id AND i.line_channel_id=l.line_channel_id
  WHERE l.id=p_link AND i.id=p_identity AND i.provider_user_hash=p_hash
    AND l.status='linked' AND l.unlinked_at IS NULL AND l.identity_verified_at IS NOT NULL
    AND i.status='linked' AND i.unlinked_at IS NULL
    AND (i.friend_state_at IS NULL OR i.friend_state IS TRUE)
    AND (l.friend_event_at IS NULL OR l.is_friend IS TRUE)
    AND app.b137_channel_active(l.org_id,l.line_channel_id)
    AND (l.persona IS DISTINCT FROM 'staff' OR NOT EXISTS (SELECT 1 FROM app.b137_member_exits m WHERE m.org_id=l.org_id AND m.user_id=i.user_id))
    AND app.b033_contact_user(l.org_id,l.contact_id,l.persona)=i.user_id
    AND NOT EXISTS (SELECT 1 FROM app.line_identity_owners o
      WHERE o.provider_namespace='line' AND o.provider_user_hash=i.provider_user_hash
      AND (o.state IS DISTINCT FROM 'active' OR o.live_user_id IS DISTINCT FROM i.user_id))
 )
$$;
REVOKE ALL ON FUNCTION app.b137_binding_active(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

-- The trusted server computes p_hash from the verified subject with B033's
-- provider and pepper, then encrypts before SQL. Match the existing identity.
-- B041 canonical owner, then identity and link locks serialize with webhook/unlink/revoke. Contact locks
-- are NOWAIT because existing bind paths may already hold the contact first.
CREATE FUNCTION app.b137_recipient_save(p_org uuid,p_channel uuid,p_contact uuid,p_persona text,
 p_hash text,p_recipient text,p_event_at timestamptz,p_provider text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' SET log_parameter_max_length_on_error='0' AS $$
DECLARE ident app.b033_line_identities%ROWTYPE; link record; n integer:=0;
BEGIN
 IF p_org IS NULL OR p_channel IS NULL OR p_provider IS NULL
 OR p_recipient IS NULL OR p_recipient !~ '^v1:[A-Za-z0-9_-]{82}$'
 OR p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$'
 THEN RETURN 0; END IF;
 -- Serialize channel edits and membership inserts/deletes, including the
 -- absence of a membership row. Contention skips capture.
 PERFORM app.lock_tables_nowait_retry(ARRAY['public.line_channels','public.org_members']::regclass[], 'SHARE');
 -- Serialize with the organization's selection UPDATE itself, independently
 -- of the locks currently taken inside the B033 selector.
 PERFORM 1 FROM public.organizations WHERE id=p_org FOR SHARE NOWAIT;
 IF NOT FOUND THEN RETURN 0; END IF;
 IF app.b033_selected_channel(p_org) IS DISTINCT FROM p_channel
 OR NOT app.b137_channel_active(p_org,p_channel)
 OR NOT EXISTS(SELECT 1 FROM public.line_channels WHERE id=p_channel AND line_provider_id=p_provider)
 THEN RETURN 0; END IF;
 PERFORM app.lock_line_owner('line',p_hash);
 SELECT * INTO ident FROM app.b033_line_identities
 WHERE line_channel_id=p_channel AND provider_user_hash=p_hash
 AND status='linked' AND unlinked_at IS NULL FOR UPDATE;
 IF NOT FOUND OR (p_event_at IS NOT NULL AND ident.friend_state_at>p_event_at) THEN RETURN 0; END IF;
 FOR link IN SELECT id,org_id,contact_id,persona FROM public.line_account_links
  WHERE org_id=p_org AND line_channel_id=p_channel AND login_identity_id=ident.id
  AND (p_contact IS NULL OR contact_id=p_contact) AND (p_persona IS NULL OR persona=p_persona)
  AND status='linked' AND unlinked_at IS NULL AND identity_verified_at IS NOT NULL
  ORDER BY id FOR UPDATE
 LOOP
  PERFORM 1 FROM public.contacts WHERE org_id=link.org_id AND id=link.contact_id FOR SHARE NOWAIT;
  IF link.persona='vendor' THEN
   PERFORM 1 FROM app.b026_vendor_accounts WHERE org_id=link.org_id AND contact_id=link.contact_id FOR SHARE NOWAIT;
  END IF;
  IF app.b137_binding_active(link.id,ident.id,p_hash) THEN
   INSERT INTO app.b137_line_recipients(link_id,identity_id,provider_user_hash,provider_id,recipient_id)
   VALUES(link.id,ident.id,p_hash,p_provider,p_recipient)
   ON CONFLICT(link_id) DO UPDATE SET identity_id=excluded.identity_id,
    provider_user_hash=excluded.provider_user_hash,provider_id=excluded.provider_id,recipient_id=excluded.recipient_id;
   n:=n+1;
  END IF;
 END LOOP;
 RETURN n;
EXCEPTION
 -- The block is a subtransaction: all capture writes and acquired locks
 -- roll back on failure, without propagating database diagnostics or values.
 WHEN OTHERS THEN RETURN 0;
END $$;
REVOKE ALL ON FUNCTION app.b137_recipient_save(uuid,uuid,uuid,text,text,text,timestamptz,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b137_recipient_save(uuid,uuid,uuid,text,text,text,timestamptz,text) TO service_role;

CREATE FUNCTION app.b137_recipient_get(p_org uuid,p_channel uuid,p_link uuid,p_contact uuid)
RETURNS TABLE(recipient_id text,provider_user_hash text,line_provider_id text,login_channel_secret_ref text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT r.recipient_id,r.provider_user_hash,ch.line_provider_id,ch.login_channel_secret_ref
 FROM app.b137_line_recipients r JOIN public.line_account_links l ON l.id=r.link_id
 JOIN public.line_channels ch ON ch.id=l.line_channel_id
 WHERE l.id=p_link AND l.org_id=p_org AND l.contact_id=p_contact AND l.line_channel_id=p_channel
 AND ch.line_provider_id=r.provider_id
 AND app.b033_selected_channel(p_org)=p_channel
 AND app.b137_binding_active(l.id,r.identity_id,r.provider_user_hash)
$$;
REVOKE ALL ON FUNCTION app.b137_recipient_get(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b137_recipient_get(uuid,uuid,uuid,uuid) TO service_role;

-- Link deletion cascades. All writers of a status, identity or scope change
-- (including self/staff unlink, global revoke and future SQL writers) purge.
CREATE FUNCTION app.b137_link_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.status IS DISTINCT FROM 'linked' OR NEW.unlinked_at IS NOT NULL OR NEW.identity_verified_at IS NULL
 OR (NEW.friend_event_at IS NOT NULL AND NEW.is_friend IS NOT TRUE)
 OR ROW(NEW.login_identity_id,NEW.org_id,NEW.contact_id,NEW.line_channel_id,NEW.persona)
 IS DISTINCT FROM ROW(OLD.login_identity_id,OLD.org_id,OLD.contact_id,OLD.line_channel_id,OLD.persona) THEN
  DELETE FROM app.b137_line_recipients WHERE link_id=OLD.id;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b137_link_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_link_purge AFTER UPDATE ON public.line_account_links
 FOR EACH ROW EXECUTE FUNCTION app.b137_link_purge();

CREATE FUNCTION app.b137_identity_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.status IS DISTINCT FROM 'linked' OR NEW.unlinked_at IS NOT NULL OR (NEW.friend_state_at IS NOT NULL AND NEW.friend_state IS NOT TRUE)
 OR ROW(NEW.provider_user_hash,NEW.user_id,NEW.line_channel_id)
 IS DISTINCT FROM ROW(OLD.provider_user_hash,OLD.user_id,OLD.line_channel_id) THEN
  DELETE FROM app.b137_line_recipients WHERE identity_id=OLD.id;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b137_identity_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_identity_purge AFTER UPDATE ON app.b033_line_identities
 FOR EACH ROW EXECUTE FUNCTION app.b137_identity_purge();

-- Contact removal, reassignment, or loss of its portal role ends the mapping
-- even when the historical LINE link is not explicitly changed.
CREATE FUNCTION app.b137_contact_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 DELETE FROM app.b137_line_recipients r USING public.line_account_links l
 WHERE r.link_id=l.id AND l.org_id IN (OLD.org_id,NEW.org_id) AND l.contact_id=OLD.id
 AND app.b137_binding_active(l.id,r.identity_id,r.provider_user_hash) IS NOT TRUE;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b137_contact_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_contact_purge AFTER UPDATE OF org_id,user_id,archived_at,is_tenant,is_owner,is_vendor ON public.contacts
 FOR EACH ROW EXECUTE FUNCTION app.b137_contact_purge();

CREATE FUNCTION app.b137_vendor_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 DELETE FROM app.b137_line_recipients r USING public.line_account_links l
 WHERE r.link_id=l.id AND l.org_id=OLD.org_id AND l.contact_id=OLD.contact_id AND l.persona='vendor'
 AND app.b137_binding_active(l.id,r.identity_id,r.provider_user_hash) IS NOT TRUE;
 IF TG_OP='UPDATE' THEN
  DELETE FROM app.b137_line_recipients r USING public.line_account_links l
  WHERE r.link_id=l.id AND l.org_id=NEW.org_id AND l.contact_id=NEW.contact_id AND l.persona='vendor'
  AND app.b137_binding_active(l.id,r.identity_id,r.provider_user_hash) IS NOT TRUE;
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b137_vendor_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_vendor_purge AFTER UPDATE OR DELETE ON app.b026_vendor_accounts
 FOR EACH ROW EXECUTE FUNCTION app.b137_vendor_purge();

-- Organization channel reassignment and channel configuration/selection
-- changes purge only now-invalid scopes. Re-verification does not backfill.
CREATE FUNCTION app.b137_org_channel_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.line_channel_id IS NOT DISTINCT FROM OLD.line_channel_id THEN RETURN NEW; END IF;
 -- Serialize selection changes with channel edits, including activation of
 -- an assigned channel that was previously inactive. Ops transactions that
 -- both edit channels and repoint orgs can deadlock upgrading their table
 -- locks here. A stronger lock at this point cannot prevent that upgrade
 -- cycle. Serialize combined channel/repoint ops with other channel and
 -- selection admin work before any DML; keep this wait blocking
 -- rather than rejecting legitimate standalone admin updates on contention.
 LOCK TABLE public.line_channels IN SHARE MODE;
 DELETE FROM app.b137_line_recipients r USING public.line_account_links l
 WHERE r.link_id=l.id AND l.org_id=NEW.id
 AND app.b137_channel_active(l.org_id,l.line_channel_id) IS NOT TRUE;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b137_org_channel_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_org_channel_purge AFTER UPDATE OF line_channel_id ON public.organizations
 FOR EACH ROW EXECUTE FUNCTION app.b137_org_channel_purge();

CREATE FUNCTION app.b137_channel_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
  DELETE FROM app.b137_line_recipients r USING public.line_account_links l
  WHERE r.link_id=l.id AND l.line_channel_id=OLD.id
  AND (NEW.line_provider_id IS DISTINCT FROM OLD.line_provider_id
    OR NEW.is_active IS NOT TRUE OR NEW.tenant_config_verified_at IS NULL);
 END IF;
 -- Re-evaluate links using the changed channel or an org selecting it.
 -- Shared default changes may affect more than one such org.
 DELETE FROM app.b137_line_recipients r USING public.line_account_links l,public.organizations o
 WHERE r.link_id=l.id AND o.id=l.org_id
 AND (l.line_channel_id=NEW.id OR o.line_channel_id=NEW.id)
 AND app.b137_channel_active(l.org_id,l.line_channel_id) IS NOT TRUE;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b137_channel_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_channel_purge AFTER INSERT OR UPDATE ON public.line_channels
 FOR EACH ROW EXECUTE FUNCTION app.b137_channel_purge();

-- Membership exclusion applies only to the staff persona in the affected org.
-- Restoring an active membership removes only the exclusion, not the address;
-- the next verified event must capture again. Cascade deletion needs no marker.
CREATE FUNCTION app.b137_exclude_member(p_org uuid,p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 INSERT INTO app.b137_member_exits(org_id,user_id)
 SELECT p_org,p_user WHERE EXISTS(SELECT 1 FROM public.organizations WHERE id=p_org)
 AND EXISTS(SELECT 1 FROM auth.users WHERE id=p_user)
 ON CONFLICT DO NOTHING;
 DELETE FROM app.b137_line_recipients r USING public.line_account_links l,app.b033_line_identities i
 WHERE r.link_id=l.id AND r.identity_id=i.id AND l.org_id=p_org AND i.user_id=p_user AND l.persona='staff';
END $$;
REVOKE ALL ON FUNCTION app.b137_exclude_member(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.b137_member_exit_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  PERFORM app.b137_exclude_member(OLD.org_id,OLD.user_id);
  RETURN NULL;
 END IF;
 IF TG_OP='UPDATE' THEN
  IF ROW(NEW.org_id,NEW.user_id) IS DISTINCT FROM ROW(OLD.org_id,OLD.user_id) THEN
   PERFORM app.b137_exclude_member(OLD.org_id,OLD.user_id);
  END IF;
 END IF;
 IF NEW.status IS DISTINCT FROM 'active' THEN
  PERFORM app.b137_exclude_member(NEW.org_id,NEW.user_id);
 ELSE
  DELETE FROM app.b137_member_exits WHERE org_id=NEW.org_id AND user_id=NEW.user_id;
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b137_member_exit_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_member_exit_purge AFTER INSERT OR UPDATE OF status,org_id,user_id OR DELETE ON public.org_members
 FOR EACH ROW EXECUTE FUNCTION app.b137_member_exit_purge();

CREATE FUNCTION app.b137_owner_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.provider_namespace='line' THEN
  DELETE FROM app.b137_line_recipients r USING app.b033_line_identities i
  WHERE r.identity_id=i.id AND r.provider_user_hash=NEW.provider_user_hash
  AND (NEW.state IS DISTINCT FROM 'active' OR NEW.live_user_id IS DISTINCT FROM i.user_id);
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b137_owner_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_owner_purge AFTER INSERT OR UPDATE ON app.line_identity_owners
 FOR EACH ROW EXECUTE FUNCTION app.b137_owner_purge();

COMMIT;
