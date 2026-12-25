-- MGT-218-AC3: of a repair cost that is split, the owner's report has only the owner's part, and says so after the name:
-- 「（屋主負擔部分）」. When a report is issued, the app stores with the line that it is such a part. This passes that one fact on
-- with the line, as true. Every other line, and with it every report issued before, comes out as it did: none of them has the key.
-- One exact place of the function's present text (20261231235675), or nothing is changed. Rights, owner and settings stay.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE
  v_def text := pg_get_functiondef('app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure);
  v_old constant text := $old$ELSE '{}'::jsonb END
    ORDER BY l->>'line_type',l->>'description',ord),'[]'::jsonb)$old$;
  v_new constant text := $new$ELSE '{}'::jsonb END
    || CASE WHEN l->'ownerPart'='true'::jsonb THEN '{"ownerPart":true}'::jsonb ELSE '{}'::jsonb END
    ORDER BY l->>'line_type',l->>'description',ord),'[]'::jsonb)$new$;
BEGIN
  IF length(v_def) - length(replace(v_def, v_old, '')) <> length(v_old) THEN
    RAISE EXCEPTION 'app.statement_document changed since this migration was written';
  END IF;
  EXECUTE replace(v_def, v_old, v_new);
END $patch$;
COMMIT;
