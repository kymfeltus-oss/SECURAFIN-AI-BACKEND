DROP POLICY storage_buckets_member_access ON feltus_base.storage_buckets;
CREATE POLICY storage_buckets_member_read ON feltus_base.storage_buckets FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id()));
CREATE POLICY storage_buckets_writer_insert ON feltus_base.storage_buckets FOR INSERT TO feltus_base_runtime
  WITH CHECK (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor']));
CREATE POLICY storage_buckets_writer_update ON feltus_base.storage_buckets FOR UPDATE TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor']))
  WITH CHECK (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor']));
CREATE POLICY storage_buckets_writer_delete ON feltus_base.storage_buckets FOR DELETE TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor']));

CREATE OR REPLACE FUNCTION feltus_base.has_project_role(p_project_id uuid, p_user_id uuid, p_roles text[] DEFAULT NULL)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM feltus_base.project_memberships AS membership
      JOIN feltus_base.projects AS project ON project.id = membership.project_id
     WHERE membership.project_id = p_project_id
       AND membership.user_id = p_user_id
       AND membership.status = 'active'
       AND project.status = 'active'
       AND (p_roles IS NULL OR membership.role = ANY (p_roles))
  )
$$;
REVOKE ALL ON FUNCTION feltus_base.has_project_role(uuid, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.has_project_role(uuid, uuid, text[]) TO feltus_base_runtime;

CREATE OR REPLACE FUNCTION feltus_base.request_project_deletion(p_project_id uuid, p_confirmation text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  project_name_value text;
BEGIN
  IF actor_id IS NULL OR NOT feltus_base.has_project_role(p_project_id, actor_id, ARRAY['owner']) THEN
    RAISE EXCEPTION 'Project owner access is required.' USING ERRCODE = '42501';
  END IF;
  SELECT project.name INTO project_name_value
    FROM feltus_base.projects AS project
   WHERE project.id = p_project_id AND project.status = 'active';
  IF project_name_value IS NULL THEN RETURN false; END IF;
  IF p_confirmation IS DISTINCT FROM project_name_value THEN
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
