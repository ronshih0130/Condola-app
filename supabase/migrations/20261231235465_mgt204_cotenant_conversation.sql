-- MGT-204-AC9 / AC9b and MGT-207 (TEN-55-AC2, PLT-60-AC14f). One conversation per lease for every tenant on it, whoever started it.
-- A person added later reads what is written after that. A repair that names no tenant is recorded as the main tenant's
-- once the lease has a second person, who gets its category, progress and visit time only.
-- Everything hangs on public.lease_parties: any path that adds or removes a row there gets these rules.
-- Lock order: the lease, then its conversation, then its repairs.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ---------- Conversation ----------

-- What a reader who is not staff may read: their own live participation, from the moment it began.
-- A property announcement stays open to the property's tenants, as in app.in_thread.
CREATE FUNCTION app.mgt204_reads_message(p_thread uuid, p_at timestamptz) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.thread_participants tp
      JOIN public.contacts c ON c.org_id = tp.org_id AND c.id = tp.contact_id
      WHERE tp.thread_id = p_thread AND c.user_id = auth.uid() AND tp.left_at IS NULL AND p_at >= tp.joined_at)
    OR EXISTS (SELECT 1 FROM public.message_threads t
      WHERE t.id = p_thread AND t.kind = 'announcement' AND app.tenant_of_property(t.property_id))
$$;
REVOKE ALL ON FUNCTION app.mgt204_reads_message(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt204_reads_message(uuid, timestamptz) TO authenticated;

DO $policies$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('messages', 'portal_messages_read', '((deleted_at IS NULL) AND app.in_thread(thread_id))'),
    ('thread_participants', 'portal_participants_read', 'app.in_thread(thread_id)')) AS x(tab, pol, qual)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policies p WHERE p.schemaname = 'public' AND p.tablename = r.tab AND p.policyname = r.pol
        AND p.permissive = 'PERMISSIVE' AND p.cmd = 'SELECT' AND p.roles = '{authenticated}' AND p.with_check IS NULL AND p.qual = r.qual) THEN
      RAISE EXCEPTION 'MGT-204 preflight: policy % changed', r.pol USING ERRCODE = '23514';
    END IF;
  END LOOP;
END $policies$;
-- portal_msg_att_read selects through messages with RLS applied, so attachments follow this policy.
ALTER POLICY portal_messages_read ON public.messages USING (
  deleted_at IS NULL AND app.mgt204_reads_message(thread_id, created_at)
);
-- Everybody on the lease is now a participant, so a participant row (contact, read time) is its own person's only.
ALTER POLICY portal_participants_read ON public.thread_participants USING (
  app.in_thread(thread_id) AND app.is_my_contact(contact_id)
);

-- The tenants of a lease join its conversation. Same people as app.b019_start_tenant_thread. With a contact: only
-- that one, and somebody who had left starts again from p_from. Without: everybody who is missing.
CREATE FUNCTION app.mgt204_join_conversation(p_lease uuid, p_contact uuid, p_from timestamptz) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.thread_participants tp SET joined_at = p_from, left_at = NULL
    FROM public.message_threads t
   WHERE t.lease_id = p_lease AND t.kind = 'lease' AND tp.thread_id = t.id
     AND tp.contact_id = p_contact AND tp.left_at IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
       WHERE lp.lease_id = p_lease AND lp.contact_id = p_contact AND lp.role IN ('primary','co_tenant','occupant')
         AND c.is_tenant AND c.archived_at IS NULL);
  INSERT INTO public.thread_participants(org_id, thread_id, contact_id, joined_at)
  SELECT t.org_id, t.id, lp.contact_id, p_from
    FROM public.message_threads t
    JOIN public.lease_parties lp ON lp.org_id = t.org_id AND lp.lease_id = t.lease_id
    JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
   WHERE t.lease_id = p_lease AND t.kind = 'lease' AND (p_contact IS NULL OR lp.contact_id = p_contact)
     AND lp.role IN ('primary','co_tenant','occupant') AND c.is_tenant AND c.archived_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.thread_participants x WHERE x.thread_id = t.id AND x.contact_id = lp.contact_id);
