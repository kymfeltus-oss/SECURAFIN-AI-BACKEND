// Load generator for FELTUS BASE release-candidate testing. Runs inside the isolated environment's Docker network
// (see ../load-test.mjs) so traffic does not pass through the desktop port proxy. Every command prints one JSON
// result line on stdout; progress goes to stderr. Fixtures (accounts, tokens, ids) are kept in RC_WORK_DIR and
// never printed.
//
// Requests are scheduled open-loop at a fixed arrival rate: a slow response does not delay later requests, and
// latency is measured from each request's scheduled time, so queueing inside the generator or the service is
// included (no coordinated omission).
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createAuthService } from "../../../src/auth/service.js";
import { createDatabase } from "../../../src/database/pool.js";

const BASE = process.env.RC_TARGET_URL || "http://app:4310";
const WORK = process.env.RC_WORK_DIR || "/work";
const FIXTURES = path.join(WORK, "fixtures.json");
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const log = message => process.stderr.write(`[runner ${new Date().toISOString()}] ${message}\n`);

function options(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index++) {
    if (argv[index].startsWith("--")) parsed[argv[index].slice(2)] = argv[index + 1]?.startsWith("--") || argv[index + 1] === undefined ? true : argv[++index];
  }
  return parsed;
}

async function call(pathname, { method = "GET", token = null, body, headers = {}, signal, raw = false } = {}) {
  const allHeaders = { ...headers };
  if (token) allHeaders.Authorization = `Bearer ${token}`;
  let payload = body;
  if (body !== undefined && !(body instanceof Uint8Array)) {
    allHeaders["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${BASE}${pathname}`, { method, headers: allHeaders, body: payload, signal: signal || AbortSignal.timeout(30000) });
  if (raw) return response;
  const text = await response.text();
  let json = null;
  if (text) { try { json = JSON.parse(text); } catch { json = null; } }
  return { status: response.status, json };
}

function must(result, status, label) {
  if (result.status !== status) throw new Error(`${label} returned ${result.status} ${JSON.stringify(result.json)}`);
  return result.json;
}

function percentile(sorted, fraction) {
  if (!sorted.length) return null;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)] * 10) / 10;
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { count: sorted.length, p50_ms: percentile(sorted, 0.5), p95_ms: percentile(sorted, 0.95), p99_ms: percentile(sorted, 0.99), max_ms: sorted.length ? Math.round(sorted.at(-1) * 10) / 10 : null };
}

