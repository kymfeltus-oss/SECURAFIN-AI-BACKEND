CREATE TABLE feltus_base.model_relationships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  source_model_id uuid NOT NULL REFERENCES feltus_base.models(id) ON DELETE CASCADE,
  target_model_id uuid NOT NULL REFERENCES feltus_base.models(id) ON DELETE CASCADE,
  source_column text NOT NULL CHECK (source_column ~ '^[a-z][a-z0-9_]{0,39}$'),
  target_column text NOT NULL DEFAULT 'id' CHECK (target_column = 'id'),
  relation_type text NOT NULL CHECK (relation_type IN ('many_to_one', 'one_to_one')),
  on_delete text NOT NULL DEFAULT 'restrict' CHECK (on_delete IN ('restrict', 'cascade', 'set_null')),
  constraint_name text NOT NULL UNIQUE,
  created_by uuid NOT NULL REFERENCES feltus_base.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_model_id, source_column)
);
CREATE INDEX model_relationships_project_idx ON feltus_base.model_relationships(project_id, source_model_id);
ALTER TABLE feltus_base.model_relationships ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.model_relationships FORCE ROW LEVEL SECURITY;
CREATE POLICY model_relationships_member_read ON feltus_base.model_relationships FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id()));
GRANT SELECT ON feltus_base.model_relationships TO feltus_base_runtime;

CREATE OR REPLACE FUNCTION feltus_base.create_relationship(
  p_source_model_id uuid,
  p_source_column text,
  p_target_model_id uuid,
  p_relation_type text DEFAULT 'many_to_one',
  p_on_delete text DEFAULT 'restrict'
)
RETURNS TABLE(relationship_id uuid, source_model_id uuid, source_column text, target_model_id uuid, target_column text, relation_type text, on_delete text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  project_value uuid := feltus_base.current_project_id();
  source_model feltus_base.models%ROWTYPE;
  target_model feltus_base.models%ROWTYPE;
  source_field feltus_base.model_columns%ROWTYPE;
  relation_id uuid := gen_random_uuid();
  constraint_value text := 'fb_rel_' || replace(relation_id::text, '-', '');
BEGIN
  IF actor_id IS NULL OR project_value IS NULL
     OR NOT feltus_base.has_project_role(project_value, actor_id, ARRAY['owner', 'admin', 'editor']) THEN
    RAISE EXCEPTION 'Project write access is required.' USING ERRCODE = '42501';
  END IF;
  IF p_relation_type NOT IN ('many_to_one', 'one_to_one') OR p_on_delete NOT IN ('restrict', 'cascade', 'set_null')
     OR p_source_column IS NULL OR p_source_column !~ '^[a-z][a-z0-9_]{0,39}$' THEN
    RAISE EXCEPTION 'Relationship definition is invalid.' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO source_model FROM feltus_base.models
   WHERE id = p_source_model_id AND project_id = project_value;
  SELECT * INTO target_model FROM feltus_base.models
   WHERE id = p_target_model_id AND project_id = project_value;
  IF source_model.id IS NULL OR target_model.id IS NULL THEN
    RAISE EXCEPTION 'Relationship models must belong to this project.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO source_field FROM feltus_base.model_columns
   WHERE model_id = source_model.id AND name = p_source_column;
  IF source_field.id IS NULL OR source_field.data_type <> 'uuid' THEN
    RAISE EXCEPTION 'Relationship source field must be a UUID model field.' USING ERRCODE = '22023';
  END IF;
  IF p_on_delete = 'set_null' AND source_field.nullable IS NOT TRUE THEN
    RAISE EXCEPTION 'SET NULL requires a nullable relationship field.' USING ERRCODE = '22023';
  END IF;
  INSERT INTO feltus_base.model_relationships(id, project_id, source_model_id, target_model_id, source_column, relation_type, on_delete, constraint_name, created_by)
  VALUES (relation_id, project_value, source_model.id, target_model.id, p_source_column, p_relation_type, p_on_delete, constraint_value, actor_id);
  EXECUTE format(
    'ALTER TABLE %I.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I.%I (id) ON DELETE %s',
    source_model.schema_name, source_model.table_name, constraint_value, p_source_column,
    target_model.schema_name, target_model.table_name, upper(replace(p_on_delete, '_', ' '))
  );
  IF p_relation_type = 'one_to_one' THEN
    EXECUTE format('CREATE UNIQUE INDEX %I ON %I.%I (%I)', constraint_value || '_uniq', source_model.schema_name, source_model.table_name, p_source_column);
  END IF;
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id)
  VALUES (project_value, actor_id, 'user', 'relationship.create', 'relationship', relation_id::text);
  RETURN QUERY SELECT relation_id, source_model.id, p_source_column, target_model.id, 'id'::text, p_relation_type, p_on_delete;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.drop_relationship(p_relationship_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  project_value uuid := feltus_base.current_project_id();
  relation feltus_base.model_relationships%ROWTYPE;
  model feltus_base.models%ROWTYPE;
BEGIN
  IF actor_id IS NULL OR project_value IS NULL
     OR NOT feltus_base.has_project_role(project_value, actor_id, ARRAY['owner', 'admin', 'editor']) THEN
    RAISE EXCEPTION 'Project write access is required.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO relation FROM feltus_base.model_relationships
   WHERE id = p_relationship_id AND project_id = project_value;
  IF relation.id IS NULL THEN RETURN false; END IF;
  SELECT * INTO model FROM feltus_base.models WHERE id = relation.source_model_id AND project_id = project_value;
  IF model.id IS NULL THEN RETURN false; END IF;
  EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT %I', model.schema_name, model.table_name, relation.constraint_name);
  IF relation.relation_type = 'one_to_one' THEN
    EXECUTE format('DROP INDEX IF EXISTS %I.%I', model.schema_name, relation.constraint_name || '_uniq');
  END IF;
  DELETE FROM feltus_base.model_relationships WHERE id = relation.id;
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id)
  VALUES (project_value, actor_id, 'user', 'relationship.delete', 'relationship', relation.id::text);
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION feltus_base.create_relationship(uuid, text, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.drop_relationship(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.create_relationship(uuid, text, uuid, text, text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.drop_relationship(uuid) TO feltus_base_runtime;
