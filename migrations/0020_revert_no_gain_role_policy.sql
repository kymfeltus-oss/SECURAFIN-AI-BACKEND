-- Revert migration 0019's single-expression role-array candidate. It reduced role-function invocations but did
-- not materially reduce execution time in the controlled EXPLAIN comparison (the isolated RLS overhead for
-- the load-mix query was 0.278 ms at 0018 and 0.269 ms at 0019, within run variance). Keep the proven 0017/0018
-- statement-level policy rewrite. This does not restore the original per-row has_project_role() policies.

ALTER POLICY storage_objects_member_read ON feltus_base.storage_objects
  USING (
    project_id = (SELECT feltus_base.current_project_id())
    AND (SELECT feltus_base.current_project_role()) IS NOT NULL
    AND (
      owner_user_id = (SELECT feltus_base.current_user_id())
      OR (SELECT feltus_base.current_project_role()) IN ('owner', 'admin')
    )
  );

ALTER POLICY storage_objects_writer_update ON feltus_base.storage_objects
  USING (
    project_id = (SELECT feltus_base.current_project_id())
    AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin', 'editor')
    AND (
      owner_user_id = (SELECT feltus_base.current_user_id())
      OR (SELECT feltus_base.current_project_role()) IN ('owner', 'admin')
    )
  )
  WITH CHECK (
    project_id = (SELECT feltus_base.current_project_id())
    AND owner_user_id = (SELECT feltus_base.current_user_id())
    AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin', 'editor')
  );

ALTER POLICY storage_objects_writer_delete ON feltus_base.storage_objects
  USING (
    project_id = (SELECT feltus_base.current_project_id())
    AND (SELECT feltus_base.current_project_role()) IN ('owner', 'admin', 'editor')
    AND (
      owner_user_id = (SELECT feltus_base.current_user_id())
      OR (SELECT feltus_base.current_project_role()) IN ('owner', 'admin')
    )
  );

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
