# Load test and RLS performance report — RC-1

Date: 2026-12-12. All numbers below were measured; nothing is extrapolated. **No capacity figure in this report
applies to hardware or topologies other than the one described.**

## Test environment

| Item | Value |
|---|---|
| Host | Intel Core Ultra 7 256V, 16 GiB RAM, Windows 11, Docker Desktop (WSL2 kernel 6.6.87.2) |
| Docker VM | 8 vCPU, 7.5 GiB, shared with about 25 unrelated containers (not stopped for the test) |
| Service | One instance, `node:22-alpine` (Node 22.23.4, libuv 1.51.0), `NODE_ENV=production`, pool `BASE_DATABASE_POOL_MAX=10`, default `UV_THREADPOOL_SIZE` (4), TLS to PostgreSQL |
| Database | `postgres:17-alpine` 17.12, default configuration, TLS |
| Load generator | Same Docker VM (`tests/release/load/runner.mjs`, open-loop: requests are issued on schedule regardless of completions, up to 2,000 in flight) |
| Dataset | 10 projects, 50 users (owner, admin, 3 editors per project), 1,000 rows per project model, 20 objects of 64 KiB per project |
| Mix | list rows 45 % (filtered, ordered, limit 20), insert row 20 %, get project 10 %, session 10 %, update own row 5 %, download 4 %, upload 64 KiB 2 %, list objects 2 %, storage usage 2 % |
| Realtime | 4 streams per user (200 streams) during sustained/peak/stress |

The service, database and load generator compete for the same 8 vCPUs, and unrelated containers ran
concurrently. Results are therefore a lower bound for a dedicated deployment, but they are not a sizing
guarantee for one.

## 1. Original observation

The first run of the expected-load profile (`RC_LOAD_QUICK`, migration head 0016) could not sustain the warm-up
rate:

| Scenario | Target | Achieved OK/s | Errors | p50 | p95 | p99 | PostgreSQL CPU mean/max | Node CPU mean/max | Pool waiting max |
|---|---|---|---|---|---|---|---|---|---|
| warm-up (10 s) | 50/s | 30.0 | 3.8 % | 2,809 ms | 5,682 ms | 6,210 ms | 295 % / 700 % | 23 % / 73 % | 116 |
| sustained (20 s) | 100/s | 26.8 | 47.7 % | 9,393 ms | 15,329 ms | 15,811 ms | 253 % / 600 % | 34 % / 80 % | — |
| peak (15 s) | 200/s | 25.9 | 70.9 % | 10,033 ms | 15,619 ms | 15,944 ms | 245 % / 790 % | 34 % / 95 % | — |

Errors were `503 DATABASE_UNAVAILABLE` (pool checkout timeout). PostgreSQL used up to all 8 vCPUs while the
Node.js process stayed lightly loaded. **This ~30 requests/s figure is a symptom, not the service's capacity,
and is not used as a capacity number.**

## 2. Root cause: per-row RLS role checks (confirmed)

Query plans for the exact SQL and parameters the service issues were captured with
`EXPLAIN (ANALYZE, BUFFERS, VERBOSE)` (`npm run test:release:plans`) in separate disposable environments at
migration heads 0016, 0017, 0018, 0019 and 0020. Each had 2 projects, 10 memberships, 1,000 rows per model and
20 objects; each case used 15 measured runs after 3 warm-up runs. Medians are shown; p90 values and complete
plans were saved in local ignored `.feltus-runtime/rc-rls-*-resume.json` captures. "RLS off" disables row-level
security on the case's tables inside a rolled-back transaction in that disposable database only, to isolate the
policy cost. Function calls are counted with `track_functions = all`.

