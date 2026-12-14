import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { startHarness } from "../support/http-harness.mjs";

// Real HTTP server + real PostgreSQL (local Compose service). No mocked persistence.

test("data API rejects invalid input with client errors and keeps batch writes atomic", async () => {
  const harness = await startHarness();
  try {
    const { request } = harness;
    const owner = await harness.account("owner");
    const project = await harness.project(owner);
    const model = await request(`/api/projects/${project.id}/models`, {
      method: "POST", token: owner.token,
      body: { name: "items", columns: [
        { name: "title", type: "text", nullable: false },
        { name: "quantity", type: "integer" },
        { name: "ref", type: "uuid" },
        { name: "meta", type: "jsonb" },
        { name: "due", type: "date" }
      ] }
    });
    assert.equal(model.status, 201);
    const items = `/api/projects/${project.id}/data/items`;
    const insert = body => request(items, { method: "POST", token: owner.token, body });

    const rejected = [
      [{ title: "a", quantity: "many" }, "non-numeric integer"],
      [{ quantity: 1 }, "missing NOT NULL field"],
      [{ title: "a", quantity: 99999999999 }, "integer out of range"],
      [{ title: "a", due: "2026-13-45" }, "invalid date"],
      [{ title: "a", ref: "not-a-uuid" }, "invalid uuid"],
      [{ title: { nested: true } }, "object for a text field"],
      [{ title: ["a", "b"] }, "array for a text field"],
      [{ title: "a\u0000b" }, "NUL byte in text"]
    ];
    for (const [body, label] of rejected) {
      const result = await insert(body);
      assert.equal(result.status, 400, `${label} must be a 400, got ${result.status} ${JSON.stringify(result.payload)}`);
      assert.equal(typeof result.payload.code, "string");
      assert.doesNotMatch(JSON.stringify(result.payload), /syntax|relation|column|feltus_p_|postgres/i, `${label} must not leak database details`);
    }

    const batch = await insert({ rows: [{ title: "batch-first" }, { quantity: 2 }] });
    assert.equal(batch.status, 400);
    const afterBatch = await request(`${items}?title=eq.batch-first`, { token: owner.token });
    assert.equal(afterBatch.payload.data.length, 0, "a failing row rolls back the whole batch");

    const badFilter = await request(`${items}?ref=eq.not-a-uuid`, { token: owner.token });
    assert.equal(badFilter.status, 400, "invalid filter values are client errors");
    const badRowId = await request(`${items}?id=${"-".repeat(36)}`, { method: "PATCH", token: owner.token, body: { title: "x" } });
    assert.equal(badRowId.status, 400, "malformed row ids are rejected before reaching SQL");

    const jsonValues = [[1, { b: 2 }], { nested: { x: true } }, "plain string", 42, false];
    for (const meta of jsonValues) {
      const created = await insert({ title: `json-${crypto.randomUUID()}`, meta });
      assert.equal(created.status, 201, `jsonb value ${JSON.stringify(meta)} must be accepted, got ${JSON.stringify(created.payload)}`);
      assert.deepEqual(created.payload.data[0].meta, meta, "jsonb values round-trip unchanged");
      const read = await request(`${items}?id=eq.${created.payload.data[0].id}`, { token: owner.token });
      assert.deepEqual(read.payload.data[0].meta, meta);
    }
    const nullMeta = await insert({ title: "json-null", meta: null });
    assert.equal(nullMeta.status, 201);
    assert.equal(nullMeta.payload.data[0].meta, null);
    const patched = await request(`${items}?id=${nullMeta.payload.data[0].id}`, { method: "PATCH", token: owner.token, body: { meta: ["x", 1] } });
    assert.equal(patched.status, 200);
    assert.deepEqual(patched.payload.data.meta, ["x", 1], "PATCH stores jsonb arrays as JSON");
  } finally {
    await harness.cleanup();
  }
});

