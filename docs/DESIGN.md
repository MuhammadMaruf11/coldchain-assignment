# Design notes

## 1. Invariants the system guarantees

| # | Invariant | Enforced by |
|---|---|---|
| I1 | `booked <= capacity` for every zone (no overselling) | row locks + `CHECK zone_not_oversold` |
| I2 | `zone.booked == Σ ACTIVE allocation pallets in that zone` | single-tx updates of both; verified by `/api/invariants` |
| I3 | Every shipment is fully allocated or not at all (no partial split) | one tx per booking; verified: `bookings.pallets == Σ ACTIVE allocations` |
| I4 | One effect per `Idempotency-Key` | PK on `idempotency_keys`, claimed inside the booking tx |
| I5 | One OPEN incident per (truck, type) | lock + `dedupe_key UNIQUE` + partial unique index |
| I6 | At most one rescue plan executes per incident decision | `SELECT … FROM incidents FOR UPDATE` before any plan work |
| I7 | Cargo only moves to an ACTIVE, operational zone of the same temperature class and destination, with enough free pallets | `validateMoves(lock=true)` at execution |
| I8 | Audit trail cannot diverge from state and is tamper-evident | audit row written in the same tx; SHA-256 chain verified by `/api/audit/verify` |

`GET /api/invariants` evaluates I1–I3 inside a `REPEATABLE READ READ ONLY` snapshot so concurrent writers cannot cause false alarms.

## 2. Lock ordering (deadlock avoidance)

All transactions acquire locks in this order; within a class, always ascending id.

1. `incidents` row (approve, create-plan)
2. `rescue_plans` row (approve)
3. `truck_zones` rows `ORDER BY id` (booking, incident intake, approve)
4. `allocations` rows `ORDER BY id` (approve)
5. global advisory lock `727001` for the audit chain (always the **last** statement of a tx)

Because the order is a total order, cycles cannot form. As defence in depth `withTx` retries `40P01`/`40001` with jittered backoff and sets `lock_timeout = 10s` (surfaced as `503 LOCK_TIMEOUT_RETRY`).

## 3. Booking algorithm

1. Claim idempotency key (or replay stored response).
2. Lock all zones on the requested lane that are ACTIVE, operational, temperature-compatible and have free pallets. Under `READ COMMITTED`, a waiter re-evaluates the `free > 0` predicate against the latest committed row, so it never sees stale capacity.
3. If `Σ free < requested` → store `409 INSUFFICIENT_CAPACITY`, write nothing else.
4. Prefer **best fit** (smallest single zone that fits ⇒ no split, least fragmentation); otherwise **greedy split** over largest free zones (fewest trucks). `allowSplit=false` forbids splitting.
5. Write booking + every leg + counters, audit row, store response; commit once.

## 4. Disruption handling

* **Intake** (`POST /api/incidents`): lock the truck's zones, deduplicate, mark zones non-operational (cooling failure → affected zones; breakdown → all zones) so new bookings cannot land on the distressed truck *in the same instant*.
* **At-risk cargo:** cooling failure/breakdown → cargo in the affected zones; delay → cargo whose spoilage deadline falls before `ETA + delay`.
* **Planner** (`planner.ts`): cargo sorted medical-first, then earliest deadline. Candidates are filtered by hard constraints; strategy weights (time vs. fewest splits vs. tight fit) only rank survivors. Output includes a human-readable rationale and any *unresolved* cargo with a reason code (`NO_SPARE_CAPACITY`, `SPOILAGE_WINDOW_TOO_TIGHT`, `NO_COMPATIBLE_TEMPERATURE_ZONE`).
* **Optional local LLM:** `OLLAMA_URL`/`OLLAMA_MODEL`. It may only re-order the already-feasible list; failures/timeouts (4 s) fall back silently.
* **Validator** is the single gate for automated plans, LLM-influenced plans and manual overrides.

## 5. Dispatcher conflicts

```
Manager A: approve plan #1        Manager B: approve plan #2
   BEGIN                              BEGIN
   SELECT incident FOR UPDATE ✔       SELECT incident FOR UPDATE … waits
   validate + move cargo
   plan#1 EXECUTED, plan#2 SUPERSEDED
   audit row; COMMIT                  wakes up, re-reads plan#2 → SUPERSEDED
                                      → 409 PLAN_NOT_PROPOSED {executedPlan: #1, decided_by: A}
```

A plan whose assumptions changed (e.g. capacity consumed by a booking in between) is marked `STALE` and refused with the violations listed; nothing moves.

## 6. Trade-offs & scaling path

* **Single Postgres primary** is the serialisation point for hot zones. Throughput is bounded by per-row lock hand-off (thousands of bookings/s per hot lane is realistic; contention concentrates on the last free slots, by nature of the problem). To scale: shard by lane/hub, split capacity into sub-counters, or move the reservation step to a partitioned single-writer actor per lane with the same invariants.
* **Global audit advisory lock** serialises audit appends; switch to per-entity chains (e.g. per incident) with a periodic global anchor.
* **SSE bus is in-process**; use `LISTEN/NOTIFY` or Redis pub/sub across instances.
* **Idempotency retention:** add a TTL job for `idempotency_keys` in production.
