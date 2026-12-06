-- PLT-59 AC0/AC7; CoS 2026-12-06 guard. Registration only, never activation.
INSERT INTO public.platform_settings(key,value)
VALUES ('plt59_line_join','{"enabled":false,"allowed_org_ids":[]}'::jsonb)
ON CONFLICT(key) DO NOTHING;
