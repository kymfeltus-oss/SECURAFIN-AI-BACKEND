CREATE TABLE feltus_base.governance_policy_state (
  project_id uuid PRIMARY KEY REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  policy_version integer NOT NULL DEFAULT 1 CHECK (policy_version > 0),
  evaluator_version text NOT NULL DEFAULT 'governance-v1' CHECK (length(evaluator_version) BETWEEN 1 AND 64),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE feltus_base.governance_agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES feltus_base.users(id) ON DELETE RESTRICT,
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
  agent_type text NOT NULL CHECK (agent_type IN ('codex', 'cursor', 'claude-code', 'custom-mcp-agent')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  key_prefix text,
  key_hash char(64) UNIQUE,
  scopes text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  expires_at timestamptz,
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
CREATE INDEX governance_agents_project_idx ON feltus_base.governance_agents (project_id, created_at DESC);
CREATE INDEX governance_agents_owner_idx ON feltus_base.governance_agents (owner_user_id, project_id);

CREATE TABLE feltus_base.governance_protected_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  matcher text NOT NULL CHECK (length(matcher) BETWEEN 1 AND 512),
  matcher_type text NOT NULL CHECK (matcher_type IN ('exact', 'prefix')),
  protection_level text NOT NULL CHECK (protection_level IN ('allowed', 'review_required', 'blocked')),
  allowed_operations text[] NOT NULL DEFAULT '{}',
  review_required boolean NOT NULL DEFAULT false,
  rule_metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(rule_metadata) = 'object'),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((protection_level = 'review_required') = review_required)
);
CREATE INDEX governance_components_project_idx ON feltus_base.governance_protected_components
  (project_id, active, matcher_type, matcher);

CREATE TABLE feltus_base.governance_change_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES feltus_base.governance_agents(id) ON DELETE RESTRICT,
  requested_components jsonb NOT NULL CHECK (jsonb_typeof(requested_components) = 'array'),
  operation text NOT NULL CHECK (length(operation) BETWEEN 1 AND 80),
  requested_action text CHECK (requested_action IS NULL OR length(requested_action) BETWEEN 1 AND 2000),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 4000),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  idempotency_key text CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'allowed', 'blocked', 'review_required')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX governance_intents_project_idx ON feltus_base.governance_change_intents (project_id, created_at DESC);
CREATE INDEX governance_intents_agent_idx ON feltus_base.governance_change_intents (agent_id, created_at DESC);
CREATE UNIQUE INDEX governance_intents_idempotency_idx ON feltus_base.governance_change_intents
  (project_id, agent_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE feltus_base.governance_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  intent_id uuid NOT NULL REFERENCES feltus_base.governance_change_intents(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES feltus_base.governance_agents(id) ON DELETE RESTRICT,
  decision text NOT NULL CHECK (decision IN ('allowed', 'blocked', 'review_required')),
  reason_codes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reason_codes) = 'array'),
  matched_rules jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(matched_rules) = 'array'),
  policy_version integer NOT NULL CHECK (policy_version > 0),
  governance_fingerprint char(64) NOT NULL CHECK (governance_fingerprint ~ '^[A-Fa-f0-9]{64}$'),
  evaluated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX governance_decisions_intent_idx ON feltus_base.governance_decisions (intent_id, evaluated_at DESC);
CREATE INDEX governance_decisions_project_idx ON feltus_base.governance_decisions (project_id, evaluated_at DESC);

CREATE TABLE feltus_base.governance_audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES feltus_base.governance_agents(id) ON DELETE SET NULL,
  intent_id uuid REFERENCES feltus_base.governance_change_intents(id) ON DELETE SET NULL,
  decision_id uuid REFERENCES feltus_base.governance_decisions(id) ON DELETE SET NULL,
  event_type text NOT NULL CHECK (event_type IN (
    'agent_registered', 'agent_key_issued', 'agent_revoked', 'bootstrap',
    'intent_created', 'intent_validated', 'intent_allowed', 'intent_blocked',
    'intent_review_required', 'unauthorized_attempt', 'policy_changed'
  )),
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX governance_audit_project_idx ON feltus_base.governance_audit_events (project_id, occurred_at DESC);
CREATE INDEX governance_audit_agent_idx ON feltus_base.governance_audit_events (agent_id, occurred_at DESC);

