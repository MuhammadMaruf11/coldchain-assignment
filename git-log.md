# git-log.md — AI coding session log

> ## ⚠ Read this first (authenticity notice)
> The assignment asks for the *original, unmodified log file of the AI coding agent*. This project was built
> in a **claude.ai chat session** (Claude Sonnet 5.5), which does **not** produce a Claude Code–style raw
> log file. This document is therefore a **faithful, chronological transcript of the session**: the prompt the
> candidate gave, and every action/command the AI ran in its sandbox with the real outcome. It was written from
> the session itself, not reconstructed to look like a CLI agent log, and nothing in it is claimed that did not happen.
>
> If you also used another tool (Claude Code, Cursor, Codex, …) or want to attach the raw chat export from
> claude.ai (Settings → Privacy → Export data, or copy/share the conversation), **append it below under
> "Appendix A"** so the repository contains the unedited original as well.

## Session metadata

| Field | Value |
|---|---|
| Date | 2026-12-17 |
| Tool | Claude (Anthropic) — claude.ai chat interface |
| Model | Claude Sonnet 5.5 |
| Sandbox capabilities used | file creation, bash, TypeScript compiler (`tsc` 6.0.3), Node 22 |
| Sandbox limitations | **No network access, no Docker, no PostgreSQL** → `npm install`, `docker build`, and live DB runs were not possible there |

## 1. Prompt given by the candidate

Attached: `Candidate-Facing_Technical_Assignment-5.pdf` (RajTech BD first-round brief) plus the invitation e-mail text.

Brief, summarised: build a **B2B Cold-Chain Cargo Capacity & Emergency Re-allocation Platform** — TypeScript
frontend + backend, single-command Docker run, no authentication; must handle (1) flash-surge overselling and
atomic split-booking/rollback, (2) duplicate webhook/retry storms (idempotency), (3) mid-route cooling-failure
triage with a **locally-running AI-assisted rescue planner** that cannot violate capacity/temperature
guarantees, (4) conflicting dispatcher overrides with a consistent audit trail; plus a functional ops console.
Deliverables: public repo, README with the single Docker command and AI agents used, `git-log.md`.

Candidate's instruction (verbatim):

> after completing this task give me zip file with well documented log md file and describe about ai tool what i used thank u

## 2. Chronological action log

