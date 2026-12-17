-- Render's managed database owner is not a superuser or BYPASSRLS role. The API-key
-- SECURITY DEFINER functions own this table and must write audited credentials.
DO $$
DECLARE
  owner_can_bypass_rls boolean;
BEGIN
  SELECT rolsuper OR rolbypassrls
    INTO owner_can_bypass_rls
    FROM pg_catalog.pg_roles
   WHERE rolname = current_user;

  IF NOT COALESCE(owner_can_bypass_rls, false) THEN
    ALTER TABLE feltus_base.project_api_keys NO FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
