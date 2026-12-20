BEGIN;
SET LOCAL lock_timeout = '5s';

-- F09: one canonical representation for generic, RPC and application audit
-- writers, including older review events written under auth_events.
CREATE FUNCTION public.f09_is_id_audit(a public.audit_log) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.table_name IN ('identity_documents', 'identity_document_access_log')
    OR (a.table_name = 'auth_events' AND a.event_type IN
      ('id_document_checked', 'id_document_returned'))
$$;

CREATE FUNCTION public.f09_minimal_id_audit(a public.audit_log) RETURNS public.audit_log
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE document_id text;
BEGIN
  IF a.table_name = 'identity_documents' THEN
    document_id := a.row_id;
  ELSIF a.table_name = 'identity_document_access_log' THEN
    a.event_type := coalesce(a.event_type, 'id_document_access');
    document_id := coalesce(a.new_row->>'document_id', a.old_row->>'document_id',
      a.new_row->>'documentId', a.old_row->>'documentId');
    IF document_id IS NULL THEN
      BEGIN
        SELECT l.document_id::text INTO document_id
        FROM public.identity_document_access_log l
        WHERE l.org_id = a.org_id AND l.id = a.row_id::bigint;
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RETURN NULL;
      END;
    END IF;
  ELSE
    document_id := coalesce(a.new_row->>'document_id', a.old_row->>'document_id',
      a.new_row->>'documentId', a.old_row->>'documentId');
  END IF;
  -- Historical malformed or missing references have no canonical reduction.
  -- Keep the same canonical UUID format used by the document-specific lookup.
  IF document_id IS NULL OR document_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NULL;
  END IF;
  a.row_id := document_id::uuid::text;
  a.table_name := 'identity_documents';
  a.old_row := NULL;
  a.new_row := NULL;
  a.changed_cols := NULL;
  a.reason := NULL;
  a.request_id := NULL;
  a.active_role := NULL;
  a.context_revision := NULL;
  a.session_id := NULL;
  a.auth_method := NULL;
  a.auth_owner_id := NULL;
  a.context_targets := NULL;
  RETURN a;
END $$;

CREATE FUNCTION public.f09_id_audit_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF public.f09_is_id_audit(NEW) THEN
    NEW := public.f09_minimal_id_audit(NEW);
    IF NEW.row_id IS NULL THEN
      RAISE EXCEPTION 'F09 identity audit has no document reference' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER f09_id_audit_insert BEFORE INSERT ON public.audit_log
FOR EACH ROW EXECUTE FUNCTION public.f09_id_audit_insert();

-- F03 runs before the general append-only guard. A private row, scoped to
-- this transaction and receipt, is visible only during the writer's UPDATE.
-- A caller-set GUC cannot provide this evidence, even under BYPASSRLS.
CREATE TABLE app.f09_audit_minimizations (
  tx_id bigint NOT NULL,
  audit_id bigint NOT NULL,
  PRIMARY KEY (tx_id, audit_id)
);
ALTER TABLE app.f09_audit_minimizations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.f09_audit_minimizations FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION app.id_photo_audit_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Check the effective role before touching private objects so ordinary
  -- writes still receive F03's 55000. Typed equality covers every column,
  -- including the distinction between SQL NULL and a JSON null payload.
  IF TG_OP = 'UPDATE' AND current_user = pg_get_userbyid(
       (SELECT relowner FROM pg_class WHERE oid = 'public.audit_log'::regclass))
  THEN
    IF EXISTS (SELECT 1 FROM app.f09_audit_minimizations
               WHERE tx_id = txid_current() AND audit_id = OLD.id)
       AND public.f09_is_id_audit(OLD)
       AND NEW IS DISTINCT FROM OLD
       AND NEW = public.f09_minimal_id_audit(OLD) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'Immutable ID photo access audit' USING ERRCODE = '55000';
END $$;
REVOKE ALL ON FUNCTION app.id_photo_audit_immutable() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER id_photo_audit_no_change ON public.audit_log;
CREATE TRIGGER id_photo_audit_no_change
BEFORE UPDATE OR DELETE ON public.audit_log FOR EACH ROW
WHEN (OLD.event_type IN ('id_document_view', 'id_document_download'))
EXECUTE FUNCTION app.id_photo_audit_immutable();

-- All ID reductions must also pass the general audit owner / value guard.
CREATE FUNCTION public.f09_audit_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND current_user = pg_get_userbyid(
       (SELECT relowner FROM pg_class WHERE oid = 'public.audit_log'::regclass))
  THEN
    IF public.f09_is_id_audit(OLD)
       AND NEW = public.f09_minimal_id_audit(OLD) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'audit_log is append-only: % not allowed', TG_OP
    USING ERRCODE = '23514';
END $$;

DROP TRIGGER trg_audit_log_append_only ON public.audit_log;
CREATE TRIGGER trg_audit_log_append_only BEFORE UPDATE OR DELETE ON public.audit_log
FOR EACH ROW EXECUTE FUNCTION public.f09_audit_guard();

