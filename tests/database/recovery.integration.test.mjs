import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import test from "node:test";
import { createChangefeedClient, createDatabase, createMigrationPool } from "../../src/database/pool.js";
import { createPostgresChangefeed } from "../../src/realtime/pg-changefeed.js";
import { createFixtures, quietLogger, quoteIdentifier, waitFor } from "../support/database-fixtures.mjs";

// Fault injection against the real local PostgreSQL: backends are terminated with pg_terminate_backend,
// and connection failures come from real sockets. Only connections opened by this test are terminated.

const runtimeUser = process.env.BASE_RUNTIME_DB_USER;

async function terminate(admin, pid, applicationName) {
  const result = await admin.query(
    "SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity WHERE pid = $1 AND usename = $2 AND application_name = $3",
    [pid, runtimeUser, applicationName]
  );
  assert.equal(result.rows[0]?.terminated, true, "the test terminates only its own runtime connection");
}

async function listen(handler) {
  const server = net.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return server;
}

test("pooled transactions survive backend termination, roll back, and recover without crashing", async () => {
  const admin = createMigrationPool({ logger: quietLogger });
  const database = createDatabase({ env: { ...process.env, BASE_DATABASE_POOL_MAX: "3", BASE_DATABASE_CONNECT_TIMEOUT_MS: "15000" }, logger: quietLogger });
  const fixtures = createFixtures(database, admin);
  try {
    const owner = await fixtures.user("owner");
    const project = await fixtures.project(owner);
    const model = await fixtures.model(owner, project, "ledger", [{ name: "label", type: "text" }]);
    const table = `${quoteIdentifier(model.schema_name)}.${quoteIdentifier(model.table_name)}`;
    const context = { userId: owner.id, projectId: project.id };

    // 1. An idle pooled connection is terminated by the server; the pool discards it and reconnects.
    const firstPid = (await database.withTransaction({}, client => client.query("SELECT pg_backend_pid() AS pid"))).rows[0].pid;
    await terminate(admin, firstPid, "feltus-base-runtime");
    await waitFor(() => database.pool.totalCount === 0, "the pool to discard the terminated idle connection");
    const replacementPid = (await database.withTransaction({}, client => client.query("SELECT pg_backend_pid() AS pid"))).rows[0].pid;
    assert.notEqual(replacementPid, firstPid);
    assert.equal(await database.healthCheck(), true);

    // 2. The connection is lost mid-transaction while no query is running (as during password hashing or
    //    file I/O inside a transaction). The process must not crash, the write must roll back, and the
    //    broken client must not be returned to the pool.
    const label = `lost-${crypto.randomUUID()}`;
    let midTransactionPid;
    await assert.rejects(
      database.withProjectTransaction(context, async client => {
        midTransactionPid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        await client.query(`INSERT INTO ${table} (label) VALUES ($1)`, [label]);
        await terminate(admin, midTransactionPid, "feltus-base-runtime");
        await new Promise(resolve => setTimeout(resolve, 300));
        await client.query("SELECT 1");
      }),
      error => error instanceof Error,
      "work on a terminated connection fails"
    );
    const afterLoss = await database.withProjectTransaction(context, async client => ({
      pid: (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid,
      rows: (await client.query(`SELECT count(*)::integer AS count FROM ${table} WHERE label = $1`, [label])).rows[0].count
    }));
    assert.equal(afterLoss.rows, 0, "the interrupted transaction did not persist its write");
    assert.notEqual(afterLoss.pid, midTransactionPid, "the broken connection was not reused");

    // 3. Committed work on recovered connections is durable.
    await database.withProjectTransaction(context, client => client.query(`INSERT INTO ${table} (label) VALUES ($1)`, ["durable"]));
    const durable = await admin.query(`SELECT count(*)::integer AS count FROM ${table} WHERE label = 'durable'`);
    assert.equal(durable.rows[0].count, 1);
  } finally {
    await fixtures.cleanup().catch(() => {});
    await Promise.all([database.close(), admin.end()]);
  }
});

test("connection establishment retries are bounded and failures map to DATABASE_UNAVAILABLE", async () => {
  let attempts = 0;
  const resetting = await listen(socket => { attempts++; socket.destroy(); });
  const unreachablePort = await new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
  const flaky = createDatabase({ env: { ...process.env, BASE_POSTGRES_PORT: String(resetting.address().port) }, logger: quietLogger, connectRetries: 2, retryDelayMs: 10 });
  const refused = createDatabase({ env: { ...process.env, BASE_POSTGRES_PORT: String(unreachablePort) }, logger: quietLogger, connectRetries: 1, retryDelayMs: 10 });
  try {
    await assert.rejects(flaky.withTransaction({}, client => client.query("SELECT 1")), error =>
      error.code === "DATABASE_UNAVAILABLE" && error.status === 503 && !/password|host|port/i.test(error.message));
    assert.equal(attempts, 3, "one attempt plus two retries for a transient connection failure");
    await assert.rejects(refused.query("SELECT 1"), error => error.code === "DATABASE_UNAVAILABLE" && error.causeCode === "ECONNREFUSED");
    await assert.rejects(refused.healthCheck(), error => error.code === "DATABASE_UNAVAILABLE");
  } finally {
    await Promise.all([flaky.close(), refused.close()]);
    await new Promise(resolve => resetting.close(resolve));
  }
});

test("pool exhaustion fails fast with DATABASE_UNAVAILABLE instead of retrying", async () => {
  const database = createDatabase({ env: { ...process.env, BASE_DATABASE_POOL_MAX: "1", BASE_DATABASE_CONNECT_TIMEOUT_MS: "1500" }, logger: quietLogger, connectRetries: 2 });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  try {
    let holding;
    const occupied = database.withTransaction({}, async client => { holding = true; await client.query("SELECT 1"); await held; });
    await waitFor(() => holding === true, "the only pooled connection to be checked out");
    const started = Date.now();
    await assert.rejects(database.withTransaction({}, client => client.query("SELECT 1")), error => error.code === "DATABASE_UNAVAILABLE");
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `pool exhaustion is not retried (${elapsed}ms)`);
    release();
    await occupied;
    assert.equal(await database.healthCheck(), true, "the pool serves requests again once a connection is free");
  } finally {
    release?.();
    await database.close();
  }
});

