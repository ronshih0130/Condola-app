-- B-137 P0 option A (Ron 2.a, hub #383). No backfill, no history, no flag changes.
BEGIN;

-- The parent link supplies the contact, channel, organization and environment
-- scope (sandbox has its own org id). Keep snapshots to refuse a retargeted link.
CREATE TABLE app.b137_line_recipients (
 link_id uuid PRIMARY KEY REFERENCES public.line_account_links(id) ON DELETE CASCADE,
 identity_id uuid NOT NULL REFERENCES app.b033_line_identities(id) ON DELETE CASCADE,
 provider_user_hash text NOT NULL,
 recipient_id text NOT NULL
);
ALTER TABLE app.b137_line_recipients ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b137_line_recipients FROM PUBLIC,anon,authenticated,service_role;
-- Only the scoped gateways below need access. No direct table grants, even to service_role.
CREATE INDEX b137_recipients_identity_idx ON app.b137_line_recipients(identity_id);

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
    AND (i.friend_state_at IS NULL OR i.friend_state)
    AND (l.friend_event_at IS NULL OR l.is_friend)
    AND app.b033_contact_user(l.org_id,l.contact_id,l.persona)=i.user_id
    AND NOT EXISTS (SELECT 1 FROM app.line_identity_owners o
      WHERE o.provider_namespace='line' AND o.provider_user_hash=i.provider_user_hash
      AND (o.state<>'active' OR o.live_user_id IS DISTINCT FROM i.user_id))
 )
$$;
REVOKE ALL ON FUNCTION app.b137_binding_active(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

-- The trusted server computes p_hash from p_recipient with B033's provider
-- and pepper. Match against the existing identity, not a request-supplied link.
-- B041 canonical owner, then identity and link locks serialize with webhook/unlink/revoke. Contact locks
-- are NOWAIT because existing bind paths may already hold the contact first.
CREATE FUNCTION app.b137_recipient_save(p_org uuid,p_channel uuid,p_contact uuid,p_persona text,
 p_hash text,p_recipient text,p_event_at timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE ident app.b033_line_identities%ROWTYPE; link record; n integer:=0;
BEGIN
 IF p_recipient IS NULL OR p_recipient !~ '^U[0-9a-f]{32}$'
 OR p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$'
 OR app.b033_selected_channel(p_org) IS DISTINCT FROM p_channel
 OR NOT EXISTS(SELECT 1 FROM public.line_channels WHERE id=p_channel AND is_active AND tenant_config_verified_at IS NOT NULL)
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
   INSERT INTO app.b137_line_recipients(link_id,identity_id,provider_user_hash,recipient_id)
   VALUES(link.id,ident.id,p_hash,p_recipient)
   ON CONFLICT(link_id) DO UPDATE SET identity_id=excluded.identity_id,
    provider_user_hash=excluded.provider_user_hash,recipient_id=excluded.recipient_id;
   n:=n+1;
  END IF;
 END LOOP;
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION app.b137_recipient_save(uuid,uuid,uuid,text,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b137_recipient_save(uuid,uuid,uuid,text,text,text,timestamptz) TO service_role;

CREATE FUNCTION app.b137_recipient_get(p_org uuid,p_channel uuid,p_link uuid,p_contact uuid)
RETURNS TABLE(recipient_id text,provider_user_hash text,line_provider_id text,login_channel_secret_ref text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT r.recipient_id,r.provider_user_hash,ch.line_provider_id,ch.login_channel_secret_ref
 FROM app.b137_line_recipients r JOIN public.line_account_links l ON l.id=r.link_id
 JOIN public.line_channels ch ON ch.id=l.line_channel_id
 WHERE l.id=p_link AND l.org_id=p_org AND l.contact_id=p_contact AND l.line_channel_id=p_channel
 AND ch.is_active AND ch.tenant_config_verified_at IS NOT NULL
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
 IF NEW.status<>'linked' OR NEW.unlinked_at IS NOT NULL OR NEW.identity_verified_at IS NULL
 OR (NEW.friend_event_at IS NOT NULL AND NOT NEW.is_friend)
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
 IF NEW.status<>'linked' OR NEW.unlinked_at IS NOT NULL OR (NEW.friend_state_at IS NOT NULL AND NOT NEW.friend_state)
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
 WHERE r.link_id=l.id AND l.org_id=OLD.org_id AND l.contact_id=OLD.id
 AND NOT app.b137_binding_active(l.id,r.identity_id,r.provider_user_hash);
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b137_contact_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_contact_purge AFTER UPDATE OF user_id,archived_at,is_tenant,is_owner,is_vendor ON public.contacts
 FOR EACH ROW EXECUTE FUNCTION app.b137_contact_purge();

CREATE FUNCTION app.b137_vendor_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 DELETE FROM app.b137_line_recipients r USING public.line_account_links l
 WHERE r.link_id=l.id AND l.org_id=OLD.org_id AND l.contact_id=OLD.contact_id AND l.persona='vendor'
 AND NOT app.b137_binding_active(l.id,r.identity_id,r.provider_user_hash);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b137_vendor_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_vendor_purge AFTER UPDATE OR DELETE ON app.b026_vendor_accounts
 FOR EACH ROW EXECUTE FUNCTION app.b137_vendor_purge();

-- Membership exit is org-scoped and cannot delete another org's recipient.
-- It does not conflate staff membership with a separate portal binding.
CREATE FUNCTION app.b137_member_exit_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
  IF NEW.status NOT IN ('suspended','removed') OR NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
 END IF;
 DELETE FROM app.b137_line_recipients r USING public.line_account_links l,app.b033_line_identities i
 WHERE r.link_id=l.id AND r.identity_id=i.id AND l.org_id=OLD.org_id AND i.user_id=OLD.user_id;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b137_member_exit_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_member_exit_purge AFTER UPDATE OF status OR DELETE ON public.org_members
 FOR EACH ROW EXECUTE FUNCTION app.b137_member_exit_purge();

CREATE FUNCTION app.b137_owner_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.provider_namespace='line' THEN
  DELETE FROM app.b137_line_recipients r USING app.b033_line_identities i
  WHERE r.identity_id=i.id AND r.provider_user_hash=NEW.provider_user_hash
  AND (NEW.state<>'active' OR NEW.live_user_id IS DISTINCT FROM i.user_id);
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b137_owner_purge() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b137_owner_purge AFTER INSERT OR UPDATE ON app.line_identity_owners
 FOR EACH ROW EXECUTE FUNCTION app.b137_owner_purge();

COMMIT;
