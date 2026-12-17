# ❄ ColdChain — Cold-Chain Cargo Capacity & Emergency Re-allocation Platform

> RajTech BD · First-round scenario assignment · Mid-Level TypeScript Backend Engineer

## ▶ Run everything (single command)

```bash
git pull && docker compose up --build
```

Then open **http://localhost:8080** (operations console + API on the same port).
Postgres, schema migrations and demo seed data are created automatically — no local setup.

Optional end-to-end concurrency tests (real HTTP + real Postgres) once the stack is up:

```bash
docker compose --profile test run --rm tests
```

## 🤖 AI coding agent(s) used

| Tool | Details |
|---|---|
| **Claude (Anthropic)** — model *Claude Sonnet 5.5* | Used through the **claude.ai chat interface** (not Claude Code / Cursor / Codex). Designed the architecture, generated all backend/frontend/Docker/test/doc files in a sandbox, type-checked the code and exercised the rescue planner there, and packaged the repo. |

The log of the session is in [`git-log.md`](./git-log.md) (see the notice at its top about what it contains). A fuller description of how the AI was used and what was and wasn't verified is in the section [AI usage](#ai-usage-and-honest-verification-status) below.

---

## What it does

A real-time B2B platform that sells **individual temperature-controlled pallet slots** (−20 °C frozen, 2–8 °C chilled) on refrigerated trucks, and **re-allocates cargo automatically when a truck breaks down or loses cooling**.

| Client problem | How it is solved here | Where |
|---|---|---|
| 1. Flash-surge overselling & split-shipment deadlocks | One DB transaction per booking. Candidate zone rows are locked `FOR UPDATE ORDER BY id` (consistent lock order ⇒ no deadlocks), the whole placement (best-fit single truck, else greedy split) is decided in memory, then **all legs commit or none do**. `CHECK (booked <= capacity)` is a DB-level backstop. | `backend/src/booking.ts` |
| 2. Duplicate webhook & retry storms | `Idempotency-Key` header, claimed with `INSERT … ON CONFLICT DO NOTHING` **inside the booking transaction**; concurrent duplicates block on the unique index, then replay the stored response. Same key + different payload ⇒ `422`. IoT alerts dedupe on `dedupeKey` **and** a partial unique index (one OPEN incident per truck+type). | `booking.ts`, `incidents.ts`, `schema.ts` |
| 3. Cooling failures & triage bottlenecks | An incident auto-generates competing rescue plans in the same request. A **local, deterministic AI-assisted planner** ranks only plans that already satisfy hard constraints (temperature class, destination, spare pallets, arrival before spoilage). A **validator re-checks every move under row locks at approval time** — nothing, including an LLM suggestion or a human override, can move cargo unless capacity and temperature guarantees hold *right now*. | `planner.ts`, `incidents.ts` |
| 4. Conflicting dispatcher overrides | Approval transactions begin with `SELECT … FROM incidents FOR UPDATE`, so competing approvals run strictly one after the other. The loser gets `409 PLAN_NOT_PROPOSED` naming the winner; other plans become `SUPERSEDED`. Optional `expectedVersion` gives optimistic concurrency. The audit row is written in the *same* transaction (hash-chained, tamper-evident). | `incidents.ts` (`approvePlan`), `audit.ts` |

## Architecture

```
 React + Vite console (TS) ──HTTP/SSE──►  Fastify API (TS, Node 20)  ──pg pool──►  PostgreSQL 16
   fleet · booking · simulators            booking engine (atomic split)             trucks / truck_zones
   incidents · plans · audit               incident intake (idempotent)              bookings / allocations
                                           rescue planner  ──►  validator            idempotency_keys
                                           approval (incident row lock)              incidents / rescue_plans
                                           hash-chained audit log                    audit_log (hash chain)
```

* **Why PostgreSQL row locks instead of Redis locks / a queue?** The scarce resource is a counter on a row that must stay consistent with allocations, idempotency records and the audit log. Doing all of it in one ACID transaction gives atomic rollback for free and removes whole classes of distributed-locking failure modes. For a prototype with one writer-heavy hot path this is the simplest design that is *provably* correct; the scaling path is in `docs/DESIGN.md`.
* **Why no ORM?** Locking clauses (`FOR UPDATE OF`, ordering, `ON CONFLICT`) are the core of the solution; plain SQL keeps them explicit and reviewable.
* **AI integration boundary:** the planner proposes, the validator disposes. By default the "AI" is a local explainable scoring heuristic (no network, no key). Setting `OLLAMA_URL` lets a *local* LLM re-rank already-feasible candidates; if it is slow, wrong or absent the deterministic choice stands, and the validator still runs at execution.

Deep-dive (lock order table, failure modes, scaling path): [`docs/DESIGN.md`](./docs/DESIGN.md).

## 🧪 Demo script (5 minutes in the console)

