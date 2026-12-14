CREATE OR REPLACE FUNCTION feltus_base.notify_model_change()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  previous_row jsonb;
  current_row jsonb;
  payload jsonb;
  project_value uuid;
  owner_value uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN previous_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN current_row := to_jsonb(NEW); END IF;
  project_value := COALESCE((current_row->>'project_id')::uuid, (previous_row->>'project_id')::uuid);
  owner_value := COALESCE((current_row->>'owner_user_id')::uuid, (previous_row->>'owner_user_id')::uuid);
  payload := jsonb_build_object(
    'projectId', project_value,
    'table', TG_TABLE_NAME,
    'event', TG_OP,
    'ownerUserId', owner_value,
    'new', current_row,
    'old', previous_row,
    'committedAt', transaction_timestamp()
  );
  IF octet_length(payload::text) > 7000 THEN
    payload := payload - 'new' - 'old' || jsonb_build_object('truncated', true);
  END IF;
  PERFORM pg_notify('feltus_base_changes', payload::text);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;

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
  EXECUTE format(
    'CREATE POLICY member_select ON %I.%I FOR SELECT TO feltus_base_runtime USING (project_id = feltus_base.current_project_id() AND feltus_base.has_project_role(project_id, feltus_base.current_user_id()) AND (owner_user_id = feltus_base.current_user_id() OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY[''owner'', ''admin''])))',
    target_schema, target_table
  );
  EXECUTE format(
    'CREATE POLICY member_insert ON %I.%I FOR INSERT TO feltus_base_runtime WITH CHECK (project_id = feltus_base.current_project_id() AND owner_user_id = feltus_base.current_user_id() AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY[''owner'', ''admin'', ''editor'']))',
    target_schema, target_table
  );
  EXECUTE format(
    'CREATE POLICY member_update ON %I.%I FOR UPDATE TO feltus_base_runtime USING (project_id = feltus_base.current_project_id() AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY[''owner'', ''admin'', ''editor'']) AND (owner_user_id = feltus_base.current_user_id() OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY[''owner'', ''admin'']))) WITH CHECK (project_id = feltus_base.current_project_id() AND owner_user_id = feltus_base.current_user_id() AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY[''owner'', ''admin'', ''editor'']))',
    target_schema, target_table
  );
  EXECUTE format(
    'CREATE POLICY member_delete ON %I.%I FOR DELETE TO feltus_base_runtime USING (project_id = feltus_base.current_project_id() AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY[''owner'', ''admin'', ''editor'']) AND (owner_user_id = feltus_base.current_user_id() OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY[''owner'', ''admin''])))',
    target_schema, target_table
  );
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

REVOKE ALL ON FUNCTION feltus_base.notify_model_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.create_model(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.create_model(text, jsonb) TO feltus_base_runtime;
