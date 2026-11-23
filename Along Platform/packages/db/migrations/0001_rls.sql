-- Row-level security, runtime role grants, and the two cross-tenant lookups.
--
-- Model: the app connects as `along_app` (not a superuser, not a table owner, no BYPASSRLS).
-- Every transaction sets `app.tenant_id` with set_config(..., true) (transaction-local), and
-- every tenant table only exposes rows whose tenant_id matches. With no tenant set, every
-- policy evaluates to NULL and no rows are visible or writable.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_app') THEN
    CREATE ROLE along_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO along_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO along_app;
--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO along_app;
--> statement-breakpoint
-- The audit log is append-only for the app.
REVOKE UPDATE, DELETE ON audit_log FROM along_app;
--> statement-breakpoint
-- Tenants are created by operators (seed / future onboarding service), not by the app role.
REVOKE INSERT, DELETE ON tenants FROM along_app;
--> statement-breakpoint
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON tenants
  USING (id = app_current_tenant())
  WITH CHECK (id = app_current_tenant());
--> statement-breakpoint
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users', 'channel_lines', 'conversations', 'messages', 'shifts', 'shift_assignments',
    'requests', 'approvals', 'outbound_messages', 'pending_prompts', 'autonomy_rules',
    'audit_log'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) '
      'WITH CHECK (tenant_id = app_current_tenant())',
      t
    );
  END LOOP;
END
$$;
--> statement-breakpoint
-- Cross-tenant lookup #1: which tenant owns the number a webhook was sent to.
-- Returns only ids, never tenant data.
CREATE FUNCTION resolve_channel_line(p_provider text, p_address text)
  RETURNS TABLE (tenant_id uuid, channel_line_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT cl.tenant_id, cl.id FROM channel_lines cl
    WHERE cl.provider = p_provider AND cl.address = p_address
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION resolve_channel_line(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION resolve_channel_line(text, text) TO along_app;
--> statement-breakpoint
-- Cross-tenant lookup #2: which tenants have outbound messages due, so the dispatcher can
-- then work inside each tenant's context. Returns only tenant ids.
CREATE FUNCTION tenants_with_due_outbound(p_now timestamptz)
  RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT DISTINCT om.tenant_id FROM outbound_messages om
    WHERE om.status IN ('queued', 'scheduled') AND om.send_after <= p_now
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION tenants_with_due_outbound(timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION tenants_with_due_outbound(timestamptz) TO along_app;