1. **Flash surge** → *Flash surge ×200*. 200 simultaneous bookings (30 % are ERP retries with duplicate keys) hit ~30 free frozen pallets. Response shows `confirmed pallets ≤ free`, duplicates replayed from the store, **invariants ✔**.
2. **Atomic rollback** → tick *inject crash after first leg*, book 20 frozen pallets. Server returns `500 INJECTED_FAILURE (rolledBack: true)`; capacity bars are unchanged, invariants ✔.
3. **Idempotency** → *Book*, then *Retry same key*: same `bookingId`, `idempotentReplay: true`, capacity consumed once.
4. **Alert storm** → *Alert storm ×50*: 50 duplicate cooling alerts → exactly 1 incident.
5. **Rescue** → *Reset demo data*, then **CC-101 → Cooling failure**. Two plans appear instantly. Note vaccines (medical, 90 min to spoilage) are never routed to CC-104 (too far to arrive in time) while seafood may be. Approve one plan; cargo moves, bars update live (SSE). Break a *second* truck and watch plans that relied on it be invalidated and re-computed automatically (a fully-failed lane correctly shows "no feasible rescue" instead of a dead Approve button). Use *Reset demo data* between scenarios.
6. **Dispatcher race** → reset, break CC-101 again, click **⚡ Race A vs B**: two managers approve different plans in the same instant → exactly one `APPROVED_AND_EXECUTED`, the other `REJECTED:PLAN_NOT_PROPOSED`. Audit chain badge stays ✔.

## API (all JSON)

| Method & path | Purpose |
|---|---|
| `POST /api/bookings` (header `Idempotency-Key`) | Atomic, idempotent split booking |
| `POST /api/incidents` | Open `COOLING_FAILURE` / `BREAKDOWN` / `DELAY` (idempotent; auto-creates plans) |
| `POST /api/incidents/:id/plans` | New plan: `BALANCED`/`FASTEST`/`FEWEST_SPLITS`, or `MANUAL` override with `moves` |
| `POST /api/rescue-plans/:id/approve` | `{actor, expectedVersion?}` — validated, serialised execution |
| `GET /api/state` · `/api/invariants` · `/api/audit` · `/api/audit/verify` · `/api/events` (SSE) | Read models, proofs, live updates |
| `POST /api/simulate/{surge,alert-storm,dispatcher-race}` · `POST /api/admin/reset` | Demo/test drivers |

Example:

```bash
curl -s -X POST localhost:8080/api/bookings \
  -H 'content-type: application/json' -H 'Idempotency-Key: demo-0001' \
  -d '{"customer":"Square Pharma","tempClass":"CHILLED","pallets":6,"origin":"DHK","destination":"CTG","priority":"HIGH_VALUE_MEDICAL"}'
```

## Repository layout

```
Dockerfile · docker-compose.yml     multi-stage build, db + app (+ optional tests profile)
backend/src/   booking.ts incidents.ts planner.ts audit.ts schema.ts seed.ts simulate.ts routes.ts index.ts …
backend/test/  e2e.test.ts          concurrency tests over real HTTP
frontend/src/  App.tsx api.ts       operations console
docs/DESIGN.md                      design decisions, lock ordering, scaling path
git-log.md                          AI session log
```

## Assumptions & scope

* No auth (per brief). `actor` is a free-text field recorded in the audit trail.
* One zone per temperature class per truck; truck position is a lat/lng snapshot; rescue ETA = haversine distance at 50 km/h + 15 min transfer handling.
* Rejections (e.g. `INSUFFICIENT_CAPACITY`) are stored against the idempotency key, so a retry replays the same answer; use a new key to try again.
* Demo seed: Dhaka → Chattogram corridor, 4 trucks (+1 on another lane that must never receive DHK→CTG cargo).

## AI usage and honest verification status

**Tool:** Claude (Anthropic), model Claude Sonnet 5.5, via the claude.ai chat interface. **Candidate role:** supplied the brief, directed the work, and is responsible for reviewing and running the result.

**What the AI did:** architecture and trade-off analysis; all source code, SQL schema, Dockerfile/compose, tests and documentation; self-review of lock ordering and failure modes.

**What was verified inside the AI sandbox (no network, no Docker, no Postgres available there):**
* Backend TypeScript type-checked under `strict` against stub typings for the third-party packages (no errors in project code).
* The rescue planner was compiled and executed on the seed scenario (medical cargo prioritised, too-distant truck excluded, strategies produce different plans).

**Not verified in the sandbox — please run before submitting:** `docker compose up --build`, the `tests` profile, and a click-through of the console. `package-lock.json` files are not included (packages could not be installed offline); the Dockerfile uses `npm install` with caret ranges.

## Production next steps (out of scope for the prototype)

Per-incident audit chains (the global advisory lock serialises audit appends), Postgres `LISTEN/NOTIFY` or Redis for multi-instance SSE, partitioned hot zones / sharded capacity counters for much higher write rates, real telematics ingestion behind a queue, authN/Z, observability, load testing with k6.
