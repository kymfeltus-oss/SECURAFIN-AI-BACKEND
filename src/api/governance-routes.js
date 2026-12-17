import { readJson, sendJson } from "./http.js";
import { authenticateProjectCredential } from "../security/project-credentials.js";
import { createAgentCredential, hashAgentCredential } from "../security/agent-credentials.js";
import {
  AGENT_SCOPES,
  AGENT_TYPES,
  ALLOWED_DECISIONS,
  GOVERNANCE_CAPABILITIES,
  evaluateIntent,
  loadPolicy,
  normalizeOperation,
  normalizePath,
  normalizeRequestedComponents
} from "../governance/policy.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROJECT_ROUTE = /^\/api\/projects\/([0-9a-f-]{36})\/governance(?:\/(.*))?$/;

function fail(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function requireUuid(value, label) {
  if (!UUID.test(value || "")) throw fail(404, `${label.toUpperCase()}_NOT_FOUND`, `${label} was not found.`);
  return value.toLowerCase();
}

function requiredText(value, field, maxLength) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
    throw fail(400, "GOVERNANCE_INPUT_INVALID", `${field} is invalid.`);
  }
  return value.trim();
}

function optionalText(value, field, maxLength) {
  if (value == null || value === "") return null;
  return requiredText(value, field, maxLength);
}

function jsonObject(value, field) {
  if (value == null) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw fail(400, "GOVERNANCE_INPUT_INVALID", `${field} must be an object.`);
  return value;
}

function expiry(value) {
  if (value == null || value === "") return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) throw fail(400, "GOVERNANCE_EXPIRY_INVALID", "The expiration time must be in the future.");
  return parsed;
}

function normalizeAgentScopes(value) {
  const scopes = value == null ? ["governance:bootstrap", "governance:intent", "governance:validate", "governance:manifest", "governance:activity"] : value;
  if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > AGENT_SCOPES.length || scopes.some(scope => !AGENT_SCOPES.includes(scope))) {
    throw fail(400, "AGENT_SCOPES_INVALID", "Agent scopes are invalid.");
  }
  return [...new Set(scopes)];
}

function serializeAgent(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    displayName: row.display_name,
    agentType: row.agent_type,
    status: row.status,
    scopes: row.scopes || [],
    keyPrefix: row.key_prefix || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at
  };
}

function serializeComponent(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    matcher: row.matcher,
    matcherType: row.matcher_type,
    protectionLevel: row.protection_level,
    allowedOperations: row.allowed_operations || [],
    reviewRequired: row.review_required,
    metadata: row.rule_metadata || {},
    active: row.active,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function serializeIntent(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    agentId: row.agent_id,
    files: row.requested_components,
    operation: row.operation,
    requestedAction: row.requested_action,
    reason: row.reason,
    metadata: row.metadata || {},
    idempotencyKey: row.idempotency_key,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function serializeDecision(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    intentId: row.intent_id,
    agentId: row.agent_id,
    decision: row.decision,
    reasonCodes: row.reason_codes || [],
    matchedRules: row.matched_rules || [],
    policyVersion: row.policy_version,
    governanceFingerprint: row.governance_fingerprint,
    evaluatedAt: row.evaluated_at
  };
}

function componentInput(body) {
  const matcher = normalizePath(body.matcher);
  const matcherType = body.matcherType ?? body.matcher_type;
  if (!["exact", "prefix"].includes(matcherType)) throw fail(400, "GOVERNANCE_MATCHER_INVALID", "matcherType must be exact or prefix.");
  const protectionLevel = body.protectionLevel ?? body.protection_level;
  if (!["allowed", "review_required", "blocked"].includes(protectionLevel)) {
    throw fail(400, "GOVERNANCE_PROTECTION_INVALID", "protectionLevel is invalid.");
  }
  const allowedOperations = body.allowedOperations ?? body.allowed_operations ?? [];
  if (!Array.isArray(allowedOperations) || allowedOperations.length > 40 || allowedOperations.some(value => typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,79}$/.test(value))) {
    throw fail(400, "GOVERNANCE_OPERATIONS_INVALID", "allowedOperations is invalid.");
  }
  const reviewRequired = body.reviewRequired ?? body.review_required ?? protectionLevel === "review_required";
  if (typeof reviewRequired !== "boolean" || reviewRequired !== (protectionLevel === "review_required")) {
    throw fail(400, "GOVERNANCE_REVIEW_FLAG_INVALID", "reviewRequired must match protectionLevel.");
  }
  return {
    matcher,
    matcherType,
    protectionLevel,
    allowedOperations: [...new Set(allowedOperations)],
    reviewRequired,
    metadata: jsonObject(body.metadata ?? body.rule_metadata, "metadata")
  };
}

