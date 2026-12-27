-- MGT-241, undo. Revert the Worker first, then run as migration owner. Registrations made with a price per room keep their amounts and the
-- price written in their calculation; one confirmed afterwards would show the registration's highest price beside its kWh.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $undo$
DECLARE fn regprocedure := 'app.j32_postlease_rows(uuid,uuid,uuid,integer,integer)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'b614b87bee9c5336d1c40eb592f89d66' THEN RAISE EXCEPTION 'rate per room: app.j32_postlease_rows differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$trim_scale(coalesce((al.explanation->>'rate_minor_per_unit')::numeric,ru.rate_minor_per_unit))::text)$old$, $new$trim_scale(ru.rate_minor_per_unit)::text)$new$);
  IF md5(amended) <> '4b3507c92fc5bded2d9fd34aa3d8e54d' THEN RAISE EXCEPTION 'rate per room: app.j32_postlease_rows was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

DO $undo$
DECLARE fn regprocedure := 'app.j32_electricity_sync(uuid,uuid,text,uuid,uuid,text)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '2d1f6d9c52adde164d80fcba31aa4b19' THEN RAISE EXCEPTION 'rate per room: app.j32_electricity_sync differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$    IF l.rate IS NOT NULL AND (l.method <> 'even' OR l.rate = pg_catalog.trunc(l.rate)) THEN
      v_calc := v_calc || pg_catalog.jsonb_build_object('unitPriceMinor', pg_catalog.trim_scale(l.rate)::text);
    END IF;
$old$, $new$    IF v_run.rate IS NOT NULL AND v_run.rate = pg_catalog.trunc(v_run.rate) THEN
      v_calc := v_calc || pg_catalog.jsonb_build_object('unitPriceMinor', pg_catalog.trunc(v_run.rate)::bigint::text);
    END IF;
$new$);
  amended := replace(amended, $old$           coalesce((al.explanation ->> 'to')::date, r.period_end) AS own_to,
           -- MGT-241: the price of this line. One registration can have several.
           coalesce((al.explanation ->> 'rate_minor_per_unit')::numeric, r.rate_minor_per_unit) AS rate,
$old$, $new$           coalesce((al.explanation ->> 'to')::date, r.period_end) AS own_to,
$new$);
  IF md5(amended) <> 'f7545de434a50d8f57e8acb3f30d129b' THEN RAISE EXCEPTION 'rate per room: app.j32_electricity_sync was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $undo$;

COMMIT;
