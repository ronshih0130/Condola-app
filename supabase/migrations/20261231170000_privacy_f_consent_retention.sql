-- Privacy F: retain the consent event and remove its subject on auth-user deletion.
-- Apply during low traffic with lock_timeout = '5s'. FK replacement briefly takes an ACCESS EXCLUSIVE lock on auth.users.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.consents
  DROP CONSTRAINT consents_user_id_fkey,
  ALTER COLUMN user_id DROP NOT NULL,
  ADD CONSTRAINT consents_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id)
    ON DELETE SET NULL NOT VALID;

CREATE OR REPLACE FUNCTION public.consents_append_only()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  -- A later-sorting BEFORE UPDATE trigger can change NEW after this guard. Only the table owner can add one.
  -- The FK's nested update runs after the parent has been deleted.
  IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1 THEN
    IF OLD.user_id IS NOT NULL AND NEW.user_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM auth.users WHERE id = OLD.user_id) THEN
      -- Compare the whole event with its original subject restored.
      NEW.user_id := OLD.user_id;
      IF NEW IS NOT DISTINCT FROM OLD THEN
        NEW.user_id := NULL;
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'consents are append-only' USING ERRCODE = '42501';
END
$function$;

REVOKE ALL ON FUNCTION public.consents_append_only()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER consents_require_user
BEFORE INSERT ON public.consents
FOR EACH ROW WHEN (NEW.user_id IS NULL)
EXECUTE FUNCTION public.consents_append_only();

COMMIT;