export function createGovernanceRoutes({ database, serviceKeyPepper = "", agentKeyPepper = "" }) {
  async function serviceAuth(req, projectId, scope = "project:admin") {
    const token = req.headers["x-feltus-key"];
    const key = typeof token === "string"
      ? await authenticateProjectCredential(database, {
        token,
        pepper: serviceKeyPepper,
        projectId,
        scope,
        allowService: true
      })
      : null;
    if (!key) throw fail(401, "AUTH_REQUIRED", "A trusted service credential is required.");
    return { kind: "service", projectId, userId: key.owner_user_id, key };
  }

  async function agentAuth(req, projectId, scope) {
    const token = req.headers["x-feltus-key"];
    const tokenHash = hashAgentCredential(token, agentKeyPepper);
    if (!tokenHash) throw fail(401, "AGENT_AUTH_REQUIRED", "A valid scoped coding-agent credential is required.");
    const result = await database.withTransaction({}, client =>
      client.query("SELECT * FROM feltus_base.authenticate_governance_agent($1, $2)", [tokenHash, projectId])
    );
    const agent = result.rows[0];
    if (!agent) throw fail(401, "AGENT_AUTH_INVALID", "The coding-agent credential is invalid.");
    if (agent.status !== "active" || agent.revoked_at || (agent.expires_at && new Date(agent.expires_at).getTime() <= Date.now())) {
      throw fail(401, "AGENT_REVOKED", "The coding-agent credential is revoked or expired.");
    }
    if (!agent.scopes.includes(scope)) throw fail(403, "AGENT_SCOPE_REQUIRED", "The coding-agent credential lacks the required governance scope.");
    return { kind: "agent", projectId, userId: agent.owner_user_id, agentId: agent.agent_id, agent };
  }

  async function anyReadAuth(req, projectId, scope) {
    const token = req.headers["x-feltus-key"];
    if (typeof token === "string" && token.startsWith("fb_agt_")) return agentAuth(req, projectId, scope);
    return serviceAuth(req, projectId);
  }

  async function withAuthTransaction(auth, callback) {
    return database.withProjectTransaction({
      userId: auth.userId,
      projectId: auth.projectId,
      agentId: auth.agentId || null
    }, async client => {
      if (auth.kind === "agent") {
        await client.query(
          "UPDATE feltus_base.governance_agents SET last_used_at = now(), updated_at = now() WHERE id = $1 AND project_id = $2 AND status = 'active'",
          [auth.agentId, auth.projectId]
        );
      }
      return callback(client);
    });
  }

  async function recordAudit(client, { projectId, agentId = null, intentId = null, decisionId = null, eventType, details = {} }) {
    await client.query(
      `INSERT INTO feltus_base.governance_audit_events(project_id, agent_id, intent_id, decision_id, event_type, details)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [projectId, agentId, intentId, decisionId, eventType, JSON.stringify(details)]
    );
  }

  async function getIntent(client, projectId, intentId, auth) {
    const result = await client.query(
      `SELECT id, project_id, agent_id, requested_components, operation, requested_action, reason,
              metadata, idempotency_key, status, created_at, updated_at
         FROM feltus_base.governance_change_intents
        WHERE id = $1 AND project_id = $2${auth.kind === "agent" ? " AND agent_id = $3" : ""}`,
      auth.kind === "agent" ? [intentId, projectId, auth.agentId] : [intentId, projectId]
    );
    if (!result.rows[0]) throw fail(404, "GOVERNANCE_INTENT_NOT_FOUND", "Change intent not found.");
    return result.rows[0];
  }

  async function handleAgentCollection(req, res, projectId, method) {
    const auth = await serviceAuth(req, projectId);
    if (method === "GET") {
      const result = await withAuthTransaction(auth, client => client.query(
        `SELECT id, project_id, display_name, agent_type, status, key_prefix, scopes,
                created_at, updated_at, last_used_at, revoked_at, expires_at
           FROM feltus_base.governance_agents
          WHERE project_id = $1 ORDER BY created_at DESC`,
        [projectId]
      ));
      return sendJson(res, 200, { agents: result.rows.map(serializeAgent) });
    }

    const body = await readJson(req, { maxBytes: 32 * 1024 });
    const displayName = requiredText(body.displayName ?? body.name, "displayName", 120);
    const agentType = body.agentType ?? body.agent_type;
    if (!AGENT_TYPES.includes(agentType)) throw fail(400, "AGENT_TYPE_INVALID", "agentType is invalid.");
    const scopes = normalizeAgentScopes(body.scopes);
    const expiresAt = expiry(body.expiresAt ?? body.expires_at);
    return withAuthTransaction(auth, async client => {
      const result = await client.query(
        `INSERT INTO feltus_base.governance_agents(project_id, owner_user_id, display_name, agent_type, scopes, expires_at)
         VALUES ($1, $2, $3, $4, $5::text[], $6)
         RETURNING id, project_id, display_name, agent_type, status, key_prefix, scopes,
                   created_at, updated_at, last_used_at, revoked_at, expires_at`,
        [projectId, auth.userId, displayName, agentType, scopes, expiresAt]
      );
      const agent = result.rows[0];
      await recordAudit(client, { projectId, agentId: agent.id, eventType: "agent_registered", details: { agentType, scopes } });
      return sendJson(res, 201, { agent: serializeAgent(agent) });
    });
  }

  async function handleAgentItem(req, res, projectId, agentId, action) {
    const auth = await serviceAuth(req, projectId);
    if (action === "get") {
      const result = await withAuthTransaction(auth, client => client.query(
        `SELECT id, project_id, display_name, agent_type, status, key_prefix, scopes,
                created_at, updated_at, last_used_at, revoked_at, expires_at
           FROM feltus_base.governance_agents WHERE id = $1 AND project_id = $2`,
        [agentId, projectId]
      ));
      if (!result.rows[0]) throw fail(404, "GOVERNANCE_AGENT_NOT_FOUND", "Coding agent not found.");
      return sendJson(res, 200, { agent: serializeAgent(result.rows[0]) });
    }

    if (action === "key") {
      const credential = createAgentCredential({ pepper: agentKeyPepper });
      return withAuthTransaction(auth, async client => {
        const result = await client.query(
          `UPDATE feltus_base.governance_agents
              SET key_prefix = $1, key_hash = $2, status = 'active', revoked_at = NULL, updated_at = now()
            WHERE id = $3 AND project_id = $4
         RETURNING id, project_id, display_name, agent_type, status, key_prefix, scopes,
                   created_at, updated_at, last_used_at, revoked_at, expires_at`,
          [credential.keyPrefix, credential.tokenHash, agentId, projectId]
        );
        if (!result.rows[0]) throw fail(404, "GOVERNANCE_AGENT_NOT_FOUND", "Coding agent not found.");
        await recordAudit(client, { projectId, agentId, eventType: "agent_key_issued", details: { keyPrefix: credential.keyPrefix } });
        return sendJson(res, 201, { agent: serializeAgent(result.rows[0]), credential: credential.token, warning: "Copy this credential now. It cannot be retrieved again." });
      });
    }

    return withAuthTransaction(auth, async client => {
      const result = await client.query(
        `UPDATE feltus_base.governance_agents
            SET status = 'revoked', revoked_at = COALESCE(revoked_at, now()), key_hash = NULL, updated_at = now()
          WHERE id = $1 AND project_id = $2
       RETURNING id, project_id, display_name, agent_type, status, key_prefix, scopes,
                 created_at, updated_at, last_used_at, revoked_at, expires_at`,
        [agentId, projectId]
      );
      if (!result.rows[0]) throw fail(404, "GOVERNANCE_AGENT_NOT_FOUND", "Coding agent not found.");
      await recordAudit(client, { projectId, agentId, eventType: "agent_revoked", details: {} });
      return sendJson(res, 200, { agent: serializeAgent(result.rows[0]) });
    });
  }

  async function handleProtectedComponents(req, res, projectId, method, componentId = null) {
    const auth = await serviceAuth(req, projectId);
    if (method === "GET") {
      const result = await withAuthTransaction(auth, client => client.query(
        `SELECT id, project_id, matcher, matcher_type, protection_level, allowed_operations,
                review_required, rule_metadata, active, created_at, updated_at
           FROM feltus_base.governance_protected_components
          WHERE project_id = $1 AND active = true ORDER BY matcher_type, matcher, id`,
        [projectId]
      ));
      return sendJson(res, 200, { protectedComponents: result.rows.map(serializeComponent) });
    }

    const body = await readJson(req, { maxBytes: 32 * 1024 });
    const input = componentInput(body);
    if (method === "POST") {
      return withAuthTransaction(auth, async client => {
        const result = await client.query(
          `INSERT INTO feltus_base.governance_protected_components
             (project_id, matcher, matcher_type, protection_level, allowed_operations, review_required, rule_metadata)
           VALUES ($1, $2, $3, $4, $5::text[], $6, $7::jsonb)
           RETURNING id, project_id, matcher, matcher_type, protection_level, allowed_operations,
                     review_required, rule_metadata, active, created_at, updated_at`,
          [projectId, input.matcher, input.matcherType, input.protectionLevel, input.allowedOperations, input.reviewRequired, JSON.stringify(input.metadata)]
        );
        await client.query(
          `INSERT INTO feltus_base.governance_policy_state(project_id)
           VALUES ($1) ON CONFLICT (project_id) DO UPDATE SET policy_version = governance_policy_state.policy_version + 1, updated_at = now()`,
          [projectId]
        );
        await recordAudit(client, { projectId, eventType: "policy_changed", details: { operation: "create", componentId: result.rows[0].id } });
        return sendJson(res, 201, { protectedComponent: serializeComponent(result.rows[0]) });
      });
    }

    if (!componentId) throw fail(404, "GOVERNANCE_COMPONENT_NOT_FOUND", "Protected component not found.");
    return withAuthTransaction(auth, async client => {
      const result = await client.query(
        `UPDATE feltus_base.governance_protected_components
            SET matcher = $1, matcher_type = $2, protection_level = $3, allowed_operations = $4::text[],
                review_required = $5, rule_metadata = $6::jsonb, active = true, updated_at = now()
          WHERE id = $7 AND project_id = $8
       RETURNING id, project_id, matcher, matcher_type, protection_level, allowed_operations,
                 review_required, rule_metadata, active, created_at, updated_at`,
        [input.matcher, input.matcherType, input.protectionLevel, input.allowedOperations, input.reviewRequired, JSON.stringify(input.metadata), componentId, projectId]
      );
      if (!result.rows[0]) throw fail(404, "GOVERNANCE_COMPONENT_NOT_FOUND", "Protected component not found.");
      await client.query("UPDATE feltus_base.governance_policy_state SET policy_version = policy_version + 1, updated_at = now() WHERE project_id = $1", [projectId]);
      await recordAudit(client, { projectId, eventType: "policy_changed", details: { operation: "update", componentId } });
      return sendJson(res, 200, { protectedComponent: serializeComponent(result.rows[0]) });
    });
  }

  async function deactivateProtectedComponent(req, res, projectId, componentId) {
    const auth = await serviceAuth(req, projectId);
    return withAuthTransaction(auth, async client => {
      const result = await client.query(
        `UPDATE feltus_base.governance_protected_components
            SET active = false, updated_at = now()
          WHERE id = $1 AND project_id = $2 AND active = true
       RETURNING id, project_id, matcher, matcher_type, protection_level, allowed_operations,
                 review_required, rule_metadata, active, created_at, updated_at`,
        [componentId, projectId]
      );
      if (!result.rows[0]) throw fail(404, "GOVERNANCE_COMPONENT_NOT_FOUND", "Protected component not found.");
      await client.query("UPDATE feltus_base.governance_policy_state SET policy_version = policy_version + 1, updated_at = now() WHERE project_id = $1", [projectId]);
      await recordAudit(client, { projectId, eventType: "policy_changed", details: { operation: "deactivate", componentId } });
      return sendJson(res, 200, { protectedComponent: serializeComponent(result.rows[0]) });
    });
  }

  async function handleBootstrap(req, res, projectId) {
    const auth = await agentAuth(req, projectId, "governance:bootstrap");
    return withAuthTransaction(auth, async client => {
      const policy = await loadPolicy(client, projectId);
      const projectResult = await client.query(
        `SELECT id, name, status, created_at, updated_at
           FROM feltus_base.projects WHERE id = $1`,
        [projectId]
      );
      const project = projectResult.rows[0];
      if (!project) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      await recordAudit(client, { projectId, agentId: auth.agentId, eventType: "bootstrap", details: { policyVersion: policy.policyVersion, governanceFingerprint: policy.fingerprint } });
      return sendJson(res, 200, {
        projectId,
        agentId: auth.agentId,
        agentStatus: auth.agent.status,
        scopes: auth.agent.scopes,
        policyVersion: policy.policyVersion,
        evaluatorVersion: policy.evaluatorVersion,
        governanceFingerprint: policy.fingerprint,
        protectedComponents: policy.components.map(serializeComponent),
        approvedProjectContext: {
          projectId: project.id,
          name: project.name,
          status: project.status,
          createdAt: project.created_at,
          updatedAt: project.updated_at,
          governance: {
            evaluatorVersion: policy.evaluatorVersion,
            policyVersion: policy.policyVersion,
            governanceFingerprint: policy.fingerprint
          }
        },
        governanceCapabilities: [...GOVERNANCE_CAPABILITIES]
      });
    });
  }

  async function handleIntentCollection(req, res, projectId) {
    const auth = await agentAuth(req, projectId, "governance:intent");
    const body = await readJson(req, { maxBytes: 64 * 1024 });
    const requestedComponents = normalizeRequestedComponents(body.files ?? body.components);
    const operation = normalizeOperation(body.operation ?? body.requestedOperation ?? body.requested_operation);
    const reason = requiredText(body.reason, "reason", 4000);
    const requestedAction = optionalText(body.requestedAction ?? body.requested_action, "requestedAction", 2000);
    const metadata = jsonObject(body.metadata, "metadata");
    const idempotencyKey = optionalText(req.headers["idempotency-key"] ?? body.idempotencyKey ?? body.idempotency_key, "idempotencyKey", 200);
    return withAuthTransaction(auth, async client => {
      if (idempotencyKey) {
        const existing = await client.query(
          `SELECT id, project_id, agent_id, requested_components, operation, requested_action, reason,
                  metadata, idempotency_key, status, created_at, updated_at
             FROM feltus_base.governance_change_intents
            WHERE project_id = $1 AND agent_id = $2 AND idempotency_key = $3`,
          [projectId, auth.agentId, idempotencyKey]
        );
        if (existing.rows[0]) return sendJson(res, 200, { intent: serializeIntent(existing.rows[0]), idempotent: true });
      }
      const result = await client.query(
        `INSERT INTO feltus_base.governance_change_intents
           (project_id, agent_id, requested_components, operation, requested_action, reason, metadata, idempotency_key)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7::jsonb, $8)
         RETURNING id, project_id, agent_id, requested_components, operation, requested_action, reason,
                   metadata, idempotency_key, status, created_at, updated_at`,
        [projectId, auth.agentId, JSON.stringify(requestedComponents), operation, requestedAction, reason, JSON.stringify(metadata), idempotencyKey]
      );
      const intent = result.rows[0];
      await recordAudit(client, { projectId, agentId: auth.agentId, intentId: intent.id, eventType: "intent_created", details: { operation, componentCount: requestedComponents.length } });
      return sendJson(res, 201, { intent: serializeIntent(intent) });
    });
  }

  async function handleIntent(req, res, projectId, intentId, action) {
    const auth = await anyReadAuth(req, projectId, action === "validate" ? "governance:validate" : "governance:intent");
    if (action === "get") {
      return withAuthTransaction(auth, async client => {
        const intent = await getIntent(client, projectId, intentId, auth);
        const agentResult = await client.query(
          `SELECT id, project_id, display_name, agent_type, status, key_prefix, scopes,
                  created_at, updated_at, last_used_at, revoked_at, expires_at
             FROM feltus_base.governance_agents WHERE id = $1 AND project_id = $2`,
          [intent.agent_id, projectId]
        );
        const decisions = await client.query(
          `SELECT id, project_id, intent_id, agent_id, decision, reason_codes, matched_rules,
                  policy_version, governance_fingerprint, evaluated_at
             FROM feltus_base.governance_decisions
            WHERE project_id = $1 AND intent_id = $2 ORDER BY evaluated_at DESC LIMIT 1`,
          [projectId, intentId]
        );
        return sendJson(res, 200, {
          intent: { ...serializeIntent(intent), agent: agentResult.rows[0] ? serializeAgent(agentResult.rows[0]) : null },
          decision: decisions.rows[0] ? serializeDecision(decisions.rows[0]) : null
        });
      });
    }

    return withAuthTransaction(auth, async client => {
      const intent = await getIntent(client, projectId, intentId, auth);
      const policy = await loadPolicy(client, projectId);
      const evaluation = evaluateIntent(policy, {
        requestedComponents: intent.requested_components,
        operation: intent.operation,
        requestedAction: intent.requested_action,
        reason: intent.reason
      });
      const decisionResult = await client.query(
        `INSERT INTO feltus_base.governance_decisions
           (project_id, intent_id, agent_id, decision, reason_codes, matched_rules, policy_version, governance_fingerprint)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)
         RETURNING id, project_id, intent_id, agent_id, decision, reason_codes, matched_rules,
                   policy_version, governance_fingerprint, evaluated_at`,
        [projectId, intent.id, intent.agent_id, evaluation.decision, JSON.stringify(evaluation.reasonCodes), JSON.stringify(evaluation.matchedRules), evaluation.policyVersion, evaluation.governanceFingerprint]
      );
      const decision = decisionResult.rows[0];
      const updated = await client.query(
        `UPDATE feltus_base.governance_change_intents SET status = $1, updated_at = now()
          WHERE id = $2 AND project_id = $3
       RETURNING id, project_id, agent_id, requested_components, operation, requested_action, reason,
                 metadata, idempotency_key, status, created_at, updated_at`,
        [evaluation.decision, intent.id, projectId]
      );
      await recordAudit(client, { projectId, agentId: intent.agent_id, intentId: intent.id, decisionId: decision.id, eventType: "intent_validated", details: { policyVersion: evaluation.policyVersion, governanceFingerprint: evaluation.governanceFingerprint, decision: evaluation.decision, reasonCodes: evaluation.reasonCodes } });
      await recordAudit(client, { projectId, agentId: intent.agent_id, intentId: intent.id, decisionId: decision.id, eventType: `intent_${evaluation.decision}`, details: { reasonCodes: evaluation.reasonCodes } });
      return sendJson(res, 200, { intent: serializeIntent(updated.rows[0]), decision: serializeDecision(decision) });
    });
  }

  async function handleManifest(req, res, projectId) {
    const auth = await agentAuth(req, projectId, "governance:manifest");
    return withAuthTransaction(auth, async client => {
      const policy = await loadPolicy(client, projectId);
      return sendJson(res, 200, {
        projectId,
        agentId: auth.agentId,
        capabilities: [...GOVERNANCE_CAPABILITIES],
        policyVersion: policy.policyVersion,
        governanceFingerprint: policy.fingerprint,
        supportedDecisionStates: [...ALLOWED_DECISIONS],
        auditAvailability: "project-admin"
      });
    });
  }

  async function handleAudit(req, res, projectId) {
    const auth = await serviceAuth(req, projectId);
    const limit = Math.min(Math.max(Number.parseInt(urlSearch(req, "limit"), 10) || 50, 1), 200);
    const offset = Math.min(Math.max(Number.parseInt(urlSearch(req, "offset"), 10) || 0, 0), 1000000);
    return withAuthTransaction(auth, async client => {
      const result = await client.query(
        `SELECT id, project_id, agent_id, intent_id, decision_id, event_type, details, occurred_at
           FROM feltus_base.governance_audit_events
          WHERE project_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT $2 OFFSET $3`,
        [projectId, limit, offset]
      );
      return sendJson(res, 200, { events: result.rows, limit, offset });
    });
  }

  async function handleActivity(req, res, projectId, url) {
    const auth = await anyReadAuth(req, projectId, "governance:activity");
    const limit = Math.min(Math.max(Number.parseInt(url.searchParams.get("limit"), 10) || 50, 1), 200);
    const offset = Math.min(Math.max(Number.parseInt(url.searchParams.get("offset"), 10) || 0, 0), 1000000);
    return withAuthTransaction(auth, async client => {
      const values = auth.kind === "agent" ? [projectId, auth.agentId, limit, offset] : [projectId, limit, offset];
      const result = await client.query(
        `SELECT id, project_id, agent_id, intent_id, decision_id, event_type, details, occurred_at
           FROM feltus_base.governance_audit_events
          WHERE project_id = $1${auth.kind === "agent" ? " AND agent_id = $2" : ""}
          ORDER BY occurred_at DESC, id DESC LIMIT $${auth.kind === "agent" ? 3 : 2} OFFSET $${auth.kind === "agent" ? 4 : 3}`,
        values
      );
      return sendJson(res, 200, { events: result.rows, limit, offset });
    });
  }

  function urlSearch(req, key) {
    return req.url ? new URL(req.url, "http://localhost").searchParams.get(key) || "" : "";
  }

  return async function handleGovernanceRoute(req, res, url) {
    const match = PROJECT_ROUTE.exec(url.pathname);
    if (!match) return false;
    const projectId = requireUuid(match[1], "project");
    const subpath = match[2] || "";
    const method = req.method || "GET";

    if (subpath === "agents" && ["GET", "POST"].includes(method)) return handleAgentCollection(req, res, projectId, method);
    const agentMatch = /^agents\/([0-9a-f-]{36})(?:\/(key|revoke))?$/.exec(subpath);
    if (agentMatch && ["GET", "POST"].includes(method)) {
      const agentId = requireUuid(agentMatch[1], "governance agent");
      const action = agentMatch[2] || "get";
      if (action === "get" && method !== "GET") return false;
      if (action !== "get" && method !== "POST") return false;
      return handleAgentItem(req, res, projectId, agentId, action);
    }

    const componentCollection = subpath === "protected-components";
    const componentMatch = /^protected-components\/([0-9a-f-]{36})$/.exec(subpath);
    if (componentCollection && ["GET", "POST"].includes(method)) return handleProtectedComponents(req, res, projectId, method);
    if (componentMatch && method === "PATCH") return handleProtectedComponents(req, res, projectId, method, requireUuid(componentMatch[1], "governance component"));
    if (componentMatch && method === "DELETE") return deactivateProtectedComponent(req, res, projectId, requireUuid(componentMatch[1], "governance component"));

    if (subpath === "bootstrap" && method === "POST") return handleBootstrap(req, res, projectId);
    if (subpath === "change-intents" && method === "POST") return handleIntentCollection(req, res, projectId);
    const intentMatch = /^change-intents\/([0-9a-f-]{36})(?:\/(validate))?$/.exec(subpath);
    if (intentMatch && ["GET", "POST"].includes(method)) {
      const intentId = requireUuid(intentMatch[1], "governance intent");
      const action = intentMatch[2] || "get";
      if (action === "get" && method !== "GET") return false;
      if (action === "validate" && method !== "POST") return false;
      return handleIntent(req, res, projectId, intentId, action);
    }
    if (subpath === "manifest" && method === "GET") return handleManifest(req, res, projectId);
    if (subpath === "audit" && method === "GET") return handleAudit(req, res, projectId);
    if (subpath === "activity" && method === "GET") return handleActivity(req, res, projectId, url);

    if (subpath.startsWith("agents") || subpath.startsWith("protected-components") || subpath.startsWith("bootstrap") || subpath.startsWith("change-intents") || ["manifest", "audit", "activity"].includes(subpath)) {
      return sendJson(res, 405, { error: "Method not allowed.", code: "METHOD_NOT_ALLOWED" });
    }
    return false;
  };
}