async function seed({ projects = 10, usersPerProject = 5, rows = 1000 }) {
  // Accounts are created through the real authentication service (same SQL functions as the HTTP routes) so
  // seeding is not limited by the per-address signup and login rate limits that the load test measures.
  const verification = new Map();
  const database = createDatabase({ env: process.env, logger: { error() {}, info() {} } });
  const auth = createAuthService({
    database,
    publicUrl: process.env.BASE_PUBLIC_URL,
    emailDelivery: {
      async sendVerification({ to, url }) { verification.set(to, new URL(url).searchParams.get("token")); },
      async sendPasswordReset() {}
    }
  });
  const fixtures = { projects: [], users: [] };
  const started = performance.now();
  try {
    for (let p = 0; p < projects; p++) {
      const members = [];
      for (let u = 0; u < usersPerProject; u++) {
        const email = `load-p${p}-u${u}-${crypto.randomUUID().slice(0, 8)}@example.test`;
        const password = `Load ${crypto.randomUUID()} password!`;
        await auth.signup({ email, password });
        const verified = await auth.verifyEmail({ token: verification.get(email) });
        const session = await auth.login({ email, password });
        const role = u === 0 ? "owner" : u === 1 ? "admin" : "editor";
        const user = { id: verified.user.id, email, password, token: session.token, project: p, role };
        members.push(user);
        fixtures.users.push(user);
      }
      const owner = members[0];
      const project = must(await call("/api/projects", { method: "POST", token: owner.token, body: { name: `Load tenant ${p}` } }), 201, "project").project;
      for (const member of members.slice(1)) {
        must(await call(`/api/projects/${project.id}/members`, { method: "POST", token: owner.token, body: { email: member.email, role: member.role } }), 201, "member");
      }
      must(await call(`/api/projects/${project.id}/models`, { method: "POST", token: owner.token, body: { name: "items", columns: [
        { name: "title", type: "text", nullable: false },
        { name: "quantity", type: "integer", nullable: false },
        { name: "client_ts", type: "bigint", nullable: true },
        { name: "attributes", type: "jsonb", nullable: true }
      ] } }), 201, "model");
      must(await call(`/api/projects/${project.id}/storage/buckets`, { method: "POST", token: owner.token, body: {
        name: "assets", is_public: false, max_file_bytes: 1024 * 1024, allowed_mime_types: ["application/octet-stream"]
      } }), 201, "bucket");
      // Rows are spread across the members so ownership varies like real data. Updates require the caller to own
      // the row (the update policy's WITH CHECK keeps owner_user_id = current user), so each user records its own.
      const rowIds = [];
      for (let offset = 0, batchIndex = 0; offset < rows; offset += 100, batchIndex++) {
        const author = members[batchIndex % members.length];
        const batch = Array.from({ length: Math.min(100, rows - offset) }, (_, index) => ({
          title: `seed item ${offset + index}`, quantity: offset + index, client_ts: null, attributes: { tier: (offset + index) % 3, tags: ["seed"] }
        }));
        const inserted = must(await call(`/api/projects/${project.id}/data/items`, { method: "POST", token: author.token, body: { rows: batch } }), 201, "seed rows");
        author.rowIds ??= [];
        for (const row of inserted.data) { rowIds.push(row.id); if (author.rowIds.length < 50) author.rowIds.push(row.id); }
      }
      const objects = [];
      for (let index = 0; index < 20; index++) {
        const key = `seed/object-${index}.bin`;
        const content = crypto.randomBytes(64 * 1024);
        const uploaded = await call(`/api/projects/${project.id}/storage/assets/${key}`, { method: "PUT", token: owner.token, body: content, headers: { "Content-Type": "application/octet-stream" } });
        must(uploaded, 201, "seed object");
        objects.push({ key, sha256: crypto.createHash("sha256").update(content).digest("hex") });
      }
      fixtures.projects.push({ index: p, id: project.id, ownerId: owner.id, rowIds: rowIds.slice(0, 200), objects });
      log(`seeded project ${p + 1}/${projects}`);
    }
  } finally {
    await database.close();
  }
  await fs.writeFile(FIXTURES, JSON.stringify(fixtures), { mode: 0o600 });
  return { seeded: { projects: fixtures.projects.length, users: fixtures.users.length, rows_per_project: rows, objects_per_project: 20, object_bytes: 64 * 1024 }, seconds: Math.round((performance.now() - started) / 100) / 10 };
}

async function loadFixtures() {
  return JSON.parse(await fs.readFile(FIXTURES, "utf8"));
}

const WEIGHTS = [
  ["list_rows", 45], ["get_project", 10], ["session", 10], ["insert_row", 20], ["update_row", 5],
  ["download_object", 4], ["upload_object", 2], ["list_objects", 2], ["storage_usage", 2]
];
const TOTAL_WEIGHT = WEIGHTS.reduce((sum, [, weight]) => sum + weight, 0);

function pickOperation() {
  let roll = Math.random() * TOTAL_WEIGHT;
  for (const [name, weight] of WEIGHTS) { roll -= weight; if (roll < 0) return name; }
  return WEIGHTS[0][0];
}

const uploadContent = crypto.randomBytes(64 * 1024);

