-- Evaluate the caller's project role once per statement in row-level security policies.
--
-- Until now every project-scoped policy called has_project_role(project_id, current_user_id(), ...) as a
-- per-row filter: a SECURITY DEFINER SQL function cannot be inlined, so each row ran the membership, project
-- status and write-fence lookups again (twice for rows another member owns). Query plans showed a 20-row page
-- over 1000 rows spending 60-120 ms in these calls.
--
-- Every policy changed here already requires project_id = current_project_id(), so for any row that can pass,
-- has_project_role(project_id, user) is has_project_role(current_project_id(), user): a value that does not
-- depend on the row. current_project_role() returns that value once (the caller's role when has_project_role
-- grants it, otherwise NULL), and the policies reference it, the current user and the current project through
-- scalar subqueries, which PostgreSQL evaluates once per statement (InitPlans) instead of once per row.
--
-- Authorization is unchanged:
--   * current_project_role() is computed by has_project_role itself, so migration 0014's deletion freeze,
--     pre-deletion backup access, replacement-restore write fences, project status and suspended or invited
--     memberships apply exactly as before. It reads only the transaction's identity settings (which only the
--     service sets) and the membership table; it never takes a role from the caller.
--   * has_project_role(p, u, roles) is true exactly when current_project_role() = ANY (roles) for
--     p = current_project_id() and u = current_user_id(), because (project_id, user_id) is the membership key.
--   * Policies that are not pinned to the current project (projects, project_memberships) keep their per-row
--     checks, because there the project varies by row.

CREATE OR REPLACE FUNCTION feltus_base.current_project_role()
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base, feltus_base_private
AS $$
  SELECT membership.role
    FROM feltus_base.project_memberships AS membership
   WHERE membership.project_id = feltus_base.current_project_id()
     AND membership.user_id = feltus_base.current_user_id()
     AND feltus_base.has_project_role(membership.project_id, membership.user_id, ARRAY[membership.role])
$$;
REVOKE ALL ON FUNCTION feltus_base.current_project_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.current_project_role() TO feltus_base_runtime;

-- Control-plane tables scoped to the current project.
ALTER POLICY audit_events_member_read ON feltus_base.audit_events
  USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IS NOT NULL);
ALTER POLICY backups_admin_read ON feltus_base.backups
  USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin'));
ALTER POLICY project_migrations_admin_read ON feltus_base.project_migrations
  USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin'));
ALTER POLICY models_member_read ON feltus_base.models
  USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IS NOT NULL);
ALTER POLICY model_columns_member_read ON feltus_base.model_columns
  USING (EXISTS (SELECT 1 FROM feltus_base.models AS model
                  WHERE model.id = model_columns.model_id AND model.project_id = (SELECT feltus_base.current_project_id()))
         AND (SELECT feltus_base.current_project_role()) IS NOT NULL);
ALTER POLICY model_relationships_member_read ON feltus_base.model_relationships
  USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IS NOT NULL);

-- Storage.
ALTER POLICY storage_buckets_member_read ON feltus_base.storage_buckets
  USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IS NOT NULL);
