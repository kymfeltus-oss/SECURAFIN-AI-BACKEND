import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createPostgresChangefeed } from "../../src/realtime/pg-changefeed.js";

const projectId = "e8dbb03a-1607-4b11-b758-d6a5c2d6b776";
const ownerId = "ed6b7f1c-495d-4e0d-8a11-7b5d6a1ca1f2";
const secondUserId = "ea330e25-f63d-49fc-99b8-8e96255c3d41";
const adminId = "ab4013cc-4195-42a8-860b-e0bb55b2f3e0";

class FakePostgresClient extends EventEmitter {
  async connect() { this.isConnected = true; }
  async query(sql) { this.listenQuery = sql; return { rows: [] }; }
  async end() { this.isConnected = false; this.emit("end"); }
  notification(payload) { this.emit("notification", { channel: "feltus_base_changes", payload: JSON.stringify(payload) }); }
}

async function waitFor(condition, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for the simulated reconnect.");
}

test("PostgreSQL changefeed filters tenant rows and resumes subscriptions after reconnect", async () => {
  const clients = [];
  const errors = [];
  const feed = createPostgresChangefeed({
    clientFactory() { const client = new FakePostgresClient(); clients.push(client); return client; },
    logger: { error(...args) { errors.push(args); } },
    retryBaseMs: 10,
    maximumRetryMs: 40
  });
  const ownerEvents = [];
  const secondUserEvents = [];
  const adminEvents = [];
  let ownerSubscription;
  let secondSubscription;
  let adminSubscription;
  try {
    ownerSubscription = await feed.subscribe({ projectId, table: "m_records", userId: ownerId, onEvent: event => ownerEvents.push(event) });
    secondSubscription = await feed.subscribe({ projectId, table: "m_records", userId: secondUserId, onEvent: event => secondUserEvents.push(event) });
    adminSubscription = await feed.subscribe({ projectId, table: "m_records", userId: adminId, projectAdmin: true, onEvent: event => adminEvents.push(event) });
    assert.equal(clients.length, 1, "concurrent subscribers share one PostgreSQL listener");
    assert.equal(clients[0].listenQuery, "LISTEN feltus_base_changes");

    clients[0].notification({ projectId, table: "m_records", event: "INSERT", ownerUserId: ownerId, new: { id: "row-a" } });
    assert.equal(ownerEvents.length, 1);
    assert.equal(secondUserEvents.length, 0, "another non-admin cannot receive a different user's row event");
    assert.equal(adminEvents.length, 1, "project admins receive project events");
    clients[0].notification({ projectId: "4b042b55-21f6-45ce-9a68-a30ab26e9341", table: "m_records", event: "INSERT", ownerUserId: ownerId });
    clients[0].notification({ projectId, table: "m_other", event: "INSERT", ownerUserId: ownerId });
    assert.equal(ownerEvents.length, 1, "other projects and tables are discarded");

    clients[0].emit("error", Object.assign(new Error("simulated socket loss"), { code: "ECONNRESET" }));
    await waitFor(() => feed.status().connected && clients.length === 2);
    clients[1].notification({ projectId, table: "m_records", event: "UPDATE", ownerUserId: secondUserId, new: { id: "row-b" } });
    assert.equal(ownerEvents.length, 1);
    assert.equal(secondUserEvents.length, 1);
    assert.equal(adminEvents.length, 2);
    assert.equal(errors.length, 1, "connection recovery reports sanitized errors");
  } finally {
    ownerSubscription?.close();
    secondSubscription?.close();
    adminSubscription?.close();
    await feed.close();
  }
  assert.deepEqual(feed.status(), { connected: false, subscriptions: 0 });
});
