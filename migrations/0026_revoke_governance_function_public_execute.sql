REVOKE ALL ON FUNCTION feltus_base.current_agent_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.authenticate_governance_agent(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.current_agent_id() TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.authenticate_governance_agent(text, uuid) TO feltus_base_runtime;