END $$;
REVOKE ALL ON FUNCTION app.mgt204_join_conversation(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- A new conversation starts with every tenant in it, before its first message.
CREATE FUNCTION app.mgt204_thread_started() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Waits for somebody who is being added now (mgt204_party_changed); the next statement then sees them.
  PERFORM 1 FROM public.leases WHERE org_id = NEW.org_id AND id = NEW.lease_id FOR SHARE;
  PERFORM app.mgt204_join_conversation(NEW.lease_id, NULL, NEW.created_at);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.mgt204_thread_started() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER mgt204_thread_started AFTER INSERT ON public.message_threads
  FOR EACH ROW WHEN (NEW.kind = 'lease') EXECUTE FUNCTION app.mgt204_thread_started();

-- A writer that adds a tenant itself (the ID check notice, an app version from before this) finds them in already.
-- A lease's conversation has the people on that lease only; who starts one holds the lease (mgt204_thread_started).
CREATE FUNCTION app.mgt204_participant_once() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.thread_participants x WHERE x.thread_id = NEW.thread_id AND x.contact_id = NEW.contact_id)
      OR EXISTS (SELECT 1 FROM public.message_threads t WHERE t.id = NEW.thread_id AND t.kind = 'lease'
        AND NOT EXISTS (SELECT 1 FROM public.lease_parties lp WHERE lp.lease_id = t.lease_id AND lp.contact_id = NEW.contact_id
          AND lp.role <> 'guarantor')) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.mgt204_participant_once() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER mgt204_participant_once BEFORE INSERT ON public.thread_participants
  FOR EACH ROW WHEN (NEW.contact_id IS NOT NULL) EXECUTE FUNCTION app.mgt204_participant_once();

-- ---------- Repairs that name no tenant ----------

