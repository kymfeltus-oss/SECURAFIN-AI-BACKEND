import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAppRealtimeHub, createGeneratedAppAuthHandler, executeDeclarativeAppFunction } from "../../src/compat/feltus/feltus-generated-app-auth.js";

const APP_A = "11111111-1111-4111-8111-111111111111";
const APP_B = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const OWNER_ID = "44444444-4444-4444-8444-444444444444";
const accounts = new Map();
const memberships = new Map();
const registrationIntents = new Set();
const workspaceMemberships = new Set();
const accessTokens = new Map();
const rows = new Map([[APP_A, []], [APP_B, []]]);
let createdMetadata = null;
let createdUserCount = 0;
let sessionCount = 0;
const dataCalls = [];
const realtimeHub = createAppRealtimeHub({ onSubscriberError: error => { throw error; } });
const storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), "feltus-generated-auth-test-"));

function parseQuery(path) {
  return new URL(path, "http://feltus.test").searchParams;
}

async function serviceRequest(path, { method = "GET", body = null } = {}) {
  const url = new URL(path, "http://feltus.test");
  if (url.pathname === "/rest/v1/rpc/feltus_generated_app_auth_configuration") {
    const appId = body.p_app_id;
    return { status: 200, data: {
      application_id: appId,
      active: [APP_A, APP_B].includes(appId),
      enabled: [APP_A, APP_B].includes(appId),
      models: [APP_A, APP_B].includes(appId) ? [{
        id: `model-${appId}`,
        logical_name: "customers",
        physical_table_name: `fm_${appId === APP_A ? "aaaaaaaa" : "bbbbbbbb"}_customers`,
        rls_enabled: true,
        columns: [{ column_name: "name" }, { column_name: "email" }]
      }] : []
    } };
  }
  if (url.pathname === "/rest/v1/feltus_applications") {
    const appId = url.searchParams.get("id")?.replace(/^eq\./, "");
    const selected = [APP_A, APP_B].includes(appId);
    return { status: 200, data: selected ? [{
      id: appId,
      owner_id: OWNER_ID,
      lifecycle_status: "active",
      setup_data: { platform_services: { selected_service_ids: ["data_sign_in"] } }
    }] : [] };
  }
  if (url.pathname === "/rest/v1/feltus_models") {
    const appId = url.searchParams.get("app_id")?.replace(/^eq\./, "");
    return { status: 200, data: appId === APP_A || appId === APP_B ? [{
      id: `model-${appId}`,
      logical_name: "customers",
      physical_table_name: `fm_${appId === APP_A ? "aaaaaaaa" : "bbbbbbbb"}_customers`,
      rls_enabled: true
    }] : [] };
  }
  if (url.pathname === "/rest/v1/feltus_model_columns") {
    return { status: 200, data: [{ column_name: "name" }] };
  }
  if (url.pathname === "/rest/v1/feltus_app_user_memberships" && method === "POST") {
    memberships.set(`${body.app_id}:${body.user_id}`, { ...body, id: "membership-id" });
    return { status: 201, data: null };
  }
  if (url.pathname === "/rest/v1/feltus_app_user_memberships" && method === "DELETE") {
    const appId = url.searchParams.get("app_id")?.replace(/^eq\./, "");
    const userId = url.searchParams.get("user_id")?.replace(/^eq\./, "");
    memberships.delete(`${appId}:${userId}`);
    return { status: 204, data: null };
  }
  if (url.pathname === "/rest/v1/feltus_generated_app_registration_intents" && method === "POST") {
    registrationIntents.add(body.auth_email);
    return { status: 201, data: null };
  }
  if (url.pathname === "/rest/v1/feltus_generated_app_registration_intents" && method === "DELETE") {
    registrationIntents.delete(url.searchParams.get("auth_email")?.replace(/^eq\./, ""));
    return { status: 204, data: null };
  }
  if (url.pathname === "/rest/v1/feltus_app_user_memberships") {
    const appId = url.searchParams.get("app_id")?.replace(/^eq\./, "");
    const userId = url.searchParams.get("user_id")?.replace(/^eq\./, "");
    const email = url.searchParams.get("normalized_identifier")?.replace(/^eq\./, "");
    const row = userId
      ? memberships.get(`${appId}:${userId}`)
      : [...memberships.values()].find(item => item.app_id === appId && item.normalized_identifier === email);
    return { status: 200, data: row?.status === "active" && (!email || row.normalized_identifier === email) ? [row] : [] };
  }
  throw new Error(`Unexpected service request: ${path} ${method}`);
}

