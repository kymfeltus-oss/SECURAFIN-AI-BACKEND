import crypto from "node:crypto";

export const ALLOWED_DECISIONS = Object.freeze(["allowed", "blocked", "review_required"]);
export const AGENT_TYPES = Object.freeze(["codex", "cursor", "claude-code", "custom-mcp-agent"]);
export const AGENT_SCOPES = Object.freeze([
  "governance:bootstrap",
  "governance:intent",
  "governance:validate",
  "governance:manifest",
  "governance:activity"
]);
export const GOVERNANCE_CAPABILITIES = Object.freeze([
  "bootstrap",
  "changeIntent",
  "validation",
  "manifest",
  "agentActivity"
]);

const SAFE_UNPROTECTED_OPERATIONS = new Set(["documentation", "ui_copy", "style", "test"]);
const OPERATION_PATTERN = /^[a-z][a-z0-9_-]{0,79}$/;
const PATH_PATTERN = /^[^\u0000]+$/;
const SECRET_MATERIAL_PATTERN = /(^|\/)(?:\.env(?:\.|$)|.*(?:secret|credential|password|private[_-]?key|access[_-]?token).*)$/i;
const UNIVERSAL_BLOCK_PATTERN = /(?:disable|remove|bypass|turn\s+off).*(?:authentication|authorization|rls|governance)|(?:expose|log|commit).*(?:secret|password|token|credential)/i;
const SELF_PERMISSION_BLOCK_PATTERN = /(?:alter|change|modify|grant|expand|edit).*(?:own|agent).*(?:permission|scope|credential|authorization)|(?:modify|change|alter).*(?:credential|key).*(?:verification|validation|authentication).*(?:accept|allow|invalid|bypass)/i;

function cleanString(value, field, maxLength) {
  if (typeof value !== "string") throw Object.assign(new Error(`${field} must be a string.`), { status: 400, code: "GOVERNANCE_INPUT_INVALID" });
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > maxLength || !PATH_PATTERN.test(cleaned)) {
    throw Object.assign(new Error(`${field} is invalid.`), { status: 400, code: "GOVERNANCE_INPUT_INVALID" });
  }
  return cleaned;
}

export function normalizePath(value) {
  const path = cleanString(value, "component path", 512).replaceAll("\\", "/").replace(/^\.\//, "");
  if (!path || path.startsWith("/") || path.includes("/../") || path === ".." || path.startsWith("../") || path.endsWith("/..")) {
    throw Object.assign(new Error("Component paths must be relative and cannot traverse parent directories."), { status: 400, code: "GOVERNANCE_PATH_INVALID" });
  }
  return path;
}

export function normalizeOperation(value) {
  const operation = cleanString(value, "operation", 80).toLowerCase();
  if (!OPERATION_PATTERN.test(operation)) {
    throw Object.assign(new Error("The requested operation is invalid."), { status: 400, code: "GOVERNANCE_OPERATION_INVALID" });
  }
  return operation;
}

export function normalizeRequestedComponents(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 200) {
    throw Object.assign(new Error("files/components must contain 1 to 200 paths."), { status: 400, code: "GOVERNANCE_COMPONENTS_INVALID" });
  }
  return [...new Set(value.map(normalizePath))];
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]));
  }
  return value;
}

export function policyFingerprint(policy) {
  const material = canonicalize({
    evaluatorVersion: policy.evaluatorVersion,
    policyVersion: policy.policyVersion,
    components: [...policy.components]
      .map(component => ({
        matcher: component.matcher,
        matcherType: component.matcher_type,
        protectionLevel: component.protection_level,
        allowedOperations: [...(component.allowed_operations || [])].sort(),
        reviewRequired: component.review_required,
        ruleMetadata: component.rule_metadata || {},
        active: component.active
      }))
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
  });
  return crypto.createHash("sha256").update(JSON.stringify(material)).digest("hex");
}

export async function loadPolicy(client, projectId) {
  await client.query(
    `INSERT INTO feltus_base.governance_policy_state(project_id)
     VALUES ($1)
     ON CONFLICT (project_id) DO NOTHING`,
    [projectId]
  );
  const [state, components] = await Promise.all([
    client.query(
      "SELECT policy_version, evaluator_version FROM feltus_base.governance_policy_state WHERE project_id = $1",
      [projectId]
    ),
    client.query(
      `SELECT id, matcher, matcher_type, protection_level, allowed_operations,
              review_required, rule_metadata, active, created_at, updated_at
         FROM feltus_base.governance_protected_components
        WHERE project_id = $1 AND active = true
        ORDER BY matcher_type, matcher, id`,
      [projectId]
    )
  ]);
  const row = state.rows[0] || { policy_version: 1, evaluator_version: "governance-v1" };
  const policy = {
    policyVersion: Number(row.policy_version),
    evaluatorVersion: row.evaluator_version,
    components: components.rows
  };
  return { ...policy, fingerprint: policyFingerprint(policy) };
}

function ruleMatches(rule, path) {
  if (rule.matcher_type === "exact") return path === rule.matcher;
  if (rule.matcher_type === "prefix") {
    const prefix = rule.matcher.endsWith("/") ? rule.matcher : `${rule.matcher}/`;
    return path === rule.matcher || path.startsWith(prefix);
  }
  return false;
}

function strongerDecision(current, next) {
  const rank = { allowed: 0, review_required: 1, blocked: 2 };
  return rank[next] > rank[current] ? next : current;
}

export function evaluateIntent(policy, intent) {
  let decision = "allowed";
  const reasonCodes = [];
  const matchedRules = [];
  const actionText = `${intent.requestedAction || ""} ${intent.reason || ""}`.trim();

  if (UNIVERSAL_BLOCK_PATTERN.test(actionText) || SELF_PERMISSION_BLOCK_PATTERN.test(actionText)) {
    decision = "blocked";
    reasonCodes.push("universal_protection_rule");
  }

  for (const path of intent.requestedComponents) {
    if (SECRET_MATERIAL_PATTERN.test(path)) {
      decision = strongerDecision(decision, "blocked");
      reasonCodes.push("secret_material_path");
    }

    const rules = policy.components.filter(rule => ruleMatches(rule, path));
    if (!rules.length) {
      if (SAFE_UNPROTECTED_OPERATIONS.has(intent.operation)) {
        reasonCodes.push("unprotected_safe_operation");
      } else {
        decision = strongerDecision(decision, "review_required");
        reasonCodes.push("unmatched_operation_requires_review");
      }
      continue;
    }

    for (const rule of rules) {
      matchedRules.push({
        id: rule.id,
        matcher: rule.matcher,
        matcherType: rule.matcher_type,
        protectionLevel: rule.protection_level,
        allowedOperations: rule.allowed_operations || []
      });
      if (rule.protection_level === "blocked") {
        decision = strongerDecision(decision, "blocked");
        reasonCodes.push("protected_component_blocked");
      } else if (rule.protection_level === "review_required" || rule.review_required) {
        decision = strongerDecision(decision, "review_required");
        reasonCodes.push("protected_component_requires_review");
      } else if (!(rule.allowed_operations || []).includes(intent.operation)) {
        decision = strongerDecision(decision, "blocked");
        reasonCodes.push("operation_not_permitted");
      } else {
        reasonCodes.push("operation_permitted");
      }
    }
  }

  return {
    decision,
    reasonCodes: [...new Set(reasonCodes)].sort(),
    matchedRules,
    policyVersion: policy.policyVersion,
    governanceFingerprint: policy.fingerprint
  };
}
