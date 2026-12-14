import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createFeltusBaseServer } from "../../src/server.js";
import { createMigrationPool } from "../../src/database/pool.js";

const serviceKeyPepper = process.env.BASE_SERVICE_KEY_PEPPER;

async function jsonRequest(baseUrl, pathname, { method = "GET", token = null, key = null, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers["X-Feltus-Key"] = key;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const payload = response.status === 204 ? null : await response.json();
  return { response, payload };
}

function extractToken(url) {
  return new URL(url).searchParams.get("token");
}

test("standalone HTTP auth, data API, scopes, realtime, storage and RLS", async () => {
  assert.ok(typeof serviceKeyPepper === "string" && serviceKeyPepper.length >= 32);
  const emails = new Map();
  const delivery = {
    async sendVerification(message) { emails.set(`verify:${message.to}`, message.url); },
    async sendPasswordReset(message) { emails.set(`reset:${message.to}`, message.url); }
  };
  const storageRoot = path.resolve(".feltus-runtime", `storage-integration-${crypto.randomUUID()}`);
  const temporaryRoot = `${path.resolve(".feltus-runtime")}${path.sep}`;
  assert.ok(storageRoot.startsWith(temporaryRoot), "test storage remains inside the approved temporary runtime directory");
  const app = createFeltusBaseServer({
    emailDelivery: delivery,
    logger: { error() {}, info() {} },
    env: {
      ...process.env,
      BASE_SERVICE_KEY_PEPPER: serviceKeyPepper,
      BASE_STORAGE_ROOT: storageRoot,
      BASE_RATE_LIMIT_NAMESPACE: `server-integration-${crypto.randomUUID()}`
    }
  });
  const admin = createMigrationPool();
  const users = [];
  const projects = [];
  const schemas = [];
  let baseUrl;
  let realtimeAbort;
  let viewerRealtimeAbort;
  try {
    await new Promise((resolve, reject) => {
      app.server.once("error", reject);
      app.server.listen(0, "127.0.0.1", resolve);
    });
    baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    async function signupAndLogin(label) {
      const email = `base-http-${label}-${crypto.randomUUID()}@example.test`;
      const password = `A strong ${crypto.randomUUID()} password!`;
      const signup = await jsonRequest(baseUrl, "/api/auth/signup", { method: "POST", body: { email, password } });
      assert.equal(signup.response.status, 202);
      const verificationToken = extractToken(emails.get(`verify:${email}`));
      assert.match(verificationToken || "", /^[A-Za-z0-9_-]{43}$/);
      const unverifiedLogin = await jsonRequest(baseUrl, "/api/auth/login", { method: "POST", body: { email, password } });
      assert.equal(unverifiedLogin.response.status, 401, "unverified accounts cannot sign in");
      const verify = await jsonRequest(baseUrl, `/api/auth/verify?token=${encodeURIComponent(verificationToken)}`);
      assert.equal(verify.response.status, 200);
      const replayedVerification = await jsonRequest(baseUrl, `/api/auth/verify?token=${encodeURIComponent(verificationToken)}`);
      assert.equal(replayedVerification.response.status, 400, "verification tokens are single-use");
      const login = await jsonRequest(baseUrl, "/api/auth/login", { method: "POST", body: { email, password } });
      assert.equal(login.response.status, 200);
      assert.match(login.payload.session_token, /^[A-Za-z0-9_-]{43}$/);
      users.push({ id: verify.payload.user.id, email, password, token: login.payload.session_token });
      return users.at(-1);
    }

    const owner = await signupAndLogin("owner");
    const otherUser = await signupAndLogin("other");

    const session = await jsonRequest(baseUrl, "/api/auth/session", { token: owner.token });
    assert.equal(session.response.status, 200);
    assert.equal(session.payload.authenticated, true);
    const refresh = await jsonRequest(baseUrl, "/api/auth/refresh", { method: "POST", token: owner.token });
    assert.equal(refresh.response.status, 200);
    const preRefreshSession = await jsonRequest(baseUrl, "/api/auth/session", { token: owner.token });
    assert.equal(preRefreshSession.payload.authenticated, false, "refresh rotates and revokes the previous token");
    owner.token = refresh.payload.session_token;
    const profile = await jsonRequest(baseUrl, "/api/auth/profile", { method: "PATCH", token: owner.token, body: { display_name: "API Owner" } });
    assert.equal(profile.response.status, 200);
    assert.equal(profile.payload.profile.display_name, "API Owner");

    const createdProject = await jsonRequest(baseUrl, "/api/projects", { method: "POST", token: owner.token, body: { name: `HTTP Project ${crypto.randomUUID().slice(0, 8)}` } });
    assert.equal(createdProject.response.status, 201);
    const project = createdProject.payload.project;
    projects.push(project.id);
    schemas.push(`feltus_p_${project.id.replaceAll("-", "")}`);
    const addedMember = await jsonRequest(baseUrl, `/api/projects/${project.id}/members`, {
      method: "POST", token: owner.token, body: { email: otherUser.email, role: "viewer" }
    });
    assert.equal(addedMember.response.status, 201);
    assert.equal(addedMember.payload.member.role, "viewer");
    const memberList = await jsonRequest(baseUrl, `/api/projects/${project.id}/members`, { token: owner.token });
    assert.equal(memberList.payload.members.length, 2);

    const createModel = async (name, columns) => jsonRequest(baseUrl, `/api/projects/${project.id}/models`, {
      method: "POST", token: owner.token, body: { name, columns }
    });
    const categoryResponse = await createModel("categories", [{ name: "name", type: "text", nullable: false }]);
    const recordResponse = await createModel("records", [
      { name: "label", type: "text", nullable: false },
      { name: "category_id", type: "uuid", nullable: true }
    ]);
    assert.equal(categoryResponse.response.status, 201);
    assert.equal(recordResponse.response.status, 201);
    const category = categoryResponse.payload.model;
    const record = recordResponse.payload.model;

    const relationshipResponse = await jsonRequest(baseUrl, `/api/projects/${project.id}/relationships`, {
      method: "POST", token: owner.token,
      body: { source_model_id: record.model_id, source_column: "category_id", target_model_id: category.model_id, relation_type: "many_to_one" }
    });
    assert.equal(relationshipResponse.response.status, 201);

    const insertedCategory = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/categories`, {
      method: "POST", token: owner.token, body: { name: "general" }
    });
    assert.equal(insertedCategory.response.status, 201);
    const categoryId = insertedCategory.payload.data[0].id;
    const insertedRecords = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records`, {
      method: "POST", token: owner.token,
      body: { rows: [
        { label: "matched ' value", category_id: categoryId },
        { label: "other", category_id: null }
      ] }
    });
    assert.equal(insertedRecords.response.status, 201);
    const joined = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records?category_id=eq.${categoryId}&include=category_id&limit=1&order=label.asc`, { token: owner.token });
    assert.equal(joined.response.status, 200);
    assert.equal(joined.payload.data.length, 1);
    assert.equal(joined.payload.data[0].label, "matched ' value");
    assert.equal(joined.payload.data[0].category_id.name, "general");

    viewerRealtimeAbort = new AbortController();
    const viewerRealtime = await fetch(`${baseUrl}/api/projects/${project.id}/realtime?model=records`, {
      headers: { Authorization: `Bearer ${otherUser.token}` }, signal: viewerRealtimeAbort.signal
    });
    assert.equal(viewerRealtime.status, 200, "project members may subscribe to authorized model events");
    viewerRealtimeAbort.abort();
    viewerRealtimeAbort = null;
    realtimeAbort = new AbortController();
    const eventStream = await fetch(`${baseUrl}/api/projects/${project.id}/realtime?model=records`, {
      headers: { Authorization: `Bearer ${owner.token}` }, signal: realtimeAbort.signal
    });
    assert.equal(eventStream.status, 200);
    assert.match(eventStream.headers.get("content-type") || "", /^text\/event-stream/);
    const reader = eventStream.body.getReader();
    const decoder = new TextDecoder();
    let eventStreamText = "";
    async function readUntil(pattern) {
      const timeout = setTimeout(() => realtimeAbort.abort(), 5000);
      try {
        while (!pattern.test(eventStreamText)) {
          const { value, done } = await reader.read();
          if (done) throw new Error("Realtime stream closed before the expected event arrived.");
          eventStreamText += decoder.decode(value, { stream: true });
        }
      } finally {
        clearTimeout(timeout);
      }
    }
    await readUntil(/event: ready/);
    const realtimeInsert = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records`, {
      method: "POST", token: owner.token, body: { label: "realtime event", category_id: categoryId }
    });
    assert.equal(realtimeInsert.response.status, 201);
    await readUntil(/event: postgres_changes[\s\S]*?"event":"insert"[\s\S]*?"label":"realtime event"/);
    realtimeAbort.abort();
    realtimeAbort = null;

    const injection = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records?label=eq.x%27%20OR%201%3D1--`, { token: owner.token });
    assert.equal(injection.response.status, 200);
    assert.equal(injection.payload.data.length, 0, "filter input is data, not SQL syntax");
    const invalidField = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records?label;drop=eq.x`, { token: owner.token });
    assert.equal(invalidField.response.status, 400);

    const otherProjectRead = await jsonRequest(baseUrl, `/api/projects/${project.id}`, { token: otherUser.token });
    assert.equal(otherProjectRead.response.status, 200, "an explicit project member may read project metadata");
    const viewerRows = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records`, { token: otherUser.token });
    assert.equal(viewerRows.response.status, 200);
    assert.equal(viewerRows.payload.data.length, 0, "viewer membership does not bypass per-row ownership RLS");
    const viewerMemberList = await jsonRequest(baseUrl, `/api/projects/${project.id}/members`, { token: otherUser.token });
    assert.equal(viewerMemberList.response.status, 403, "viewers cannot inspect project membership");
    const unauthenticated = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records`);
    assert.equal(unauthenticated.response.status, 401);

    const keyResponse = await jsonRequest(baseUrl, `/api/projects/${project.id}/api-keys`, {
      method: "POST", token: owner.token, body: { key_type: "service", name: "read only", scopes: ["data:read"] }
    });
    assert.equal(keyResponse.response.status, 201);
    const readKey = keyResponse.payload.secret;
    const keyRead = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records`, { key: readKey });
    assert.equal(keyRead.response.status, 200);
    const keyWriteDenied = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records`, { method: "POST", key: readKey, body: { label: "must not insert", category_id: categoryId } });
    assert.equal(keyWriteDenied.response.status, 403, "read scope cannot perform data writes");
    const wrongProjectKey = await jsonRequest(baseUrl, `/api/projects/${crypto.randomUUID()}/data/records`, { key: readKey });
    assert.equal(wrongProjectKey.response.status, 401, "project credentials cannot cross project boundaries");

    const writeKeyResponse = await jsonRequest(baseUrl, `/api/projects/${project.id}/api-keys`, {
      method: "POST", token: owner.token, body: { key_type: "service", name: "write only", scopes: ["data:write"] }
    });
    assert.equal(writeKeyResponse.response.status, 201);
    const writeKey = writeKeyResponse.payload.secret;
    const keyReadDenied = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records`, { key: writeKey });
    assert.equal(keyReadDenied.response.status, 403, "write scope cannot perform data reads");
    const keyWrite = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records`, { method: "POST", key: writeKey, body: { label: "service write", category_id: categoryId } });
    assert.equal(keyWrite.response.status, 201);

    const modelsWithKey = await jsonRequest(baseUrl, `/api/projects/${project.id}/models`, { key: readKey });
    assert.equal(modelsWithKey.response.status, 403, "data scope does not grant schema access");
    const publicKeyResponse = await jsonRequest(baseUrl, `/api/projects/${project.id}/api-keys`, {
      method: "POST", token: owner.token, body: { key_type: "public", name: "schema public", scopes: ["schema:read"] }
    });
    assert.equal(publicKeyResponse.response.status, 201);
    const publicSchema = await jsonRequest(baseUrl, `/api/projects/${project.id}/models`, { key: publicKeyResponse.payload.secret });
    assert.equal(publicSchema.response.status, 200);
    const publicDataDenied = await jsonRequest(baseUrl, `/api/projects/${project.id}/data/records`, { key: publicKeyResponse.payload.secret });
    assert.equal(publicDataDenied.response.status, 403, "public keys cannot act as a project owner on row data");
    const relationships = await jsonRequest(baseUrl, `/api/projects/${project.id}/relationships`, { token: owner.token });
    assert.equal(relationships.response.status, 200);
    assert.equal(relationships.payload.relationships.length, 1);

    const publicBucket = await jsonRequest(baseUrl, `/api/projects/${project.id}/storage/buckets`, {
      method: "POST", token: owner.token,
      body: { name: "public-assets", is_public: true, max_file_bytes: 64, allowed_mime_types: ["text/plain"] }
    });
    const privateBucket = await jsonRequest(baseUrl, `/api/projects/${project.id}/storage/buckets`, {
      method: "POST", token: owner.token,
      body: { name: "private-assets", is_public: false, max_file_bytes: 128, allowed_mime_types: ["text/plain"] }
    });
    assert.equal(publicBucket.response.status, 201);
    assert.equal(privateBucket.response.status, 201);
    const objectPath = (bucket, key) => `/api/projects/${project.id}/storage/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
    const publicKey = "folder/public.txt";
    const publicFile = Buffer.from("public hello");
    const uploadPublic = await fetch(`${baseUrl}${objectPath("public-assets", publicKey)}`, {
      method: "PUT", headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "text/plain" }, body: publicFile
    });
    assert.equal(uploadPublic.status, 201);
    const publicMetadata = await uploadPublic.json();
    assert.equal(publicMetadata.object.sha256, crypto.createHash("sha256").update(publicFile).digest("hex"));
    const publicDownload = await fetch(`${baseUrl}/api/storage/public/${project.id}/public-assets/${publicKey}`);
    assert.equal(publicDownload.status, 200);
    assert.equal(await publicDownload.text(), publicFile.toString());
    const mimeDenied = await fetch(`${baseUrl}${objectPath("public-assets", "folder/bad.png")}`, {
      method: "PUT", headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "image/png" }, body: Buffer.from("png")
    });
    assert.equal(mimeDenied.status, 415, "bucket MIME restrictions are enforced before writing a file");
    const tooLarge = await fetch(`${baseUrl}${objectPath("public-assets", "folder/large.txt")}`, {
      method: "PUT", headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "text/plain" }, body: Buffer.alloc(65, 65)
    });
    assert.equal(tooLarge.status, 413, "bucket size limits are enforced");

    const privateKey = "owner/private.txt";
    const privateFile = Buffer.from("secret local content");
    const uploadPrivate = await fetch(`${baseUrl}${objectPath("private-assets", privateKey)}`, {
      method: "PUT", headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "text/plain" }, body: privateFile
    });
    assert.equal(uploadPrivate.status, 201);
    const privateMetadata = await uploadPrivate.json();
    const privateDownload = await fetch(`${baseUrl}${objectPath("private-assets", privateKey)}`, { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal(privateDownload.status, 200);
    assert.equal(await privateDownload.text(), privateFile.toString());
    const otherPrivateDownload = await fetch(`${baseUrl}${objectPath("private-assets", privateKey)}`, { headers: { Authorization: `Bearer ${otherUser.token}` } });
    assert.equal(otherPrivateDownload.status, 404, "another project member cannot read a private object owned by someone else");
    const viewerUpload = await fetch(`${baseUrl}${objectPath("private-assets", "other/forbidden.txt")}`, {
      method: "PUT", headers: { Authorization: `Bearer ${otherUser.token}`, "Content-Type": "text/plain" }, body: Buffer.from("forbidden")
    });
    const viewerUploadBody = await viewerUpload.text();
    assert.equal(viewerUpload.status, 403, `viewers cannot upload into project buckets; server replied ${viewerUploadBody}`);
    const viewerBucketDelete = await jsonRequest(baseUrl, `/api/projects/${project.id}/storage/buckets/private-assets`, { method: "DELETE", token: otherUser.token });
    assert.equal(viewerBucketDelete.response.status, 403, "viewers cannot delete buckets");
    const signed = await jsonRequest(baseUrl, `/api/projects/${project.id}/storage/signed-url`, {
      method: "POST", token: owner.token, body: { bucket: "private-assets", object_key: privateKey, expires_in_seconds: 60 }
    });
    assert.equal(signed.response.status, 201);
    const signedPath = new URL(signed.payload.signed_url).pathname;
    const signedDownload = await fetch(`${baseUrl}${signedPath}`);
    assert.equal(signedDownload.status, 200);
    assert.equal(await signedDownload.text(), privateFile.toString());
    const signedPrefix = "/api/storage/signed/";
    assert.ok(signedPath.startsWith(signedPrefix));
    const [signedPayload, signedSignature] = signedPath.slice(signedPrefix.length).split(".");
    assert.match(signedSignature, /^[A-Za-z0-9_-]{43}$/);
    const base64urlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const flipFirst = value => `${value[0] === "A" ? "B" : "A"}${value.slice(1)}`;
    const tamperedDownload = await fetch(`${baseUrl}${signedPrefix}${signedPayload}.${flipFirst(signedSignature)}`);
    assert.equal(tamperedDownload.status, 404, "signed file URLs reject a changed signature");
    // The final character of a 32-byte base64url value carries two padding bits that decoders ignore.
    const lastIndex = base64urlAlphabet.indexOf(signedSignature.at(-1));
    const nonCanonicalSignature = `${signedSignature.slice(0, -1)}${base64urlAlphabet[lastIndex ^ 1]}`;
    assert.deepEqual(Buffer.from(nonCanonicalSignature, "base64url"), Buffer.from(signedSignature, "base64url"));
    const nonCanonicalDownload = await fetch(`${baseUrl}${signedPrefix}${signedPayload}.${nonCanonicalSignature}`);
    assert.equal(nonCanonicalDownload.status, 404, "signed file URLs accept only the canonical signature encoding");
    const payloadTampered = await fetch(`${baseUrl}${signedPrefix}${flipFirst(signedPayload)}.${signedSignature}`);
    assert.equal(payloadTampered.status, 404, "signed file URLs reject a changed payload");
    const signingSecret = process.env.BASE_STORAGE_SIGNING_SECRET;
    assert.ok(typeof signingSecret === "string" && signingSecret.length >= 32);
    const expiredPayload = Buffer.from(JSON.stringify({
      v: 1, projectId: project.id, bucketId: privateMetadata.object.bucket_id, objectId: privateMetadata.object.id,
      userId: owner.id, expiresAt: Date.now() - 1000
    })).toString("base64url");
    const expiredSignature = crypto.createHmac("sha256", signingSecret).update(expiredPayload).digest("base64url");
    const expiredDownload = await fetch(`${baseUrl}${signedPrefix}${expiredPayload}.${expiredSignature}`);
    assert.equal(expiredDownload.status, 404, "correctly signed but expired file URLs are rejected");
    const usage = await jsonRequest(baseUrl, `/api/projects/${project.id}/storage/usage`, { token: owner.token });
    assert.equal(usage.response.status, 200);
    assert.equal(usage.payload.usage.object_count, 2);
    assert.equal(Number(usage.payload.usage.bytes_used), publicFile.length + privateFile.length);
    const nonEmptyDelete = await jsonRequest(baseUrl, `/api/projects/${project.id}/storage/buckets/private-assets`, { method: "DELETE", token: owner.token });
    assert.equal(nonEmptyDelete.response.status, 409);
    const deletePrivate = await jsonRequest(baseUrl, objectPath("private-assets", privateKey), { method: "DELETE", token: owner.token });
    assert.equal(deletePrivate.response.status, 200);
    const privateMissing = await fetch(`${baseUrl}${objectPath("private-assets", privateKey)}`, { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal(privateMissing.status, 404);
    const deletePublic = await jsonRequest(baseUrl, objectPath("public-assets", publicKey), { method: "DELETE", token: owner.token });
    assert.equal(deletePublic.response.status, 200);
    const deletePrivateBucket = await jsonRequest(baseUrl, `/api/projects/${project.id}/storage/buckets/private-assets`, { method: "DELETE", token: owner.token });
    assert.equal(deletePrivateBucket.response.status, 200);
    const deletePublicBucket = await jsonRequest(baseUrl, `/api/projects/${project.id}/storage/buckets/public-assets`, { method: "DELETE", token: owner.token });
    assert.equal(deletePublicBucket.response.status, 200);

    const removeOwner = await jsonRequest(baseUrl, `/api/projects/${project.id}/members/${owner.id}`, { method: "DELETE", token: owner.token });
    assert.equal(removeOwner.response.status, 400, "the project owner cannot remove their own membership");
    const removeViewer = await jsonRequest(baseUrl, `/api/projects/${project.id}/members/${otherUser.id}`, { method: "DELETE", token: owner.token });
    assert.equal(removeViewer.response.status, 200);
    const removedMemberRead = await jsonRequest(baseUrl, `/api/projects/${project.id}`, { token: otherUser.token });
    assert.equal(removedMemberRead.response.status, 404, "removing membership immediately revokes project access");

    const recover = await jsonRequest(baseUrl, "/api/auth/recover", { method: "POST", body: { email: owner.email } });
    assert.equal(recover.response.status, 202);
    const resetToken = extractToken(emails.get(`reset:${owner.email}`));
    assert.match(resetToken || "", /^[A-Za-z0-9_-]{43}$/);
    const nextPassword = `A new strong ${crypto.randomUUID()} password!`;
    const reset = await jsonRequest(baseUrl, "/api/auth/password", { method: "POST", body: { token: resetToken, password: nextPassword } });
    assert.equal(reset.response.status, 200);
    const revokedOldSession = await jsonRequest(baseUrl, "/api/auth/session", { token: owner.token });
    assert.equal(revokedOldSession.payload.authenticated, false, "password reset revokes existing sessions");
    const oldPassword = await jsonRequest(baseUrl, "/api/auth/login", { method: "POST", body: { email: owner.email, password: owner.password } });
    assert.equal(oldPassword.response.status, 401);
    const newLogin = await jsonRequest(baseUrl, "/api/auth/login", { method: "POST", body: { email: owner.email, password: nextPassword } });
    assert.equal(newLogin.response.status, 200);
    const logout = await jsonRequest(baseUrl, "/api/auth/logout", { method: "POST", token: newLogin.payload.session_token });
    assert.equal(logout.response.status, 200);
    const loggedOut = await jsonRequest(baseUrl, "/api/auth/session", { token: newLogin.payload.session_token });
    assert.equal(loggedOut.payload.authenticated, false);
  } finally {
    realtimeAbort?.abort();
    viewerRealtimeAbort?.abort();
    if (app.server.listening) await new Promise(resolve => app.server.close(resolve));
    for (const schema of schemas) {
      if (/^feltus_p_[a-f0-9]{32}$/.test(schema)) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    if (projects.length) await admin.query("DELETE FROM feltus_base.projects WHERE id = ANY($1::uuid[])", [projects]).catch(() => {});
    if (users.length) await admin.query("DELETE FROM feltus_base.users WHERE id = ANY($1::uuid[])", [users.map(user => user.id)]).catch(() => {});
    await Promise.all([app.database.close(), app.changefeed.close(), admin.end()]);
    const resolvedStorageRoot = path.resolve(storageRoot);
    if (resolvedStorageRoot.startsWith(temporaryRoot) && resolvedStorageRoot !== path.resolve(".feltus-runtime")) {
      await fs.rm(resolvedStorageRoot, { recursive: true, force: true });
    }
  }
});
