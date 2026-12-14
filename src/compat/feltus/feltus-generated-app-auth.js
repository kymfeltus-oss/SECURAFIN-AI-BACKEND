import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MODEL_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const SESSION_TTL_SECONDS = 8 * 60 * 60;
const STORAGE_BUCKET = /^[a-z0-9_-]{1,40}$/;
const SYSTEM_COLUMNS = new Set(["id", "owner_id", "created_at", "__feltus_app_id"]);
const FILTER_OPERATORS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is", "in"]);
const FUNCTION_NAME = /^[a-z][a-z0-9_-]{0,39}$/;

export function createAppRealtimeHub({ onSubscriberError = error => console.error("FELTUS realtime subscriber failed.", error) } = {}) {
  const subscribers = new Set();
  let eventId = 0;
  return {
    subscribe({ appId, tables = null, authorizeChange = null }, listener) {
      if (typeof listener !== "function") throw new TypeError("Realtime subscriptions require a listener.");
      if (authorizeChange !== null && typeof authorizeChange !== "function") {
        throw new TypeError("Realtime subscriber authorization must be a function.");
      }
      const subscriber = { appId, tables: tables ? new Set(tables) : null, authorizeChange, listener, active: true };
      subscribers.add(subscriber);
      return () => {
        subscriber.active = false;
        subscribers.delete(subscriber);
      };
    },
    publish(change) {
      if (!change || typeof change.app_id !== "string" ||
          !/^fm_[0-9a-f]{8}_[a-z][a-z0-9_]{0,39}$/.test(change.physical_table_name || "") ||
          !["INSERT", "UPDATE", "DELETE"].includes(change.event)) {
        throw new TypeError("Realtime changes require an app, registered physical table, and supported event.");
      }
      const event = {
        id: ++eventId,
        event: change.event,
        table: change.table,
        physical_table_name: change.physical_table_name,
        commit_timestamp: change.commit_timestamp || new Date().toISOString(),
        new: change.new || null,
        old: change.old || null,
        visible_to_user_id: change.visible_to_user_id || null
      };
      for (const subscriber of subscribers) {
        if (subscriber.appId === change.app_id &&
            (!subscriber.tables || subscriber.tables.has(change.physical_table_name))) {
          const deliver = () => {
            if (!subscriber.active) return;
            try {
              subscriber.listener(event);
            } catch (error) {
              subscriber.active = false;
              subscribers.delete(subscriber);
              onSubscriberError(error);
            }
          };
          if (subscriber.authorizeChange) {
            let authorized;
            try {
              authorized = subscriber.authorizeChange(event);
            } catch (error) {
              subscriber.active = false;
              subscribers.delete(subscriber);
              onSubscriberError(error);
              continue;
            }
            if (authorized === true) {
              deliver();
            } else {
              Promise.resolve(authorized).then(allowed => {
                if (allowed === true) deliver();
              }).catch(error => {
                subscriber.active = false;
                subscribers.delete(subscriber);
                onSubscriberError(error);
              });
            }
          } else {
            deliver();
          }
        }
      }
      return event;
    }
  };
}

export async function executeDeclarativeAppFunction({ definition, model, input, dataRequest, accessToken = null, appId }) {
  if (!definition || !model || typeof dataRequest !== "function" ||
      !UUID.test(String(appId || "")) || !model.physical_table_name ||
      !/^fm_[0-9a-f]{8}_[a-z][a-z0-9_]{0,39}$/.test(model.physical_table_name)) {
    throw Object.assign(new TypeError("Application function configuration is invalid."), { status: 400 });
  }
  const body = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const modelColumns = new Set((Array.isArray(model.columns) ? model.columns : [])
    .map(column => column.column_name)
    .filter(column => typeof column === "string" && MODEL_NAME.test(column) && !SYSTEM_COLUMNS.has(column)));
  const columns = [...new Set(Array.isArray(definition.columns) ? definition.columns : [])];
  if (!columns.length || columns.some(column => !modelColumns.has(column))) {
    throw Object.assign(new TypeError("Application function fields are invalid."), { status: 400 });
  }
  const filters = [...new Set(Array.isArray(definition.filters) ? definition.filters : [])];
  if (filters.some(column => column !== "id" && !modelColumns.has(column))) {
    throw Object.assign(new TypeError("Application function filters are invalid."), { status: 400 });
  }
  const params = new URLSearchParams({ select: columns.join(","), limit: "100", __feltus_app_id: `eq.${appId}` });
  const inputKeys = Object.keys(body);
  const validScalarFilter = value => value !== null && ["string", "number", "boolean"].includes(typeof value);
  const filtersValid = filters.length > 0 &&
    filters.every(column => Object.hasOwn(body, column) && validScalarFilter(body[column]));
  for (const column of filters) {
    if (Object.hasOwn(body, column) && validScalarFilter(body[column])) {
      params.set(column, `eq.${String(body[column])}`);
    }
  }
  let method;
  let payload = null;
  if (definition.operation === "select") {
    if (!filtersValid || inputKeys.some(key => !filters.includes(key))) {
      throw Object.assign(new TypeError("Function inputs must include exactly the configured filter fields."), { status: 400 });
    }
    method = "GET";
  } else if (definition.operation === "insert") {
    if (filters.length || !inputKeys.length || inputKeys.some(key => !columns.includes(key))) {
      throw Object.assign(new TypeError("Function inputs contain fields outside the configured insert fields."), { status: 400 });
    }
    method = "POST";
    payload = { ...body, __feltus_app_id: appId };
  } else if (definition.operation === "update") {
    if (!filtersValid || inputKeys.some(key => !columns.includes(key) && !filters.includes(key)) ||
        !inputKeys.some(key => columns.includes(key))) {
      throw Object.assign(new TypeError("Function updates require configured fields and all configured filters."), { status: 400 });
    }
    method = "PATCH";
    payload = Object.fromEntries(inputKeys.filter(key => columns.includes(key)).map(key => [key, body[key]]));
  } else if (definition.operation === "delete") {
    if (!filtersValid || inputKeys.some(key => !filters.includes(key))) {
      throw Object.assign(new TypeError("Function deletes require exactly the configured filters."), { status: 400 });
    }
    method = "DELETE";
  } else {
    throw Object.assign(new TypeError("Unsupported declarative function operation."), { status: 400 });
  }
  const query = `?${params}`;

  const result = await dataRequest(model.physical_table_name, method, {
    query,
    body: payload,
    accessToken,
    prefer: "return=representation"
  });
  if (result.status < 200 || result.status >= 300) {
    throw Object.assign(new Error("Application function data access was denied."), {
      status: result.status === 401 ? 401 : result.status === 403 ? 403 : 400
    });
  }
  return Array.isArray(result.data) ? result.data : result.data == null ? [] : [result.data];
}

