-- PLT-42-AC1 (one staging test, 2026-12-22): the US$1 cap for reading repair reports with AI in the linked LINE group.
-- One row per call: time, tokens, cost and a result code. Never the words, the answer, a person or a group.
-- One new table (RLS on, no policy, no direct grants) and two gateways for service_role. Nothing existing changes.
-- The rows are not purged: the cap is for the whole test, also when a new phrase is prepared. They go when the test is removed.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.helper_ai_calls (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 -- group = a message in the LINE group. check = the fixed made-up list (PLT-42 check 6).
 purpose text NOT NULL CHECK (purpose IN ('group','check')),
 -- Billionths of a US dollar.
 reserved_nano bigint NOT NULL CHECK (reserved_nano>0),
 cost_nano bigint CHECK (cost_nano>=0),
 input_tokens integer CHECK (input_tokens>=0),
 output_tokens integer CHECK (output_tokens>=0),
 ms integer CHECK (ms>=0),
 result text CHECK (result ~ '^[a-z_]{1,20}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 settled_at timestamptz
);
ALTER TABLE app.helper_ai_calls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.helper_ai_calls FROM PUBLIC,anon,authenticated,service_role;

-- Books the most one call can cost. NULL = no call: the total would pass US$1, or no group test is running for a company
-- with the flag on. A call whose answer never came keeps its full booking.
CREATE FUNCTION app.helper_ai_reserve(p_purpose text,p_nano bigint) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_id uuid;
BEGIN
 IF p_purpose IS NULL OR p_purpose NOT IN ('group','check') OR p_nano IS NULL OR p_nano<=0 THEN
  RAISE EXCEPTION 'helper_ai_reserve' USING ERRCODE='22023'; END IF;
 IF NOT EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.ended_at IS NULL AND s.expires_at>clock_timestamp()
   AND (s.used_at IS NOT NULL OR p_purpose='check') AND app.helper_group_lease_ok(s.org_id,s.lease_id,s.line_channel_id)) THEN RETURN NULL; END IF;
 -- One at a time, so two calls together cannot pass the cap.
 PERFORM pg_advisory_xact_lock(hashtextextended('condola:helper-ai-spend',0));
 IF (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c)+p_nano>1000000000 THEN RETURN NULL; END IF;
 -- The made-up list may use at most US$0.30 of it, so it cannot take the group's money.
 IF p_purpose='check' AND (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c WHERE c.purpose='check')+p_nano>300000000 THEN RETURN NULL; END IF;
 INSERT INTO app.helper_ai_calls(purpose,reserved_nano) VALUES(p_purpose,p_nano) RETURNING id INTO v_id;
 RETURN v_id;
END $$;

-- Corrects one booking, once. The price is fixed here: claude-haiku-5-5, US$0.10 and US$0.50 per million tokens.
CREATE FUNCTION app.helper_ai_settle(p_id uuid,p_input integer,p_output integer,p_ms integer,p_result text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 UPDATE app.helper_ai_calls c SET input_tokens=p_input,output_tokens=p_output,ms=p_ms,result=p_result,settled_at=clock_timestamp(),
  cost_nano=p_input::bigint*100+p_output::bigint*500
 WHERE c.id=p_id AND c.settled_at IS NULL
$$;

REVOKE ALL ON FUNCTION app.helper_ai_reserve(text,bigint), app.helper_ai_settle(uuid,integer,integer,integer,text)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.helper_ai_reserve(text,bigint), app.helper_ai_settle(uuid,integer,integer,integer,text) TO service_role;
COMMIT;