| Query | 0016 RLS on (ms) | RLS off (ms) | 0017 RLS on | 0018 RLS on | 0019 trial RLS on | 0020 final RLS on | Recorded role-helper calls 0016 → 0017 → 0018 → 0019 → 0020 |
|---|---:|---:|---:|---:|---:|---:|---|
| Model lookup | 2.223 | 0.089 | 2.855 | 0.477 | 0.643 | 0.641 | 3 `has_project_role` → 3 `current_project_role` + 3 nested → 3 → 3 → 3 |
| List rows, admin, `quantity >= 450` (load mix) | **159.091** | **0.358** | 2.105 | **0.548** | 0.651 | 0.698 | `has_project_role` 1,000 → 2 nested → `current_project_role` 2 → 1 → 2 |
| List rows, admin, whole table | **341.331** | **0.478** | 2.568 | **0.667** | 0.866 | 0.838 | `has_project_role` 1,800 → 2 nested → `current_project_role` 2 → 1 → 2 |
| List rows, owner, `quantity >= 450` | **139.210** | **0.284** | 2.076 | **0.503** | 0.580 | 0.699 | `has_project_role` 1,000 → 2 nested → `current_project_role` 2 → 1 → 2 |
| Insert row, admin | 1.612 | 0.127 | 2.062 | 0.447 | 0.528 | 0.444 | `has_project_role` 2 → 2 nested → `current_project_role` 2 → 2 → 2 |
| Update own row, owner | 2.879 | 0.145 | 4.264 | 0.524 | 0.782 | 0.676 | `has_project_role` 4 → 4 nested → `current_project_role` 4 → 4 → 4 |
| Storage usage | **4.819** | 0.027 | 1.790 | **0.240** | 0.269 | 0.350 | `has_project_role` 40 → 2 nested → `current_project_role` 2 → 1 → 2 |
| Storage object lookup (download) | 2.063 | 0.029 | 2.518 | 0.287 | 0.340 | 0.332 | `has_project_role` 3 → 3 nested → `current_project_role` 3 → 2 → 3 |
| Storage list | **5.993** | 0.098 | 2.842 | **0.334** | 0.452 | 0.399 | `has_project_role` 41 → 3 nested → `current_project_role` 3 → 2 → 3 |
| Realtime authorization | 1.423 | 0.699 | 1.661 | 0.708 | 0.978 | 0.799 | Unchanged direct authorization path |
| Session lookup (`read_session`) | 0.272 | — | 0.206 | 0.147 | 0.430 | 0.225 | Unchanged |

The model-list plan scanned 1,000 rows and returned 20 at every migration head, with the same sequential scan
when RLS was disabled. Planning medians were 0.188 ms (0016), 0.187 ms (0017), 0.156 ms (0018), 0.222 ms
(0019) and 0.203 ms (0020). The filtered list had 6,032 shared-buffer hits and no reads at 0016, versus 34 hits
and no reads at 0018/0020. The whole-table list was 10,832 hits at 0016 and 34 at 0018/0020. No quantity
index was present or added: RLS-on and RLS-off plans both use a sequential scan; the optimization removes
repeated membership work rather than hiding a data-index issue.

Findings:

- **Rows scanned vs returned.** The list query scans all 1,000 rows (sequential scan; the model has no index on
  `quantity`, the same with RLS off) and returns 20. Before 0017, `track_functions` recorded 1,000 calls for the
  filtered admin query and 1,800 for the whole-table query.
- **Repeated membership lookups.** Each `has_project_role()` call is a `SECURITY DEFINER` SQL function with a
  pinned `search_path`, so PostgreSQL cannot inline it; every call executes the membership, project-status and
  restore-fence lookups again, and PostgreSQL 17 re-plans the body of a non-inlined SQL function on every
  statement. The filtered query's measured RLS execution delta fell from 158.733 ms at 0016
  (159.091 − 0.358) to 0.278 ms at 0018 (0.548 − 0.270), a 99.8 % decrease.
- **`current_user_id()` / `current_project_id()`** are inlinable `STABLE` functions over transaction-local
  settings; they were cheap. Wrapping them in scalar subqueries turns them into one-time init plans.
- **Indexes.** `project_memberships` has a unique primary-key index `(project_id, user_id)` and
  `project_memberships_user_idx (user_id, project_id) WHERE status = 'active'`. At realistic size (10,010
  memberships, 2,002 projects, 2 % suspended, created in a rolled-back transaction and analyzed), the plan uses
  `project_memberships_user_idx` plus an index-only scan on `projects_pkey`, with 7 shared-buffer hits and no
  reads; the membership lookup took 0.089 ms in the 0018 plan. The admin list at that size measured 100.314 ms
  at 0016 and 0.565 ms at 0018. At the initial size the planner prefers a sequential scan over 10 memberships,
  which is correct. **No index was added**: the existing membership indexes were used at realistic size and the
  slow model query had the same sequential scan with RLS disabled.

## 3. Candidates

| Candidate | Change | Verdict |
|---|---|---|
| A — 0017 | `current_project_role()` (SQL, `SECURITY DEFINER`) resolves the caller's current project membership and fences; project policies call it through statement-level scalar subqueries. | Removes the per-row cost (filtered listing 159.1 ms → 2.11 ms), but the function still invokes `has_project_role()` and PostgreSQL re-plans nested SQL function bodies; **0018 supersedes this implementation.** |
| B — 0018 | Reimplements `current_project_role()` in PL/pgSQL as one equivalent query whose plan is cached per connection. | Filtered listing 159.091 ms → 0.548 ms; the RLS-only execution delta falls from 158.733 ms to 0.278 ms (99.8 % lower). Recorded role-check calls fall from 1,000 to 2 per statement. **Chosen.** |
| C — 0019 | Rewrites ownership policy predicates to resolve one role value and compare it to an owner-dependent allowed-role array. | Filtered-list RLS-only delta 0.278 ms at 0018 vs 0.269 ms at 0019 (3 % lower, within run variation); whole-table delta rose from 0.276 ms to 0.395 ms. **Rejected as no material gain; 0020 restores the 0018 policy expressions.** |