function safeFileName(value) {
  const name = String(value || "");
  if (!name || name.length > 255 || /[\\/\0]/.test(name) || name === "." || name === ".." || path.basename(name) !== name) return null;
  return name;
}

function sdkSource(appId) {
  const base = `/api/apps/${appId}/auth`;
  return `const base=${JSON.stringify(base)};
async function request(path,options={}){try{const response=await fetch(base+path,{credentials:"same-origin",...options,headers:{...(options.body instanceof Blob?{"Content-Type":options.body.type||"application/octet-stream"}:options.body?{"Content-Type":"application/json"}:{}),...(options.headers||{})}});const data=response.status===204?null:await response.json().catch(()=>null);return {data,error:response.ok?null:(data||{message:"Request failed"}),status:response.status}}catch(error){return {data:null,error,status:0}}}
const auth={signUp:({email,password})=>request("/register",{method:"POST",body:JSON.stringify({email,password})}),signInWithPassword:({email,password})=>request("/login",{method:"POST",body:JSON.stringify({email,password})}),signOut:()=>request("/logout",{method:"POST"}),getSession:async()=>{const r=await request("/session");return {data:{session:r.data?.authenticated?{user:r.data.user}:null},error:r.error}},getUser:async()=>{const r=await request("/session");return {data:{user:r.data?.authenticated?r.data.user:null},error:r.error}}};
const operators=new Set(["eq","neq","gt","gte","lt","lte","like","ilike","is","in"]);
function value(v){if(v===null)return "null";if(typeof v==="object")return JSON.stringify(v);return String(v)}
function queryBuilder(table,kind="select",payload=null,params=[]){let columns="*",method=kind==="insert"?"POST":kind==="update"?"PATCH":kind==="delete"?"DELETE":"GET";const add=(op,col,val)=>{if(!/^[a-z][a-z0-9_]{0,39}$/.test(col)||!operators.has(op))throw new Error("Unsupported filter");params.push([col,op==="in"?"in."+value(val):op+"."+value(val)]);return api};
const api={select(cols="*"){columns=cols;return api},eq:(c,v)=>add("eq",c,v),neq:(c,v)=>add("neq",c,v),gt:(c,v)=>add("gt",c,v),gte:(c,v)=>add("gte",c,v),lt:(c,v)=>add("lt",c,v),lte:(c,v)=>add("lte",c,v),like:(c,v)=>add("like",c,v),ilike:(c,v)=>add("ilike",c,v),is:(c,v)=>add("is",c,v),in:(c,v)=>add("in",c,Array.isArray(v)?"("+v.map(value).join(",")+")":v),order(c,{ascending=true}={}){params.push(["order",c+"."+(ascending?"asc":"desc")]);return api},limit(n){params.push(["limit",String(n)]);return api},range(from,to){params.push(["offset",String(from)],["limit",String(Math.max(0,to-from+1))]);return api},then(resolve,reject){return execute().then(resolve,reject)}};
async function execute(){const q=new URLSearchParams();if(kind==="select")q.set("select",columns);for(const [k,v] of params)q.append(k,v);const r=await request("/data/"+encodeURIComponent(table)+(q.size?"?"+q:""),{method,body:payload===null?undefined:JSON.stringify(payload),headers:method==="POST"||method==="PATCH"||method==="DELETE"?{Prefer:"return=representation"}:{}});return {data:r.data,error:r.error,count:null,status:r.status}}
return api}
const storage={from(bucket){const root="/storage/"+encodeURIComponent(bucket);return {upload:(name,file)=>request(root+"?fileName="+encodeURIComponent(name),{method:"POST",body:file}),list:()=>request(root),getPublicUrl:name=>({data:{publicUrl:base+root+"/"+encodeURIComponent(name)}}),remove:name=>request(root+"?fileName="+encodeURIComponent(name),{method:"DELETE"})}}};
const channels=new Set();
function channel(name){const listeners=[];let source=null;let active=false;const api={on(type,filter,callback){if(type!=="postgres_changes"||typeof callback!=="function")throw new Error("Unsupported realtime subscription");listeners.push({filter,callback});return api},subscribe(){if(active)return api;active=true;const tables=[...new Set(listeners.map(item=>item.filter?.table).filter(Boolean))];source=new EventSource(base+"/realtime?tables="+encodeURIComponent(tables.join(",")),{withCredentials:true});source.onmessage=message=>{let change;try{change=JSON.parse(message.data)}catch{return}for(const item of listeners){if(!item.filter?.table||item.filter.table===change.table)item.callback({eventType:change.event,schema:"public",table:change.table,commit_timestamp:change.commit_timestamp,new:change.new,old:change.old})}};channels.add(api);return api},unsubscribe(){active=false;if(source)source.close();source=null;channels.delete(api);return Promise.resolve("ok")}};return api}
const functions={invoke:async(name,{body={}}={})=>{const r=await request("/functions/"+encodeURIComponent(name),{method:"POST",body:JSON.stringify(body)});return {...r,data:r.data?.data??r.data}}};
export const supabase={auth,storage,functions,channel,from(table){return {select:columns=>queryBuilder(table,"select").select(columns),insert:row=>queryBuilder(table,"insert",row),update:patch=>queryBuilder(table,"update",patch),delete:()=>queryBuilder(table,"delete")}}};
export function createClient(){return supabase}
export default supabase;
`;
}

