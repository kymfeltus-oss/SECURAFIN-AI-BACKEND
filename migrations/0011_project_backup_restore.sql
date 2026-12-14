-- Project-scoped backup, export, import and restore.
--
-- The backups table (0001) was unused. It becomes the registry of project backups. Backups must outlive their
-- project so a deleted project can still be restored by its former owner, so the project foreign key is
-- dropped; project_id keeps the source project's id.
ALTER TABLE feltus_base.backups DROP CONSTRAINT backups_project_id_fkey;
ALTER TABLE feltus_base.backups DROP CONSTRAINT backups_status_check;
ALTER TABLE feltus_base.backups
  ADD CONSTRAINT backups_status_check CHECK (status IN ('queued', 'running', 'verified', 'failed', 'restored', 'expired')),
  ADD COLUMN kind text NOT NULL DEFAULT 'manual' CHECK (kind IN ('manual', 'pre_restore', 'pre_delete', 'import')),
  ADD COLUMN source_project_name text CHECK (length(source_project_name) BETWEEN 1 AND 100),
  ADD COLUMN source_owner_user_id uuid,
  ADD COLUMN archive_name text CHECK (archive_name ~ '^[0-9a-f-]{36}\.fbproj$'),
  ADD COLUMN archive_sha256 char(64) CHECK (archive_sha256 ~ '^[a-f0-9]{64}$'),
  ADD COLUMN size_bytes bigint CHECK (size_bytes >= 0),
  ADD COLUMN format_version integer CHECK (format_version > 0),
  ADD COLUMN error_code text CHECK (error_code ~ '^[A-Z0-9_]{1,64}$'),
  ADD COLUMN completed_at timestamptz;
CREATE UNIQUE INDEX backups_one_running_per_project ON feltus_base.backups (project_id) WHERE status = 'running';
CREATE INDEX backups_project_created_idx ON feltus_base.backups (project_id, created_at DESC);
CREATE INDEX backups_source_owner_idx ON feltus_base.backups (source_owner_user_id, created_at DESC) WHERE status = 'verified';

