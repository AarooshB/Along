-- Runs once when the container's data volume is first created.
-- along_owner (superuser, from POSTGRES_USER) owns the schema and runs migrations.
-- along_app is the runtime role: no superuser, no BYPASSRLS, not a table owner,
-- so row-level security always applies to it.
CREATE ROLE along_app LOGIN PASSWORD 'along_app' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE DATABASE along_test OWNER along_owner;