function send(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(JSON.stringify(payload));
}

function cookieName(appId) {
  return `feltus_app_${appId.replaceAll("-", "")}`;
}

function readCookie(req, name) {
  for (const value of String(req.headers.cookie || "").split(";")) {
    const separator = value.indexOf("=");
    if (separator >= 0 && value.slice(0, separator).trim() === name) {
      return decodeURIComponent(value.slice(separator + 1).trim());
    }
  }
  return null;
}

function setCookie(res, name, value, maxAge, appId, secure) {
  res.setHeader("Set-Cookie", `${name}=${encodeURIComponent(value)}; Path=/api/apps/${appId}/auth; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`);
}

function firstRow(result) {
  return Array.isArray(result?.data) ? result.data[0] || null : result?.data || null;
}

function normalizedEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function createGeneratedAppAuthHandler({
  readBody,
  serviceRequest,
  authRequest,
  adminAuthRequest,
  dataRequest,
  publishChange = null,
  realtimeHub = null,
  storageRoot,
  readBuffer,
  prepareApp,
  isProduction = false,
  allowRegistration = () => true,
  allowLogin = () => true,
  loadAppFunction = null,
  randomToken = () => crypto.randomBytes(32).toString("base64url"),
  now = () => Date.now()
}) {
  const sessions = new Map();

  async function configuredApplication(appId) {
    const result = await serviceRequest("/rest/v1/rpc/feltus_generated_app_auth_configuration", {
      method: "POST",
      body: { p_app_id: appId }
    });
    const configuration = result.data;
    if (result.status < 200 || result.status >= 300 || configuration?.application_id !== appId) {
      return { status: 503, app: null, models: [] };
    }
    if (!configuration.active) return { status: 404, app: null, models: [] };
    if (configuration.enabled !== true) {
      return { status: 409, app: null, models: [] };
    }
    const models = Array.isArray(configuration.models) ? configuration.models : [];
    if (models.some(model => model.rls_enabled !== true)) {
      return { status: 409, app: null, models: [] };
    }
    const authHealth = await authRequest("/auth/v1/health");
    if (authHealth.status < 200 || authHealth.status >= 300) {
      return { status: 503, app: null, models: [] };
    }
    return { status: 200, app: { id: appId }, models };
  }

  async function prepareApplication(appId) {
    if (typeof prepareApp !== "function") return false;
    const result = await prepareApp(appId);
    return result?.status >= 200 && result.status < 300;
  }

  function authIdentifier() {
    return `u-${crypto.randomUUID().replaceAll("-", "")}@generated.feltus.invalid`;
  }

  async function clearRegistrationIntent(appId, authEmail) {
    await serviceRequest(`/rest/v1/feltus_generated_app_registration_intents?app_id=eq.${encodeURIComponent(appId)}&auth_email=eq.${encodeURIComponent(authEmail)}`, {
      method: "DELETE"
    });
  }

  async function membership(appId, userId, email = null) {
    const filters = new URLSearchParams({
      select: "id,user_id,auth_identifier,normalized_identifier,status",
      app_id: `eq.${appId}`,
      user_id: `eq.${userId}`,
      status: "eq.active",
      limit: "1"
    });
    if (email) filters.set("normalized_identifier", `eq.${email}`);
    const result = await serviceRequest(`/rest/v1/feltus_app_user_memberships?${filters}`);
    return result.status >= 200 && result.status < 300 && Array.isArray(result.data) ? result.data[0] || null : null;
  }

  async function membershipByIdentifier(appId, email) {
    const filters = new URLSearchParams({
      select: "user_id,auth_identifier,normalized_identifier,status",
      app_id: `eq.${appId}`,
      normalized_identifier: `eq.${email}`,
      status: "eq.active",
      limit: "1"
    });
    const result = await serviceRequest(`/rest/v1/feltus_app_user_memberships?${filters}`);
    return result.status >= 200 && result.status < 300 && Array.isArray(result.data) ? result.data[0] || null : null;
  }

  async function authUser(accessToken) {
    if (!accessToken) return null;
    const result = await authRequest("/auth/v1/user", { token: accessToken });
    return result.status >= 200 && result.status < 300 && UUID.test(String(result.data?.id || ""))
      ? result.data
      : null;
  }

  async function createSession(appId, authData, email) {
    const token = randomToken();
    sessions.set(token, {
      appId,
      userId: authData.user.id,
      email,
      accessToken: authData.access_token,
      refreshToken: authData.refresh_token,
      expiresAt: now() + Math.max(60, Number(authData.expires_in || 3600)) * 1000,
      cookieExpiresAt: now() + SESSION_TTL_SECONDS * 1000
    });
    return token;
  }

  async function resolveSession(req, appId) {
    const name = cookieName(appId);
    const token = readCookie(req, name);
    const session = token ? sessions.get(token) : null;
    if (!session || session.appId !== appId || session.cookieExpiresAt <= now()) {
      if (token) sessions.delete(token);
      return null;
    }
    if (session.expiresAt <= now() + 60_000) {
      const refreshed = await authRequest("/auth/v1/token?grant_type=refresh_token", {
        method: "POST",
        body: { refresh_token: session.refreshToken }
      });
      if (refreshed.status < 200 || refreshed.status >= 300 ||
          refreshed.data?.user?.id !== session.userId || !refreshed.data?.access_token || !refreshed.data?.refresh_token) {
        sessions.delete(token);
        return null;
      }
      session.accessToken = refreshed.data.access_token;
      session.refreshToken = refreshed.data.refresh_token;
      session.expiresAt = now() + Math.max(60, Number(refreshed.data.expires_in || 3600)) * 1000;
    }
    const user = await authUser(session.accessToken);
    const userMembership = user && user.id === session.userId ? await membership(appId, user.id) : null;
    if (!user || user.id !== session.userId || userMembership?.normalized_identifier !== session.email) {
      sessions.delete(token);
      return null;
    }
    return { token, name, session, user };
  }

  return async function handleGeneratedAppAuth(req, res, url) {
    const sdkMatch = /^\/api\/apps\/([0-9a-f-]{36})\/sdk\.js$/i.exec(url.pathname);
    if (sdkMatch) {
      if (!UUID.test(sdkMatch[1]) || req.method !== "GET") {
        res.setHeader("Allow", "GET");
        send(res, UUID.test(sdkMatch[1]) ? 405 : 400, { error: "Invalid SDK request." });
        return true;
      }
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(sdkSource(sdkMatch[1]));
      return true;
    }
    const functionMatch = /^\/api\/apps\/([0-9a-f-]{36})\/auth\/functions\/([a-z][a-z0-9_-]{0,39})$/i.exec(url.pathname);
    if (functionMatch) {
      const [, appId, functionName] = functionMatch;
      if (!UUID.test(appId) || !FUNCTION_NAME.test(functionName) || req.method !== "POST") {
        res.setHeader("Allow", "POST");
        send(res, req.method === "POST" ? 400 : 405, { error: "Invalid application function request." });
        return true;
      }
      try {
        const configured = await configuredApplication(appId);
        if (!configured.app) {
          send(res, configured.status, { error: "Application sign-in is unavailable right now." });
          return true;
        }
        const currentSession = await resolveSession(req, appId);
        if (!currentSession) {
          send(res, 401, { error: "Sign in to this application first." });
          return true;
        }
        if (typeof loadAppFunction !== "function") {
          send(res, 503, { error: "Application functions are unavailable." });
          return true;
        }
        const definition = await loadAppFunction(appId, functionName);
        if (!definition || definition.name !== functionName) {
          send(res, 404, { error: "Application function not found." });
          return true;
        }
        const model = configured.models.find(item => item.id === definition.model_id);
        if (!model || model.rls_enabled !== true) {
          send(res, 409, { error: "The function's registered data model is unavailable." });
          return true;
        }
        const input = await readBody(req, 16384);
        const rows = await executeDeclarativeAppFunction({
          definition,
          model,
          input,
          dataRequest,
          accessToken: currentSession.session.accessToken,
          appId
        });
        send(res, 200, { data: rows });
      } catch (error) {
        const status = Number.isInteger(error?.status) ? error.status : 502;
        send(res, status, {
          error: status < 500 ? error.message : "Application function could not be completed."
        });
      }
      return true;
    }
    const match = /^\/api\/apps\/([0-9a-f-]{36})\/auth(?:\/(register|login|logout|session|realtime)|\/data\/([a-z][a-z0-9_]{0,39})|\/storage\/([a-z0-9_-]{1,40})(?:\/([^/]+))?)?$/i.exec(url.pathname);
    if (!match) return false;
    const [, appId, namedAction, modelName, bucket, rawFileName] = match;
    const action = namedAction || (modelName ? "data" : bucket ? "storage" : "session");
    if (!UUID.test(appId)) {
      send(res, 400, { error: "A valid application is required." });
      return true;
    }
    const method = String(req.method || "GET").toUpperCase();
    if ((action === "session" && method !== "GET") ||
        (action === "realtime" && method !== "GET") ||
        (action !== "session" && action !== "realtime" && action !== "data" && action !== "storage" && method !== "POST") ||
        (action === "data" && !["GET", "POST", "PATCH", "DELETE"].includes(method)) ||
        (action === "storage" && !["GET", "POST", "DELETE"].includes(method))) {
      res.setHeader("Allow", action === "session" ? "GET" : action === "data" ? "GET, POST, PATCH, DELETE" : action === "storage" ? "GET, POST, DELETE" : "POST");
      send(res, 405, { error: "Method not allowed." });
      return true;
    }
    if (action === "logout") {
      const name = cookieName(appId);
      const token = readCookie(req, name);
      const session = token ? sessions.get(token) : null;
      if (token) sessions.delete(token);
      if (session?.appId === appId) {
        await authRequest("/auth/v1/logout", { method: "POST", token: session.accessToken }).catch(() => {});
      }
      setCookie(res, name, "", 0, appId, isProduction);
      send(res, 200, { authenticated: false });
      return true;
    }
    try {
      const configured = await configuredApplication(appId);
      if (!configured.app) {
        send(res, configured.status, {
          error: configured.status === 409
            ? "Enable Data & Sign-In and privacy protection on every data model first."
            : configured.status === 404 ? "Application not found." : "Application sign-in is unavailable right now."
        });
        return true;
      }

      if (action === "register") {
        if (!await prepareApplication(appId)) {
          send(res, 503, { error: "Application sign-in is unavailable right now." });
          return true;
        }
        const body = await readBody(req, 8192);
        const email = normalizedEmail(body?.email);
        const password = typeof body?.password === "string" ? body.password : "";
        if (!EMAIL.test(email) || email.length > 320 || password.length < 8 || password.length > 1024) {
          send(res, 400, { error: "Enter a valid email and a password of at least 8 characters." });
          return true;
        }
        const authEmail = authIdentifier();
        if (!allowRegistration(req, email, appId)) {
          send(res, 429, { error: "Too many account creation attempts. Try again later." });
          return true;
        }
        const staleBefore = new Date(now() - 10 * 60 * 1000).toISOString();
        await serviceRequest(`/rest/v1/feltus_generated_app_registration_intents?app_id=eq.${encodeURIComponent(appId)}&auth_email=eq.${encodeURIComponent(authEmail)}&created_at=lt.${encodeURIComponent(staleBefore)}`, { method: "DELETE" });
        const intent = await serviceRequest("/rest/v1/feltus_generated_app_registration_intents", {
          method: "POST",
          prefer: "return=minimal",
          body: { app_id: appId, auth_email: authEmail }
        });
        if (intent.status < 200 || intent.status >= 300) {
          send(res, 409, { error: "This account is already being created or is already registered for this app." });
          return true;
        }
        const created = await adminAuthRequest("/auth/v1/admin/users", {
          method: "POST",
          body: {
            email: authEmail,
            password,
            email_confirm: true,
            app_metadata: { feltus_identity_type: "generated_app", feltus_app_id: appId }
          }
        });
        const userId = String(created.data?.id || "");
        if (created.status < 200 || created.status >= 300 || !UUID.test(userId)) {
          await clearRegistrationIntent(appId, authEmail);
          send(res, created.status === 422 || created.status === 409 ? 409 : 400, { error: "This account could not be created. Check the details or sign in instead." });
          return true;
        }
        const linked = await serviceRequest("/rest/v1/feltus_app_user_memberships", {
          method: "POST",
          prefer: "return=minimal",
          body: { app_id: appId, user_id: userId, auth_identifier: authEmail, normalized_identifier: email, status: "active" }
        });
        if (linked.status < 200 || linked.status >= 300) {
          await clearRegistrationIntent(appId, authEmail);
          await adminAuthRequest(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, { method: "DELETE" }).catch(() => {});
          send(res, 409, { error: "This account could not be connected to the application." });
          return true;
        }
        const authenticated = await authRequest("/auth/v1/token?grant_type=password", {
          method: "POST",
          body: { email: authEmail, password }
        });
        if (authenticated.status < 200 || authenticated.status >= 300 || authenticated.data?.user?.id !== userId) {
          await clearRegistrationIntent(appId, authEmail);
          await serviceRequest(`/rest/v1/feltus_app_user_memberships?app_id=eq.${encodeURIComponent(appId)}&user_id=eq.${encodeURIComponent(userId)}`, { method: "DELETE" });
          await adminAuthRequest(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, { method: "DELETE" }).catch(() => {});
          send(res, 503, { error: "The account was created but sign-in could not be started." });
          return true;
        }
        await clearRegistrationIntent(appId, authEmail);
        const sessionToken = await createSession(appId, authenticated.data, email);
        setCookie(res, cookieName(appId), sessionToken, SESSION_TTL_SECONDS, appId, isProduction);
        send(res, 201, { authenticated: true, user: { id: userId, email } });
        return true;
      }

      if (action === "login") {
        if (!await prepareApplication(appId)) {
          send(res, 503, { error: "Application sign-in is unavailable right now." });
          return true;
        }
        const body = await readBody(req, 8192);
        const email = normalizedEmail(body?.email);
        const password = typeof body?.password === "string" ? body.password : "";
        if (!EMAIL.test(email) || !password || password.length > 1024) {
          send(res, 400, { error: "Enter a valid email and password." });
          return true;
        }
        if (!allowLogin(req, email, appId)) {
          send(res, 429, { error: "Too many sign-in attempts. Try again later." });
          return true;
        }
        const appMembership = await membershipByIdentifier(appId, email);
        if (!appMembership || typeof appMembership.auth_identifier !== "string" ||
            !appMembership.auth_identifier.endsWith("@generated.feltus.invalid")) {
          send(res, 401, { error: "Sign-in failed. Check your credentials or account." });
          return true;
        }
        const authenticated = await authRequest("/auth/v1/token?grant_type=password", {
          method: "POST",
          body: { email: appMembership.auth_identifier, password }
        });
        const user = authenticated.data?.user;
        if (authenticated.status < 200 || authenticated.status >= 300 || !UUID.test(String(user?.id || "")) ||
            user.id !== appMembership.user_id || !authenticated.data?.refresh_token) {
          if (authenticated.data?.access_token) {
            await authRequest("/auth/v1/logout", { method: "POST", token: authenticated.data.access_token }).catch(() => {});
          }
          send(res, 401, { error: "Sign-in failed. Check your credentials or account." });
          return true;
        }
        const sessionToken = await createSession(appId, authenticated.data, email);
        setCookie(res, cookieName(appId), sessionToken, SESSION_TTL_SECONDS, appId, isProduction);
        send(res, 200, { authenticated: true, user: { id: user.id, email } });
        return true;
      }

      const currentSession = await resolveSession(req, appId);
      if (action === "session") {
        send(res, 200, currentSession
          ? { authenticated: true, user: { id: currentSession.user.id, email: currentSession.session.email } }
          : { authenticated: false });
        return true;
      }
      if (!currentSession) {
        send(res, 401, { error: "Application sign-in is required." });
        return true;
      }
      if (action === "realtime") {
        if (!realtimeHub || typeof req.on !== "function" || typeof res.write !== "function") {
          send(res, 503, { error: "Application realtime is unavailable." });
          return true;
        }
        const configured = await configuredApplication(appId);
        if (configured.status !== 200) {
          send(res, configured.status, { error: "Application realtime is unavailable." });
          return true;
        }
        const requestedTables = String(url.searchParams.get("tables") || "").split(",").filter(Boolean);
        const modelByName = new Map(configured.models.map(model => [model.logical_name, model]));
        if (!requestedTables.length || requestedTables.some(name => !modelByName.has(name))) {
          send(res, 400, { error: "Choose one or more registered application tables." });
          return true;
        }
        const physicalTables = requestedTables.map(name => modelByName.get(name).physical_table_name);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-store",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff"
        });
        res.write("retry: 3000\n\n");
        const unsubscribe = realtimeHub.subscribe({
          appId,
          tables: physicalTables,
          authorizeChange: event => {
            if (event.visible_to_user_id === currentSession.user.id) return true;
            const rowId = event.new?.id || event.old?.id;
            if (!rowId) return false;
            return dataRequest(event.physical_table_name, "GET", {
              query: `?select=id&id=eq.${encodeURIComponent(rowId)}&__feltus_app_id=eq.${appId}`,
              accessToken: currentSession.session.accessToken
            }).then(scoped => scoped.status >= 200 && scoped.status < 300 &&
              Array.isArray(scoped.data) && scoped.data.some(row => row.id === rowId));
          }
        }, event => {
          const model = configured.models.find(item => item.physical_table_name === event.physical_table_name);
          if (!model) return;
          const payload = {
            event: event.event,
            table: model.logical_name,
            commit_timestamp: event.commit_timestamp,
            new: event.new,
            old: event.old
          };
          res.write(`id: ${event.id}\ndata: ${JSON.stringify(payload)}\n\n`);
        });
        const heartbeat = setInterval(async () => {
          const refreshed = await resolveSession(req, appId);
          if (!refreshed) {
            res.write("event: auth_error\ndata: {}\n\n");
            clearInterval(heartbeat);
            unsubscribe();
            res.end();
            return;
          }
          res.write(": keep-alive\n\n");
        }, 15000);
        heartbeat.unref?.();
        const close = () => {
          clearInterval(heartbeat);
          unsubscribe();
        };
        req.on("close", close);
        res.on?.("close", close);
        return true;
      }
      if (action === "data") {
        if (!MODEL_NAME.test(modelName)) {
          send(res, 400, { error: "Choose a valid application data model." });
          return true;
        }
        const model = configured.models.find(item => item.logical_name === modelName) || null;
        if (!model || model.rls_enabled !== true || !/^fm_[0-9a-f]{8}_[a-z][a-z0-9_]{0,39}$/.test(model.physical_table_name || "")) {
          send(res, 404, { error: "Application data model not found." });
          return true;
        }
        const allowed = new Set([
          "id", "owner_id", "created_at",
          ...(Array.isArray(model.columns) ? model.columns.map(field => field.column_name) : [])
        ]);
        const params = new URLSearchParams();
        let hasFilter = false;
        const safeSelect = value => {
          if (value === "*") return "*";
          const columns = String(value || "").split(",").map(item => item.trim());
          if (!columns.length || columns.some(column => !allowed.has(column))) return null;
          return columns.join(",");
        };
        for (const [key, value] of url.searchParams) {
          if (key === "select") {
            const selected = safeSelect(value);
            if (!selected) {
              send(res, 400, { error: "Column selection includes a field outside this data model." });
              return true;
            }
            params.set(key, selected);
          } else if (key === "order") {
            const orders = value.split(",").map(order => {
              const [column, direction = "asc"] = order.trim().split(".");
              return allowed.has(column) && ["asc", "desc"].includes(direction.toLowerCase())
                ? `${column}.${direction.toLowerCase()}`
                : null;
            });
            if (orders.some(order => !order)) {
              send(res, 400, { error: "Ordering must use registered columns and asc or desc." });
              return true;
            }
            params.set(key, orders.join(","));
          } else if (["limit", "offset"].includes(key)) {
            if (!/^\d+$/.test(value) || Number(value) > (key === "limit" ? 1000 : 1_000_000)) {
              send(res, 400, { error: "Pagination values are outside the allowed range." });
              return true;
            }
            params.set(key, value);
          } else {
            const filter = /^([a-z][a-z0-9_]{0,39})$/.test(key) && allowed.has(key)
              ? /^([a-z]+)\.(.*)$/s.exec(value)
              : null;
            if (!filter || !FILTER_OPERATORS.has(filter[1]) || filter[2].length > 1000 || /[\0\r\n]/.test(filter[2])) {
              send(res, 400, { error: "A filter uses an unsupported field or operator." });
              return true;
            }
            if (filter[1] === "in" && !/^\([^()]*\)$/.test(filter[2])) {
              send(res, 400, { error: "The in filter must use a parenthesized value list." });
              return true;
            }
            hasFilter = true;
            params.append(key, value);
          }
        }
        params.set("__feltus_app_id", `eq.${appId}`);
        if (method === "GET") {
          if (!params.has("select")) params.set("select", "*");
          if (!params.has("limit")) params.set("limit", "100");
          const result = await dataRequest(model.physical_table_name, "GET", {
            query: `?${params}`,
            accessToken: currentSession.session.accessToken
          });
          if (result.status < 200 || result.status >= 300) {
            send(res, result.status === 401 ? 401 : 403, { error: "Application data could not be read." });
          } else send(res, 200, Array.isArray(result.data) ? result.data : []);
          return true;
        }
        let previousRows = [];
        if (method === "PATCH" || method === "DELETE") {
          const previousParams = new URLSearchParams(params);
          previousParams.set("select", "*");
          const previous = await dataRequest(model.physical_table_name, "GET", {
            query: `?${previousParams}`,
            accessToken: currentSession.session.accessToken
          });
          if (previous.status < 200 || previous.status >= 300 || !Array.isArray(previous.data)) {
            send(res, 502, { error: "The affected application rows could not be verified." });
            return true;
          }
          previousRows = previous.data;
        }
        const body = method === "DELETE" ? {} : await readBody(req, 65536);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          send(res, 400, { error: "Provide an application data record." });
          return true;
        }
        const writable = new Set((Array.isArray(model.columns) ? model.columns : []).map(field => field.column_name));
        const writeBody = method === "PATCH"
          ? Object.fromEntries(Object.entries(body).filter(([key]) => !SYSTEM_COLUMNS.has(key)))
          : body;
        if (method === "POST" && Object.keys(body).some(key => SYSTEM_COLUMNS.has(key)) ||
            Object.keys(writeBody).some(key => !writable.has(key))) {
          send(res, 400, { error: "The record contains a field that is not in this data model." });
          return true;
        }
        if (method !== "POST" && !hasFilter) {
          send(res, 400, { error: "Updates and deletes require at least one explicit row filter." });
          return true;
        }
        if (method === "PATCH" && !Object.keys(writeBody).length) {
          send(res, 400, { error: "Provide at least one editable field." });
          return true;
        }
        if (!params.has("select")) params.set("select", "*");
        const result = await dataRequest(model.physical_table_name, method, {
          query: `?${params}`,
          body: method === "POST" ? { ...body, __feltus_app_id: appId } : method === "PATCH" ? writeBody : null,
          prefer: "return=representation",
          accessToken: currentSession.session.accessToken
        });
        if (result.status < 200 || result.status >= 300) {
          send(res, result.status === 401 ? 401 : result.status === 403 ? 403 : 400, { error: "Application data could not be saved." });
        } else {
          const affectedRows = Array.isArray(result.data) ? result.data : [];
          if (typeof publishChange === "function") {
            for (const row of affectedRows) {
              const prior = previousRows.find(item => item.id === row.id) || null;
              publishChange({
                app_id: appId,
                model_id: model.id,
                table: model.logical_name,
                physical_table_name: model.physical_table_name,
                event: method === "POST" ? "INSERT" : method === "PATCH" ? "UPDATE" : "DELETE",
                visible_to_user_id: currentSession.user.id,
                old: method === "POST" ? null : method === "DELETE" ? row : prior,
                new: method === "DELETE" ? null : row
              });
            }
          }
          send(res, method === "POST" ? 201 : 200, affectedRows);
        }
        return true;
      }
      if (action === "storage") {
        if (!STORAGE_BUCKET.test(bucket)) {
          send(res, 400, { error: "Choose a valid storage bucket." });
          return true;
        }
        if (!storageRoot || typeof readBuffer !== "function") {
          send(res, 503, { error: "Application storage is unavailable." });
          return true;
        }
        const userRoot = path.resolve(storageRoot, "app-user-storage", appId, bucket, currentSession.user.id);
        const root = path.resolve(storageRoot, "app-user-storage", appId);
        if (!userRoot.startsWith(`${root}${path.sep}`)) {
          send(res, 400, { error: "Invalid storage path." });
          return true;
        }
        const ensureSafeDirectory = async () => {
          const relative = path.relative(storageRoot, userRoot);
          let current = path.resolve(storageRoot);
          for (const part of relative.split(path.sep)) {
            current = path.join(current, part);
            try {
              const stat = await fs.lstat(current);
              if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Unsafe storage path.");
            } catch (error) {
              if (error?.code !== "ENOENT") throw error;
              await fs.mkdir(current, { mode: 0o700 });
            }
          }
        };
        let decodedFileName = rawFileName || url.searchParams.get("fileName");
        try { if (decodedFileName) decodedFileName = decodeURIComponent(decodedFileName); }
        catch {
          send(res, 400, { error: "Invalid file name." });
          return true;
        }
        const fileName = safeFileName(decodedFileName);
        if (decodedFileName && !fileName || method !== "GET" && !fileName) {
          send(res, 400, { error: "Provide a plain file name without path segments." });
          return true;
        }
        if (rawFileName && method !== "GET") {
          send(res, 405, { error: "Method not allowed." });
          return true;
        }
        try {
          await ensureSafeDirectory();
          if (method === "GET" && fileName) {
            if (!fileName) {
              send(res, 400, { error: "Invalid file name." });
              return true;
            }
            const target = path.join(userRoot, fileName);
            const stat = await fs.lstat(target);
            if (stat.isSymbolicLink() || !stat.isFile()) {
              send(res, 404, { error: "File not found." });
              return true;
            }
            const content = await fs.readFile(target);
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
              "Content-Length": content.length,
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff"
            });
            res.end(content);
            return true;
          }
          if (method === "GET") {
            const entries = await fs.readdir(userRoot, { withFileTypes: true });
            const files = [];
            for (const entry of entries) {
              if (!entry.isFile() || entry.isSymbolicLink()) continue;
              const stat = await fs.stat(path.join(userRoot, entry.name));
              files.push({ name: entry.name, size: stat.size, updated_at: stat.mtime.toISOString() });
            }
            send(res, 200, files);
            return true;
          }
          if (method === "POST") {
            const content = await readBuffer(req, 10 * 1024 * 1024);
            if (!content.length) {
              send(res, 400, { error: "Empty files cannot be uploaded." });
              return true;
            }
            const target = path.join(userRoot, fileName);
            await fs.writeFile(target, content, { flag: "wx", mode: 0o600 });
            send(res, 201, { name: fileName, size: content.length });
            return true;
          }
          const target = path.join(userRoot, fileName);
          const stat = await fs.lstat(target).catch(error => error?.code === "ENOENT" ? null : Promise.reject(error));
          if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
            send(res, 404, { error: "File not found." });
            return true;
          }
          await fs.unlink(target);
          send(res, 200, { deleted: true, name: fileName });
          return true;
        } catch (error) {
          send(res, error?.code === "EEXIST" ? 409 : error?.status === 413 ? 413 : error?.code === "ENOENT" ? 404 : 503, {
            error: error?.code === "EEXIST" ? "A file with this name already exists." : error?.status === 413 ? "Files are limited to 10 MB." : error?.code === "ENOENT" ? "File not found." : "Application storage is unavailable."
          });
          return true;
        }
      }
      send(res, 404, { error: "Application authentication route not found." });
      return true;
    } catch {
      send(res, 503, { error: "Application authentication is unavailable right now." });
      return true;
    }
  };
}