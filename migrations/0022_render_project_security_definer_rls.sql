-- Render's managed database owner is not a superuser or BYPASSRLS role. The project-creation
-- SECURITY DEFINER function owns these tables and must write the initial project, membership and
-- audit rows. Keep RLS enabled while allowing that owner to execute the audited function.
DO $$
DECLARE
  owner_can_bypass_rls boolean;
BEGIN
  SELECT rolsuper OR rolbypassrls
    INTO owner_can_bypass_rls
    FROM pg_catalog.pg_roles
   WHERE rolname = current_user;

  IF NOT COALESCE(owner_can_bypass_rls, false) THEN
    ALTER TABLE feltus_base.projects NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE feltus_base.project_memberships NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE feltus_base.audit_events NO FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
