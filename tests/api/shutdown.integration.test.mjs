import assert from "node:assert/strict";
import test from "node:test";
import { startHarness } from "../support/http-harness.mjs";

// Graceful shutdown must not wait for realtime clients that never disconnect: closing realtime ends every open
// stream with a `shutdown` event, refuses new subscriptions, and lets server.close() complete promptly. The
// SIGTERM path itself is exercised in Linux by tests/release/hosting.release.test.mjs (Windows cannot deliver
// a catchable SIGTERM to another process).
test("shutdown ends open realtime streams so the server can close promptly", async () => {
  const harness = await startHarness();
  try {
    const owner = await harness.account("shutdown");
    const project = await harness.project(owner);
    const model = await harness.request(`/api/projects/${project.id}/models`, {
      method: "POST", token: owner.token, body: { name: "events", columns: [{ name: "label", type: "text", nullable: false }] }
    });
    assert.equal(model.status, 201);
    const streams = [];
    for (let index = 0; index < 3; index++) {
      const response = await fetch(`${harness.baseUrl}/api/projects/${project.id}/realtime?model=events`, { headers: { Authorization: `Bearer ${owner.token}` } });
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      assert.match(first, /event: ready/);
      streams.push(reader);
    }

    const closed = harness.app.closeRealtime();
    assert.equal(closed, 3);
    for (const reader of streams) {
      let text = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      assert.match(text, /event: shutdown\ndata: {"reason":"server_shutdown"}/, "each client is told why its stream ended");
    }
    const refused = await harness.request(`/api/projects/${project.id}/realtime?model=events`, { token: owner.token });
    assert.equal(refused.status, 503);
    assert.equal(refused.payload.code, "REALTIME_UNAVAILABLE");

    const started = performance.now();
    harness.app.server.closeIdleConnections();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server.close() did not complete")), 5000);
      harness.app.server.close(() => { clearTimeout(timer); resolve(); });
      const sweep = setInterval(() => harness.app.server.closeIdleConnections(), 50);
      sweep.unref();
    });
    assert.ok(performance.now() - started < 5000);
  } finally {
    await harness.cleanup();
  }
});