test("read-only members and outsiders cannot write storage or rows, enforced by routes and RLS", async () => {
  const harness = await startHarness();
  try {
    const { request, app } = harness;
    const owner = await harness.account("owner");
    const member = await harness.account("member");
    const outsider = await harness.account("outsider");
    const project = await harness.project(owner);
    const setRole = role => request(`/api/projects/${project.id}/members`, { method: "POST", token: owner.token, body: { email: member.email, role } });
    assert.equal((await setRole("editor")).status, 201);

    assert.equal((await request(`/api/projects/${project.id}/models`, {
      method: "POST", token: owner.token, body: { name: "notes", columns: [{ name: "body", type: "text" }] }
    })).status, 201);
    assert.equal((await request(`/api/projects/${project.id}/storage/buckets`, {
      method: "POST", token: owner.token, body: { name: "files", allowed_mime_types: ["text/plain"] }
    })).status, 201);
    const objectUrl = `${harness.baseUrl}/api/projects/${project.id}/storage/files/member/note.txt`;
    const upload = await fetch(objectUrl, { method: "PUT", headers: { Authorization: `Bearer ${member.token}`, "Content-Type": "text/plain" }, body: "member file" });
    assert.equal(upload.status, 201, "editors may upload");
    const uploaded = await upload.json();
    const row = await request(`/api/projects/${project.id}/data/notes`, { method: "POST", token: member.token, body: { body: "member row" } });
    assert.equal(row.status, 201, "editors may insert rows");
    const rowId = row.payload.data[0].id;

    assert.equal((await setRole("viewer")).status, 201, "owner demotes the editor to viewer");
    const viewerDelete = await request(`/api/projects/${project.id}/storage/files/member/note.txt`, { method: "DELETE", token: member.token });
    assert.equal(viewerDelete.status, 403, `viewers cannot delete files, even their own; got ${JSON.stringify(viewerDelete.payload)}`);
    const viewerRead = await fetch(objectUrl, { headers: { Authorization: `Bearer ${member.token}` } });
    assert.equal(viewerRead.status, 200, "viewers keep read access to their own file");
    assert.equal(await viewerRead.text(), "member file");
    const viewerPatch = await request(`/api/projects/${project.id}/data/notes?id=${rowId}`, { method: "PATCH", token: member.token, body: { body: "changed" } });
    assert.ok(viewerPatch.status >= 400, "viewers cannot update rows, even their own");
    const viewerRowDelete = await request(`/api/projects/${project.id}/data/notes?id=${rowId}`, { method: "DELETE", token: member.token });
    assert.ok(viewerRowDelete.status >= 400, "viewers cannot delete rows, even their own");
    const ownerView = await request(`/api/projects/${project.id}/data/notes?id=eq.${rowId}`, { token: owner.token });
    assert.equal(ownerView.payload.data[0].body, "member row", "the row is unchanged");

    // RLS is an independent layer: the same writes fail with direct SQL in the member's tenant context.
    const direct = await app.database.withProjectTransaction({ userId: member.id, projectId: project.id }, async client => ({
      deleted: (await client.query("DELETE FROM feltus_base.storage_objects WHERE id = $1", [uploaded.object.id])).rowCount,
      updated: (await client.query("UPDATE feltus_base.storage_objects SET metadata = '{\"x\":1}'::jsonb WHERE id = $1", [uploaded.object.id])).rowCount
    }));
    assert.deepEqual(direct, { deleted: 0, updated: 0 }, "storage object RLS denies viewer writes");

    const outsiderData = await request(`/api/projects/${project.id}/data/notes`, { token: outsider.token });
    assert.equal(outsiderData.status, 404);
    const outsiderBuckets = await request(`/api/projects/${project.id}/storage/buckets`, { token: outsider.token });
    assert.ok(outsiderBuckets.status === 404 || (outsiderBuckets.status === 200 && outsiderBuckets.payload.buckets.length === 0), "outsiders see no bucket metadata");
    const outsiderCreate = await request(`/api/projects/${project.id}/storage/buckets`, { method: "POST", token: outsider.token, body: { name: "intrude" } });
    assert.ok([403, 404].includes(outsiderCreate.status), "outsiders cannot create buckets");
    const outsiderUpload = await fetch(`${harness.baseUrl}/api/projects/${project.id}/storage/files/x.txt`, { method: "PUT", headers: { Authorization: `Bearer ${outsider.token}`, "Content-Type": "text/plain" }, body: "x" });
    assert.ok([403, 404].includes(outsiderUpload.status), "outsiders cannot upload");
    const outsiderFile = await fetch(objectUrl, { headers: { Authorization: `Bearer ${outsider.token}` } });
    assert.equal(outsiderFile.status, 404);
    const outsiderSigned = await request(`/api/projects/${project.id}/storage/signed-url`, { method: "POST", token: outsider.token, body: { bucket: "files", object_key: "member/note.txt" } });
    assert.equal(outsiderSigned.status, 404);
    const outsiderRealtime = await request(`/api/projects/${project.id}/realtime?model=notes`, { token: outsider.token });
    assert.equal(outsiderRealtime.status, 404);
  } finally {
    await harness.cleanup();
  }
});