All changes are forward-only migrations; no historical migration was edited. The final shipped policy shape after
0020 is equivalent to 0018. The 0019 trial is retained in migration history because it was applied locally before
the benchmark decision; 0020 rolls it forward to the selected shape.

### Representative plans

For the admin list query, `EXPLAIN ANALYZE` showed a sequential scan of the same 1,000 model rows with either RLS
setting. A representative 0016 plan reported 6,032 shared-buffer hits and `Execution Time: 159.091 ms`; with RLS
disabled it reported 22 hits and `Execution Time: 0.358 ms`. The 0018 plan remained a sequential scan but reported
34 hits and `Execution Time: 0.548 ms`; its RLS-off comparison was 22 hits and 0.270 ms. Reads were zero in these
hot-cache plan runs. Median planning times were 0.188 ms and 0.156 ms, so planning did not explain the change.

The membership lookup at realistic scale used `Index Scan using project_memberships_user_idx` with both
`user_id` and `project_id` in the index condition, followed by `Index Only Scan using projects_pkey`; it used 7
shared-buffer hits and no disk reads. The existing partial active-membership index therefore covers the query.

Sanitized excerpts of the measured plans (UUIDs removed; median values are in the table above):

```text
0016 RLS on:
  -> Seq Scan on feltus_p_<project>.m_items base (... actual rows=550 loops=1)
       Filter: quantity >= 450 AND project_id = current_project_id()
               AND has_project_role(project_id, current_user_id(), NULL)
               AND (owner_user_id = current_user_id() OR has_project_role(project_id, current_user_id(), {owner,admin}))
       Rows Removed by Filter: 450
       Buffers: shared hit=6032
  Planning Time: 0.230 ms
  Execution Time: 116.210 ms   -- this plan sample; 15-run median: 159.091 ms

0018 RLS on:
  -> Seq Scan on feltus_p_<project>.m_items base (... actual rows=550 loops=1)
       Filter: (InitPlan role IS NOT NULL) AND quantity >= 450
               AND project_id = InitPlan project
               AND (owner_user_id = InitPlan user OR InitPlan role = ANY ({owner,admin}))
       Rows Removed by Filter: 450
       Buffers: shared hit=34
  Planning Time: 0.213 ms
  Execution Time: 0.538 ms    -- this plan sample; 15-run median: 0.548 ms

Membership lookup at 10,010 memberships:
  Index Scan using project_memberships_user_idx
    Index Cond: (user_id = <uuid> AND project_id = <uuid>)
  Index Only Scan using projects_pkey
    Index Cond: (id = <uuid>)
  Buffers: shared hit=7
  Execution Time: 0.089 ms
```

### Security equivalence

`npm run test:database:rls` evaluates every rewritten policy (18) against the exact pre-0017 policy expression
for every combination of 9 actors (owner, admin, editor, viewer, suspended editor, invited admin, owner of
another project, unknown user, no user) × 3 project contexts × 7 project states (active; suspended membership;
deleting; deleting during the owner's pre-deletion backup; replacement-restore fence seen from another
transaction; the restore's own transaction; a finished restore's fence), plus enforcement as the runtime role
(visible rows, cross-project rows, own-row inserts). More than 10,000 evaluations; all equal. It also compares
`current_project_role()` with `has_project_role()` for six role sets. A deliberate mutation (removing one owner
condition from a storage policy) is detected. The test passes with 0017 alone and with 0018.

