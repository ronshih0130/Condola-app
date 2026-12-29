-- PLT-60: whom LINE has never shown in a group of owners is forgotten a day after LINE was last asked about them. We ask LINE about people who are connected to the company, and a "no" was kept until the group ended.
-- Its only use is not to ask about the same person again that day (app.owner_group_to_ask), so after a day nothing is lost: we'd ask again anyway.
-- Never shown = LINE has said no yes about them, and no message and no joining of theirs came to us. A leaving we only heard of goes the same way: it only outweighs
-- a message LINE sent before it, and one that reaches us more than a day later at worst silences the group.
-- Kept as before: whoever was shown there, also after they have left. An owner added by hand pauses when that person goes (app.owner_group_hand_off).
-- The clean-up runs at 03:00 and 09:00 in Taiwan, so a row goes with the first run after its 24 hours. In a group that is used every day LINE is asked anew each day, and each answer is kept as long. One new function, no table, no row is seeded and no data changes here.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE FUNCTION app.owner_group_forget() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE n integer;
BEGIN
 DELETE FROM app.owner_group_people p WHERE NOT p.confirmed AND p.seen_at='-infinity' AND greatest(p.asked_at,p.left_at)<=clock_timestamp()-interval '1 day'; GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION app.owner_group_forget() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_group_forget() TO service_role;
COMMIT;
