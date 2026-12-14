-- storage_objects_owner_access (0001) was a single FOR ALL policy whose USING clause only required
-- project membership plus object ownership. Because USING also governs UPDATE and DELETE, a member
-- demoted to the read-only viewer role could still modify and delete objects they had uploaded.
-- Split it per command so every write requires an owner/admin/editor role, matching model tables.
DROP POLICY storage_objects_owner_access ON feltus_base.storage_objects;

CREATE POLICY storage_objects_member_read ON feltus_base.storage_objects FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id())
    AND (owner_user_id = feltus_base.current_user_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])));

CREATE POLICY storage_objects_writer_insert ON feltus_base.storage_objects FOR INSERT TO feltus_base_runtime
  WITH CHECK (project_id = feltus_base.current_project_id()
    AND owner_user_id = feltus_base.current_user_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor']));

CREATE POLICY storage_objects_writer_update ON feltus_base.storage_objects FOR UPDATE TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor'])
    AND (owner_user_id = feltus_base.current_user_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])))
  WITH CHECK (project_id = feltus_base.current_project_id()
    AND owner_user_id = feltus_base.current_user_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor']));

CREATE POLICY storage_objects_writer_delete ON feltus_base.storage_objects FOR DELETE TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor'])
    AND (owner_user_id = feltus_base.current_user_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])));