The full integration suite (tenant isolation, role authorization, cross-project denial, suspended memberships,
storage authorization, project deletion and recovery, replacement-restore fencing, realtime revocation, backup
and restore authorization) passes with the final 0020 schema; see [§6](#6-regression-results).

## 4. Second defect found by the load test: descriptor double close

The capacity runs at 0016 and 0017 aborted the service under load (exit 139,
`Assertion failed: errno == EEXIST (../deps/uv/src/unix/linux.c: uv__io_poll: 1430)`), at warm-up on 0016 and
at 200 requests/s on 0017, immediately after `EBADF` errors in downloads. The cause was in FELTUS BASE, not
Node.js: storage downloads closed their file descriptor twice, so the second close could destroy a descriptor
the kernel had already reused for another request's file or socket. Fixed and covered by
`test:storage:descriptors` ([security review](security-review.md), R-6). **All capacity measurements taken
before this fix are affected by it.**

### Test-profile correction

The prior load generator seeded one owner and four admins per project, although this report's intended mix is one
owner, one admin and three editors. The release-test fixture now follows the documented role mix. Historical
throughput rows therefore also differ in authorization mix and must not be used as a same-profile capacity
comparison. The isolated query-plan evidence is separate and remains valid; no RLS policy change is implied.

The one pre-fix run that completed its sustained phase (0017, capacity mode) is recorded for reference:

| 0017, before the descriptor fix | Target | Achieved OK/s | Errors | p50 | p95 | p99 | PostgreSQL CPU mean/max | Node CPU mean/max | Pool waiting max | Realtime delivery |
|---|---|---|---|---|---|---|---|---|---|---|
| warm-up (20 s) | 50/s | 49.9 | 0.10 % | 21 ms | 89 ms | 161 ms | 51 % / 108 % | 29 % / 47 % | 0 | — |
| sustained (120 s) | 100/s | 96.2 | 0.06 % | 215 ms | 2,473 ms | 3,365 ms | 174 % / 341 % | 79 % / 126 % | 276 | 48,640 / 48,640, p95 2,642 ms |
| peak (60 s) | 200/s | — | — | — | — | — | — | — | — | aborted (R-6) |

Compared with the original observation, PostgreSQL CPU at twice the request rate fell from 250–295 % to 174 %,
and warm-up latency fell from p50 2.8 s to 21 ms. Sustained latency was bursty (p95 per second alternated between
about 80 ms and 2.7 s), with the pool saturated during bursts; whether the descriptor defect (which could also
close pooled database connections) caused the bursts is not yet known.

## 5. Capacity after both fixes

**Not measured.** The post-fix comparison (0016 baseline, 0017, 0018 and 0018 with a 20-connection pool, using
the same load profile) was interrupted when Windows bugchecked with `0x1A MEMORY_MANAGEMENT` during the baseline
sustained phase and the machine rebooted. The cause has not been determined. Docker Desktop was not running after
the reboot; it has since restarted, and the isolated plan, integration, upgrade, restore and hosting checks have
completed.

### Staged validation status

Stage 1's five-minute load **did not start** because the host failed the resource preflight. Four read-only host
samples showed 926–1,092 MiB available memory, 70.8–92.8 % total CPU, and 47.2–47.3 % committed memory. Docker
reports an 8-vCPU, 7.5-GiB VM sharing the host with several unrelated running services. No test requests were
issued. This is an environment safety block, not an application failure or a failed/skipped test; no capacity
metrics were generated. Stages 2 and 3 depend on a clean Stage 1 and were not started. No suitable separate host
is available in this environment, so the long-duration validation is externally blocked until the workstation is
quiet or a dedicated runner is available. The 45-minute benchmark was not run.

After preparing the staged runner, its Stage 1 entry point was invoked on this Windows workstation and immediately
refused with `CAPACITY_PREFLIGHT_BLOCKED: staged capacity runs require a dedicated Linux host.` The result record
contains no environment or scenario measurements. This platform gate runs before any test Docker resources are
created; no workload traffic was issued.

The load generator records achieved requests/s, p50/p95/p99, PostgreSQL and Node CPU, pool waiting/utilization,
errors/timeouts and realtime delivery. Host memory, database wait events and disk I/O will also be captured for
staged runs where available. **None of those capacity metrics have been measured after the storage descriptor
fix.** No capacity result is inferred from query-plan timing.

### Release recommendation

There is no safe production request-rate recommendation yet. Do not use the original ~30 requests/s observation
or the pre-descriptor-fix 49.9/96.2 OK requests/s results to size production. Keep RC-1 capacity unqualified
until the same comparison completes after the descriptor fix, on the described shared host or preferably a
dedicated test host. The RLS root cause is confirmed and its query-level cost is fixed; service-level capacity
and the remaining pool/round-trip bottleneck are still unconfirmed.

## 6. Regression results

See the release validation summary in [production readiness](../production-readiness.md).

## 7. Remaining bottleneck (unconfirmed hypothesis)

In the pre-descriptor-fix 0017 sustained run, the 10-connection pool accumulated up to 276 waiters while Node
CPU averaged 79 % and PostgreSQL CPU averaged 174 %. Project requests make multiple TLS database round trips
(fence lock, `BEGIN`, role/context setup, query, `COMMIT`, unlock), and session lookup uses another transaction.
Pool hold time, network round trips and Node event-loop pressure are possible remaining limits. Because no
post-fix load result exists, none is confirmed as the current bottleneck. A 20-connection pool comparison is
included in the paused §5 test profile and is a configuration test, not a proposed default change.