CREATE OR REPLACE FUNCTION feltus_base.current_agent_id()
RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT NULLIF(current_setting('feltus_base.agent_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION feltus_base.authenticate_governance_agent(p_token_hash text, p_project_id uuid)
RETURNS TABLE(
  agent_id uuid,
  project_id uuid,
  owner_user_id uuid,
  display_name text,
  agent_type text,
  status text,
  scopes text[],
  expires_at timestamptz,
  revoked_at timestamptz
)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT agent.id, agent.project_id, agent.owner_user_id, agent.display_name, agent.agent_type,
         agent.status, agent.scopes, agent.expires_at, agent.revoked_at
    FROM feltus_base.governance_agents AS agent
   WHERE agent.key_hash = lower(p_token_hash)
     AND agent.project_id = p_project_id
   LIMIT 1
$$;

ALTER TABLE feltus_base.governance_policy_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.governance_policy_state FORCE ROW LEVEL SECURITY;
CREATE POLICY governance_policy_read ON feltus_base.governance_policy_state FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id()));
CREATE POLICY governance_policy_write ON feltus_base.governance_policy_state FOR ALL TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']))
  WITH CHECK (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']));

ALTER TABLE feltus_base.governance_agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.governance_agents FORCE ROW LEVEL SECURITY;
CREATE POLICY governance_agents_read ON feltus_base.governance_agents FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND (id = feltus_base.current_agent_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])));
CREATE POLICY governance_agents_insert ON feltus_base.governance_agents FOR INSERT TO feltus_base_runtime
  WITH CHECK (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']));
CREATE POLICY governance_agents_update ON feltus_base.governance_agents FOR UPDATE TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND (id = feltus_base.current_agent_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])))
  WITH CHECK (project_id = feltus_base.current_project_id());

ALTER TABLE feltus_base.governance_protected_components ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.governance_protected_components FORCE ROW LEVEL SECURITY;
CREATE POLICY governance_components_read ON feltus_base.governance_protected_components FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id()));
CREATE POLICY governance_components_write ON feltus_base.governance_protected_components FOR ALL TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']))
  WITH CHECK (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']));

ALTER TABLE feltus_base.governance_change_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.governance_change_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY governance_intents_read ON feltus_base.governance_change_intents FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND (agent_id = feltus_base.current_agent_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])));
CREATE POLICY governance_intents_insert ON feltus_base.governance_change_intents FOR INSERT TO feltus_base_runtime
  WITH CHECK (project_id = feltus_base.current_project_id() AND agent_id = feltus_base.current_agent_id());
CREATE POLICY governance_intents_update ON feltus_base.governance_change_intents FOR UPDATE TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND (agent_id = feltus_base.current_agent_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])))
  WITH CHECK (project_id = feltus_base.current_project_id());

ALTER TABLE feltus_base.governance_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.governance_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY governance_decisions_read ON feltus_base.governance_decisions FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND (agent_id = feltus_base.current_agent_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])));
CREATE POLICY governance_decisions_insert ON feltus_base.governance_decisions FOR INSERT TO feltus_base_runtime
  WITH CHECK (project_id = feltus_base.current_project_id()
    AND (agent_id = feltus_base.current_agent_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])));

ALTER TABLE feltus_base.governance_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.governance_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY governance_audit_read ON feltus_base.governance_audit_events FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND (agent_id = feltus_base.current_agent_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])));
CREATE POLICY governance_audit_insert ON feltus_base.governance_audit_events FOR INSERT TO feltus_base_runtime
  WITH CHECK (project_id = feltus_base.current_project_id()
    AND (agent_id = feltus_base.current_agent_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])));

REVOKE ALL ON feltus_base.governance_policy_state,
  feltus_base.governance_agents,
  feltus_base.governance_protected_components,
  feltus_base.governance_change_intents,
  feltus_base.governance_decisions,
  feltus_base.governance_audit_events FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON feltus_base.governance_policy_state TO feltus_base_runtime;
REVOKE ALL ON feltus_base.governance_agents FROM feltus_base_runtime;
GRANT SELECT (
  id, project_id, owner_user_id, display_name, agent_type, status, key_prefix,
  scopes, created_at, updated_at, last_used_at, revoked_at, expires_at
) ON feltus_base.governance_agents TO feltus_base_runtime;
GRANT INSERT (
  id, project_id, owner_user_id, display_name, agent_type, status, key_prefix,
  key_hash, scopes, created_at, updated_at, last_used_at, revoked_at, expires_at
) ON feltus_base.governance_agents TO feltus_base_runtime;
GRANT UPDATE (
  status, key_prefix, key_hash, scopes, updated_at, last_used_at, revoked_at, expires_at
) ON feltus_base.governance_agents TO feltus_base_runtime;
GRANT SELECT, INSERT, UPDATE ON feltus_base.governance_protected_components TO feltus_base_runtime;
GRANT SELECT, INSERT, UPDATE ON feltus_base.governance_change_intents TO feltus_base_runtime;
GRANT SELECT, INSERT ON feltus_base.governance_decisions TO feltus_base_runtime;
GRANT SELECT, INSERT ON feltus_base.governance_audit_events TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.current_agent_id() TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.authenticate_governance_agent(text, uuid) TO feltus_base_runtime;
