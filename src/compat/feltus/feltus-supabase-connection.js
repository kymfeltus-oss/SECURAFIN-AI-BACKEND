// Project-scoped Supabase connections.
//
// A FELTUS project links either to the built-in local Supabase (development only; the
// platform's own stack, so only its public anon key is ever used) or to a self-hosted Supabase
// whose keys are stored encrypted in feltus_project_secrets. The connection record kept in
// setup_data.supabase_connection holds no key material, only fingerprints.
//
// Preview and validation containers receive exactly NEXT_PUBLIC_SUPABASE_URL and
// NEXT_PUBLIC_SUPABASE_ANON_KEY as container environment (never project files). The service-role
// key is never injected anywhere. Preview reaches the database through a relay for exactly the
// registered host:port; everything else stays blocked.

import crypto from "node:crypto";
import net from "node:net";

export const SUPABASE_CONNECTION_CONTRACT = "feltus.supabase-connection/v1";
export const SUPABASE_CONNECTION_MODES = Object.freeze(["local", "self_hosted"]);
export const SUPABASE_ANON_KEY_SECRET = "FELTUS_SUPABASE_ANON_KEY";
export const SUPABASE_SERVICE_ROLE_KEY_SECRET = "FELTUS_SUPABASE_SERVICE_ROLE_KEY";
export const SUPABASE_PUBLIC_ENV_NAMES = Object.freeze(["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY"]);

// The built-in stack (supabase/config.toml keeps the CLI default API port).
export const LOCAL_SUPABASE_PORT = 54321;
export const LOCAL_SUPABASE_HOST_URL = `http://127.0.0.1:${LOCAL_SUPABASE_PORT}`;
// Browsers resolve every *.localhost name to loopback, so this URL reaches the host's stack from
// the Preview iframe; inside the app container /etc/hosts maps it to the Preview relay instead.
export const LOCAL_SUPABASE_PREVIEW_HOSTNAME = "feltus-supabase.localhost";
export const LOCAL_SUPABASE_PREVIEW_URL = `http://${LOCAL_SUPABASE_PREVIEW_HOSTNAME}:${LOCAL_SUPABASE_PORT}`;
// Where the relay (on the Preview proxy container) finds the host's stack.
export const LOCAL_SUPABASE_UPSTREAM_HOST = "host.docker.internal";

const KEY_PATTERN = /^[A-Za-z0-9._-]{20,4096}$/;
const REDACTION = "[REDACTED SUPABASE KEY]";

function connectionError(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

export function supabaseKeyFingerprint(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 16);
}

// The JWT "role" claim when the key is a Supabase JWT (legacy anon/service_role keys), else null.
function jwtRole(key) {
  const parts = String(key).split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return typeof payload?.role === "string" ? payload.role : null;
  } catch {
    return null;
  }
}

function validateKey(value, kind) {
  if (typeof value !== "string" || !KEY_PATTERN.test(value)) {
    throw connectionError(`Enter the Supabase ${kind === "anon" ? "anon (publishable)" : "service-role"} key exactly as shown in the project's API settings.`, "SUPABASE_KEY_INVALID");
  }
  const role = jwtRole(value);
  if (kind === "anon") {
    // A service-role key pasted as the anon key would be shipped to every browser.
    if (role === "service_role" || value.startsWith("sb_secret_")) {
      throw connectionError("That is a service-role key. Use the anon (publishable) key here; it is the one sent to browsers.", "SUPABASE_ANON_KEY_PRIVILEGED");
    }
  } else if (role && role !== "service_role") {
    throw connectionError("That key is not a service-role key.", "SUPABASE_KEY_INVALID");
  }
  return value;
}

function ipv4Octets(host) {
  return net.isIPv4(host) ? host.split(".").map(Number) : null;
}

function isLoopbackOrUnspecified(host) {
  const octets = ipv4Octets(host);
  if (octets) return octets[0] === 127 || octets[0] === 0;
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || host === "[::]";
}

