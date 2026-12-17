-- Render's managed database owner is not a superuser or BYPASSRLS role. The auth functions are
-- SECURITY DEFINER functions owned by that role, so FORCE RLS would reject their internal auth-table
-- reads and writes with 42501. Keep RLS enabled, but let the table owner execute these internal
-- functions; the runtime role has no direct privileges on these tables.
DO $$
DECLARE
  owner_can_bypass_rls boolean;
BEGIN
  SELECT rolsuper OR rolbypassrls
    INTO owner_can_bypass_rls
    FROM pg_catalog.pg_roles
   WHERE rolname = current_user;

  IF NOT COALESCE(owner_can_bypass_rls, false) THEN
    ALTER TABLE feltus_base.users NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE feltus_base.auth_sessions NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE feltus_base.auth_tokens NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE feltus_base.user_profiles NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE feltus_base.auth_rate_limits NO FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
