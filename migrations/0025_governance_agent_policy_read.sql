DROP POLICY IF EXISTS governance_policy_read ON feltus_base.governance_policy_state;
CREATE POLICY governance_policy_read ON feltus_base.governance_policy_state FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND (feltus_base.current_agent_id() IS NOT NULL
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id())));

DROP POLICY IF EXISTS governance_components_read ON feltus_base.governance_protected_components;
CREATE POLICY governance_components_read ON feltus_base.governance_protected_components FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND (feltus_base.current_agent_id() IS NOT NULL
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id())));
