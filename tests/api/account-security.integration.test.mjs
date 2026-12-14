import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { startHarness } from "../support/http-harness.mjs";

// Account pre-hijacking: someone who registers an address first, without access to its inbox, must not be
// able to sign in after the real owner signs up and verifies.
test("a later signup for an unverified address replaces the earlier password and invalidates earlier links", async () => {
  const links = new Map();
  const harness = await startHarness({ serverOptions: { emailDelivery: {
    async sendVerification({ to, url }) { links.set(to, [...(links.get(to) || []), new URL(url).searchParams.get("token")]); },
    async sendPasswordReset() {}
  } } });
  const email = `prehijack-${crypto.randomUUID()}@example.test`;
  try {
    const attackerPassword = `Attacker ${crypto.randomUUID()} password`;
    const ownerPassword = `Owner ${crypto.randomUUID()} password`;
    assert.equal((await harness.request("/api/auth/signup", { method: "POST", body: { email, password: attackerPassword } })).status, 202);
    assert.equal((await harness.request("/api/auth/signup", { method: "POST", body: { email, password: ownerPassword } })).status, 202);
    const [attackerLink, ownerLink] = links.get(email);
    assert.equal((await harness.request(`/api/auth/verify?token=${attackerLink}`)).status, 400, "the earlier verification link is no longer valid");
    assert.equal((await harness.request(`/api/auth/verify?token=${ownerLink}`)).status, 200);
    assert.equal((await harness.request("/api/auth/login", { method: "POST", body: { email, password: attackerPassword } })).status, 401, "the first registrant's password does not sign in");
    assert.equal((await harness.request("/api/auth/login", { method: "POST", body: { email, password: ownerPassword } })).status, 200, "the verifying owner's password signs in");
    // Once verified, further signups change nothing and send no email.
    assert.equal((await harness.request("/api/auth/signup", { method: "POST", body: { email, password: attackerPassword } })).status, 202);
    assert.equal(links.get(email).length, 2);
    assert.equal((await harness.request("/api/auth/login", { method: "POST", body: { email, password: attackerPassword } })).status, 401);
  } finally {
    await harness.admin.query("DELETE FROM feltus_base.users WHERE email = $1", [email]);
    await harness.cleanup();
  }
});
