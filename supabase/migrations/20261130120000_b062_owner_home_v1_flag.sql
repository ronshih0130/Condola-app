-- B-062 O-HOME summary row and O-OVW 總覽 (OWN-27): the item's own default-OFF flag (PENDING-RON PR-008 option a: every
-- new Brand 3.0 item has its own flag and is available only while the organization also has brand_v3 ON). The key
-- is BUILD-ORDER B-062's planned owner_home_v1 (ADR-113 lists it as a planned key). One disabled platform row with an
-- empty allowlist; no organization override, no table, function, grant, data or outbound change.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
INSERT INTO public.platform_settings(key,value) VALUES('owner_home_v1','{"enabled":false,"allowed_org_ids":[]}') ON CONFLICT(key) DO NOTHING;
COMMIT;