function isLinkLocal(host) {
  const octets = ipv4Octets(host);
  if (octets) return octets[0] === 169 && octets[1] === 254;
  return /^\[fe[89ab][0-9a-f]:/i.test(host);
}

function isPrivateHost(host) {
  const octets = ipv4Octets(host);
  if (octets) {
    return octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) || (octets[0] === 192 && octets[1] === 168);
  }
  return /^\[f[cd][0-9a-f]{2}:/i.test(host) || host.endsWith(".internal") || host.endsWith(".local") || host.endsWith(".lan") || !host.includes(".");
}

// A self-hosted Supabase base URL: http(s) origin only, no credentials, path, query or fragment.
// Loopback names belong to local mode; link-local/metadata addresses and Docker's host alias are
// refused. Plain http is accepted only for private network addresses.
export function normalizeSelfHostedSupabaseUrl(value) {
  if (typeof value !== "string" || !value || value.length > 300 || /[\u0000- \u007f]/.test(value)) {
    throw connectionError("Enter the Supabase project URL, for example https://supabase.example.com.", "SUPABASE_URL_INVALID");
  }
  let url;
  try { url = new URL(value); } catch { throw connectionError("Enter the Supabase project URL, for example https://supabase.example.com.", "SUPABASE_URL_INVALID"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw connectionError("Use the Supabase base URL without sign-in details, a path, or query data.", "SUPABASE_URL_INVALID");
  }
  const host = url.hostname.toLowerCase();
  if (isLoopbackOrUnspecified(host) || host === LOCAL_SUPABASE_UPSTREAM_HOST || host === "host-gateway") {
    throw connectionError("Use the built-in local connection for a Supabase running on this machine.", "SUPABASE_URL_LOCAL");
  }
  if (isLinkLocal(host)) throw connectionError("That address is not allowed.", "SUPABASE_URL_FORBIDDEN");
  if (url.protocol === "http:" && !isPrivateHost(host)) {
    throw connectionError("A Supabase on the public internet must use https.", "SUPABASE_URL_INSECURE");
  }
  return url.origin;
}

// Validates a stored record. Local records are refused when local mode is not allowed (production).
export function normalizeSupabaseConnection(value, { allowLocal = false } = {}) {
  if (value == null) return null;
  if (!plainObject(value) || value.contract !== SUPABASE_CONNECTION_CONTRACT || !SUPABASE_CONNECTION_MODES.includes(value.mode)) {
    throw connectionError("The saved Supabase connection is invalid.", "SUPABASE_CONNECTION_INVALID", 409);
  }
  for (const field of ["created_at", "updated_at"]) {
    if (typeof value[field] !== "string" || !Number.isFinite(Date.parse(value[field]))) {
      throw connectionError("The saved Supabase connection is invalid.", "SUPABASE_CONNECTION_INVALID", 409);
    }
  }
  if (value.mode === "local") {
    if (!allowLocal) throw connectionError("The built-in local Supabase is available only in development.", "SUPABASE_LOCAL_UNAVAILABLE", 409);
    return {
      contract: SUPABASE_CONNECTION_CONTRACT,
      mode: "local",
      url: LOCAL_SUPABASE_HOST_URL,
      anon_key_fingerprint: null,
      service_role_configured: false,
      created_at: value.created_at,
      updated_at: value.updated_at
    };
  }
  if (typeof value.anon_key_fingerprint !== "string" || !/^[0-9a-f]{16}$/.test(value.anon_key_fingerprint) ||
      typeof value.service_role_configured !== "boolean") {
    throw connectionError("The saved Supabase connection is invalid.", "SUPABASE_CONNECTION_INVALID", 409);
  }
  return {
    contract: SUPABASE_CONNECTION_CONTRACT,
    mode: "self_hosted",
    url: normalizeSelfHostedSupabaseUrl(value.url),
    anon_key_fingerprint: value.anon_key_fingerprint,
    service_role_configured: value.service_role_configured,
    created_at: value.created_at,
    updated_at: value.updated_at
  };
}

// Builds the record to save and the secrets to store encrypted from a connection request.
// `secrets` entries are { name, value } for the existing project-secret store; `removeSecrets`
// lists names to delete (switching to local mode, or dropping a service-role key).
export function prepareSupabaseConnection(input, { allowLocal = false, now = new Date(), previous = null } = {}) {
  if (!plainObject(input) || !SUPABASE_CONNECTION_MODES.includes(input.mode)) {
    throw connectionError("Choose the built-in local Supabase or a self-hosted Supabase.", "SUPABASE_CONNECTION_INVALID");
  }
  const timestamp = now.toISOString();
  const createdAt = previous?.created_at || timestamp;
  if (input.mode === "local") {
    if (!allowLocal) throw connectionError("The built-in local Supabase is available only in development.", "SUPABASE_LOCAL_UNAVAILABLE", 409);
    if (input.anon_key || input.service_role_key || input.url) {
      throw connectionError("The built-in local Supabase uses FELTUS's own local keys; do not send a URL or keys.", "SUPABASE_CONNECTION_INVALID");
    }
    return {
      record: { contract: SUPABASE_CONNECTION_CONTRACT, mode: "local", url: LOCAL_SUPABASE_HOST_URL, anon_key_fingerprint: null, service_role_configured: false, created_at: createdAt, updated_at: timestamp },
      secrets: [],
      removeSecrets: [SUPABASE_ANON_KEY_SECRET, SUPABASE_SERVICE_ROLE_KEY_SECRET]
    };
  }
  const url = normalizeSelfHostedSupabaseUrl(input.url);
  const anonKey = validateKey(input.anon_key, "anon");
  const serviceRoleKey = input.service_role_key == null || input.service_role_key === "" ? null : validateKey(input.service_role_key, "service_role");
  if (serviceRoleKey && serviceRoleKey === anonKey) {
    throw connectionError("The anon key and the service-role key must be different keys.", "SUPABASE_KEY_INVALID");
  }
  return {
    record: {
      contract: SUPABASE_CONNECTION_CONTRACT,
      mode: "self_hosted",
      url,
      anon_key_fingerprint: supabaseKeyFingerprint(anonKey),
      service_role_configured: Boolean(serviceRoleKey),
      created_at: createdAt,
      updated_at: timestamp
    },
    secrets: [
      { name: SUPABASE_ANON_KEY_SECRET, value: anonKey },
      ...(serviceRoleKey ? [{ name: SUPABASE_SERVICE_ROLE_KEY_SECRET, value: serviceRoleKey }] : [])
    ],
    removeSecrets: serviceRoleKey ? [] : [SUPABASE_SERVICE_ROLE_KEY_SECRET]
  };
}

// What API responses show: the record only (it carries no key material).
export function supabaseConnectionSummary(record) {
  if (!record) return { connected: false };
  return {
    connected: true,
    mode: record.mode,
    url: record.url,
    preview_url: record.mode === "local" ? LOCAL_SUPABASE_PREVIEW_URL : record.url,
    anon_key_fingerprint: record.anon_key_fingerprint,
    service_role_configured: record.service_role_configured,
    updated_at: record.updated_at
  };
}

// The container-facing runtime for a connection: the two public variables, the one address the
// Preview relay may forward to, the browser origin for the frame CSP, and values to redact.
// `anonKey` is the decrypted project secret (self-hosted) or FELTUS's local publishable key.
export function resolveSupabaseRuntime(record, { anonKey }) {
  if (!record) return null;
  validateKey(anonKey, "anon");
  if (record.mode === "local") {
    return {
      env: { NEXT_PUBLIC_SUPABASE_URL: LOCAL_SUPABASE_PREVIEW_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY: anonKey },
      relay: { hostname: LOCAL_SUPABASE_PREVIEW_HOSTNAME, port: LOCAL_SUPABASE_PORT, upstreamHost: LOCAL_SUPABASE_UPSTREAM_HOST, upstreamPort: LOCAL_SUPABASE_PORT },
      browserOrigin: LOCAL_SUPABASE_PREVIEW_URL,
      redact: [anonKey]
    };
  }
  const url = new URL(normalizeSelfHostedSupabaseUrl(record.url));
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return {
    env: { NEXT_PUBLIC_SUPABASE_URL: url.origin, NEXT_PUBLIC_SUPABASE_ANON_KEY: anonKey },
    relay: { hostname: url.hostname.toLowerCase(), port, upstreamHost: url.hostname.toLowerCase(), upstreamPort: port },
    browserOrigin: url.origin,
    redact: [anonKey]
  };
}

// `--env` arguments for exactly the public Supabase variables, validated so nothing else (and no
// multi-line or oversized value) can be smuggled into a container.
export function supabaseContainerEnvArgs(runtime) {
  if (!runtime) return [];
  const names = Object.keys(runtime.env || {});
  if (names.length !== SUPABASE_PUBLIC_ENV_NAMES.length || names.some(name => !SUPABASE_PUBLIC_ENV_NAMES.includes(name))) {
    throw connectionError("Only the public Supabase URL and anon key may be passed to a container.", "SUPABASE_ENV_UNSAFE", 500);
  }
  const url = runtime.env.NEXT_PUBLIC_SUPABASE_URL;
  if (typeof url !== "string" || !/^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(url)) {
    throw connectionError("The Supabase URL for the container is invalid.", "SUPABASE_ENV_UNSAFE", 500);
  }
  validateKey(runtime.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, "anon");
  return SUPABASE_PUBLIC_ENV_NAMES.flatMap(name => ["--env", `${name}=${runtime.env[name]}`]);
}

// Validated relay settings for the Preview proxy container.
export function supabaseRelayEnv(relay) {
  if (!relay) return {};
  const hostOk = value => typeof value === "string" && /^[a-z0-9.-]{1,253}$/.test(value) && !value.startsWith(".") && !value.includes("..");
  const portOk = value => Number.isInteger(value) && value >= 1 && value <= 65535;
  if (!hostOk(relay.hostname) || !hostOk(relay.upstreamHost) || !portOk(relay.port) || !portOk(relay.upstreamPort)) {
    throw connectionError("The Supabase relay settings are invalid.", "SUPABASE_RELAY_INVALID", 500);
  }
  return {
    FELTUS_RELAY_LISTEN_PORT: String(relay.port),
    FELTUS_RELAY_UPSTREAM_HOST: relay.upstreamHost,
    FELTUS_RELAY_UPSTREAM_PORT: String(relay.upstreamPort)
  };
}

// The extra CSP connect-src sources for the Preview frame (http(s) and the matching ws(s)).
export function supabaseConnectSources(runtimeOrSummary) {
  const origin = runtimeOrSummary?.browserOrigin || runtimeOrSummary?.preview_url;
  if (!origin || !/^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(origin)) return [];
  return [origin, origin.replace(/^http/, "ws")];
}

// Removes known key values (and any JWT-shaped Supabase key) from text shown to people.
export function redactSupabaseCredentials(text, values = []) {
  let output = String(text ?? "");
  for (const value of values) {
    if (typeof value === "string" && value.length >= 8) output = output.split(value).join(REDACTION);
  }
  return output
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTION)
    .replace(/\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{8,}/g, REDACTION);
}
