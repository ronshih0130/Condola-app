-- DR-1 / Ron Q9=C. Registration only, no activation; expiry must be supplied on activation.
INSERT INTO public.platform_settings (key, value, description)
VALUES ('dual_role_tenant_persona', '{"enabled":false,"allowed_org_ids":[]}'::jsonb,
        'Request-local same-org staff/tenant persona; CoS/Ron exact-SHA GO required')
ON CONFLICT (key) DO NOTHING;