function operationRequest(name, user, project) {
  const base = `/api/projects/${project.id}`;
  switch (name) {
    case "list_rows": return { path: `${base}/data/items?limit=20&order=quantity.desc&quantity=gte.${Math.floor(Math.random() * 900)}`, expect: 200 };
    case "get_project": return { path: base, expect: 200 };
    case "session": return { path: "/api/auth/session", expect: 200 };
    case "insert_row": return { path: `${base}/data/items`, method: "POST", body: { title: `load ${crypto.randomUUID()}`, quantity: Math.floor(Math.random() * 1000), client_ts: Date.now(), attributes: { source: "load" } }, expect: 201 };
    case "update_row": return { path: `${base}/data/items?id=${user.rowIds[Math.floor(Math.random() * user.rowIds.length)]}`, method: "PATCH", body: { quantity: Math.floor(Math.random() * 1000) }, expect: 200 };
    case "download_object": return { path: `${base}/storage/assets/${project.objects[Math.floor(Math.random() * project.objects.length)].key}`, expect: 200, binary: true };
    case "upload_object": return { path: `${base}/storage/assets/load/${crypto.randomUUID()}.bin`, method: "PUT", body: uploadContent, headers: { "Content-Type": "application/octet-stream" }, expect: 201 };
    case "list_objects": return { path: `${base}/storage/assets?prefix=seed/&limit=20`, expect: 200 };
    case "storage_usage": return { path: `${base}/storage/usage`, expect: 200 };
    default: throw new Error("unknown operation");
  }
}

async function openRealtime(fixtures, perUser, onEvent) {
  const streams = [];
  let failures = 0;
  for (const user of fixtures.users) {
    const project = fixtures.projects[user.project];
    for (let index = 0; index < perUser; index++) {
      const controller = new AbortController();
      try {
        const response = await fetch(`${BASE}/api/projects/${project.id}/realtime?model=items`, { headers: { Authorization: `Bearer ${user.token}` }, signal: controller.signal });
        if (response.status !== 200) { failures++; await response.body?.cancel(); continue; }
        const stream = { controller, project: user.project, received: 0, ready: false, closed: false, revoked: 0, errors: 0 };
        streams.push(stream);
        (async () => {
          const decoder = new TextDecoder();
          let buffer = "";
          try {
            for await (const chunk of response.body) {
              buffer += decoder.decode(chunk, { stream: true });
              let boundary;
              while ((boundary = buffer.indexOf("\n\n")) >= 0) {
                const frame = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                if (frame.includes("event: ready")) stream.ready = true;
                else if (frame.includes("event: revoked")) stream.revoked++;
                else if (frame.includes("event: error")) stream.errors++;
                else if (frame.includes("event: postgres_changes")) {
                  const data = frame.split("\n").find(line => line.startsWith("data: "));
                  if (data) { stream.received++; onEvent(stream, JSON.parse(data.slice(6))); }
                }
              }
            }
          } catch { /* aborted */ }
          stream.closed = true;
        })();
      } catch {
        failures++;
      }
    }
  }
  const stopAt = Date.now() + 30000;
  while (streams.some(stream => !stream.ready && !stream.closed) && Date.now() < stopAt) await sleep(50);
  return { streams, failures };
}