async function authRequest(path, { method = "GET", body = null, token = null } = {}) {
  if (path === "/auth/v1/health") return { status: 200, data: { status: "ok" } };
  if (path === "/auth/v1/admin/users" && method === "POST") {
    const email = body.email.toLowerCase();
    if (accounts.has(email)) return { status: 422, data: { msg: "already registered" } };
    if (!registrationIntents.has(email)) workspaceMemberships.add(email);
    createdMetadata = body.app_metadata;
    const account = {
      id: createdUserCount++ === 0 ? USER_ID : "55555555-5555-4555-8555-555555555555",
      email,
      password: body.password,
      app_metadata: body.app_metadata
    };
    accounts.set(email, account);
    registrationIntents.delete(email);
    return { status: 201, data: { id: account.id, email, app_metadata: account.app_metadata } };
  }
  if (path.startsWith("/auth/v1/admin/users/") && method === "DELETE") {
    for (const [email, account] of accounts) if (account.id === path.split("/").at(-1)) accounts.delete(email);
    return { status: 200, data: {} };
  }
  if (path === "/auth/v1/token?grant_type=password" && method === "POST") {
    const account = accounts.get(body.email.toLowerCase());
    if (!account || account.password !== body.password) return { status: 400, data: { msg: "invalid credentials" } };
    const accessToken = `access-${account.id}`;
    accessTokens.set(accessToken, account);
    return { status: 200, data: { user: { id: account.id, email: account.email }, access_token: accessToken, refresh_token: `refresh-${account.id}`, expires_in: 3600 } };
  }
  if (path === "/auth/v1/user") {
    const account = accessTokens.get(token);
    return account ? { status: 200, data: { id: account.id, email: account.email } } : { status: 401, data: {} };
  }
  if (path === "/auth/v1/logout") {
    accessTokens.delete(token);
    return { status: 204, data: null };
  }
  throw new Error(`Unexpected auth request: ${path} ${method}`);
}

const handler = createGeneratedAppAuthHandler({
  readBody: async request => request.body,
  serviceRequest,
  authRequest,
  adminAuthRequest: authRequest,
  prepareApp: async () => ({ status: 200 }),
  dataRequest: async (table, method, options) => {
    const account = accessTokens.get(options.accessToken);
    if (!account) return { status: 401, data: [] };
    const appId = table.includes("aaaaaaaa") ? APP_A : table.includes("bbbbbbbb") ? APP_B : null;
    if (!appId || !memberships.has(`${appId}:${account.id}`)) return { status: 403, data: [] };
    dataCalls.push({ table, method, options });
    const query = new URLSearchParams(String(options.query || "").replace(/^\?/, ""));
    if (query.get("__feltus_app_id") !== `eq.${appId}`) return { status: 403, data: [] };
    if (method === "POST") {
      assert.equal(options.body.__feltus_app_id, appId);
      const saved = { id: `row-${rows.get(appId).length + 1}`, ...options.body, owner_id: account.id };
      rows.get(appId).push(saved);
      return { status: 201, data: [saved] };
    }
    const id = query.get("id")?.replace(/^eq\./, "");
    const visibleRows = rows.get(appId).filter(row => row.owner_id === account.id);
    if (method === "GET") return { status: 200, data: visibleRows.filter(row => !id || row.id === id) };
    if (method === "PATCH") {
      const row = visibleRows.find(item => item.id === id);
      if (!row) return { status: 200, data: [] };
      Object.assign(row, options.body);
      return { status: 200, data: [row] };
    }
    if (method === "DELETE") {
      const index = rows.get(appId).findIndex(item => item.id === id && item.owner_id === account.id);
      if (index >= 0) return { status: 200, data: rows.get(appId).splice(index, 1) };
      return { status: 200, data: [] };
    }
    return { status: 405, data: [] };
  },
  realtimeHub,
  publishChange: change => realtimeHub.publish(change),
  loadAppFunction: async (appId, name) => appId === APP_A && name === "find_customers"
    ? {
        name,
        model_id: `model-${APP_A}`,
        operation: "select",
        columns: ["name"],
        filters: ["name"]
      }
    : null,
  storageRoot,
  readBuffer: async (request, maxBytes) => {
    if (request.buffer.length > maxBytes) throw Object.assign(new Error("Request too large."), { status: 413 });
    return request.buffer;
  },
  isProduction: true,
  randomToken: () => `opaque-generated-app-session-${++sessionCount}`
});

