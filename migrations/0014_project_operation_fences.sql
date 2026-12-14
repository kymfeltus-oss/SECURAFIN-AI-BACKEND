-- Serialize project writes with deletion and replacement restore, and preserve recovery access during retention.

CREATE TABLE feltus_base_private.project_write_fences (
  project_id uuid PRIMARY KEY,
  restore_id uuid NOT NULL UNIQUE REFERENCES feltus_base.project_restores(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON TABLE feltus_base_private.project_write_fences FROM PUBLIC, feltus_base_runtime;

CREATE OR REPLACE FUNCTION feltus_base.has_project_role(p_project_id uuid, p_user_id uuid, p_roles text[] DEFAULT NULL)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base, feltus_base_private
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM feltus_base.project_memberships AS membership
      JOIN feltus_base.projects AS project ON project.id = membership.project_id
     WHERE membership.project_id = p_project_id
       AND membership.user_id = p_user_id
       AND membership.status = 'active'
       AND (p_roles IS NULL OR membership.role = ANY (p_roles))
       AND (
         project.status = 'active'
         OR (project.status = 'deleting'
             AND current_setting('feltus_base.deletion_backup', true) = 'true'
             AND membership.role = 'owner'
             AND project.owner_user_id = p_user_id
             AND p_user_id = feltus_base.current_user_id())
       )
       AND NOT EXISTS (
         SELECT 1
           FROM feltus_base_private.project_write_fences AS fence
           JOIN feltus_base.project_restores AS restore ON restore.id = fence.restore_id
          WHERE fence.project_id = p_project_id
            AND NOT (
              current_setting('feltus_base.restore_id', true) = fence.restore_id::text
              AND restore.status = 'running'
              AND restore.requested_by = p_user_id
              AND restore.target_project_id = p_project_id
              AND p_user_id = feltus_base.current_user_id()
              AND p_project_id = feltus_base.current_project_id()
            )
       )
  )
$$;
REVOKE ALL ON FUNCTION feltus_base.has_project_role(uuid, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.has_project_role(uuid, uuid, text[]) TO feltus_base_runtime;

-- The exclusive transaction lock drains all already-running project transactions before the status changes.
-- Runtime project transactions take the matching session-level shared lock before BEGIN.
CREATE OR REPLACE FUNCTION feltus_base.request_project_deletion(p_project_id uuid, p_confirmation text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  project_row feltus_base.projects%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(1179406164, hashtext(p_project_id::text));
  SELECT * INTO project_row
    FROM feltus_base.projects AS project
   WHERE project.id = p_project_id AND project.status = 'active'
   FOR UPDATE;
  IF project_row.id IS NULL THEN RETURN false; END IF;
  IF actor_id IS NULL OR actor_id <> project_row.owner_user_id OR NOT EXISTS (
    SELECT 1 FROM feltus_base.project_memberships AS membership
     WHERE membership.project_id = p_project_id AND membership.user_id = actor_id
       AND membership.role = 'owner' AND membership.status = 'active'
  ) THEN
    RAISE EXCEPTION 'Project owner access is required.' USING ERRCODE = '42501';
  END IF;
  IF p_confirmation IS DISTINCT FROM project_row.name THEN
    RAISE EXCEPTION 'Project name confirmation does not match.' USING ERRCODE = '22023';
  END IF;
  UPDATE feltus_base.projects SET status = 'deleting', updated_at = now() WHERE id = p_project_id;
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id)
  VALUES (p_project_id, actor_id, 'user', 'project.delete.request', 'project', p_project_id::text);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION feltus_base.request_project_deletion(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.request_project_deletion(uuid, text) TO feltus_base_runtime;

-- Compensation only reopens a project when the required verified pre-delete backup could not be created.
CREATE OR REPLACE FUNCTION feltus_base.cancel_project_deletion(p_project_id uuid, p_confirmation text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  project_row feltus_base.projects%ROWTYPE;
BEGIN
  SELECT * INTO project_row FROM feltus_base.projects AS project
   WHERE project.id = p_project_id AND project.status = 'deleting' FOR UPDATE;
  IF project_row.id IS NULL THEN RETURN false; END IF;
  IF actor_id IS NULL OR actor_id <> project_row.owner_user_id OR p_confirmation IS DISTINCT FROM project_row.name THEN
    RAISE EXCEPTION 'Project owner and exact name confirmation are required.' USING ERRCODE = '42501';
  END IF;
  UPDATE feltus_base.projects SET status = 'active', updated_at = now() WHERE id = p_project_id;
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id)
  VALUES (p_project_id, actor_id, 'user', 'project.delete.cancel', 'project', p_project_id::text);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION feltus_base.cancel_project_deletion(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.cancel_project_deletion(uuid, text) TO feltus_base_runtime;

-- The former owner can use the verified archive throughout the retention window, including before purge.
CREATE OR REPLACE FUNCTION feltus_base.backup_accessible(p_project_id uuid, p_source_owner uuid, p_actor uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT p_actor IS NOT NULL AND (
    feltus_base.has_project_role(p_project_id, p_actor, ARRAY['owner', 'admin'])
    OR (p_source_owner = p_actor AND NOT EXISTS (
      SELECT 1 FROM feltus_base.projects AS project
       WHERE project.id = p_project_id AND project.status = 'active'
    ))
  )
$$;
REVOKE ALL ON FUNCTION feltus_base.backup_accessible(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.backup_accessible(uuid, uuid, uuid) TO feltus_base_runtime;

CREATE OR REPLACE FUNCTION feltus_base.list_deleted_project_backups()
RETURNS TABLE(id uuid, project_id uuid, source_project_name text, kind text, size_bytes bigint, archive_sha256 text, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT backup.id, backup.project_id, backup.source_project_name, backup.kind, backup.size_bytes,
         btrim(backup.archive_sha256), backup.created_at
    FROM feltus_base.backups AS backup
   WHERE backup.status = 'verified'
     AND backup.source_owner_user_id = feltus_base.current_user_id()
     AND NOT EXISTS (
       SELECT 1 FROM feltus_base.projects AS project
        WHERE project.id = backup.project_id AND project.status = 'active'
     )
   ORDER BY backup.created_at DESC
   LIMIT 200
$$;
REVOKE ALL ON FUNCTION feltus_base.list_deleted_project_backups() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.list_deleted_project_backups() TO feltus_base_runtime;

-- Existing-target restores take the exclusive project fence before this function inserts the running job.
CREATE OR REPLACE FUNCTION feltus_base.begin_project_restore(p_restore_id uuid, p_backup_id uuid, p_mode text, p_target_project_id uuid)
RETURNS TABLE(restore_id uuid, target_project_id uuid, target_project_name text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base, feltus_base_private
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  target_name text;
BEGIN
  IF p_mode NOT IN ('new_project', 'into_empty', 'replace') THEN
    RAISE EXCEPTION 'Restore mode is invalid.' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM feltus_base.backups AS backup
     WHERE backup.id = p_backup_id AND backup.status = 'verified'
       AND feltus_base.backup_accessible(backup.project_id, backup.source_owner_user_id, actor_id)
  ) THEN
    RAISE EXCEPTION 'Backup not found.' USING ERRCODE = 'P0002';
  END IF;
  IF p_mode = 'new_project' THEN
    IF p_target_project_id IS NOT NULL THEN RAISE EXCEPTION 'A new-project restore has no target.' USING ERRCODE = '22023'; END IF;
  ELSE
    IF p_target_project_id IS NULL THEN
      RAISE EXCEPTION 'Project owner access to the restore target is required.' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT 1 FROM feltus_base.project_restores AS restore WHERE restore.target_project_id = p_target_project_id AND restore.status = 'running') THEN
      RAISE EXCEPTION 'A restore into this project is already running.' USING ERRCODE = '23505';
    END IF;
    IF NOT feltus_base.has_project_role(p_target_project_id, actor_id, ARRAY['owner']) THEN
      RAISE EXCEPTION 'Project owner access to the restore target is required.' USING ERRCODE = '42501';
    END IF;
    SELECT project.name INTO target_name FROM feltus_base.projects AS project
     WHERE project.id = p_target_project_id AND project.status = 'active';
    IF target_name IS NULL THEN RAISE EXCEPTION 'Restore target is unavailable.' USING ERRCODE = 'P0002'; END IF;
    IF p_mode = 'into_empty' AND (
      EXISTS (SELECT 1 FROM feltus_base.models AS model WHERE model.project_id = p_target_project_id)
      OR EXISTS (SELECT 1 FROM feltus_base.storage_buckets AS bucket WHERE bucket.project_id = p_target_project_id)
    ) THEN
      RAISE EXCEPTION 'The restore target project is not empty.' USING ERRCODE = 'FBR01';
    END IF;
  END IF;
  INSERT INTO feltus_base.project_restores(id, backup_id, requested_by, mode, target_project_id)
  VALUES (p_restore_id, p_backup_id, actor_id, p_mode, p_target_project_id);
  IF p_target_project_id IS NOT NULL THEN
    INSERT INTO feltus_base_private.project_write_fences(project_id, restore_id)
    VALUES (p_target_project_id, p_restore_id);
  END IF;
  RETURN QUERY SELECT p_restore_id, p_target_project_id, target_name;
END
$$;
REVOKE ALL ON FUNCTION feltus_base.begin_project_restore(uuid, uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.begin_project_restore(uuid, uuid, text, uuid) TO feltus_base_runtime;

CREATE OR REPLACE FUNCTION feltus_base.complete_project_restore(p_restore_id uuid, p_report jsonb)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base, feltus_base_private
AS $$
DECLARE
  job feltus_base.project_restores%ROWTYPE := feltus_base.require_restore_job(p_restore_id);
BEGIN
  UPDATE feltus_base.project_restores
     SET status = 'completed', report = COALESCE(p_report, '{}'::jsonb), completed_at = now()
   WHERE id = job.id;
  DELETE FROM feltus_base_private.project_write_fences WHERE restore_id = job.id;
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id, details)
  VALUES (job.target_project_id, job.requested_by, 'user', 'project.restore', 'backup', job.backup_id::text,
          jsonb_build_object('mode', job.mode, 'restore_id', job.id, 'pre_restore_backup_id', job.pre_restore_backup_id));
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION feltus_base.complete_project_restore(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.complete_project_restore(uuid, jsonb) TO feltus_base_runtime;

CREATE OR REPLACE FUNCTION feltus_base.fail_project_restore(p_restore_id uuid, p_error_code text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base, feltus_base_private
AS $$
DECLARE
  changed boolean;
BEGIN
  UPDATE feltus_base.project_restores AS restore
     SET status = 'failed', error_code = CASE WHEN p_error_code ~ '^[A-Z0-9_]{1,64}$' THEN p_error_code ELSE 'RESTORE_FAILED' END,
         completed_at = now()
   WHERE restore.id = p_restore_id AND restore.requested_by = feltus_base.current_user_id() AND restore.status = 'running';
  changed := FOUND;
  IF changed THEN DELETE FROM feltus_base_private.project_write_fences WHERE restore_id = p_restore_id; END IF;
  RETURN changed;
END
$$;
REVOKE ALL ON FUNCTION feltus_base.fail_project_restore(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.fail_project_restore(uuid, text) TO feltus_base_runtime;

CREATE OR REPLACE FUNCTION feltus_base.fail_interrupted_backup_job(p_kind text, p_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base, feltus_base_private
AS $$
DECLARE
  changed boolean := false;
BEGIN
  IF p_kind = 'backup' THEN
    UPDATE feltus_base.backups SET status = 'failed', error_code = 'INTERRUPTED', completed_at = now()
     WHERE id = p_id AND status = 'running';
    changed := FOUND;
  ELSIF p_kind = 'restore' THEN
    UPDATE feltus_base.project_restores SET status = 'failed', error_code = 'INTERRUPTED', completed_at = now()
     WHERE id = p_id AND status = 'running';
    changed := FOUND;
    IF changed THEN DELETE FROM feltus_base_private.project_write_fences WHERE restore_id = p_id; END IF;
  ELSE
    RAISE EXCEPTION 'Job kind is invalid.' USING ERRCODE = '22023';
  END IF;
  RETURN changed;
END
$$;
REVOKE ALL ON FUNCTION feltus_base.fail_interrupted_backup_job(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.fail_interrupted_backup_job(text, uuid) TO feltus_base_runtime;