test("concurrent writes keep counts exact and unique constraints race-safe", async () => {
  const harness = await startHarness();
  try {
    const { request, app } = harness;
    const owner = await harness.account("owner");
    const member = await harness.account("member");
    const project = await harness.project(owner);
    assert.equal((await request(`/api/projects/${project.id}/models`, {
      method: "POST", token: owner.token, body: { name: "events", columns: [{ name: "seq", type: "integer", nullable: false }] }
    })).status, 201);

    const inserts = await Promise.all(Array.from({ length: 30 }, (_, index) =>
      request(`/api/projects/${project.id}/data/events`, { method: "POST", token: owner.token, body: { seq: index } })
    ));
    assert.deepEqual([...new Set(inserts.map(result => result.status))], [201]);
    const rows = await request(`/api/projects/${project.id}/data/events?limit=500`, { token: owner.token });
    assert.equal(rows.payload.data.length, 30);
    assert.deepEqual(rows.payload.data.map(entry => entry.seq).sort((a, b) => a - b), Array.from({ length: 30 }, (_, index) => index));

    const buckets = await Promise.all(Array.from({ length: 8 }, () =>
      request(`/api/projects/${project.id}/storage/buckets`, { method: "POST", token: owner.token, body: { name: "race" } })
    ));
    const bucketStatuses = buckets.map(result => result.status).sort();
    assert.deepEqual(bucketStatuses, [201, 409, 409, 409, 409, 409, 409, 409], "exactly one concurrent create wins");

    const memberships = await Promise.all(Array.from({ length: 6 }, (_, index) =>
      request(`/api/projects/${project.id}/members`, { method: "POST", token: owner.token, body: { email: member.email, role: index % 2 ? "editor" : "viewer" } })
    ));
    assert.deepEqual([...new Set(memberships.map(result => result.status))], [201]);
    const members = await request(`/api/projects/${project.id}/members`, { token: owner.token });
    assert.equal(members.payload.members.filter(entry => entry.user_id === member.id).length, 1, "concurrent upserts leave one membership");

    assert.equal(app.database.pool.waitingCount, 0, "no requests remain queued for a connection");
  } finally {
    await harness.cleanup();
  }
});

test("realtime streams close when membership or the session is revoked", async () => {
  const harness = await startHarness({ serverOptions: { realtimeReauthorizeMs: 250 } });
  const streams = [];
  try {
    const { request } = harness;
    const owner = await harness.account("owner");
    const admin = await harness.account("admin");
    const viewer = await harness.account("viewer");
    const project = await harness.project(owner);
    for (const [account, role] of [[admin, "admin"], [viewer, "viewer"]]) {
      assert.equal((await request(`/api/projects/${project.id}/members`, { method: "POST", token: owner.token, body: { email: account.email, role } })).status, 201);
    }
    assert.equal((await request(`/api/projects/${project.id}/models`, {
      method: "POST", token: owner.token, body: { name: "feed", columns: [{ name: "label", type: "text" }] }
    })).status, 201);

    async function open(account) {
      const controller = new AbortController();
      const response = await fetch(`${harness.baseUrl}/api/projects/${project.id}/realtime?model=feed`, {
        headers: { Authorization: `Bearer ${account.token}` }, signal: controller.signal
      });
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const stream = { controller, text: "", ended: false };
      stream.done = (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            stream.text += decoder.decode(value, { stream: true });
          }
        } catch { /* aborted */ }
        stream.ended = true;
      })();
      streams.push(stream);
      return stream;
    }
    async function until(condition, label, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    const insert = label => request(`/api/projects/${project.id}/data/feed`, { method: "POST", token: owner.token, body: { label } });

    const adminStream = await open(admin);
    const viewerStream = await open(viewer);
    await until(() => /event: ready/.test(adminStream.text) && /event: ready/.test(viewerStream.text), "ready events");
    assert.equal((await insert("before-revocation")).status, 201);
    await until(() => adminStream.text.includes("before-revocation"), "the admin to receive project events");
    assert.ok(!viewerStream.text.includes("before-revocation"), "viewers only receive their own rows");

    const removal = await request(`/api/projects/${project.id}/members/${admin.id}`, { method: "DELETE", token: owner.token });
    assert.equal(removal.status, 200);
    await until(() => adminStream.ended, "the removed admin's stream to close");
    assert.match(adminStream.text, /event: revoked/);
    assert.equal((await insert("after-revocation")).status, 201);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.ok(!adminStream.text.includes("after-revocation"), "a removed member receives no further events");

    const logout = await request("/api/auth/logout", { method: "POST", token: viewer.token });
    assert.equal(logout.status, 200);
    await until(() => viewerStream.ended, "the logged-out viewer's stream to close");
    assert.match(viewerStream.text, /event: revoked/);
  } finally {
    for (const stream of streams) stream.controller.abort();
    await harness.cleanup();
  }
});