async function mixed({ rps, duration, subscribers = 0, abortFraction = 0, maxInFlight = 2000, label = "mixed" }) {
  const fixtures = await loadFixtures();
  const realtimeLatency = [];
  const realtime = subscribers > 0 ? await openRealtime(fixtures, subscribers, (stream, event) => {
    const sent = Number(event.new?.client_ts);
    if (event.event === "insert" && Number.isFinite(sent) && sent > 0) realtimeLatency.push(Date.now() - sent);
  }) : { streams: [], failures: 0 };
  const readyStreams = realtime.streams.filter(stream => stream.ready).length;
  if (subscribers > 0) log(`${readyStreams} realtime streams ready (${realtime.failures} failed to open)`);

  const perOperation = new Map(WEIGHTS.map(([name]) => [name, { latencies: [], ok: 0, statuses: {}, errors: 0 }]));
  const timeline = [];
  const insertsPerProject = new Array(fixtures.projects.length).fill(0);
  let inFlight = 0;
  let overload = 0;
  let aborted = 0;
  let timeouts = 0;
  let peakInFlight = 0;
  const total = Math.floor(rps * duration);
  const started = performance.now();
  const startedEpoch = Date.now();
  process.stderr.write(`START ${startedEpoch}\n`);
  const pending = new Set();

  function bucket(scheduled) {
    const second = Math.floor((scheduled - started) / 1000);
    timeline[second] ||= { second, ok: 0, errors: 0, latencies: [] };
    return timeline[second];
  }

  function fire(scheduled) {
    const user = fixtures.users[Math.floor(Math.random() * fixtures.users.length)];
    const project = fixtures.projects[user.project];
    const name = pickOperation();
    const spec = operationRequest(name, user, project);
    const stats = perOperation.get(name);
    const slot = bucket(scheduled);
    const willAbort = abortFraction > 0 && Math.random() < abortFraction;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), willAbort ? 2 + Math.random() * 20 : 30000);
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    const promise = (async () => {
      try {
        const response = await fetch(`${BASE}${spec.path}`, {
          method: spec.method || "GET", signal: controller.signal,
          headers: { Authorization: `Bearer ${user.token}`, ...(spec.body && !(spec.body instanceof Uint8Array) ? { "Content-Type": "application/json" } : {}), ...(spec.headers || {}) },
          body: spec.body === undefined ? undefined : spec.body instanceof Uint8Array ? spec.body : JSON.stringify(spec.body)
        });
        await response.arrayBuffer();
        const latency = performance.now() - scheduled;
        stats.statuses[response.status] = (stats.statuses[response.status] || 0) + 1;
        if (response.status === spec.expect) {
          stats.ok++;
          stats.latencies.push(latency);
          slot.ok++;
          slot.latencies.push(latency);
          if (name === "insert_row") insertsPerProject[user.project]++;
        } else {
          stats.errors++;
          slot.errors++;
        }
      } catch (error) {
        if (willAbort) { aborted++; return; }
        stats.errors++;
        slot.errors++;
        const code = error?.cause?.code || error?.name || "error";
        if (/timeout/i.test(String(error?.name || "")) || /timeout/i.test(String(error?.message || "")) ||
            /timeout/i.test(String(code)) || code === "ETIMEDOUT") timeouts++;
        stats.statuses[code] = (stats.statuses[code] || 0) + 1;
      } finally {
        clearTimeout(timer);
        inFlight--;
      }
    })();
    pending.add(promise);
    promise.finally(() => pending.delete(promise));
  }

  let index = 0;
  while (index < total) {
    const now = performance.now();
    while (index < total && started + (index * 1000) / rps <= now) {
      const scheduled = started + (index * 1000) / rps;
      if (inFlight >= maxInFlight) { overload++; bucket(scheduled).errors++; }
      else fire(scheduled);
      index++;
    }
    const nextDue = started + (index * 1000) / rps;
    const wait = nextDue - performance.now();
    if (wait > 1) await sleep(Math.min(wait, 20));
    else await new Promise(resolve => setImmediate(resolve));
  }
  const issueEnded = performance.now();
  await Promise.allSettled([...pending]);
  await sleep(subscribers > 0 ? 3000 : 0);
  const elapsed = (performance.now() - started) / 1000;

  let expectedDeliveries = 0;
  let deliveredFromLoad = 0;
  for (const stream of realtime.streams.filter(entry => entry.ready)) expectedDeliveries += insertsPerProject[stream.project];
  deliveredFromLoad = realtimeLatency.length;
  const closedEarly = realtime.streams.filter(stream => stream.ready && stream.closed).length;
  const revocations = realtime.streams.reduce((sum, stream) => sum + stream.revoked, 0);
  const reauthorizationErrors = realtime.streams.reduce((sum, stream) => sum + stream.errors, 0);
  for (const stream of realtime.streams) stream.controller.abort();

  const operations = {};
  let ok = 0;
  let errors = 0;
  const all = [];
  for (const [name, stats] of perOperation) {
    operations[name] = { ...summarize(stats.latencies), ok: stats.ok, errors: stats.errors, statuses: stats.statuses };
    ok += stats.ok;
    errors += stats.errors;
    all.push(...stats.latencies);
  }
  return {
    label, target_rps: rps, duration_s: duration, scheduled: total, completed_ok: ok, errors: errors + overload, generator_overload: overload,
    client_aborts: aborted, timeouts, achieved_ok_rps: Math.round((ok / elapsed) * 10) / 10, issue_seconds: Math.round((issueEnded - started) / 100) / 10,
    peak_in_flight: peakInFlight, latency_all: summarize(all), operations,
    realtime: subscribers > 0 ? {
      streams_requested: fixtures.users.length * subscribers, streams_open: readyStreams, open_failures: realtime.failures,
      expected_insert_deliveries: expectedDeliveries, delivered_insert_events: deliveredFromLoad,
      delivery_ratio: expectedDeliveries ? Math.round((deliveredFromLoad / expectedDeliveries) * 10000) / 10000 : null,
      delivery_latency: summarize(realtimeLatency), streams_closed_by_server: closedEarly, revocation_events: revocations, reauthorization_error_events: reauthorizationErrors
    } : null,
    timeline: timeline.filter(Boolean).map(slot => ({ second: slot.second, ok: slot.ok, errors: slot.errors, p95_ms: summarize(slot.latencies).p95_ms })),
    started_epoch_ms: startedEpoch
  };
}