CREATE TABLE feltus_base.project_restores (
  id uuid PRIMARY KEY,
  backup_id uuid NOT NULL REFERENCES feltus_base.backups(id) ON DELETE RESTRICT,
  requested_by uuid NOT NULL REFERENCES feltus_base.users(id) ON DELETE RESTRICT,
  mode text NOT NULL CHECK (mode IN ('new_project', 'into_empty', 'replace')),
  target_project_id uuid,
  pre_restore_backup_id uuid REFERENCES feltus_base.backups(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  error_code text CHECK (error_code ~ '^[A-Z0-9_]{1,64}$'),
  report jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(report) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CHECK ((mode = 'new_project') OR target_project_id IS NOT NULL)
);
CREATE UNIQUE INDEX project_restores_one_running_per_target ON feltus_base.project_restores (target_project_id)
  WHERE status = 'running' AND target_project_id IS NOT NULL;
CREATE INDEX project_restores_requester_idx ON feltus_base.project_restores (requested_by, created_at DESC);
ALTER TABLE feltus_base.project_restores ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.project_restores FORCE ROW LEVEL SECURITY;
CREATE POLICY project_restores_requester_read ON feltus_base.project_restores FOR SELECT TO feltus_base_runtime
  USING (requested_by = feltus_base.current_user_id());
GRANT SELECT ON feltus_base.project_restores TO feltus_base_runtime;

-- Applied platform migrations, for backup compatibility records. Names and checksums only.
CREATE OR REPLACE FUNCTION feltus_base.schema_version()
RETURNS TABLE(name text, checksum text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT migration.name, btrim(migration.checksum) FROM feltus_base_private.schema_migrations AS migration ORDER BY migration.name
$$;

-- A backup is accessible to owners/admins of its (active) source project, or, once the project no longer
-- exists, to the account that owned it when the backup was taken.
CREATE OR REPLACE FUNCTION feltus_base.backup_accessible(p_project_id uuid, p_source_owner uuid, p_actor uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT p_actor IS NOT NULL AND (
    feltus_base.has_project_role(p_project_id, p_actor, ARRAY['owner', 'admin'])
    OR (p_source_owner = p_actor AND NOT EXISTS (SELECT 1 FROM feltus_base.projects AS project WHERE project.id = p_project_id))
  )
$$;

CREATE OR REPLACE FUNCTION feltus_base.begin_project_backup(p_backup_id uuid, p_project_id uuid, p_kind text)
RETURNS TABLE(backup_id uuid, project_name text, owner_user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  project_row feltus_base.projects%ROWTYPE;
BEGIN
  IF p_kind NOT IN ('manual', 'pre_restore', 'pre_delete') THEN
    RAISE EXCEPTION 'Backup kind is invalid.' USING ERRCODE = '22023';
  END IF;
  IF actor_id IS NULL OR NOT feltus_base.has_project_role(p_project_id, actor_id,
       CASE WHEN p_kind = 'manual' THEN ARRAY['owner', 'admin'] ELSE ARRAY['owner'] END) THEN
    RAISE EXCEPTION 'Project administrator access is required.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO project_row FROM feltus_base.projects AS project WHERE project.id = p_project_id;
  INSERT INTO feltus_base.backups(id, project_id, status, created_by, kind, source_project_name, source_owner_user_id)
  VALUES (p_backup_id, p_project_id, 'running', actor_id, p_kind, project_row.name, project_row.owner_user_id);
  RETURN QUERY SELECT p_backup_id, project_row.name, project_row.owner_user_id;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.complete_project_backup(
  p_backup_id uuid, p_archive_name text, p_sha256 text, p_size bigint, p_format_version integer, p_manifest jsonb
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  backup_row feltus_base.backups%ROWTYPE;
BEGIN
  UPDATE feltus_base.backups AS backup
     SET status = 'verified', archive_name = p_archive_name, archive_sha256 = lower(p_sha256), size_bytes = p_size,
         format_version = p_format_version, manifest = p_manifest, verified_at = now(), completed_at = now()
   WHERE backup.id = p_backup_id AND backup.created_by = actor_id AND backup.status = 'running'
  RETURNING * INTO backup_row;
  IF backup_row.id IS NULL THEN RETURN false; END IF;
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id, details)
  VALUES (backup_row.project_id, actor_id, 'user', 'project.backup.create', 'backup', backup_row.id::text,
          jsonb_build_object('kind', backup_row.kind, 'size_bytes', p_size));
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.fail_project_backup(p_backup_id uuid, p_error_code text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  UPDATE feltus_base.backups AS backup
     SET status = 'failed', error_code = CASE WHEN p_error_code ~ '^[A-Z0-9_]{1,64}$' THEN p_error_code ELSE 'BACKUP_FAILED' END, completed_at = now()
   WHERE backup.id = p_backup_id AND backup.created_by = feltus_base.current_user_id() AND backup.status = 'running';
  RETURN FOUND;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.get_accessible_backup(p_backup_id uuid)
RETURNS TABLE(id uuid, project_id uuid, kind text, status text, source_project_name text, source_owner_user_id uuid,
              archive_name text, archive_sha256 text, size_bytes bigint, format_version integer, manifest jsonb,
              created_by uuid, created_at timestamptz, verified_at timestamptz, project_exists boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT backup.id, backup.project_id, backup.kind, backup.status, backup.source_project_name, backup.source_owner_user_id,
         backup.archive_name, btrim(backup.archive_sha256), backup.size_bytes, backup.format_version, backup.manifest,
         backup.created_by, backup.created_at, backup.verified_at,
         EXISTS (SELECT 1 FROM feltus_base.projects AS project WHERE project.id = backup.project_id)
    FROM feltus_base.backups AS backup
   WHERE backup.id = p_backup_id
     AND backup.status = 'verified'
     AND feltus_base.backup_accessible(backup.project_id, backup.source_owner_user_id, feltus_base.current_user_id())
$$;

CREATE OR REPLACE FUNCTION feltus_base.list_project_backups(p_project_id uuid)
RETURNS TABLE(id uuid, kind text, status text, size_bytes bigint, archive_sha256 text, format_version integer,
              error_code text, created_by uuid, created_at timestamptz, verified_at timestamptz, manifest jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  IF NOT feltus_base.has_project_role(p_project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Project administrator access is required.' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT backup.id, backup.kind, backup.status, backup.size_bytes, btrim(backup.archive_sha256), backup.format_version,
           backup.error_code, backup.created_by, backup.created_at, backup.verified_at, backup.manifest
      FROM feltus_base.backups AS backup
     WHERE backup.project_id = p_project_id AND backup.status <> 'expired'
     ORDER BY backup.created_at DESC
     LIMIT 200;
END
$$;

-- Backups of projects that no longer exist, restorable by the account that owned the project.
CREATE OR REPLACE FUNCTION feltus_base.list_deleted_project_backups()
RETURNS TABLE(id uuid, project_id uuid, source_project_name text, kind text, size_bytes bigint, archive_sha256 text, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT backup.id, backup.project_id, backup.source_project_name, backup.kind, backup.size_bytes, btrim(backup.archive_sha256), backup.created_at
    FROM feltus_base.backups AS backup
   WHERE backup.status = 'verified'
     AND backup.source_owner_user_id = feltus_base.current_user_id()
     AND NOT EXISTS (SELECT 1 FROM feltus_base.projects AS project WHERE project.id = backup.project_id)
   ORDER BY backup.created_at DESC
   LIMIT 200
$$;

-- Registers an uploaded archive after the service has authenticated and validated it. Authorization uses the
-- archive's authenticated claims: the uploader must administer the source project, or own it if it is gone.
CREATE OR REPLACE FUNCTION feltus_base.register_imported_backup(
  p_backup_id uuid, p_source_project_id uuid, p_source_project_name text, p_source_owner_user_id uuid,
  p_archive_name text, p_sha256 text, p_size bigint, p_format_version integer, p_manifest jsonb
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
BEGIN
  IF NOT feltus_base.backup_accessible(p_source_project_id, p_source_owner_user_id, actor_id) THEN
    RAISE EXCEPTION 'You are not allowed to import this project backup.' USING ERRCODE = '42501';
  END IF;
  INSERT INTO feltus_base.backups(id, project_id, status, created_by, kind, source_project_name, source_owner_user_id,
                                  archive_name, archive_sha256, size_bytes, format_version, manifest, verified_at, completed_at)
  VALUES (p_backup_id, p_source_project_id, 'verified', actor_id, 'import', p_source_project_name, p_source_owner_user_id,
          p_archive_name, lower(p_sha256), p_size, p_format_version, p_manifest, now(), now());
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id)
  VALUES (CASE WHEN EXISTS (SELECT 1 FROM feltus_base.projects AS project WHERE project.id = p_source_project_id) THEN p_source_project_id END,
          actor_id, 'user', 'project.backup.import', 'backup', p_backup_id::text);
  RETURN p_backup_id;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.expire_project_backup(p_backup_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  UPDATE feltus_base.backups AS backup SET status = 'expired'
   WHERE backup.id = p_backup_id AND backup.status = 'verified' AND backup.kind IN ('manual', 'pre_restore')
     AND feltus_base.has_project_role(backup.project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']);
  RETURN FOUND;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.begin_project_restore(p_restore_id uuid, p_backup_id uuid, p_mode text, p_target_project_id uuid)
RETURNS TABLE(restore_id uuid, target_project_id uuid, target_project_name text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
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
    IF p_target_project_id IS NULL OR NOT feltus_base.has_project_role(p_target_project_id, actor_id, ARRAY['owner']) THEN
      RAISE EXCEPTION 'Project owner access to the restore target is required.' USING ERRCODE = '42501';
    END IF;
    SELECT project.name INTO target_name FROM feltus_base.projects AS project WHERE project.id = p_target_project_id;
    IF p_mode = 'into_empty' AND (
      EXISTS (SELECT 1 FROM feltus_base.models AS model WHERE model.project_id = p_target_project_id)
      OR EXISTS (SELECT 1 FROM feltus_base.storage_buckets AS bucket WHERE bucket.project_id = p_target_project_id)
    ) THEN
      RAISE EXCEPTION 'The restore target project is not empty.' USING ERRCODE = 'FBR01';
    END IF;
  END IF;
  INSERT INTO feltus_base.project_restores(id, backup_id, requested_by, mode, target_project_id)
  VALUES (p_restore_id, p_backup_id, actor_id, p_mode, p_target_project_id);
  RETURN QUERY SELECT p_restore_id, p_target_project_id, target_name;
END
$$;

-- Internal: the running restore job for the current user and project, or an error.
CREATE OR REPLACE FUNCTION feltus_base.require_restore_job(p_restore_id uuid)
RETURNS feltus_base.project_restores
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  job feltus_base.project_restores%ROWTYPE;
BEGIN
  SELECT * INTO job FROM feltus_base.project_restores AS restore
   WHERE restore.id = p_restore_id AND restore.status = 'running'
     AND restore.requested_by = feltus_base.current_user_id()
     AND restore.target_project_id = feltus_base.current_project_id()
     AND feltus_base.has_project_role(restore.target_project_id, feltus_base.current_user_id(), ARRAY['owner']);
  IF job.id IS NULL THEN
    RAISE EXCEPTION 'No running restore is authorized for this project.' USING ERRCODE = 'FBR02';
  END IF;
  RETURN job;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.restore_attach_target(p_restore_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  UPDATE feltus_base.project_restores AS restore
     SET target_project_id = feltus_base.current_project_id()
   WHERE restore.id = p_restore_id AND restore.status = 'running' AND restore.mode = 'new_project'
     AND restore.target_project_id IS NULL
     AND restore.requested_by = feltus_base.current_user_id()
     AND feltus_base.has_project_role(feltus_base.current_project_id(), feltus_base.current_user_id(), ARRAY['owner']);
  IF NOT FOUND THEN RAISE EXCEPTION 'No running restore is authorized for this project.' USING ERRCODE = 'FBR02'; END IF;
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.restore_record_pre_backup(p_restore_id uuid, p_backup_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  job feltus_base.project_restores%ROWTYPE := feltus_base.require_restore_job(p_restore_id);
BEGIN
  IF job.mode <> 'replace' OR NOT EXISTS (
    SELECT 1 FROM feltus_base.backups AS backup
     WHERE backup.id = p_backup_id AND backup.status = 'verified' AND backup.kind = 'pre_restore'
       AND backup.project_id = job.target_project_id AND backup.created_by = job.requested_by
       AND backup.created_at >= job.created_at
  ) THEN
    RAISE EXCEPTION 'A verified pre-restore backup of the target project is required.' USING ERRCODE = 'FBR03';
  END IF;
  UPDATE feltus_base.project_restores SET pre_restore_backup_id = p_backup_id WHERE id = job.id;
  RETURN true;
END
$$;

-- Locks the target project for the restore transaction and, for replace, removes its current models, data and
-- storage records. Returns the storage files that become unreferenced so the service can delete them after
-- commit. Refuses a non-empty target for into_empty and a replace without a verified pre-restore backup.
CREATE OR REPLACE FUNCTION feltus_base.restore_prepare_target(p_restore_id uuid)
RETURNS TABLE(project_id uuid, bucket_id uuid, object_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  job feltus_base.project_restores%ROWTYPE := feltus_base.require_restore_job(p_restore_id);
  target_schema text;
  model_row record;
BEGIN
  SELECT project.schema_name INTO target_schema FROM feltus_base.projects AS project
   WHERE project.id = job.target_project_id AND project.status = 'active' FOR UPDATE;
  IF target_schema IS NULL THEN RAISE EXCEPTION 'The restore target project is unavailable.' USING ERRCODE = 'P0002'; END IF;
  IF job.mode = 'into_empty' OR job.mode = 'new_project' THEN
    IF EXISTS (SELECT 1 FROM feltus_base.models AS model WHERE model.project_id = job.target_project_id)
       OR EXISTS (SELECT 1 FROM feltus_base.storage_buckets AS bucket WHERE bucket.project_id = job.target_project_id) THEN
      RAISE EXCEPTION 'The restore target project is not empty.' USING ERRCODE = 'FBR01';
    END IF;
    RETURN;
  END IF;
  IF job.pre_restore_backup_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM feltus_base.backups AS backup WHERE backup.id = job.pre_restore_backup_id AND backup.status = 'verified'
  ) THEN
    RAISE EXCEPTION 'A verified pre-restore backup of the target project is required.' USING ERRCODE = 'FBR03';
  END IF;
  RETURN QUERY
    SELECT object.project_id, object.bucket_id, object.id FROM feltus_base.storage_objects AS object
     WHERE object.project_id = job.target_project_id;
  FOR model_row IN SELECT model.schema_name, model.table_name FROM feltus_base.models AS model WHERE model.project_id = job.target_project_id LOOP
    EXECUTE format('DROP TABLE IF EXISTS %I.%I CASCADE', model_row.schema_name, model_row.table_name);
  END LOOP;
  DELETE FROM feltus_base.model_relationships AS relation WHERE relation.project_id = job.target_project_id;
  DELETE FROM feltus_base.models AS model WHERE model.project_id = job.target_project_id;
  DELETE FROM feltus_base.storage_objects AS object WHERE object.project_id = job.target_project_id;
  DELETE FROM feltus_base.storage_buckets AS bucket WHERE bucket.project_id = job.target_project_id;
END
$$;

-- Inserts archived rows into a restored model table. Row ids, timestamps and values are kept; project_id is
-- always the target project; owners that are not accounts on this platform become the restoring user.
-- Rows are typed by PostgreSQL itself (jsonb_populate_recordset); only the model's own fields are accepted.
CREATE OR REPLACE FUNCTION feltus_base.restore_model_rows(p_restore_id uuid, p_model_id uuid, p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  job feltus_base.project_restores%ROWTYPE := feltus_base.require_restore_job(p_restore_id);
  model_row feltus_base.models%ROWTYPE;
  allowed text[];
  field_list text;
  inserted integer;
BEGIN
  SELECT * INTO model_row FROM feltus_base.models AS model WHERE model.id = p_model_id AND model.project_id = job.target_project_id;
  IF model_row.id IS NULL THEN RAISE EXCEPTION 'Model not found.' USING ERRCODE = 'P0002'; END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) > 5000 THEN
    RAISE EXCEPTION 'Restore rows must be an array of at most 5000 rows.' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(model_column.name ORDER BY model_column.ordinal) INTO allowed
    FROM feltus_base.model_columns AS model_column WHERE model_column.model_id = model_row.id;
  allowed := COALESCE(allowed, ARRAY[]::text[]);
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) AS element WHERE jsonb_typeof(element) <> 'object' OR NOT (element ? 'id') OR element->'id' = 'null'::jsonb)
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_rows) AS element, jsonb_object_keys(element) AS field
        WHERE field <> ALL (ARRAY['id', 'owner_user_id', 'created_at', 'updated_at'] || allowed)
     ) THEN
    RAISE EXCEPTION 'Restore rows contain fields outside the model.' USING ERRCODE = '22023';
  END IF;
  SELECT COALESCE(string_agg(format(', %I', name), '' ORDER BY ordinality), '') INTO field_list
    FROM unnest(allowed) WITH ORDINALITY AS field(name, ordinality);
  EXECUTE format(
    'INSERT INTO %I.%I (id, project_id, owner_user_id, created_at, updated_at%s)
     SELECT source.id, $1,
            CASE WHEN EXISTS (SELECT 1 FROM feltus_base.users AS account WHERE account.id = source.owner_user_id) THEN source.owner_user_id ELSE $2 END,
            COALESCE(source.created_at, now()), COALESCE(source.updated_at, now())%s
       FROM jsonb_populate_recordset(NULL::%I.%I, $3) AS source',
    model_row.schema_name, model_row.table_name, field_list,
    (SELECT COALESCE(string_agg(format(', source.%I', name), '' ORDER BY ordinality), '') FROM unnest(allowed) WITH ORDINALITY AS field(name, ordinality)),
    model_row.schema_name, model_row.table_name
  ) USING job.target_project_id, job.requested_by, p_rows;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  RETURN inserted;
END
$$;

-- Inserts archived storage object records with new ids into the target project's restored buckets. Returns the
-- mapping from archived object ids to new ids so the service can place the files.
CREATE OR REPLACE FUNCTION feltus_base.restore_storage_objects(p_restore_id uuid, p_objects jsonb)
RETURNS TABLE(source_object_id uuid, object_id uuid, bucket_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  job feltus_base.project_restores%ROWTYPE := feltus_base.require_restore_job(p_restore_id);
  item jsonb;
  bucket_value uuid;
  owner_value uuid;
  new_id uuid;
BEGIN
  IF p_objects IS NULL OR jsonb_typeof(p_objects) <> 'array' OR jsonb_array_length(p_objects) > 5000 THEN
    RAISE EXCEPTION 'Restore objects must be an array of at most 5000 objects.' USING ERRCODE = '22023';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_objects) LOOP
    IF jsonb_typeof(item) IS DISTINCT FROM 'object'
       OR (item->>'object_key') IS NULL
       OR COALESCE(item->>'source_object_id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
       OR COALESCE(item->>'object_key', '') !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(/[A-Za-z0-9][A-Za-z0-9._-]{0,127})*$'
       OR octet_length(item->>'object_key') > 1024
       OR COALESCE(item->>'sha256', '') !~ '^[a-f0-9]{64}$'
       OR COALESCE(item->>'mime_type', '') !~ '^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$'
       OR jsonb_typeof(item->'size_bytes') IS DISTINCT FROM 'number' OR COALESCE(item->>'size_bytes', '') !~ '^[0-9]{1,15}$'
       OR jsonb_typeof(COALESCE(item->'metadata', '{}'::jsonb)) <> 'object' THEN
      RAISE EXCEPTION 'A restored storage object is invalid.' USING ERRCODE = '22023';
    END IF;
    SELECT bucket.id INTO bucket_value FROM feltus_base.storage_buckets AS bucket
     WHERE bucket.project_id = job.target_project_id AND bucket.name = item->>'bucket';
    IF bucket_value IS NULL THEN RAISE EXCEPTION 'A restored storage object references an unknown bucket.' USING ERRCODE = '22023'; END IF;
    owner_value := NULLIF(item->>'owner_user_id', '')::uuid;
    IF owner_value IS NULL OR NOT EXISTS (SELECT 1 FROM feltus_base.users AS account WHERE account.id = owner_value) THEN
      owner_value := job.requested_by;
    END IF;
    new_id := gen_random_uuid();
    INSERT INTO feltus_base.storage_objects(id, project_id, bucket_id, object_key, owner_user_id, mime_type, size_bytes, sha256, metadata, created_at, updated_at)
    VALUES (new_id, job.target_project_id, bucket_value, item->>'object_key', owner_value, item->>'mime_type',
            (item->>'size_bytes')::bigint, item->>'sha256', COALESCE(item->'metadata', '{}'::jsonb),
            COALESCE((item->>'created_at')::timestamptz, now()), COALESCE((item->>'updated_at')::timestamptz, now()));
    source_object_id := (item->>'source_object_id')::uuid;
    object_id := new_id;
    bucket_id := bucket_value;
    RETURN NEXT;
  END LOOP;
END
$$;

-- Re-adds archived members when explicitly requested. Only active, verified accounts are added, never as owner,
-- and existing memberships of the target are not changed.
CREATE OR REPLACE FUNCTION feltus_base.restore_project_members(p_restore_id uuid, p_members jsonb)
RETURNS TABLE(user_id uuid, role text, restored boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  job feltus_base.project_restores%ROWTYPE := feltus_base.require_restore_job(p_restore_id);
  item jsonb;
  member_id uuid;
  member_role text;
BEGIN
  IF p_members IS NULL OR jsonb_typeof(p_members) <> 'array' OR jsonb_array_length(p_members) > 10000 THEN
    RAISE EXCEPTION 'Restore members must be an array.' USING ERRCODE = '22023';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_members) LOOP
    member_id := NULLIF(item->>'user_id', '')::uuid;
    member_role := CASE WHEN item->>'role' = 'owner' THEN 'admin' ELSE item->>'role' END;
    IF member_id IS NULL OR member_role NOT IN ('admin', 'editor', 'viewer') THEN
      RAISE EXCEPTION 'A restored membership is invalid.' USING ERRCODE = '22023';
    END IF;
    user_id := member_id;
    role := member_role;
    restored := false;
    IF member_id <> job.requested_by
       AND EXISTS (SELECT 1 FROM feltus_base.users AS account WHERE account.id = member_id AND account.email_verified_at IS NOT NULL AND account.disabled_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM feltus_base.project_memberships AS membership WHERE membership.project_id = job.target_project_id AND membership.user_id = member_id) THEN
      INSERT INTO feltus_base.project_memberships(project_id, user_id, role, status) VALUES (job.target_project_id, member_id, member_role, 'active');
      restored := true;
    END IF;
    RETURN NEXT;
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.complete_project_restore(p_restore_id uuid, p_report jsonb)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  job feltus_base.project_restores%ROWTYPE := feltus_base.require_restore_job(p_restore_id);
BEGIN
  UPDATE feltus_base.project_restores
     SET status = 'completed', report = COALESCE(p_report, '{}'::jsonb), completed_at = now()
   WHERE id = job.id;
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id, details)
  VALUES (job.target_project_id, job.requested_by, 'user', 'project.restore', 'backup', job.backup_id::text,
          jsonb_build_object('mode', job.mode, 'restore_id', job.id, 'pre_restore_backup_id', job.pre_restore_backup_id));
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.fail_project_restore(p_restore_id uuid, p_error_code text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  UPDATE feltus_base.project_restores AS restore
     SET status = 'failed', error_code = CASE WHEN p_error_code ~ '^[A-Z0-9_]{1,64}$' THEN p_error_code ELSE 'RESTORE_FAILED' END, completed_at = now()
   WHERE restore.id = p_restore_id AND restore.requested_by = feltus_base.current_user_id() AND restore.status = 'running';
  RETURN FOUND;
END
$$;

-- Crash recovery. A running backup or restore is owned by a worker that holds an advisory lock derived from
-- its id for as long as it runs; the service marks a running job failed only after acquiring that lock, i.e.
-- after its worker's database session has ended.
CREATE OR REPLACE FUNCTION feltus_base.list_running_backup_jobs()
RETURNS TABLE(kind text, id uuid, project_id uuid, archive_name text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT 'backup', backup.id, backup.project_id, backup.archive_name FROM feltus_base.backups AS backup WHERE backup.status = 'running'
  UNION ALL
  SELECT 'restore', restore.id, restore.target_project_id, NULL FROM feltus_base.project_restores AS restore WHERE restore.status = 'running'
$$;

CREATE OR REPLACE FUNCTION feltus_base.fail_interrupted_backup_job(p_kind text, p_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  IF p_kind = 'backup' THEN
    UPDATE feltus_base.backups SET status = 'failed', error_code = 'INTERRUPTED', completed_at = now() WHERE id = p_id AND status = 'running';
  ELSIF p_kind = 'restore' THEN
    UPDATE feltus_base.project_restores SET status = 'failed', error_code = 'INTERRUPTED', completed_at = now() WHERE id = p_id AND status = 'running';
  ELSE
    RAISE EXCEPTION 'Job kind is invalid.' USING ERRCODE = '22023';
  END IF;
  RETURN FOUND;
END
$$;

-- Storage reconciliation catalog for the sweep: which of the given object and project ids still exist.
CREATE OR REPLACE FUNCTION feltus_base.storage_catalog_objects(p_ids uuid[])
RETURNS TABLE(id uuid, project_id uuid, bucket_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT object.id, object.project_id, object.bucket_id FROM feltus_base.storage_objects AS object
   WHERE object.id = ANY (p_ids) AND cardinality(p_ids) <= 10000
$$;

CREATE OR REPLACE FUNCTION feltus_base.storage_catalog_projects(p_ids uuid[])
RETURNS TABLE(id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT project.id FROM feltus_base.projects AS project WHERE project.id = ANY (p_ids) AND cardinality(p_ids) <= 10000
$$;

REVOKE ALL ON FUNCTION feltus_base.schema_version() FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.backup_accessible(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.begin_project_backup(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.complete_project_backup(uuid, text, text, bigint, integer, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.fail_project_backup(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.get_accessible_backup(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.list_project_backups(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.list_deleted_project_backups() FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.register_imported_backup(uuid, uuid, text, uuid, text, text, bigint, integer, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.expire_project_backup(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.begin_project_restore(uuid, uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.require_restore_job(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.restore_attach_target(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.restore_record_pre_backup(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.restore_prepare_target(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.restore_model_rows(uuid, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.restore_storage_objects(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.restore_project_members(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.complete_project_restore(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.fail_project_restore(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.list_running_backup_jobs() FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.fail_interrupted_backup_job(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.storage_catalog_objects(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.storage_catalog_projects(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.schema_version() TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.begin_project_backup(uuid, uuid, text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.complete_project_backup(uuid, text, text, bigint, integer, jsonb) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.fail_project_backup(uuid, text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.get_accessible_backup(uuid) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.list_project_backups(uuid) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.list_deleted_project_backups() TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.register_imported_backup(uuid, uuid, text, uuid, text, text, bigint, integer, jsonb) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.expire_project_backup(uuid) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.begin_project_restore(uuid, uuid, text, uuid) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.restore_attach_target(uuid) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.restore_record_pre_backup(uuid, uuid) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.restore_prepare_target(uuid) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.restore_model_rows(uuid, uuid, jsonb) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.restore_storage_objects(uuid, jsonb) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.restore_project_members(uuid, jsonb) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.complete_project_restore(uuid, jsonb) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.fail_project_restore(uuid, text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.list_running_backup_jobs() TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.fail_interrupted_backup_job(text, uuid) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.storage_catalog_objects(uuid[]) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.storage_catalog_projects(uuid[]) TO feltus_base_runtime;
