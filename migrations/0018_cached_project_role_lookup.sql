-- Make current_project_role() cheap to call once per statement.
--
-- 0017 moved the role check out of the per-row path, but current_project_role() was a SQL function that called
-- has_project_role(). PostgreSQL 17 does not keep the plans of non-inlined SQL functions between statements, so
-- every statement planned both function bodies again for each place a policy referenced the role (0.5-0.7 ms
-- per reference in the query-plan evidence), which made small requests slightly slower than before 0017.
--
-- This version is PL/pgSQL, whose statement plans are cached for the life of the database connection, and it
-- runs the membership, project-status and write-fence test as one query. That query is has_project_role()
-- (migration 0014) specialized to p_project_id = current_project_id() and p_user_id = current_user_id(); the
-- conditions that compare those two values with themselves are always true here and are left out. The result
-- is the caller's role when has_project_role(current_project_id(), current_user_id()) holds, otherwise NULL.
-- tests/database/rls-equivalence.integration.test.mjs compares the two functions for every role set across
-- active, suspended, deleting, pre-deletion-backup and restore-fenced projects, so they cannot drift apart.
CREATE OR REPLACE FUNCTION feltus_base.current_project_role()
RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base, feltus_base_private
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  target_id uuid := feltus_base.current_project_id();
  member_role text;
BEGIN
  IF actor_id IS NULL OR target_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT membership.role INTO member_role
    FROM feltus_base.project_memberships AS membership
    JOIN feltus_base.projects AS project ON project.id = membership.project_id
   WHERE membership.project_id = target_id
     AND membership.user_id = actor_id
     AND membership.status = 'active'
     AND (
       project.status = 'active'
       OR (project.status = 'deleting'
           AND current_setting('feltus_base.deletion_backup', true) = 'true'
           AND membership.role = 'owner'
           AND project.owner_user_id = actor_id)
     )
     AND NOT EXISTS (
       SELECT 1
         FROM feltus_base_private.project_write_fences AS fence
         JOIN feltus_base.project_restores AS restore ON restore.id = fence.restore_id
        WHERE fence.project_id = target_id
          AND NOT (
            current_setting('feltus_base.restore_id', true) = fence.restore_id::text
            AND restore.status = 'running'
            AND restore.requested_by = actor_id
            AND restore.target_project_id = target_id
          )
     );
  RETURN member_role;
END
$$;
REVOKE ALL ON FUNCTION feltus_base.current_project_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.current_project_role() TO feltus_base_runtime;