async function logins({ first = 0, count = 10, concurrency = 5, startAt = null }) {
  const fixtures = await loadFixtures();
  const users = fixtures.users.slice(first, first + count);
  // A shared start time keeps every generator container alive at once, so each has its own client address.
  if (startAt) await new Promise(resolve => setTimeout(resolve, Math.max(0, Number(startAt) - Date.now())));
  const latencies = [];
  const statuses = {};
  let cursor = 0;
  const started = performance.now();
  async function worker() {
    while (cursor < users.length) {
      const user = users[cursor++];
      const begin = performance.now();
      const result = await call("/api/auth/login", { method: "POST", body: { email: user.email, password: user.password } });
      statuses[result.status] = (statuses[result.status] || 0) + 1;
      if (result.status === 200) latencies.push(performance.now() - begin);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { logins: users.length, concurrency, statuses, latency: summarize(latencies), seconds: Math.round((performance.now() - started) / 10) / 100 };
}

async function refreshRace({ user = 0, racers = 8 }) {
  const fixtures = await loadFixtures();
  const account = fixtures.users[user];
  const login = must(await call("/api/auth/login", { method: "POST", body: { email: account.email, password: account.password } }), 200, "login");
  // Sequential rotation: each refresh revokes the previous token.
  let token = login.session_token;
  const rotations = [];
  for (let index = 0; index < 3; index++) {
    const begin = performance.now();
    const next = must(await call("/api/auth/refresh", { method: "POST", token }), 200, "refresh");
    rotations.push(performance.now() - begin);
    const old = await call("/api/auth/session", { token });
    if (old.json?.authenticated !== false) throw new Error("a rotated token still authenticates");
    token = next.session_token;
  }
  // Concurrent replay: the same token presented by several clients at once.
  const results = await Promise.all(Array.from({ length: racers }, () => call("/api/auth/refresh", { method: "POST", token })));
  const winners = results.filter(result => result.status === 200);
  const statuses = {};
  for (const result of results) statuses[result.status] = (statuses[result.status] || 0) + 1;
  const descendants = await Promise.all(winners.map(result => call("/api/auth/session", { token: result.json.session_token })));
  return {
    sequential_rotations: rotations.length, rotation_latency: summarize(rotations),
    concurrent_refreshes: racers, statuses, winners: winners.length,
    descendants_still_valid: descendants.filter(result => result.json?.authenticated === true).length
  };
}

async function rateLimit({ attempts = 30 }) {
  const email = `missing-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const results = await Promise.all(Array.from({ length: attempts }, () => call("/api/auth/login", { method: "POST", body: { email, password: "Not the right password 123!" } })));
  const statuses = {};
  for (const result of results) statuses[result.status] = (statuses[result.status] || 0) + 1;
  return { attempts, statuses };
}

const [command, ...rest] = process.argv.slice(2);
const args = options(rest);
const numbers = Object.fromEntries(Object.entries(args).map(([key, value]) => [key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value === true ? true : Number.isNaN(Number(value)) ? value : Number(value)]));
const commands = { seed, mixed, logins, "refresh-race": refreshRace, "rate-limit": rateLimit };
if (!commands[command]) {
  process.stderr.write("Usage: runner.mjs <seed|mixed|logins|refresh-race|rate-limit> [--option value]\n");
  process.exit(2);
}
commands[command](numbers).then(result => {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
}).catch(error => {
  process.stderr.write(`runner failed: ${error.message}\n`);
  process.exit(1);
});