function response() {
  return {
    status: null,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); },
    writes: [],
    events: new Map(),
    write(value) { this.writes.push(String(value)); },
    on(name, callback) { this.events.set(name, callback); },
    end(value) {
      if (!value) this.body = null;
      else {
        try { this.body = JSON.parse(String(value)); }
        catch { this.body = Buffer.from(value); }
      }
    }
  };
}

async function invoke(appId, action, { method = "GET", body = null, buffer = Buffer.alloc(0), cookie = "", headers = {} } = {}) {
  const res = response();
  const pathname = action.startsWith("data/")
    ? `/api/apps/${appId}/auth/${action}`
    : `/api/apps/${appId}/auth/${action}`;
  const request = {
    method,
    headers: { cookie, ...headers },
    body,
    buffer,
    events: new Map(),
    on(name, callback) { this.events.set(name, callback); }
  };
  const handled = await handler(request, res, new URL(`http://feltus.test${pathname}`));
  res.requestEvents = request.events;
  assert.equal(handled, true);
  return res;
}

const email = "generated-user@example.test";
const password = "isolated-test-password-2026";
const registration = await invoke(APP_A, "register", { method: "POST", body: { email: " Generated-User@Example.Test ", password } });
assert.equal(registration.status, 201);
assert.deepEqual(registration.body.user, { id: USER_ID, email });
assert.equal(JSON.stringify(registration.body).includes(password), false);
assert.deepEqual(createdMetadata, { feltus_identity_type: "generated_app", feltus_app_id: APP_A });
assert.equal(memberships.has(`${APP_A}:${USER_ID}`), true);
assert.equal(memberships.has(`${APP_B}:${USER_ID}`), false);
assert.equal(workspaceMemberships.size, 0, "generated-app registration intent prevents FELTUS workspace provisioning");
const appCookie = registration.headers["Set-Cookie"].split(";")[0];

assert.equal((await invoke(APP_A, "login", { method: "POST", body: { email, password: "wrong-password" } })).status, 401);
assert.equal((await invoke(APP_A, "session")).body.authenticated, false);
assert.equal((await invoke(APP_A, "data/customers")).status, 401);
assert.equal((await invoke(APP_A, "realtime?tables=customers")).status, 401);
const appAStream = await invoke(APP_A, "realtime?tables=customers", { cookie: appCookie });
assert.equal(appAStream.status, 200);
assert.match(appAStream.headers["Content-Type"], /text\/event-stream/);
assert.equal((await invoke(APP_A, "realtime?tables=unregistered", { cookie: appCookie })).status, 400);

