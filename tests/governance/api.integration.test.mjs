import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { hashAgentCredential } from "../../src/security/agent-credentials.js";
import { startHarness } from "../support/http-harness.mjs";

const serviceKeyPepper = process.env.BASE_SERVICE_KEY_PEPPER;
const agentKeyPepper = process.env.BASE_AGENT_KEY_PEPPER || "governance-test-agent-pepper-012345678901234567890123456789";

test("governance credentials, bootstrap, deterministic decisions, audit and project isolation", async () => {
  assert.ok(typeof serviceKeyPepper === "string" && serviceKeyPepper.length >= 32);
  assert.ok(typeof agentKeyPepper === "string" && agentKeyPepper.length >= 32);
  const harness = await startHarness({ serverOptions: { env: { BASE_AGENT_KEY_PEPPER: agentKeyPepper } } });
  try {
    const owner = await harness.account("governance-owner");
    const project = await harness.project(owner, `Governance ${crypto.randomUUID().slice(0, 8)}`);
    const otherProject = await harness.project(owner, `Other ${crypto.randomUUID().slice(0, 8)}`);

    const serviceKeyResponse = await harness.request(`/api/projects/${project.id}/api-keys`, {
      method: "POST",
      token: owner.token,
      body: { key_type: "service", name: "governance test service", scopes: ["project:admin"] }
    });
    assert.equal(serviceKeyResponse.status, 201);
    const serviceKey = serviceKeyResponse.payload.secret;
    assert.match(serviceKey, /^fb_srv_[a-f0-9]{48}$/i);

    const malformedServiceKey = await harness.request(`/api/projects/${project.id}/governance/agents`, { key: "fb_srv_invalid" });
    assert.equal(malformedServiceKey.status, 401);

    const createdAgent = await harness.request(`/api/projects/${project.id}/governance/agents`, {
      method: "POST",
      key: serviceKey,
      body: { displayName: "Governance Test Agent", agentType: "codex" }
    });
    assert.equal(createdAgent.status, 201);
    assert.deepEqual(createdAgent.payload.agent.scopes.sort(), [
      "governance:activity", "governance:bootstrap", "governance:intent", "governance:manifest", "governance:validate"
    ]);
    const agentId = createdAgent.payload.agent.id;

    const issued = await harness.request(`/api/projects/${project.id}/governance/agents/${agentId}/key`, {
      method: "POST",
      key: serviceKey,
      body: {}
    });
    assert.equal(issued.status, 201);
    const agentKey = issued.payload.credential;
    assert.match(agentKey, /^fb_agt_[a-f0-9]{48}$/i);
    assert.equal(issued.payload.agent.keyPrefix, agentKey.slice(0, 15));
    const storedCredential = (await harness.admin.query(
      "SELECT key_hash FROM feltus_base.governance_agents WHERE id = $1",
      [agentId]
    )).rows[0].key_hash;
    assert.match(storedCredential, /^[a-f0-9]{64}$/);
    assert.notEqual(storedCredential, agentKey);
    assert.equal(storedCredential, hashAgentCredential(agentKey, agentKeyPepper));

    const malformedAgentBootstrap = await harness.request(`/api/projects/${project.id}/governance/bootstrap`, { method: "POST", key: "fb_agt_invalid", body: {} });
    assert.equal(malformedAgentBootstrap.status, 401);
    const agentCannotRegister = await harness.request(`/api/projects/${project.id}/governance/agents`, {
      method: "POST", key: agentKey, body: { displayName: "Should Fail", agentType: "codex" }
    });
    assert.equal(agentCannotRegister.status, 401);

    const bootstrap = await harness.request(`/api/projects/${project.id}/governance/bootstrap`, { method: "POST", key: agentKey, body: {} });
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.payload.projectId, project.id);
    assert.equal(bootstrap.payload.agentId, agentId);
    assert.match(bootstrap.payload.governanceFingerprint, /^[a-f0-9]{64}$/);
    assert.equal(bootstrap.payload.policyVersion, 1);
    assert.equal(bootstrap.payload.approvedProjectContext.projectId, project.id);
    assert.equal(bootstrap.payload.approvedProjectContext.name, project.name);
    assert.ok(Array.isArray(bootstrap.payload.protectedComponents));
    assert.ok(bootstrap.payload.governanceCapabilities.includes("validation"));

    const manifest = await harness.request(`/api/projects/${project.id}/governance/manifest`, { key: agentKey });
    assert.equal(manifest.status, 200);
    assert.deepEqual(manifest.payload.supportedDecisionStates, ["allowed", "blocked", "review_required"]);
    assert.equal(manifest.payload.governanceFingerprint, bootstrap.payload.governanceFingerprint);

    const allowedComponent = await harness.request(`/api/projects/${project.id}/governance/protected-components`, {
      method: "POST",
      key: serviceKey,
      body: {
        matcher: "docs",
        matcherType: "prefix",
        protectionLevel: "allowed",
        allowedOperations: ["documentation"],
        reviewRequired: false,
        metadata: { owner: "project-admin" }
      }
    });
    assert.equal(allowedComponent.status, 201);
    const reviewComponent = await harness.request(`/api/projects/${project.id}/governance/protected-components`, {
      method: "POST",
      key: serviceKey,
      body: {
        matcher: "src/web",
        matcherType: "prefix",
        protectionLevel: "review_required",
        allowedOperations: [],
        reviewRequired: true
      }
    });
    assert.equal(reviewComponent.status, 201);
    const blockedComponent = await harness.request(`/api/projects/${project.id}/governance/protected-components`, {
      method: "POST",
      key: serviceKey,
      body: {
        matcher: "src/auth",
        matcherType: "prefix",
        protectionLevel: "blocked",
        allowedOperations: [],
        reviewRequired: false
      }
    });
    assert.equal(blockedComponent.status, 201);

    const refreshedBootstrap = await harness.request(`/api/projects/${project.id}/governance/bootstrap`, { method: "POST", key: agentKey, body: {} });
    assert.equal(refreshedBootstrap.status, 200);
    assert.equal(refreshedBootstrap.payload.policyVersion, 4);
    assert.notEqual(refreshedBootstrap.payload.governanceFingerprint, bootstrap.payload.governanceFingerprint);

    async function createIntent(files, operation, reason, extra = {}) {
      return harness.request(`/api/projects/${project.id}/governance/change-intents`, {
        method: "POST",
        key: agentKey,
        body: { files, operation, reason, ...extra },
      });
    }

    const idempotencyKey = `retry-${crypto.randomUUID()}`;
    const idempotentFirst = await createIntent(["docs/RETRY.md"], "documentation", "Retry-safe intent.", { idempotencyKey });
    const idempotentSecond = await createIntent(["docs/RETRY.md"], "documentation", "Retry-safe intent.", { idempotencyKey });
    assert.equal(idempotentFirst.status, 201);
    assert.equal(idempotentSecond.status, 200);
    assert.equal(idempotentSecond.payload.idempotent, true);
    assert.equal(idempotentSecond.payload.intent.id, idempotentFirst.payload.intent.id);

    const allowedIntent = await createIntent(["docs/README.md"], "documentation", "Keep the usage notes current.");
    assert.equal(allowedIntent.status, 201);
    const allowedValidation = await harness.request(`/api/projects/${project.id}/governance/change-intents/${allowedIntent.payload.intent.id}/validate`, {
      method: "POST", key: agentKey, body: {}
    });
    assert.equal(allowedValidation.status, 200);
    assert.equal(allowedValidation.payload.decision.decision, "allowed");
    const repeatedAllowedValidation = await harness.request(`/api/projects/${project.id}/governance/change-intents/${allowedIntent.payload.intent.id}/validate`, {
      method: "POST", key: agentKey, body: {}
    });
    assert.equal(repeatedAllowedValidation.status, 200);
    assert.equal(repeatedAllowedValidation.payload.decision.decision, "allowed");
    assert.equal(repeatedAllowedValidation.payload.decision.governanceFingerprint, allowedValidation.payload.decision.governanceFingerprint);

    const reviewIntent = await createIntent(["src/web/page.tsx"], "edit", "Update the protected web surface.");
    assert.equal(reviewIntent.status, 201);
    const reviewValidation = await harness.request(`/api/projects/${project.id}/governance/change-intents/${reviewIntent.payload.intent.id}/validate`, {
      method: "POST", key: agentKey, body: {}
    });
    assert.equal(reviewValidation.status, 200);
    assert.equal(reviewValidation.payload.decision.decision, "review_required");

    const blockedIntent = await createIntent(["src/auth/service.js"], "edit", "Change authentication behavior.");
    assert.equal(blockedIntent.status, 201);
    const blockedValidation = await harness.request(`/api/projects/${project.id}/governance/change-intents/${blockedIntent.payload.intent.id}/validate`, {
      method: "POST", key: agentKey, body: {}
    });
    assert.equal(blockedValidation.status, 200);
    assert.equal(blockedValidation.payload.decision.decision, "blocked");

    const secretIntent = await createIntent([".env"], "edit", "Update local configuration.");
    assert.equal(secretIntent.status, 201);
    const secretValidation = await harness.request(`/api/projects/${project.id}/governance/change-intents/${secretIntent.payload.intent.id}/validate`, {
      method: "POST", key: agentKey, body: {}
    });
    assert.equal(secretValidation.status, 200);
    assert.equal(secretValidation.payload.decision.decision, "blocked");

    const intentRead = await harness.request(`/api/projects/${project.id}/governance/change-intents/${allowedIntent.payload.intent.id}`, { key: agentKey });
    assert.equal(intentRead.status, 200);
    assert.equal(intentRead.payload.intent.agent.id, agentId);
    assert.equal(intentRead.payload.decision.decision, "allowed");

    const audit = await harness.request(`/api/projects/${project.id}/governance/audit`, { key: serviceKey });
    assert.equal(audit.status, 200);
    assert.ok(audit.payload.events.some(event => event.event_type === "bootstrap"));
    assert.ok(audit.payload.events.some(event => event.event_type === "intent_allowed"));
    assert.ok(audit.payload.events.some(event => event.event_type === "intent_blocked"));
    const activity = await harness.request(`/api/projects/${project.id}/governance/activity`, { key: agentKey });
    assert.equal(activity.status, 200);
    assert.ok(activity.payload.events.every(event => event.agent_id === agentId));

    const crossProject = await harness.request(`/api/projects/${otherProject.id}/governance/agents`, { key: serviceKey });
    assert.equal(crossProject.status, 401);
    const crossComponents = await harness.request(`/api/projects/${otherProject.id}/governance/protected-components`, { key: serviceKey });
    assert.equal(crossComponents.status, 401);
    const crossAudit = await harness.request(`/api/projects/${otherProject.id}/governance/audit`, { key: serviceKey });
    assert.equal(crossAudit.status, 401);
    const crossIntent = await harness.request(`/api/projects/${otherProject.id}/governance/change-intents/${crypto.randomUUID()}`, { key: agentKey });
    assert.equal(crossIntent.status, 401);
    const crossBootstrap = await harness.request(`/api/projects/${otherProject.id}/governance/bootstrap`, { method: "POST", key: agentKey, body: {} });
    assert.equal(crossBootstrap.status, 401);

    const revoked = await harness.request(`/api/projects/${project.id}/governance/agents/${agentId}/revoke`, {
      method: "POST", key: serviceKey, body: {}
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.payload.agent.status, "revoked");
    const afterRevoke = await harness.request(`/api/projects/${project.id}/governance/manifest`, { key: agentKey });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await harness.cleanup();
  }
});
