import { createChangefeedClient } from "../database/pool.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TABLE = /^m_[a-z][a-z0-9_]{0,39}$/;

function realtimeError(code, status, message) {
  return Object.assign(new Error(message), { code, status });
}

export function createPostgresChangefeed({ clientFactory = createChangefeedClient, logger = console, maximumConnections = 1000, maximumPerUser = 25, retryBaseMs = 500, maximumRetryMs = 15000 } = {}) {
  const subscribers = new Set();
  let client = null;
  let connected = false;
  let connecting = null;
  let reconnectTimer = null;
  let stopped = false;
  let retryDelay = retryBaseMs;

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    connected = false;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      ensureConnected().catch(() => {});
    }, retryDelay);
    reconnectTimer.unref?.();
    retryDelay = Math.min(retryDelay * 2, maximumRetryMs);
  }

  function deliver(notification) {
    let event;
    try { event = JSON.parse(notification.payload || "{}"); }
    catch { return; }
    if (!UUID.test(event.projectId || "") || !TABLE.test(event.table || "") || !["INSERT", "UPDATE", "DELETE"].includes(event.event)) return;
    for (const subscriber of subscribers) {
      if (subscriber.projectId !== event.projectId || subscriber.table !== event.table) continue;
      if (!subscriber.projectAdmin && event.ownerUserId !== subscriber.userId) continue;
      try {
        subscriber.onEvent({
          event: event.event.toLowerCase(),
          project_id: event.projectId,
          table: event.table,
          new: event.new || null,
          old: event.old || null,
          committed_at: event.committedAt || null,
          truncated: event.truncated === true
        });
      } catch {
        logger.error?.("FELTUS BASE realtime subscriber failed while receiving an event.");
      }
    }
  }

  async function ensureConnected() {
    if (connected) return;
    if (connecting) return connecting;
    if (stopped) throw realtimeError("REALTIME_STOPPED", 503, "Realtime is shutting down.");
    connecting = (async () => {
      const nextClient = clientFactory();
      client = nextClient;
      nextClient.on("notification", deliver);
      nextClient.on("error", error => {
        logger.error?.("FELTUS BASE PostgreSQL changefeed disconnected.", { code: typeof error?.code === "string" ? error.code : "REALTIME_CONNECTION_ERROR" });
        scheduleReconnect();
      });
      nextClient.on("end", scheduleReconnect);
      try {
        await nextClient.connect();
        await nextClient.query("LISTEN feltus_base_changes");
        connected = true;
        retryDelay = retryBaseMs;
      } catch (error) {
        connected = false;
        await nextClient.end().catch(() => {});
        if (client === nextClient) client = null;
        scheduleReconnect();
        throw realtimeError("REALTIME_UNAVAILABLE", 503, "Realtime is temporarily unavailable.");
      }
    })();
    try { await connecting; }
    finally { connecting = null; }
  }

  async function subscribe({ projectId, table, userId, projectAdmin = false, onEvent }) {
    if (!UUID.test(projectId || "") || !UUID.test(userId || "") || !TABLE.test(table || "") || typeof onEvent !== "function") {
      throw realtimeError("REALTIME_SUBSCRIPTION_INVALID", 400, "Realtime subscription details are invalid.");
    }
    let perUser = 0;
    for (const subscriber of subscribers) if (subscriber.userId === userId) perUser++;
    if (subscribers.size >= maximumConnections || perUser >= maximumPerUser) {
      throw realtimeError("REALTIME_LIMIT_REACHED", 429, "Too many realtime subscriptions are open.");
    }
    await ensureConnected();
    const subscriber = { projectId, table, userId, projectAdmin, onEvent };
    subscribers.add(subscriber);
    let active = true;
    return Object.freeze({
      close() {
        if (!active) return;
        active = false;
        subscribers.delete(subscriber);
      }
    });
  }

  async function close() {
    stopped = true;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    connected = false;
    subscribers.clear();
    const current = client;
    client = null;
    if (current) await current.end().catch(() => {});
  }

  function status() {
    return Object.freeze({ connected, subscriptions: subscribers.size });
  }

  return Object.freeze({ subscribe, close, status });
}