ALTER POLICY storage_buckets_writer_insert ON feltus_base.storage_buckets
  WITH CHECK (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin', 'editor'));
ALTER POLICY storage_buckets_writer_update ON feltus_base.storage_buckets
  USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin', 'editor'))
  WITH CHECK (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin', 'editor'));
ALTER POLICY storage_buckets_writer_delete ON feltus_base.storage_buckets
  USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin', 'editor'));

ALTER POLICY storage_objects_member_read ON feltus_base.storage_objects
  USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IS NOT NULL
         AND (owner_user_id = (SELECT feltus_base.current_user_id()) OR (SELECT feltus_base.current_project_role()) IN ('owner', 'admin')));
ALTER POLICY storage_objects_writer_insert ON feltus_base.storage_objects
  WITH CHECK (project_id = (SELECT feltus_base.current_project_id()) AND owner_user_id = (SELECT feltus_base.current_user_id())
              AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin', 'editor'));
ALTER POLICY storage_objects_writer_update ON feltus_base.storage_objects
  USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin', 'editor')
         AND (owner_user_id = (SELECT feltus_base.current_user_id()) OR (SELECT feltus_base.current_project_role()) IN ('owner', 'admin')))
  WITH CHECK (project_id = (SELECT feltus_base.current_project_id()) AND owner_user_id = (SELECT feltus_base.current_user_id())
              AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin', 'editor'));
ALTER POLICY storage_objects_writer_delete ON feltus_base.storage_objects
  USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin', 'editor')
         AND (owner_user_id = (SELECT feltus_base.current_user_id()) OR (SELECT feltus_base.current_project_role()) IN ('owner', 'admin')));

-- Model tables. One definition serves new models (create_model) and the tables that already exist.
CREATE OR REPLACE FUNCTION feltus_base_private.apply_model_policies(p_schema text, p_table text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  EXECUTE format('DROP POLICY IF EXISTS member_select ON %I.%I', p_schema, p_table);
  EXECUTE format('DROP POLICY IF EXISTS member_insert ON %I.%I', p_schema, p_table);
  EXECUTE format('DROP POLICY IF EXISTS member_update ON %I.%I', p_schema, p_table);
  EXECUTE format('DROP POLICY IF EXISTS member_delete ON %I.%I', p_schema, p_table);
  EXECUTE format(
    'CREATE POLICY member_select ON %I.%I FOR SELECT TO feltus_base_runtime USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IS NOT NULL AND (owner_user_id = (SELECT feltus_base.current_user_id()) OR (SELECT feltus_base.current_project_role()) IN (''owner'', ''admin'')))',
    p_schema, p_table
  );
  EXECUTE format(
    'CREATE POLICY member_insert ON %I.%I FOR INSERT TO feltus_base_runtime WITH CHECK (project_id = (SELECT feltus_base.current_project_id()) AND owner_user_id = (SELECT feltus_base.current_user_id()) AND (SELECT feltus_base.current_project_role()) IN (''owner'', ''admin'', ''editor''))',
    p_schema, p_table
  );
  EXECUTE format(
    'CREATE POLICY member_update ON %I.%I FOR UPDATE TO feltus_base_runtime USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IN (''owner'', ''admin'', ''editor'') AND (owner_user_id = (SELECT feltus_base.current_user_id()) OR (SELECT feltus_base.current_project_role()) IN (''owner'', ''admin''))) WITH CHECK (project_id = (SELECT feltus_base.current_project_id()) AND owner_user_id = (SELECT feltus_base.current_user_id()) AND (SELECT feltus_base.current_project_role()) IN (''owner'', ''admin'', ''editor''))',
    p_schema, p_table
  );
  EXECUTE format(
    'CREATE POLICY member_delete ON %I.%I FOR DELETE TO feltus_base_runtime USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) IN (''owner'', ''admin'', ''editor'') AND (owner_user_id = (SELECT feltus_base.current_user_id()) OR (SELECT feltus_base.current_project_role()) IN (''owner'', ''admin'')))',
    p_schema, p_table
  );
END
$$;
REVOKE ALL ON FUNCTION feltus_base_private.apply_model_policies(text, text) FROM PUBLIC;

DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT model.schema_name, model.table_name
      FROM feltus_base.models AS model
     WHERE to_regclass(format('%I.%I', model.schema_name, model.table_name)) IS NOT NULL
     ORDER BY model.schema_name, model.table_name
  LOOP
    PERFORM feltus_base_private.apply_model_policies(target.schema_name, target.table_name);
  END LOOP;
END
$$;

-- create_model as defined in 0002, with its policy statements replaced by apply_model_policies.
CREATE OR REPLACE FUNCTION feltus_base.create_model(p_name text, p_columns jsonb)
RETURNS TABLE(model_id uuid, model_name text, schema_name text, table_name text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  project_value uuid := feltus_base.current_project_id();
  target_schema text;
  target_table text;
  new_model_id uuid := gen_random_uuid();
  column_entry jsonb;
  column_name text;
  column_type text;
  nullable_value boolean;
  ordinal_value integer := 0;
  column_sql text := '';
  seen_names text[] := ARRAY[]::text[];
BEGIN
  IF actor_id IS NULL OR project_value IS NULL
     OR NOT feltus_base.has_project_role(project_value, actor_id, ARRAY['owner', 'admin', 'editor']) THEN
    RAISE EXCEPTION 'Project write access is required.' USING ERRCODE = '42501';
  END IF;
  IF p_name IS NULL OR p_name !~ '^[a-z][a-z0-9_]{0,39}$'
     OR p_name = ANY (ARRAY['id', 'project_id', 'owner_user_id', 'created_at', 'updated_at']) THEN
    RAISE EXCEPTION 'Invalid model name.' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_columns) <> 'array' OR jsonb_array_length(p_columns) > 50 THEN
    RAISE EXCEPTION 'Columns must be an array with at most 50 entries.' USING ERRCODE = '22023';
  END IF;
  SELECT project.schema_name INTO target_schema
    FROM feltus_base.projects AS project
   WHERE project.id = project_value AND project.status = 'active';
  IF target_schema IS NULL THEN RAISE EXCEPTION 'Project is unavailable.' USING ERRCODE = 'P0002'; END IF;
  target_table := 'm_' || p_name;

  FOR column_entry IN SELECT value FROM jsonb_array_elements(p_columns) LOOP
    column_name := column_entry->>'name';
    column_type := column_entry->>'type';
    nullable_value := COALESCE((column_entry->>'nullable')::boolean, true);
    IF column_name IS NULL OR column_name !~ '^[a-z][a-z0-9_]{0,39}$'
       OR column_name = ANY (ARRAY['id', 'project_id', 'owner_user_id', 'created_at', 'updated_at'])
       OR column_type IS NULL
       OR column_type NOT IN ('text', 'integer', 'bigint', 'numeric', 'boolean', 'date', 'timestamptz', 'uuid', 'jsonb')
       OR column_name = ANY (seen_names) THEN
      RAISE EXCEPTION 'Invalid or repeated column definition.' USING ERRCODE = '22023';
    END IF;
    seen_names := array_append(seen_names, column_name);
    ordinal_value := ordinal_value + 1;
    column_sql := column_sql || format(', %I %s%s', column_name, column_type, CASE WHEN nullable_value THEN '' ELSE ' NOT NULL' END);
  END LOOP;

  INSERT INTO feltus_base.models(id, project_id, name, schema_name, table_name, created_by)
  VALUES (new_model_id, project_value, p_name, target_schema, target_table, actor_id);
  ordinal_value := 0;
  FOR column_entry IN SELECT value FROM jsonb_array_elements(p_columns) LOOP
    ordinal_value := ordinal_value + 1;
    INSERT INTO feltus_base.model_columns(model_id, name, data_type, nullable, ordinal)
    VALUES (new_model_id, column_entry->>'name', column_entry->>'type', COALESCE((column_entry->>'nullable')::boolean, true), ordinal_value);
  END LOOP;

  EXECUTE format(
    'CREATE TABLE %I.%I (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL DEFAULT %L::uuid, owner_user_id uuid NOT NULL DEFAULT %L::uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()%s)',
    target_schema, target_table, project_value, actor_id, column_sql
  );
  EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', target_schema, target_table);
  EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', target_schema, target_table);
  PERFORM feltus_base_private.apply_model_policies(target_schema, target_table);
  EXECUTE format('CREATE INDEX %I ON %I.%I (project_id, created_at DESC)', target_table || '_project_created_idx', target_schema, target_table);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.%I TO feltus_base_runtime', target_schema, target_table);
  EXECUTE format(
    'CREATE TRIGGER feltus_base_change AFTER INSERT OR UPDATE OR DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION feltus_base.notify_model_change()',
    target_schema, target_table
  );
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id)
  VALUES (project_value, actor_id, 'user', 'model.create', 'model', new_model_id::text);
  RETURN QUERY SELECT new_model_id, p_name, target_schema, target_table;
END
$$;
REVOKE ALL ON FUNCTION feltus_base.create_model(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.create_model(text, jsonb) TO feltus_base_runtime;