-- Whose repair it is on a lease with two or more tenants: the one who filed it, else (entered by staff) the main tenant.
-- A repair a tenant files names that tenant already. NULL on a lease with one tenant: nothing changes there. A guarantor
-- is no tenant of the lease. NULL too when a tenant who is not on this lease filed it: it stays closed, as tenant_owns_ticket has it.
-- Somebody who works for the company enters it as staff, also when they rent from it.
CREATE FUNCTION app.mgt204_repair_tenant(p_org uuid, p_lease uuid, p_reporter uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH people AS (
    SELECT lp.contact_id, c.user_id, row_number() OVER (ORDER BY lp.role = 'primary' DESC, lp.created_at, lp.id) AS place
      FROM public.lease_parties lp JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
     WHERE lp.org_id = p_org AND lp.lease_id = p_lease AND lp.role <> 'guarantor')
  SELECT CASE WHEN (SELECT count(*) FROM people) > 1 THEN coalesce(
    (SELECT contact_id FROM people WHERE user_id = p_reporter ORDER BY place LIMIT 1),
    (SELECT contact_id FROM people WHERE EXISTS (SELECT 1 FROM public.organizations o
        JOIN public.org_members m ON m.org_id = coalesce(o.live_org_id, o.id)
        WHERE o.id = p_org AND m.user_id = p_reporter AND m.status = 'active')
      OR (NOT EXISTS (SELECT 1 FROM public.contacts c
          WHERE c.org_id = p_org AND c.user_id = p_reporter AND c.is_tenant AND c.archived_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM app.plt77_join_cancellations x WHERE x.org_id = p_org AND x.user_id = p_reporter))
      ORDER BY place LIMIT 1)) END
$$;
REVOKE ALL ON FUNCTION app.mgt204_repair_tenant(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- A repair entered while a second person is on the lease, or being added.
CREATE FUNCTION app.mgt204_repair_named() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.leases WHERE org_id = NEW.org_id AND id = NEW.lease_id FOR SHARE;
  NEW.reported_by_contact_id := app.mgt204_repair_tenant(NEW.org_id, NEW.lease_id, NEW.reported_by_user);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.mgt204_repair_named() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER mgt204_repair_named BEFORE INSERT OR UPDATE OF lease_id, reported_by_contact_id ON public.maintenance_tickets
  FOR EACH ROW WHEN (NEW.lease_id IS NOT NULL AND NEW.reported_by_contact_id IS NULL)
  EXECUTE FUNCTION app.mgt204_repair_named();

-- ---------- Somebody is added to a lease, or taken off it ----------

CREATE FUNCTION app.mgt204_party_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- The leases first, a move's two in one order (OLD is null on INSERT, NEW on DELETE): a conversation being started or
  -- a repair being entered finishes first and is seen by the statements below; the next one waits and sees this change.
  PERFORM 1 FROM public.leases WHERE id IN (OLD.lease_id, NEW.lease_id) ORDER BY id FOR NO KEY UPDATE;
  -- Their conversations: a message being written finishes first, so it is older than the time read below.
  PERFORM 1 FROM public.message_threads WHERE lease_id IN (OLD.lease_id, NEW.lease_id) AND kind = 'lease' ORDER BY id FOR UPDATE;
  IF TG_OP <> 'INSERT' AND (TG_OP = 'DELETE' OR NEW.role = 'guarantor'
      OR (NEW.lease_id, NEW.contact_id) IS DISTINCT FROM (OLD.lease_id, OLD.contact_id)) THEN
    UPDATE public.thread_participants tp SET left_at = clock_timestamp()
      FROM public.message_threads t
     WHERE t.lease_id = OLD.lease_id AND t.kind = 'lease' AND tp.thread_id = t.id
       AND tp.contact_id = OLD.contact_id AND tp.left_at IS NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  PERFORM app.mgt204_join_conversation(NEW.lease_id, NEW.contact_id, clock_timestamp());
  UPDATE public.maintenance_tickets t
     SET reported_by_contact_id = app.mgt204_repair_tenant(t.org_id, t.lease_id, t.reported_by_user)
   WHERE t.org_id = NEW.org_id AND t.lease_id = NEW.lease_id AND t.reported_by_contact_id IS NULL
     AND app.mgt204_repair_tenant(t.org_id, t.lease_id, t.reported_by_user) IS NOT NULL;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.mgt204_party_changed() FROM PUBLIC, anon, authenticated, service_role;
-- Named to run before mgt185a_party, which takes the unit's lock: the lease comes first.
CREATE TRIGGER aa_mgt204_party_changed AFTER INSERT OR DELETE ON public.lease_parties
  FOR EACH ROW EXECUTE FUNCTION app.mgt204_party_changed();
-- Lease, person and role are all that count here. An update that leaves the three as they are locks nothing.
CREATE TRIGGER aa_mgt204_party_updated AFTER UPDATE ON public.lease_parties
  FOR EACH ROW WHEN ((OLD.lease_id, OLD.contact_id, OLD.role) IS DISTINCT FROM (NEW.lease_id, NEW.contact_id, NEW.role))
  EXECUTE FUNCTION app.mgt204_party_changed();

-- ---------- What the others on the lease see of a repair (PLT-60-AC14f-4) ----------

-- Category, progress and the agreed visit time. No id, title, description, photo, reporter or answer.
-- The time shows when the repair's own tenant sees it: before work starts, and again on a reopened repair
-- (the same rule as app.rm_reopen_tenant_pending; p_visits is already the switch with the brand setting).
CREATE FUNCTION app.mgt204_shared_repairs(p_org uuid, p_lease uuid, p_visits boolean)
RETURNS TABLE (repair_category text, category text, status text, completed_on text, visit_at timestamptz, timezone text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT t.repair_category::text, t.category::text, t.status::text, t.completed_on::text, v.start_at, p.timezone
    FROM public.maintenance_tickets t
    JOIN public.properties p ON p.org_id = t.org_id AND p.id = t.property_id
    LEFT JOIN LATERAL (SELECT s.start_at FROM app.b088_time_state(t.org_id, t.id) s
      WHERE p_visits AND s.state = 'agreed' AND (t.status IN ('open','triaged','assigned')
        OR (t.status IN ('in_progress','on_hold') AND app.b105_enabled(t.org_id, true)
          AND (SELECT c.reopened_at IS NOT NULL FROM app.b097_completions c WHERE c.org_id = t.org_id AND c.ticket_id = t.id
            ORDER BY c.closed_at DESC, c.id DESC LIMIT 1)))) v ON true
   WHERE t.org_id = p_org AND t.lease_id = p_lease AND app.esign_context_matches(p_org)
     AND EXISTS (SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
       WHERE lp.org_id = p_org AND lp.lease_id = p_lease AND lp.role IN ('primary','co_tenant','occupant')
         AND c.user_id = auth.uid() AND c.is_tenant AND c.archived_at IS NULL)
     AND NOT app.tenant_owns_ticket(t.id)
   ORDER BY t.created_at DESC, t.id
$$;
REVOKE ALL ON FUNCTION app.mgt204_shared_repairs(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt204_shared_repairs(uuid, uuid, boolean) TO authenticated;

-- ---------- Who answers about a visit (PLT-60-AC14f-4) ----------

-- The visit choice, 「可以」, 「換個時間」 and the withdrawal of 授權進入 belong to the tenant whose repair it is, checked on
-- the locked repair. What staff record after a phone call has its own functions. Bodies from
-- 20261121150000_b088_ten_visit.sql, checked before and after by MD5; owner, grants and settings stay.
DO $visit$
DECLARE r record; body text; amended text;
  c_after constant text := $q$ AND s.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
$q$;
  c_check constant text := $q$ -- The answer belongs to the tenant whose repair it is (PLT-60-AC14f-4).
 IF NOT coalesce(app.tenant_owns_ticket(p_ticket),false) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
$q$;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('app.b088_record_visit(uuid,uuid,text,uuid,boolean,uuid,uuid,text,text,text[])'::regprocedure, '24913e8af80b8b57f01d2e2323a139bd', '044e77a9ff03895ee57d721ddd4cc469'),
    ('app.b088_respond_time(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,text[])'::regprocedure, '42054b82f404afe025a13157c94a764e', '713694c2c646d2aa09131b9a04755a38')) AS x(fn, was, becomes)
  LOOP
    SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = r.fn;
    IF md5(body) <> r.was THEN RAISE EXCEPTION 'MGT-204 preflight: % changed', r.fn USING ERRCODE = '23514'; END IF;
    amended := replace(body, c_after, c_after || c_check);
    IF md5(amended) <> r.becomes THEN RAISE EXCEPTION 'MGT-204: % patch failed', r.fn USING ERRCODE = '23514'; END IF;
    EXECUTE replace(pg_catalog.pg_get_functiondef(r.fn), body, amended);
  END LOOP;
END $visit$;

-- ---------- Who wrote a message, for a tenant (MGT-207-AC1, PLT-60-AC14f-2) ----------

-- First and last character, 「林○美」; of two characters only the first. One ○ always, so it doesn't tell the length.
CREATE FUNCTION app.mgt207_masked_name(p_name text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN length(n) < 2 THEN '○' WHEN length(n) = 2 THEN left(n, 1) || '○' ELSE left(n, 1) || '○' || right(n, 1) END
    FROM (SELECT btrim(regexp_replace(coalesce(p_name, ''), '〔範例資料〕|（範例資料）|\[Sample data\]', '', 'g')) AS n) clean
$$;
REVOKE ALL ON FUNCTION app.mgt207_masked_name(text) FROM PUBLIC, anon, authenticated, service_role;

-- For each message the caller may read as a tenant: their own, the company's, or a roommate's with the masked name.
-- The full name of another tenant doesn't leave the database. A roommate who left the lease keeps the name on old messages.
CREATE FUNCTION app.mgt207_message_senders(p_thread uuid) RETURNS TABLE (message_id uuid, sender text, masked_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.id, s.sender, CASE WHEN s.sender = 'roommate' THEN app.mgt207_masked_name(c.display_name) END
    FROM public.messages m
    LEFT JOIN public.contacts c ON c.org_id = m.org_id AND c.id = m.sender_contact_id
    CROSS JOIN LATERAL (SELECT CASE WHEN m.sender_member_id IS NOT NULL THEN 'company'
      WHEN c.user_id = auth.uid() OR m.sender_user_id = auth.uid() THEN 'me'
      WHEN m.sender_contact_id IS NOT NULL THEN 'roommate' ELSE 'system' END AS sender) s
   WHERE m.thread_id = p_thread AND m.deleted_at IS NULL AND app.mgt204_reads_message(m.thread_id, m.created_at)
$$;
REVOKE ALL ON FUNCTION app.mgt207_message_senders(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt207_message_senders(uuid) TO authenticated;

-- MGT-207-AC2: does the caller share this lease with another tenant? A yes or no, no names or numbers.
CREATE FUNCTION app.mgt207_shares_lease(p_org uuid, p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT app.esign_context_matches(p_org) AND count(*) > 1 AND coalesce(bool_or(c.user_id = auth.uid()), false)
    FROM public.lease_parties lp JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
   WHERE lp.org_id = p_org AND lp.lease_id = p_lease AND lp.role IN ('primary','co_tenant','occupant')
     AND c.is_tenant AND c.archived_at IS NULL
$$;
REVOKE ALL ON FUNCTION app.mgt207_shares_lease(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt207_shares_lease(uuid, uuid) TO authenticated;

-- ---------- Leases that have two or more tenants today ----------

-- BACKFILL
-- Somebody who is in the conversation keeps the time they joined it. Somebody who is not in it could read nothing, so
-- they join now, not on the day they were put on the lease: no message they could not see before becomes visible.
SELECT app.mgt204_join_conversation(t.lease_id, NULL, clock_timestamp())
  FROM public.message_threads t WHERE t.kind = 'lease';
UPDATE public.maintenance_tickets t
   SET reported_by_contact_id = app.mgt204_repair_tenant(t.org_id, t.lease_id, t.reported_by_user)
 WHERE t.lease_id IS NOT NULL AND t.reported_by_contact_id IS NULL
   AND app.mgt204_repair_tenant(t.org_id, t.lease_id, t.reported_by_user) IS NOT NULL;
-- END BACKFILL

COMMIT;
