import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { startHarness } from "../support/http-harness.mjs";

test("storage listings are tenant and object-owner scoped with bounded keyset pagination", async () => {
  const harness = await startHarness();
  const { request, account, project } = harness;
  try {
    const owner = await account("storage-list-owner");
    const member = await account("storage-list-member");
    const outsider = await account("storage-list-outsider");
    const currentProject = await project(owner, "Storage listing");
    assert.equal((await request(`/api/projects/${currentProject.id}/members`, {
      method: "POST", token: owner.token, body: { email: member.email, role: "viewer" }
    })).status, 201);
    assert.equal((await request(`/api/projects/${currentProject.id}/storage/buckets`, {
      method: "POST", token: owner.token, body: { name: "files" }
    })).status, 201);

    for (const key of ["folder/a.txt", "folder/b.txt", "other/c.txt"]) {
      const response = await fetch(`${harness.baseUrl}/api/projects/${currentProject.id}/storage/files/${key}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "text/plain" },
        body: `${key}:${crypto.randomUUID()}`
      });
      assert.equal(response.status, 201);
    }

    const first = await request(`/api/projects/${currentProject.id}/storage/files?prefix=folder%2F&limit=1`, { token: owner.token });
    assert.equal(first.status, 200);
    assert.equal(first.payload.objects.length, 1);
    assert.ok(first.payload.next_cursor);
    const second = await request(`/api/projects/${currentProject.id}/storage/files?prefix=folder%2F&limit=1&cursor=${encodeURIComponent(first.payload.next_cursor)}`, { token: owner.token });
    assert.equal(second.status, 200);
    assert.equal(second.payload.objects.length, 1);
    assert.equal(second.payload.next_cursor, null);
    assert.notEqual(first.payload.objects[0].id, second.payload.objects[0].id);

    const viewer = await request(`/api/projects/${currentProject.id}/storage/files`, { token: member.token });
    assert.equal(viewer.status, 200);
    assert.deepEqual(viewer.payload.objects, [], "project viewers cannot list files owned by another member");
    const crossTenant = await request(`/api/projects/${currentProject.id}/storage/files`, { token: outsider.token });
    assert.equal(crossTenant.status, 200);
    assert.deepEqual(crossTenant.payload.objects, [], "cross-tenant listings reveal no project files");
    assert.equal((await request(`/api/projects/${currentProject.id}/storage/files?limit=101`, { token: owner.token })).status, 400);
    assert.equal((await request(`/api/projects/${currentProject.id}/storage/files?prefix=../private`, { token: owner.token })).status, 400);
  } finally {
    await harness.cleanup();
  }
});
