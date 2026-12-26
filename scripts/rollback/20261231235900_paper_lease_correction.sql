-- Undo only AFTER the application went back: the newer application reads mgt201_paper_bill for every lease correction.
-- Saved corrections and their accounting remain.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DROP FUNCTION app.mgt201_correct_paper(uuid,uuid,bigint,bigint,numeric,date,integer,text,uuid);
DROP FUNCTION app.mgt201_paper_bill(uuid,uuid);
COMMIT;
