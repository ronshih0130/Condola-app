-- MGT-241: one electricity registration can have a price per room. The app writes each line's own price into its explanation, as it did
-- before with the one price of the registration. The bill's calculation and 退租結算 now read it from the line. The run keeps the
-- highest price, for the database's own limit only. A price with a part of a cent (5.1234 per kWh) is written as well: it was left out.
-- Rights, signatures, tables and stored rows stay. Nothing changes if a function differs from its reviewed text.
-- Undo: scripts/rollback/20261231235920_rate_per_room.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE fn regprocedure := 'app.j32_electricity_sync(uuid,uuid,text,uuid,uuid,text)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'f7545de434a50d8f57e8acb3f30d129b' THEN RAISE EXCEPTION 'rate per room: app.j32_electricity_sync differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$           coalesce((al.explanation ->> 'to')::date, r.period_end) AS own_to,
$old$, $new$           coalesce((al.explanation ->> 'to')::date, r.period_end) AS own_to,
           -- MGT-241: the price of this line. One registration can have several.
           coalesce((al.explanation ->> 'rate_minor_per_unit')::numeric, r.rate_minor_per_unit) AS rate,
$new$);
  amended := replace(amended, $old$    IF v_run.rate IS NOT NULL AND v_run.rate = pg_catalog.trunc(v_run.rate) THEN
      v_calc := v_calc || pg_catalog.jsonb_build_object('unitPriceMinor', pg_catalog.trunc(v_run.rate)::bigint::text);
    END IF;
$old$, $new$    IF l.rate IS NOT NULL AND (l.method <> 'even' OR l.rate = pg_catalog.trunc(l.rate)) THEN
      v_calc := v_calc || pg_catalog.jsonb_build_object('unitPriceMinor', pg_catalog.trim_scale(l.rate)::text);
    END IF;
$new$);
  IF md5(amended) <> '2d1f6d9c52adde164d80fcba31aa4b19' THEN RAISE EXCEPTION 'rate per room: app.j32_electricity_sync was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.j32_postlease_rows(uuid,uuid,uuid,integer,integer)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '4b3507c92fc5bded2d9fd34aa3d8e54d' THEN RAISE EXCEPTION 'rate per room: app.j32_postlease_rows differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$trim_scale(ru.rate_minor_per_unit)::text)$old$, $new$trim_scale(coalesce((al.explanation->>'rate_minor_per_unit')::numeric,ru.rate_minor_per_unit))::text)$new$);
  IF md5(amended) <> 'b614b87bee9c5336d1c40eb592f89d66' THEN RAISE EXCEPTION 'rate per room: app.j32_postlease_rows was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;
