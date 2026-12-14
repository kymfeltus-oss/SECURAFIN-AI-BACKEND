-- Recover deletion requests interrupted before a verified archive exists, and confirm the archive still belongs
-- to the current deletion request before returning success to the API caller.

CREATE OR REPLACE FUNCTION feltus_base.confirm_project_deletion_backup(p_project_id uuid, p_confirmation text, p_backup_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  project_row feltus_base.projects%ROWTYPE;
BEGIN
  SELECT * INTO project_row FROM feltus_base.projects AS project
   WHERE project.id = p_project_id AND project.status = 'deleting';
  IF project_row.id IS NULL OR actor_id IS NULL OR actor_id <> project_row.owner_user_id
     OR p_confirmation IS DISTINCT FROM project_row.name THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM feltus_base.backups AS backup
     WHERE backup.id = p_backup_id AND backup.project_id = p_project_id
       AND backup.kind = 'pre_delete' AND backup.status = 'verified'
       AND backup.created_by = actor_id AND backup.source_owner_user_id = actor_id
       AND backup.created_at >= project_row.updated_at
  );
END
$$;
REVOKE ALL ON FUNCTION feltus_base.confirm_project_deletion_backup(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.confirm_project_deletion_backup(uuid, text, uuid) TO feltus_base_runtime;

-- A process can stop after freezing a project but before its first backup job is registered. After a grace period,
-- reopen only projects with no verified or running pre-delete archive belonging to this deletion request. The
-- per-project exclusive advisory fence drains tenant transactions before access is restored.
CREATE OR REPLACE FUNCTION feltus_base.recover_stale_project_deletions()
RETURNS TABLE(project_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  candidate record;
  project_row feltus_base.projects%ROWTYPE;
BEGIN
  FOR candidate IN
    SELECT project.id FROM feltus_base.projects AS project
     WHERE project.status = 'deleting'
       AND project.updated_at < now() - interval '5 minutes'
     ORDER BY project.id
  LOOP
    PERFORM pg_advisory_xact_lock(1179406164, hashtext(candidate.id::text));
    SELECT * INTO project_row FROM feltus_base.projects AS project
     WHERE project.id = candidate.id AND project.status = 'deleting'
     FOR UPDATE;
    IF project_row.id IS NULL OR project_row.updated_at >= clock_timestamp() - interval '5 minutes' THEN
      CONTINUE;
    END IF;
    IF EXISTS (
      SELECT 1 FROM feltus_base.backups AS backup
       WHERE backup.project_id = project_row.id AND backup.kind = 'pre_delete'
         AND backup.created_at >= project_row.updated_at
         AND backup.status IN ('running', 'verified')
    ) THEN
      CONTINUE;
    END IF;
    UPDATE feltus_base.projects SET status = 'active', updated_at = now() WHERE id = project_row.id;
    INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id, details)
    VALUES (project_row.id, NULL, 'system', 'project.delete.recover', 'project', project_row.id::text,
            jsonb_build_object('reason', 'interrupted_before_verified_pre_delete_backup'));
    project_id := project_row.id;
    RETURN NEXT;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION feltus_base.recover_stale_project_deletions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.recover_stale_project_deletions() TO feltus_base_runtime;
