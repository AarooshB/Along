-- Milestone T: row-level security for ticket tables, same model as 0001_rls.sql.
-- Every new table carries tenant_id; ENABLE + FORCE + the tenant_isolation policy means the
-- runtime role only ever sees rows of the tenant set by withTenant().

GRANT SELECT, INSERT, UPDATE, DELETE ON tickets, ticket_events, ticket_reminder_policies,
  ticket_routing_rules TO along_app;
--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO along_app;
--> statement-breakpoint
-- The ticket timeline is append-only for the app, like the audit log.
REVOKE UPDATE, DELETE ON ticket_events FROM along_app;
--> statement-breakpoint
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'tickets', 'ticket_events', 'ticket_reminder_policies', 'ticket_routing_rules'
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
-- Cross-tenant lookup #3: which tenants have tickets that aren't closed, so the reminder sweep
-- and the digest cron can then work inside each tenant's context. Returns only tenant ids.
CREATE FUNCTION tenants_with_open_tickets()
  RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT DISTINCT tk.tenant_id FROM tickets tk
    WHERE tk.status NOT IN ('done', 'cancelled', 'merged')
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION tenants_with_open_tickets() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION tenants_with_open_tickets() TO along_app;
