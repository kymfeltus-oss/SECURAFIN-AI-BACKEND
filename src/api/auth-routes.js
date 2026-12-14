import { bearerToken, readJson, sendEmpty, sendJson } from "./http.js";

const COOKIE_NAME = "feltus_base_session";

function setSessionCookie(req, res, token, expiresAt, { clear = false } = {}) {
  const secure = process.env.NODE_ENV === "production" || req.socket?.encrypted === true;
  const maxAge = clear ? 0 : Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
  const value = clear ? "" : encodeURIComponent(token);
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=${value}; Path=/api/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`);
}

export function createAuthRoutes({ authService, database, loginLimiter, publicSignup = true }) {
  return async function handleAuthRoute(req, res, url) {
    const method = req.method || "GET";
    if (url.pathname === "/api/auth/signup" && method === "POST") {
      if (!publicSignup) return sendJson(res, 403, { error: "Public registration is disabled." });
      const limit = await loginLimiter(req, url, "signup");
      if (!limit.allowed) return sendJson(res, 429, { error: "Too many requests." }, { "Retry-After": String(limit.retryAfterSeconds) });
      const body = await readJson(req, { maxBytes: 32 * 1024 });
      const result = await authService.signup(body);
      return sendJson(res, 202, result);
    }

    if (url.pathname === "/api/auth/verify" && (method === "GET" || method === "POST")) {
      const token = method === "GET" ? url.searchParams.get("token") : (await readJson(req, { maxBytes: 16 * 1024 })).token;
      const result = await authService.verifyEmail({ token });
      return sendJson(res, 200, { verified: true, user: result.user });
    }

    if (url.pathname === "/api/auth/login" && method === "POST") {
      const limit = await loginLimiter(req, url, "login");
      if (!limit.allowed) return sendJson(res, 429, { error: "Too many requests." }, { "Retry-After": String(limit.retryAfterSeconds) });
      const body = await readJson(req, { maxBytes: 32 * 1024 });
      const result = await authService.login(body);
      setSessionCookie(req, res, result.token, result.expires_at);
      return sendJson(res, 200, { user: result.user, session_token: result.token, expires_at: result.expires_at });
    }

    if (url.pathname === "/api/auth/session" && method === "GET") {
      const session = await authService.authenticate(bearerToken(req));
      return sendJson(res, 200, { authenticated: Boolean(session), user: session ? { id: session.id, email: session.email } : null, expires_at: session?.expires_at || null });
    }

    if (url.pathname === "/api/auth/refresh" && method === "POST") {
      const token = bearerToken(req);
      if (!token) return sendJson(res, 401, { error: "Sign in is required." });
      const result = await authService.refresh(token);
      setSessionCookie(req, res, result.token, result.expires_at);
      return sendJson(res, 200, { user: result.user, session_token: result.token, expires_at: result.expires_at });
    }

    if (url.pathname === "/api/auth/logout" && method === "POST") {
      const token = bearerToken(req);
      const result = await authService.logout(token);
      setSessionCookie(req, res, "", new Date(), { clear: true });
      return sendJson(res, 200, result);
    }

    if (url.pathname === "/api/auth/recover" && method === "POST") {
      const limit = await loginLimiter(req, url, "recover");
      if (!limit.allowed) return sendJson(res, 429, { error: "Too many requests." }, { "Retry-After": String(limit.retryAfterSeconds) });
      const body = await readJson(req, { maxBytes: 16 * 1024 });
      return sendJson(res, 202, await authService.requestPasswordReset(body));
    }

    if (url.pathname === "/api/auth/password" && method === "POST") {
      const body = await readJson(req, { maxBytes: 16 * 1024 });
      const result = await authService.resetPassword(body);
      setSessionCookie(req, res, "", new Date(), { clear: true });
      return sendJson(res, 200, result);
    }

    const profileMatch = /^\/api\/auth\/profile$/.test(url.pathname);
    if (profileMatch && (method === "GET" || method === "PATCH")) {
      const session = await authService.authenticate(bearerToken(req));
      if (!session) return sendJson(res, 401, { error: "Sign in is required." });
      if (method === "GET") return sendJson(res, 200, { profile: await authService.profile(session.id) });
      const body = await readJson(req, { maxBytes: 16 * 1024 });
      return sendJson(res, 200, { profile: await authService.updateProfile(session.id, body) });
    }

    if (url.pathname === "/api/auth/health" && method === "GET") {
      return sendJson(res, 200, { status: "ok", database: await database.healthCheck() ? "connected" : "unavailable" });
    }

    if (url.pathname.startsWith("/api/auth/")) {
      return sendEmpty(res, 405, { Allow: "GET, POST, PATCH" });
    }
    return false;
  };
}