const protectedWrite = await invoke(APP_A, "data/customers", { method: "POST", cookie: appCookie, body: { name: "Private test record" } });
assert.equal(protectedWrite.status, 201);
assert.match(appAStream.writes.join(""), /"event":"INSERT".*"table":"customers"/);
appAStream.requestEvents.get("close")?.();
assert.equal((await invoke(APP_A, "data/customers", { cookie: appCookie })).body.length, 1);
const filteredGet = await invoke(APP_A, "data/customers?select=name,email&name=ilike.%25private%25&order=name.asc&limit=5&offset=0", { cookie: appCookie });
assert.equal(filteredGet.status, 200);
const getQuery = new URLSearchParams(dataCalls.at(-1).options.query.slice(1));
assert.equal(getQuery.get("__feltus_app_id"), `eq.${APP_A}`, "GET always enforces the active application filter");
assert.equal(getQuery.get("name"), "ilike.%private%");
assert.equal(dataCalls.at(-1).options.accessToken, `access-${USER_ID}`, "model requests use the end-user access token so database RLS is applied");
assert.equal((await invoke(APP_A, "data/customers?unknown=eq.value", { cookie: appCookie })).status, 400);
assert.equal((await invoke(APP_A, "data/customers", { method: "PATCH", cookie: appCookie, body: { name: "No filter" } })).status, 400);
const updated = await invoke(APP_A, "data/customers?id=eq.row-1", {
  method: "PATCH",
  cookie: appCookie,
  body: { name: "Updated", id: "ignored", owner_id: "ignored", created_at: "ignored", __feltus_app_id: "ignored" }
});
assert.equal(updated.status, 200, JSON.stringify(updated.body));
assert.equal(dataCalls.at(-1).options.body.id, undefined, "PATCH strips system fields before forwarding");
assert.equal(dataCalls.at(-1).options.body.__feltus_app_id, undefined);
assert.equal(dataCalls.at(-1).options.prefer, "return=representation");
assert.equal((await invoke(APP_A, "data/customers?id=eq.row-1", { method: "DELETE", cookie: appCookie })).status, 200);
assert.equal(dataCalls.at(-1).method, "DELETE");
assert.equal((await invoke(APP_A, "data/customers?select=secret", { cookie: appCookie })).status, 400);
assert.equal((await invoke(APP_A, "data/customers", {
  method: "POST",
  cookie: appCookie,
  body: { name: "Function result" }
})).status, 201);
const functionResult = await invoke(APP_A, "functions/find_customers", {
  method: "POST",
  cookie: appCookie,
  body: { name: "Function result" }
});
assert.equal(functionResult.status, 200);
assert.equal(functionResult.body.data.length, 1);
assert.equal(dataCalls.at(-1).options.accessToken, `access-${USER_ID}`, "declarative function calls use the end-user token so RLS remains active");
assert.equal(new URLSearchParams(dataCalls.at(-1).options.query.slice(1)).get("name"), "eq.Function result");
assert.equal((await invoke(APP_A, "functions/find_customers", {
  method: "POST",
  cookie: appCookie,
  body: { name: "x", owner_id: USER_ID }
})).status, 400);
assert.equal((await invoke(APP_B, "data/customers", { cookie: appCookie })).status, 401);
const secondAppRegistration = await invoke(APP_B, "register", { method: "POST", body: { email, password } });
assert.equal(secondAppRegistration.status, 201, "the same normalized identifier can register independently in another app");
assert.notEqual(secondAppRegistration.body.user.id, registration.body.user.id, "app identities use separate Auth identities");
const secondAppCookie = secondAppRegistration.headers["Set-Cookie"].split(";")[0];
assert.equal(memberships.has(`${APP_B}:${secondAppRegistration.body.user.id}`), true);
const appBStream = await invoke(APP_B, "realtime?tables=customers", { cookie: secondAppCookie });
assert.equal(appBStream.status, 200);
realtimeHub.publish({
  app_id: APP_A,
  table: "customers",
  physical_table_name: "fm_aaaaaaaa_customers",
  event: "UPDATE",
  old: { id: "row-1" },
  new: { id: "row-1", name: "updated" }
});
assert.doesNotMatch(appBStream.writes.join(""), /"event":"UPDATE"/, "events are isolated by app tenant");
appBStream.requestEvents.get("close")?.();
assert.equal((await invoke(APP_A, "data/customers", { cookie: secondAppCookie })).status, 401);
const appAAfterSecondRegistration = await invoke(APP_A, "data/customers", { method: "POST", cookie: appCookie, body: { name: "second app isolation check" } });
assert.equal(appAAfterSecondRegistration.status, 201, JSON.stringify(appAAfterSecondRegistration.body));

