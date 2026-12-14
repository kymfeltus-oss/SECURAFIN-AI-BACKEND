import crypto from "node:crypto";

export function sendJson(res, status, body, headers = {}) {
  if (res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    ...headers
  });
  res.end(payload);
}

export function sendEmpty(res, status, headers = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  res.end();
}

export async function readJson(req, { maxBytes = 1024 * 1024 } = {}) {
  const length = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(length) && length > maxBytes) {
    throw Object.assign(new Error("Request body is too large."), { status: 413, code: "BODY_TOO_LARGE" });
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Object.assign(new Error("Request body is too large."), { status: 413, code: "BODY_TOO_LARGE" });
    chunks.push(chunk);
  }
  if (!bytes) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Object required.");
    return parsed;
  } catch {
    throw Object.assign(new Error("Request body must be a JSON object."), { status: 400, code: "JSON_INVALID" });
  }
}

export function parseCookies(req) {
  const values = new Map();
  for (const part of String(req.headers.cookie || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(name) || values.has(name)) continue;
    try { values.set(name, decodeURIComponent(value)); } catch { /* ignore malformed cookie */ }
  }
  return values;
}

export function bearerToken(req, cookieName = "feltus_base_session") {
  const authorization = String(req.headers.authorization || "");
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization);
  if (bearer) return bearer[1];
  return parseCookies(req).get(cookieName) || null;
}

export function makeRequestId() {
  return crypto.randomUUID();
}

export function sanitizeError(error) {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  const code = typeof error?.code === "string" && /^[A-Z0-9_]{3,64}$/.test(error.code)
    ? error.code
    : status >= 500 ? "INTERNAL_ERROR" : "REQUEST_INVALID";
  const message = status >= 500 ? "The request could not be completed." : error.message;
  return { status, code, message };
}

export function rateLimiter({ maximum, windowMs, now = () => Date.now() }) {
  const entries = new Map();
  return key => {
    const time = now();
    const current = entries.get(key);
    if (!current || current.expiresAt <= time) {
      entries.set(key, { count: 1, expiresAt: time + windowMs });
      return { allowed: true, remaining: maximum - 1, retryAfterSeconds: 0 };
    }
    current.count++;
    if (current.count <= maximum) return { allowed: true, remaining: maximum - current.count, retryAfterSeconds: 0 };
    return { allowed: false, remaining: 0, retryAfterSeconds: Math.max(1, Math.ceil((current.expiresAt - time) / 1000)) };
  };
}

export function requestAddress(req) {
  return typeof req.socket?.remoteAddress === "string" ? req.socket.remoteAddress.slice(0, 80) : "unknown";
}

export function addVaryHeader(res, name) {
  const current = String(res.getHeader("Vary") || "").split(",").map(item => item.trim()).filter(Boolean);
  if (!current.some(item => item.toLowerCase() === name.toLowerCase())) current.push(name);
  res.setHeader("Vary", current.join(", "));
}
