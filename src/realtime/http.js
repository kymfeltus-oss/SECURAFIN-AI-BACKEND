import { bearerToken, sendJson } from "../api/http.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MODEL = /^[a-z][a-z0-9_]{0,39}$/;

export function createRealtimeRoutes({ database, authService, changefeed, heartbeatMs = 15000, reauthorizeMs = 15000 }) {
  // Open event streams, so shutdown can end them instead of waiting for clients that never disconnect.
  const openStreams = new Set();
  let shuttingDown = false;

  // Resolves the subscriber's current access. Returns null when the session, membership, project or model
  // no longer grants it. Runs inside an RLS-scoped transaction like every other project read.
  async function authorize(token, projectId, modelName, expectedUserId = null) {
    const user = await authService.authenticate(token);
    if (!user || (expectedUserId && user.id !== expectedUserId)) return null;
    const model = await database.withProjectTransaction({ userId: user.id, projectId }, client =>
      client.query(
        "SELECT model.table_name, feltus_base.has_project_role($1, $2, ARRAY['owner', 'admin']) AS project_admin FROM feltus_base.models AS model WHERE model.project_id = $1 AND model.name = $3",
        [projectId, user.id, modelName]
      )
    );
    return model.rows[0] ? { user, tableName: model.rows[0].table_name, projectAdmin: model.rows[0].project_admin === true } : { user, tableName: null };
  }

  async function handleRealtimeRoute(req, res, url) {
    const match = /^\/api\/projects\/([0-9a-f-]{36})\/realtime$/.exec(url.pathname);
    if (!match) return false;
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET", "Cache-Control": "no-store" });
      res.end();
      return true;
    }

    if (shuttingDown) {
      sendJson(res, 503, { error: "Realtime is shutting down.", code: "REALTIME_UNAVAILABLE" });
      return true;
    }
    const projectId = match[1];
    const modelName = url.searchParams.get("model") || "";
    if (!UUID.test(projectId) || !MODEL.test(modelName)) {
      sendJson(res, 400, { error: "A valid project and model are required." });
      return true;
    }
    const token = bearerToken(req);
    const access = await authorize(token, projectId, modelName);
    if (!access) {
      sendJson(res, 401, { error: "Sign in is required." });
      return true;
    }
    if (!access.tableName) {
      sendJson(res, 404, { error: "Model not found." });
      return true;
    }
    const user = access.user;

    let subscription = null;
    let heartbeat = null;
    let reauthorization = null;
    let closed = false;
    let active = false;
    const pending = [];
    const stopForShutdown = () => endWith("shutdown", { reason: "server_shutdown" });
    const cleanup = () => {
      if (closed) return;
      closed = true;
      active = false;
      openStreams.delete(stopForShutdown);
      if (heartbeat) clearInterval(heartbeat);
      if (reauthorization) clearInterval(reauthorization);
      subscription?.close();
      if (!res.writableEnded) res.end();
    };
    const endWith = (eventName, payload) => {
      if (closed) return;
      subscription?.close();
      if (!res.writableEnded) res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      cleanup();
    };
    try {
      subscription = await changefeed.subscribe({
        projectId,
        table: access.tableName,
        userId: user.id,
        projectAdmin: access.projectAdmin,
        onEvent(event) {
          if (closed) return;
          if (!active) {
            if (pending.length < 100) pending.push(event);
            return;
          }
          if (res.writableEnded) return;
          if (!res.write(`event: postgres_changes\ndata: ${JSON.stringify(event)}\n\n`)) cleanup();
        }
      });
    } catch (error) {
      sendJson(res, error.status || 503, { error: error.message || "Realtime is unavailable.", code: error.code || "REALTIME_UNAVAILABLE" });
      return true;
    }

    res.on("close", cleanup);
    req.on("aborted", cleanup);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    active = true;
    openStreams.add(stopForShutdown);
    if (!res.write("retry: 2000\nevent: ready\ndata: {\"status\":\"subscribed\"}\n\n")) cleanup();
    while (active && pending.length) {
      const event = pending.shift();
      if (!res.write(`event: postgres_changes\ndata: ${JSON.stringify(event)}\n\n`)) cleanup();
    }
    if (active) {
      heartbeat = setInterval(() => {
        if (!res.write(": keepalive\n\n")) cleanup();
      }, heartbeatMs);
      heartbeat.unref?.();

      // Access is re-checked while the stream is open, so logout, password reset, membership removal,
      // role changes and project deletion end delivery within one interval. Failures close the stream.
      let checking = false;
      reauthorization = setInterval(async () => {
        if (closed || checking) return;
        checking = true;
        try {
          const current = await authorize(token, projectId, modelName, user.id);
          if (!current || !current.tableName) endWith("revoked", { reason: "access_revoked" });
          else if (current.tableName !== access.tableName || current.projectAdmin !== access.projectAdmin) endWith("revoked", { reason: "access_changed" });
        } catch {
          endWith("error", { code: "REALTIME_REAUTHORIZATION_FAILED" });
        } finally {
          checking = false;
        }
      }, reauthorizeMs);
      reauthorization.unref?.();
    }
    return true;
  }

  /** Stops accepting subscriptions and ends every open stream with a `shutdown` event. Returns the count. */
  handleRealtimeRoute.closeAll = () => {
    shuttingDown = true;
    const streams = [...openStreams];
    for (const stop of streams) stop();
    return streams.length;
  };
  return handleRealtimeRoute;
}
