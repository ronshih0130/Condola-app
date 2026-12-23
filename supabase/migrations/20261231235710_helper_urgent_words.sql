-- PLT-65-AC1, amended by Ron on 2026-12-23: the manager's urgent item names four more dangers. The list only gets longer:
-- the 14 words before stay, and no row, function, grant or policy changes. The words were confirmed by Design (condola-hub#870).
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE app.helper_urgent_items IN ACCESS EXCLUSIVE MODE;
DO $$
DECLARE def text; n integer;
BEGIN
 SELECT count(*),min(pg_get_constraintdef(c.oid)) INTO n,def FROM pg_catalog.pg_constraint c
  WHERE c.conrelid='app.helper_urgent_items'::regclass AND c.contype='c' AND c.conname='helper_urgent_items_word_check' AND c.convalidated;
 IF n<>1 OR def IS DISTINCT FROM $c$CHECK ((word = ANY (ARRAY['瓦斯'::text, '一氧化碳'::text, '爆炸'::text, '受傷'::text, '觸電'::text, '昏倒'::text, '沒有呼吸'::text, '漏電'::text, '起火'::text, '失火'::text, '著火'::text, '冒煙'::text, '燒焦'::text, '漏水'::text])))$c$ THEN
  RAISE EXCEPTION 'helper urgent words: the list is not the one of 20261231235200'; END IF;
END $$;
ALTER TABLE app.helper_urgent_items DROP CONSTRAINT helper_urgent_items_word_check,
 ADD CONSTRAINT helper_urgent_items_word_check CHECK (word IN ('瓦斯','一氧化碳','爆炸','受傷','觸電','昏倒','沒有呼吸','漏電','起火','失火','著火','冒煙','燒焦','漏水',
  '淹水','受困','中毒','掉落危險'));
COMMIT;