const storageUpload = await invoke(APP_A, "storage/avatars?fileName=profile.png", {
  method: "POST", cookie: appCookie, buffer: Buffer.from("private-avatar"), headers: { "content-type": "image/png" }
});
assert.equal(storageUpload.status, 201);
assert.equal((await invoke(APP_A, "storage/avatars", { cookie: appCookie })).body[0].name, "profile.png");
const anotherUserRegistration = await invoke(APP_A, "register", {
  method: "POST",
  body: { email: "another-user@example.test", password }
});
assert.equal(anotherUserRegistration.status, 201);
const anotherUserCookie = anotherUserRegistration.headers["Set-Cookie"].split(";")[0];
assert.equal((await invoke(APP_A, "storage/avatars", { cookie: anotherUserCookie })).body.length, 0,
  "users in the same app receive isolated private storage directories");
const anotherUserStream = await invoke(APP_A, "realtime?tables=customers", { cookie: anotherUserCookie });
realtimeHub.publish({
  app_id: APP_A,
  table: "customers",
  physical_table_name: "fm_aaaaaaaa_customers",
  event: "UPDATE",
  old: { id: "row-1" },
  new: { id: "row-1", name: "private to another user" }
});
await new Promise(resolve => setImmediate(resolve));
assert.doesNotMatch(anotherUserStream.writes.join(""), /"event":"UPDATE"/,
  "Realtime rechecks row visibility with each subscriber's RLS-scoped access token");
anotherUserStream.requestEvents.get("close")?.();
const storageDownload = await invoke(APP_A, "storage/avatars/profile.png", { cookie: appCookie });
assert.equal(storageDownload.status, 200);
assert.equal(storageDownload.body.toString(), "private-avatar");
assert.equal(storageDownload.headers["X-Content-Type-Options"], "nosniff");
assert.match(storageDownload.headers["Content-Disposition"], /attachment/);
assert.equal((await invoke(APP_A, "storage/avatars?fileName=..%2Fsecret", { method: "POST", cookie: appCookie, buffer: Buffer.from("unsafe") })).status, 400);
assert.equal((await invoke(APP_A, "storage/avatars/%2e%2e%2Fsecret", { cookie: appCookie })).status, 400);
assert.equal((await invoke(APP_B, "storage/avatars", { cookie: secondAppCookie })).body.length, 0, "storage is isolated by app and authenticated user");
const tooLarge = await invoke(APP_A, "storage/avatars?fileName=oversize.bin", {
  method: "POST", cookie: appCookie, buffer: Buffer.alloc(10 * 1024 * 1024 + 1)
});
assert.equal(tooLarge.status, 413);
assert.equal((await invoke(APP_A, "storage/avatars?fileName=profile.png", { method: "DELETE", cookie: appCookie })).status, 200);