test("realtime changefeed reconnects after its LISTEN backend is terminated and delivers committed changes", async () => {
  const admin = createMigrationPool({ logger: quietLogger });
  const database = createDatabase({ logger: quietLogger });
  const fixtures = createFixtures(database, admin);
  const applicationName = `feltus-base-realtime-test-${crypto.randomBytes(4).toString("hex")}`;
  const feed = createPostgresChangefeed({
    clientFactory: () => createChangefeedClient({ applicationName }),
    logger: quietLogger,
    retryBaseMs: 50,
    maximumRetryMs: 500
  });
  const events = [];
  let subscription;
  try {
    const owner = await fixtures.user("owner");
    const project = await fixtures.project(owner);
    const model = await fixtures.model(owner, project, "stream", [{ name: "label", type: "text" }]);
    const table = `${quoteIdentifier(model.schema_name)}.${quoteIdentifier(model.table_name)}`;
    subscription = await feed.subscribe({ projectId: project.id, table: model.table_name, userId: owner.id, onEvent: event => events.push(event) });
    const insert = label => database.withProjectTransaction({ userId: owner.id, projectId: project.id }, client =>
      client.query(`INSERT INTO ${table} (label) VALUES ($1)`, [label]));
    const listenerPid = async () => (await admin.query(
      "SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND usename = $2", [applicationName, runtimeUser]
    )).rows[0]?.pid;

    await insert("before");
    await waitFor(() => events.some(event => event.new?.label === "before"), "the first committed insert");
    const rolledBack = `rolled-back-${crypto.randomUUID()}`;
    await assert.rejects(database.withProjectTransaction({ userId: owner.id, projectId: project.id }, async client => {
      await client.query(`INSERT INTO ${table} (label) VALUES ($1)`, [rolledBack]);
      throw new Error("abort");
    }), /abort/);

    const originalPid = await listenerPid();
    assert.ok(originalPid, "the changefeed LISTEN connection is visible");
    await terminate(admin, originalPid, applicationName);
    await waitFor(async () => feed.status().connected && (await listenerPid()) && (await listenerPid()) !== originalPid, "the changefeed to reconnect");
    const inserted = await insert("after");
    assert.equal(inserted.rowCount, 1);
    await waitFor(() => events.some(event => event.event === "insert" && event.new?.label === "after"), "delivery after reconnect");
    const rowId = events.find(event => event.new?.label === "after").new.id;
    await database.withProjectTransaction({ userId: owner.id, projectId: project.id }, client =>
      client.query(`UPDATE ${table} SET label = $2, updated_at = now() WHERE id = $1`, [rowId, "after-updated"]));
    await waitFor(() => events.some(event => event.event === "update" && event.old?.label === "after" && event.new?.label === "after-updated"), "the UPDATE event with old and new rows");
    await database.withProjectTransaction({ userId: owner.id, projectId: project.id }, client =>
      client.query(`DELETE FROM ${table} WHERE id = $1`, [rowId]));
    await waitFor(() => events.some(event => event.event === "delete" && event.old?.id === rowId && event.new === null), "the DELETE event");
    assert.ok(!events.some(event => event.new?.label === rolledBack), "rolled-back writes never produce events");
    assert.ok(events.every(event => event.project_id === project.id && event.table === model.table_name));
  } finally {
    subscription?.close();
    await feed.close();
    await fixtures.cleanup().catch(() => {});
    await Promise.all([database.close(), admin.end()]);
  }
});