-- Shared by the lifecycle trigger and the separately approved owner cleanup.
-- The latter supplies NULL for the document filter. Accept only an exact
-- snapshot of the stored event; a concurrent reduction makes this a no-op.
CREATE FUNCTION app.f09_minimize_id_audit(p_event public.audit_log, p_document_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  minimal public.audit_log;
  receipt boolean := p_event.event_type IN ('id_document_view', 'id_document_download');
  changed boolean;
BEGIN
  IF public.f09_is_id_audit(p_event) IS NOT TRUE THEN RETURN false; END IF;
  minimal := public.f09_minimal_id_audit(p_event);
  IF minimal.row_id IS NULL OR p_event IS NOT DISTINCT FROM minimal
     OR (p_document_id IS NOT NULL AND minimal.row_id <> p_document_id::text) THEN
    RETURN false;
  END IF;

  IF receipt THEN
    INSERT INTO app.f09_audit_minimizations(tx_id, audit_id) VALUES (txid_current(), p_event.id);
  END IF;
  UPDATE public.audit_log a SET
    table_name = minimal.table_name, row_id = minimal.row_id,
    event_type = minimal.event_type,
    old_row = minimal.old_row, new_row = minimal.new_row,
    changed_cols = minimal.changed_cols, reason = minimal.reason,
    request_id = minimal.request_id, active_role = minimal.active_role,
    context_revision = minimal.context_revision, session_id = minimal.session_id,
    auth_method = minimal.auth_method, auth_owner_id = minimal.auth_owner_id,
    context_targets = minimal.context_targets
  WHERE a.id = p_event.id AND a IS NOT DISTINCT FROM p_event;
  changed := FOUND;
  -- On error PostgreSQL rolls back the marker with the failed statement.
  IF receipt THEN
    DELETE FROM app.f09_audit_minimizations WHERE tx_id = txid_current() AND audit_id = p_event.id;
  END IF;
  RETURN changed;
END $$;
-- Only the migration owner (also audit_log owner) retains EXECUTE.
REVOKE ALL ON FUNCTION app.f09_minimize_id_audit(public.audit_log, uuid)
FROM PUBLIC, anon, authenticated, service_role;

-- Direct document rows and access-log row IDs already have
-- audit_log_record_keyset_idx. Legacy JSON references need a narrow partial
-- index because auth_events.row_id is an event name, not a document ID.
-- Limit the indexed text to one character beyond a canonical UUID so malformed
-- historical payloads cannot exceed the btree index-entry size limit.
CREATE INDEX f09_legacy_document_audit_idx ON public.audit_log
  (org_id, lower(left(coalesce(new_row->>'document_id', old_row->>'document_id',
    new_row->>'documentId', old_row->>'documentId'), 37)))
  WHERE table_name = 'identity_document_access_log'
    OR (table_name = 'auth_events' AND event_type IN ('id_document_checked', 'id_document_returned'));

CREATE INDEX f09_access_document_idx ON public.identity_document_access_log (org_id, document_id);

CREATE FUNCTION public.f09_scrub_document_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  candidate public.audit_log;
BEGIN
  -- BEFORE DELETE keeps access-log references resolvable even during cascades.
  -- Each branch seeks by document or access-log ID; only matching events
  -- reach the minimizer. Already-minimized rows require no write.
  FOR candidate IN
    SELECT a.* FROM public.audit_log a
    WHERE a.org_id = OLD.org_id AND a.table_name = 'identity_documents'
      AND a.row_id = OLD.id::text
      AND (a.old_row IS NOT NULL OR a.new_row IS NOT NULL OR a.changed_cols IS NOT NULL
        OR a.reason IS NOT NULL OR a.request_id IS NOT NULL OR a.active_role IS NOT NULL
        OR a.context_revision IS NOT NULL OR a.session_id IS NOT NULL OR a.auth_method IS NOT NULL
        OR a.auth_owner_id IS NOT NULL OR a.context_targets IS NOT NULL)
    UNION ALL
    SELECT a.* FROM public.audit_log a
    WHERE a.org_id = OLD.org_id
      AND (a.table_name = 'identity_document_access_log'
        OR (a.table_name = 'auth_events' AND a.event_type IN ('id_document_checked', 'id_document_returned')))
      AND lower(left(coalesce(a.new_row->>'document_id', a.old_row->>'document_id',
        a.new_row->>'documentId', a.old_row->>'documentId'), 37)) = OLD.id::text
    UNION ALL
    SELECT a.* FROM public.identity_document_access_log l
    JOIN public.audit_log a ON a.org_id = l.org_id
      AND a.table_name = 'identity_document_access_log' AND a.row_id = l.id::text
    WHERE l.org_id = OLD.org_id AND l.document_id = OLD.id
      AND coalesce(a.new_row->>'document_id', a.old_row->>'document_id',
        a.new_row->>'documentId', a.old_row->>'documentId') IS NULL
  LOOP
    PERFORM app.f09_minimize_id_audit(candidate, OLD.id);
  END LOOP;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER f09_scrub_document_delete BEFORE DELETE ON public.identity_documents
FOR EACH ROW EXECUTE FUNCTION public.f09_scrub_document_audit();
CREATE TRIGGER f09_scrub_document_purge BEFORE UPDATE ON public.identity_documents
FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL)
EXECUTE FUNCTION public.f09_scrub_document_audit();

REVOKE ALL ON FUNCTION public.f09_is_id_audit(public.audit_log),
  public.f09_minimal_id_audit(public.audit_log), public.f09_id_audit_insert(),
  public.f09_audit_guard(), public.f09_scrub_document_audit()
FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
