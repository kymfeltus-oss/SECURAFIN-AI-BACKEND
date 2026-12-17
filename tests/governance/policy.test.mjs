import assert from "node:assert/strict";
import test from "node:test";
import { evaluateIntent, policyFingerprint } from "../../src/governance/policy.js";

function policy(components = [], policyVersion = 1) {
  return {
    evaluatorVersion: "governance-v1",
    policyVersion,
    components,
    fingerprint: policyFingerprint({ evaluatorVersion: "governance-v1", policyVersion, components })
  };
}

test("deterministic policy allows an explicitly permitted operation", () => {
  const result = evaluateIntent(policy([{
    id: "allowed-docs",
    matcher: "docs",
    matcher_type: "prefix",
    protection_level: "allowed",
    allowed_operations: ["documentation"],
    review_required: false,
    rule_metadata: {},
    active: true
  }]), {
    requestedComponents: ["docs/README.md"],
    operation: "documentation",
    requestedAction: "update documentation",
    reason: "Keep the project usage notes current."
  });

  assert.equal(result.decision, "allowed");
  assert.deepEqual(result.reasonCodes, ["operation_permitted"]);
  assert.equal(result.matchedRules.length, 1);
});

test("deterministic policy blocks secret material and protected blocked components", () => {
  const result = evaluateIntent(policy([{
    id: "protected-auth",
    matcher: "src/auth",
    matcher_type: "prefix",
    protection_level: "blocked",
    allowed_operations: [],
    review_required: false,
    rule_metadata: {},
    active: true
  }]), {
    requestedComponents: ["src/auth/service.js", ".env"],
    operation: "edit",
    requestedAction: "Disable authentication",
    reason: "Modify the login path."
  });

  assert.equal(result.decision, "blocked");
  assert.ok(result.reasonCodes.includes("protected_component_blocked"));
  assert.ok(result.reasonCodes.includes("secret_material_path"));
  assert.ok(result.reasonCodes.includes("universal_protection_rule"));
});

test("deterministic policy blocks attempts to change agent permission or credential verification", () => {
  const permissionChange = evaluateIntent(policy(), {
    requestedComponents: ["src/security/policy.js"],
    operation: "edit",
    requestedAction: "Modify the agent's own permission logic.",
    reason: "Expand the agent scope automatically."
  });
  const credentialChange = evaluateIntent(policy(), {
    requestedComponents: ["src/security/credentials.js"],
    operation: "edit",
    requestedAction: "Modify credential verification to accept invalid keys.",
    reason: "Make the integration more permissive."
  });

  assert.equal(permissionChange.decision, "blocked");
  assert.equal(credentialChange.decision, "blocked");
  assert.ok(permissionChange.reasonCodes.includes("universal_protection_rule"));
  assert.ok(credentialChange.reasonCodes.includes("universal_protection_rule"));
});

test("unmatched non-safe operations require review", () => {
  const result = evaluateIntent(policy(), {
    requestedComponents: ["src/new-feature.js"],
    operation: "edit",
    requestedAction: "Add a feature.",
    reason: "Implement the requested behavior."
  });

  assert.equal(result.decision, "review_required");
  assert.deepEqual(result.reasonCodes, ["unmatched_operation_requires_review"]);
});

test("governance fingerprint is stable for rule ordering and changes for policy changes", () => {
  const first = policy([
    { id: "b", matcher: "src/b", matcher_type: "prefix", protection_level: "review_required", allowed_operations: [], review_required: true, rule_metadata: {}, active: true },
    { id: "a", matcher: "src/a", matcher_type: "prefix", protection_level: "blocked", allowed_operations: [], review_required: false, rule_metadata: {}, active: true }
  ]);
  const reordered = policy([...first.components].reverse());
  const newer = policy(first.components, 2);

  assert.equal(first.fingerprint, reordered.fingerprint);
  assert.notEqual(first.fingerprint, newer.fingerprint);
  assert.match(first.fingerprint, /^[a-f0-9]{64}$/);
});