const sdkRes = response();
assert.equal(await handler({ method: "GET", headers: {} }, sdkRes, new URL(`http://feltus.test/api/apps/${APP_A}/sdk.js`)), true);
assert.equal(sdkRes.status, 200);
assert.match(sdkRes.headers["Content-Type"], /javascript/);
assert.match(sdkRes.body.toString(), /export const supabase/);
const originalFetch = globalThis.fetch;
const sdkCalls = [];
try {
  globalThis.fetch = async (url, options) => {
    sdkCalls.push({ url: String(url), options });
    return new Response(JSON.stringify([{ id: "sdk-row" }]), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const sdk = await import(`data:text/javascript;base64,${Buffer.from(sdkRes.body).toString("base64")}`);
  const sdkResult = await sdk.default.from("customers").select("name,email").eq("name", "Mira").ilike("email", "%@example.test").order("name", { ascending: false }).range(10, 19);
  assert.equal(sdkResult.data[0].id, "sdk-row");
  assert.match(sdkCalls.at(-1).url, new RegExp(`/api/apps/${APP_A}/auth/data/customers\\?`));
  assert.equal(new URL(sdkCalls.at(-1).url, "http://feltus.test").searchParams.get("offset"), "10");
  assert.equal(new URL(sdkCalls.at(-1).url, "http://feltus.test").searchParams.get("limit"), "10");
  await sdk.default.auth.signInWithPassword({ email, password });
  assert.match(sdkCalls.at(-1).url, /\/auth\/login$/);
  await sdk.default.functions.invoke("find_customers", { body: { name: "Mira" } });
  assert.match(sdkCalls.at(-1).url, new RegExp(`/api/apps/${APP_A}/auth/functions/find_customers`));
  await sdk.default.storage.from("avatars").upload("new.png", new Blob(["img"], { type: "image/png" }));
  assert.match(sdkCalls.at(-1).url, /\/auth\/storage\/avatars\?fileName=new\.png$/);
  assert.equal(sdkCalls.at(-1).options.credentials, "same-origin");
  assert.deepEqual(sdk.default.storage.from("avatars").getPublicUrl("new.png").data, {
    publicUrl: `/api/apps/${APP_A}/auth/storage/avatars/new.png`
  });
} finally {
  globalThis.fetch = originalFetch;
}

let declarativeDeleteCall = null;
await executeDeclarativeAppFunction({
  appId: APP_A,
  definition: { operation: "delete", columns: ["name"], filters: ["id"] },
  model: { physical_table_name: "fm_aaaaaaaa_customers", columns: [{ column_name: "name" }] },
  input: { id: "row-safe" },
  accessToken: "user-scoped-token",
  dataRequest: async (table, method, options) => {
    declarativeDeleteCall = { table, method, options };
    return { status: 200, data: [] };
  }
});
assert.equal(declarativeDeleteCall.method, "DELETE");
assert.equal(new URLSearchParams(declarativeDeleteCall.options.query.slice(1)).get("id"), "eq.row-safe");
assert.equal(declarativeDeleteCall.options.accessToken, "user-scoped-token");
await assert.rejects(executeDeclarativeAppFunction({
  appId: APP_A,
  definition: { operation: "delete", columns: ["name"], filters: ["id"] },
  model: { physical_table_name: "fm_aaaaaaaa_customers", columns: [{ column_name: "name" }] },
  input: {},
  dataRequest: async () => ({ status: 200, data: [] })
}), { status: 400 });

assert.equal(await handler({ method: "GET", headers: {} }, response(), new URL("http://feltus.test/api/apps")), false,
  "generated-app sessions do not intercept FELTUS workspace APIs");
const logout = await invoke(APP_A, "logout", { method: "POST", cookie: appCookie });
assert.equal(logout.status, 200);
assert.equal((await invoke(APP_A, "session", { cookie: appCookie })).body.authenticated, false);
assert.equal((await invoke(APP_A, "data/customers", { cookie: appCookie })).status, 401);
await fs.rm(storageRoot, { recursive: true, force: true });

process.stdout.write("PASS generated-app CRUD, filtered RLS queries, storage isolation, SDK builders, registration/login, cross-app isolation, workspace route separation, and logout revocation\n");
