import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { startHarness } from "../support/http-harness.mjs";

test("authentication rate limits are shared across server instances", async () => {
  const namespace = `shared-${crypto.randomUUID()}`;
  const first = await startHarness({ serverOptions: { env: { BASE_RATE_LIMIT_NAMESPACE: namespace } } });
  let second;
  const addresses = new Set();
  try {
    second = await startHarness({ serverOptions: { env: { BASE_RATE_LIMIT_NAMESPACE: namespace } } });
    first.app.server.on("request", req => addresses.add(req.socket.remoteAddress || "unknown"));
    second.app.server.on("request", req => addresses.add(req.socket.remoteAddress || "unknown"));
    const attempt = (harness, index) => harness.request("/api/auth/login", {
      method: "POST",
      body: { email: `not-a-user-${index}@example.test`, password: "invalid password" }
    });

    for (let index = 0; index < 6; index++) assert.equal((await attempt(first, index)).status, 401);
    for (let index = 6; index < 10; index++) assert.equal((await attempt(second, index)).status, 401);
    const limited = await attempt(first, 10);
    const keyHashes = [...addresses].map(address => crypto.createHmac("sha256", process.env.BASE_SERVICE_KEY_PEPPER)
      .update([namespace, "login", address].join("\0"))
      .digest("hex"));
    const stored = await first.admin.query("SELECT hit_count FROM feltus_base.auth_rate_limits WHERE key_hash = ANY($1::char(64)[])", [keyHashes]);
    assert.equal(limited.status, 429, `the second server observes requests made through the first server (addresses=${[...addresses].join(",")}, buckets=${stored.rows.map(row => row.hit_count).join(",")})`);
    assert.ok(Number(limited.response.headers.get("retry-after")) > 0);
    await first.admin.query("DELETE FROM feltus_base.auth_rate_limits WHERE key_hash = ANY($1::char(64)[])", [keyHashes]);
  } finally {
    const keyHashes = [...addresses].map(address => crypto.createHmac("sha256", process.env.BASE_SERVICE_KEY_PEPPER)
      .update([namespace, "login", address].join("\0"))
      .digest("hex"));
    if (keyHashes.length) await first.admin.query("DELETE FROM feltus_base.auth_rate_limits WHERE key_hash = ANY($1::char(64)[])", [keyHashes]).catch(() => {});
    await second?.cleanup();
    await first.cleanup();
  }
});
