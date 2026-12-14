-- Keep the 0017/0018 statement-level RLS optimization while avoiding multiple project-role function
-- invocations in row-ownership policies. A role result is compared once against a role set selected by
-- whether the row belongs to the current transaction user. The row and user identity still come only from
-- the protected table and transaction-local context; no caller-provided role is accepted.
--
-- For SELECT, any admitted project member may read their own rows; owners/admins may read all rows.
-- For UPDATE/DELETE, owners/admins may write any row; editors may write only their own rows. INSERT and the
-- new-row side of UPDATE keep their existing single role check. Project membership and project policies,
-- where the project varies by row, are unchanged.

ALTER POLICY storage_objects_member_read ON feltus_base.storage_objects
  USING (
    project_id = (SELECT feltus_base.current_project_id())
    AND (SELECT feltus_base.current_project_role()) = ANY (
      CASE WHEN owner_user_id = (SELECT feltus_base.current_user_id())
        THEN ARRAY['owner', 'admin', 'editor', 'viewer']::text[]
        ELSE ARRAY['owner', 'admin']::text[]
      END
    )
  );

ALTER POLICY storage_objects_writer_update ON feltus_base.storage_objects
  USING (
    project_id = (SELECT feltus_base.current_project_id())
    AND (SELECT feltus_base.current_project_role()) = ANY (
      CASE WHEN owner_user_id = (SELECT feltus_base.current_user_id())
        THEN ARRAY['owner', 'admin', 'editor']::text[]
        ELSE ARRAY['owner', 'admin']::text[]
      END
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
    AND (SELECT feltus_base.current_project_role()) = ANY (
      CASE WHEN owner_user_id = (SELECT feltus_base.current_user_id())
        THEN ARRAY['owner', 'admin', 'editor']::text[]
        ELSE ARRAY['owner', 'admin']::text[]
      END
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
    'CREATE POLICY member_select ON %I.%I FOR SELECT TO feltus_base_runtime USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) = ANY (CASE WHEN owner_user_id = (SELECT feltus_base.current_user_id()) THEN ARRAY[''owner'', ''admin'', ''editor'', ''viewer'']::text[] ELSE ARRAY[''owner'', ''admin'']::text[] END))',
    p_schema, p_table
  );
  EXECUTE format(
    'CREATE POLICY member_insert ON %I.%I FOR INSERT TO feltus_base_runtime WITH CHECK (project_id = (SELECT feltus_base.current_project_id()) AND owner_user_id = (SELECT feltus_base.current_user_id()) AND (SELECT feltus_base.current_project_role()) IN (''owner'', ''admin'', ''editor''))',
    p_schema, p_table
  );
  EXECUTE format(
    'CREATE POLICY member_update ON %I.%I FOR UPDATE TO feltus_base_runtime USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) = ANY (CASE WHEN owner_user_id = (SELECT feltus_base.current_user_id()) THEN ARRAY[''owner'', ''admin'', ''editor'']::text[] ELSE ARRAY[''owner'', ''admin'']::text[] END)) WITH CHECK (project_id = (SELECT feltus_base.current_project_id()) AND owner_user_id = (SELECT feltus_base.current_user_id()) AND (SELECT feltus_base.current_project_role()) IN (''owner'', ''admin'', ''editor''))',
    p_schema, p_table
  );
  EXECUTE format(
    'CREATE POLICY member_delete ON %I.%I FOR DELETE TO feltus_base_runtime USING (project_id = (SELECT feltus_base.current_project_id()) AND (SELECT feltus_base.current_project_role()) = ANY (CASE WHEN owner_user_id = (SELECT feltus_base.current_user_id()) THEN ARRAY[''owner'', ''admin'', ''editor'']::text[] ELSE ARRAY[''owner'', ''admin'']::text[] END))',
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
