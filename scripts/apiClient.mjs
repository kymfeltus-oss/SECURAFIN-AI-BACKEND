const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SERVICE_KEY = /^fb_srv_[a-f0-9]{48}$/i;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const REQUEST_TIMEOUT_MS = 15000;

export class SecuraFinApiError extends Error {
  constructor(message, { code = "SECURAFIN_API_ERROR", status = null, cause = undefined } = {}) {
    super(message, { cause });
    this.name = "SecuraFinApiError";
    this.code = code;
    this.status = status;
  }
}

function configurationError(message) {
  return new SecuraFinApiError(message, { code: "SECURAFIN_CONFIG_INVALID" });
}

export function readConfig(env = process.env) {
  const baseValue = String(env.SECURAFIN_BASE_URL || "").trim();
  const projectId = String(env.SECURAFIN_PROJECT_ID || "").trim();
  const apiKey = String(env.SECURAFIN_API_KEY || "").trim();
  if (!baseValue || !projectId || !apiKey) {
    throw configurationError("SECURAFIN_BASE_URL, SECURAFIN_PROJECT_ID, and SECURAFIN_API_KEY are required.");
  }

  let baseUrl;
  try { baseUrl = new URL(baseValue); } catch { throw configurationError("SECURAFIN_BASE_URL must be a valid URL."); }
  const loopback = LOOPBACK_HOSTS.has(baseUrl.hostname);
  if (baseUrl.protocol !== "https:" && !(loopback && baseUrl.protocol === "http:")) {
    throw configurationError("SECURAFIN_BASE_URL must use HTTPS outside loopback fixtures.");
  }
  if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash || (baseUrl.pathname !== "" && baseUrl.pathname !== "/")) {
    throw configurationError("SECURAFIN_BASE_URL must be an origin without credentials, a path, or query data.");
  }
  if (!UUID.test(projectId)) throw configurationError("SECURAFIN_PROJECT_ID must be a valid project UUID.");
  if (!SERVICE_KEY.test(apiKey)) {
    throw configurationError("SECURAFIN_API_KEY must be a service key with the fb_srv_ prefix and valid scope format.");
  }
  return Object.freeze({ baseUrl: baseUrl.origin, projectId, apiKey });
}

function parseJson(text, status) {
  if (!text) throw new SecuraFinApiError(`SecuraFin returned an empty response for HTTP ${status}.`, { code: "SECURAFIN_INVALID_JSON", status });
  try { return JSON.parse(text); }
  catch (cause) { throw new SecuraFinApiError(`SecuraFin returned invalid JSON for HTTP ${status}.`, { code: "SECURAFIN_INVALID_JSON", status, cause }); }
}

export async function requestJson(config, pathname, { method = "GET", body, fetchImpl = globalThis.fetch, signal } = {}) {
  if (!config || typeof config.baseUrl !== "string" || typeof config.projectId !== "string" || typeof config.apiKey !== "string") {
    throw configurationError("A validated SecuraFin configuration is required.");
  }
  if (typeof fetchImpl !== "function") throw new SecuraFinApiError("This Node runtime does not provide fetch.", { code: "SECURAFIN_FETCH_UNAVAILABLE" });
  const headers = new Headers({ Accept: "application/json", "X-Feltus-Key": config.apiKey });
  const init = { method, headers, signal: signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
  if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = JSON.stringify(body);
  }

  let response;
  try { response = await fetchImpl(`${config.baseUrl}${pathname}`, init); }
  catch (cause) { throw new SecuraFinApiError("SecuraFin could not be reached.", { code: "SECURAFIN_NETWORK_FAILURE", cause }); }

  const text = await response.text().catch(cause => {
    throw new SecuraFinApiError("SecuraFin returned an unreadable response.", { code: "SECURAFIN_RESPONSE_FAILURE", status: response.status, cause });
  });
  const payload = text ? (() => {
    try { return JSON.parse(text); } catch { return null; }
  })() : null;
  if (!response.ok) {
    const detail = payload && typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`;
    throw new SecuraFinApiError(`SecuraFin request failed: ${detail}`, {
      code: typeof payload?.code === "string" ? payload.code : "SECURAFIN_HTTP_ERROR",
      status: response.status
    });
  }
  if (payload === null) throw new SecuraFinApiError(`SecuraFin returned invalid JSON for HTTP ${response.status}.`, { code: "SECURAFIN_INVALID_JSON", status: response.status });
  return { status: response.status, payload };
}

export async function getProjectModels({ env = process.env, fetchImpl = globalThis.fetch, signal } = {}) {
  const config = readConfig(env);
  const path = `/api/projects/${encodeURIComponent(config.projectId)}/models`;
  const response = await requestJson(config, path, { fetchImpl, signal });
  return { ...response, projectId: config.projectId };
}

function modelSummary(payload) {
  const models = Array.isArray(payload) ? payload : payload?.models;
  if (!Array.isArray(models)) throw new SecuraFinApiError("The models response has an invalid shape.", { code: "SECURAFIN_INVALID_RESPONSE", status: 200 });
  const types = [...new Set(models.map(model => typeof model?.type === "string" ? model.type : "model"))].sort();
  return { modelCount: models.length, modelTypes: types };
}

async function main() {
  const command = process.argv[2];
  if (command !== "getProjectModels") throw new SecuraFinApiError("Usage: node --env-file=.env scripts/apiClient.mjs getProjectModels", { code: "SECURAFIN_USAGE" });
  const result = await getProjectModels();
  process.stdout.write(`${JSON.stringify({ httpStatus: result.status, projectId: result.projectId, ...modelSummary(result.payload) })}\n`);
}

if (process.argv[1] && new URL(import.meta.url).pathname.endsWith(process.argv[1].replaceAll("\\", "/").split("/").pop())) {
  main().catch(error => {
    const status = Number.isInteger(error.status) ? ` HTTP ${error.status}` : "";
    process.stderr.write(`${error.code || "SECURAFIN_API_ERROR"}${status}: ${error.message}\n`);
    process.exitCode = 1;
  });
}