| # | Action | Result |
|---|---|---|
| 1 | Read the PDF brief and e-mail; extracted the 4 business problems, constraints (TypeScript only, one Docker command, no auth, local AI) and submission rules. | Requirements list drafted. |
| 2 | Saved a short note about the assignment to the assistant's memory (task context only). | OK |
| 3 | `node -v; npm -v; which tsc` to inspect the sandbox. | Node v22.23.5, npm 10.9.9, global `tsc` available; no network. |
| 4 | **Architecture decision:** Fastify + PostgreSQL (plain SQL via `pg`) + React/Vite, all TypeScript. Concurrency via row locks (`FOR UPDATE ORDER BY id`), in-tx idempotency keys, incident-row lock for dispatcher conflicts, hash-chained audit log, deterministic validator gating a local heuristic planner (optional Ollama advisor). | See `docs/DESIGN.md`. |
| 5 | Created `backend/` foundation: `package.json`, `tsconfig.json`, `schema.ts`, `util.ts`, `db.ts` (pool, `withTx` with deadlock retry), `events.ts`, `audit.ts`, `seed.ts`. | Files written. |
| 6 | Created `booking.ts` (atomic split booking + idempotency + chaos hook) and `planner.ts` (local rescue planner, optional Ollama ranker). | Files written. |
| 7 | Created `incidents.ts` (alert-storm-safe intake, at-risk cargo, plan creation, `validateMoves` safety gate, `approvePlan` with incident-row lock). | Files written. |
| 8 | Created `simulate.ts` (surge / alert-storm / dispatcher-race drivers, invariant checker), `routes.ts`, `index.ts`. | Files written. |
| 9 | `tsc --noEmit --strict … src/*.ts` with ambient stubs for packages that could not be installed (first attempts failed on CLI flags: `--types ""`, tsconfig/`--ignoreConfig`, deprecated `moduleResolution`; corrected). | **No errors in project logic.** Only `implicit any` notes on Fastify handler params, which are artifacts of stubbing Fastify as `any` (real types infer them). |
| 10 | Compiled `util.ts` + `planner.ts` with `tsc` and ran them with Node on the seed scenario (VAX 5 pallets medical/90 min, SEA 3 pallets/360 min). | BALANCED → both to CC-102; FASTEST → VAX split CC-103(2)+CC-102(3); FEWEST_SPLITS → both to CC-102; CC-104 correctly excluded for medical cargo (ETA 106 min > 90 min slack). |
| 11 | Created the React console: `frontend/` (`App.tsx`, `api.ts`, `styles.css`, Vite config). Type-check with stubs for React. | Only stub-induced `any` notes; syntax OK. |
| 12 | Created `backend/test/e2e.test.ts` (surge, idempotency, key reuse, rollback, alert storm, dispatcher race, validator refusal). Adjusted the rollback test to 20 pallets so the booking genuinely needs a split. | Written; **not executed** (no Docker/Postgres in sandbox). |
| 13 | Created `Dockerfile` (3-stage), `docker-compose.yml` (db + app + optional `tests` profile), `.dockerignore`, `.gitignore`. | Written; **not built** in sandbox. |
| 14 | Code review pass on SQL/locking: lock order, `FOR UPDATE OF` with `ORDER BY`, `UPDATE … SET` semantics for the `MOVED` status, parameter type inference in `$n::text`/`$n::numeric`. Fixed: spoilage interval expression (`$8::numeric * interval '1 hour'`); migration advisory lock now released in `finally`. | Applied. |
| 15 | Wrote `README.md` (single command at top, AI tools used, problem→solution map, demo script, API), `docs/DESIGN.md`, and this file. | Done |
| 16 | Packaged the repository as a zip for the candidate. | See final reply. |
| 17 | **Follow-up after the candidate ran the stack and sent a screenshot + page text of the console.** Observed: all five trucks OFFLINE after many incidents; every plan `STALE` with `409 PLAN_INVALID_AT_EXECUTION` (the validator was correct — rescue targets had since failed); CC-101 showed `DEGRADED` although it had broken down; zero-move plans still showed *Approve* buttons; CC-201's reason code said "no compatible temperature zone" when the real cause was no other truck on its lane. Candidate also asked for the rescue-plans panel to be sticky. | Root causes identified. |
| 18 | Backend fixes: (a) a cooling/delay alert can no longer downgrade a `BROKEN_DOWN` truck, and alerts on an already broken-down truck return `409 TRUCK_ALREADY_BROKEN_DOWN`; (b) new `refreshPlansAfterTopologyChange` — after a new incident or an executed plan, other open incidents' PROPOSED plans that no longer pass the validator are marked `STALE` (audited `PLAN_INVALIDATED_BY_FLEET_CHANGE`) and fresh plans are computed automatically; (c) identical PROPOSED plans are de-duplicated; (d) new reason code `NO_ACTIVE_TRUCK_ON_LANE`; (e) dispatcher-race ignores zero-move plans and falls back to both managers approving the same plan. | Type-check clean; planner re-run confirms new reason code. |
| 19 | Frontend fixes: rescue-plans column is `position: sticky` (own scroll, pinned heading; disabled on narrow screens); stale/superseded plans collapsed under "Plan history"; *Approve* hidden for zero-move plans or plans whose target truck is no longer ACTIVE, with an explanatory note; *Race* disabled without a feasible plan; alert-storm button targets the first ACTIVE truck instead of hard-coded CC-101. | Type-check (stubbed React) clean. |
| 20 | Added two e2e tests (no status downgrade; automatic re-plan after a second outage). | Written; **not executed** (no Docker/Postgres in sandbox). |
| 21 | Re-packaged the zip. | See final reply. |

## 3. Verification status (honest summary)

| Check | Status |
|---|---|
| Backend TypeScript `strict` type-check (stubbed third-party types) | ✅ passed for project code |
| Planner logic executed on seed data | ✅ behaves as designed |
| Frontend syntax / project-level types | ✅ (React types stubbed) |
| `docker compose up --build` | ⚠ **not run** — candidate must run |
| e2e tests (`docker compose --profile test run --rm tests`) | ⚠ **not run** — candidate must run |
| Manual click-through of the console | ⚠ **not done** |
| `package-lock.json` | ⚠ not generated (offline); Dockerfile uses `npm install` |

Recommended before submitting: run the stack, run the tests, click through the demo script in the README, fix anything
that fails, commit, push to a **public GitHub repository**, and e-mail only the repository link to
`assistant.hr@rajtechbd.com` before **December 25, 2026**.

## Appendix A — raw agent logs (candidate to append)

<!-- Paste the unedited export of any additional AI tool logs / the claude.ai conversation export below this line. -->
