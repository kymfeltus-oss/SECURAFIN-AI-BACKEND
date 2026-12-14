# Realtime

FELTUS currently has a process-local event hub (`createAppRealtimeHub`) and an SSE endpoint. It filters by FELTUS app ID and registered physical table and can call an authorization callback before delivery. Tests exercise subscription, app isolation, and visibility rechecks. The inspected implementation does not provide PostgreSQL change capture, WebSockets, durable event replay, presence, or cross-process delivery. Supabase Realtime publication configuration also exists in the source compatibility stack.

## FELTUS BASE implementation

**Change source.** Every model table has an `AFTER INSERT OR UPDATE OR DELETE` trigger calling
`feltus_base.notify_model_change()`, which publishes `pg_notify('feltus_base_changes', …)` with project, table,
event, owner, and the new/old rows. PostgreSQL delivers notifications only after commit, so rolled-back writes
never produce events. Payloads over ~7000 bytes are sent without row data and with `truncated: true`.

**Transport.** `GET /api/projects/:id/realtime?model=:model` opens a Server-Sent Events stream: `ready`, then
`postgres_changes` events (`insert`, `update`, `delete`), keepalive comments every 15s, and `retry: 2000`.
One shared `LISTEN` connection per process fans out to subscribers; it reconnects with exponential backoff
(0.5s to 15s) and has a connect timeout.

**Authorization.** The subscriber must be a project member with access to the model. Owners and admins receive
every row event; other members receive only events for rows they own, matching row RLS. While a stream is open,
access is re-checked every 15 seconds; logout, password reset, membership removal, role change or project
deletion end the stream with `event: revoked`. Limits: 1000 subscriptions per process, 25 per user.

**Verification.** `test:api:integration` (live INSERT over SSE), `test:api:hardening` (viewer filtering,
revocation on membership removal and logout), `test:database:recovery` (INSERT/UPDATE/DELETE from real triggers,
rolled-back writes, reconnect after the LISTEN backend is terminated). `test:realtime` uses a fake client and is
a unit test only.

**Limits of this design.** No replay: events emitted while a client or the changefeed is disconnected are lost.
Delivery is per process; multiple instances each need their own listener (they do receive all notifications).
No WebSocket protocol, presence or broadcast channels.
