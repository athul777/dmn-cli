# dmn v2 — implementation plan

> **Status:** ratified 2026-06-14 (DMN-35). Answers *how and in what order*.
> **Canon for *what*:** `prototype/dmn-v2-gui/PRODUCT-V2.md` (decision log D-1..D-32) — on any
> conflict, the product doc wins. The locked architecture summary lives in the Linear project
> description; this plan is the sequenced build derived from both. Any change to the product model
> lands as a new/amended **D-n** in PRODUCT-V2.md, never silently here.

## 1. Context

The product model is converged and ratified, the prototype validates it end-to-end (engine + SSR
smokes green), and the system architecture is locked (grilled under DMN-35). What was missing is
the bridge from spec → build: a committed system design, the persistence/transport decisions, a
per-module verdict over v1, and a sequenced roadmap. This document is that bridge. From it, the
Linear milestones are reset and the MVP issues are cut.

The build discipline is **engine-first** and **builder ≠ target**: a pinned, frozen builder drives
the autonomous track against this repo; the engine spine lands and goes green before the GUI
consumes it; v1 stays frozen-in-place and the 722-test suite stays green on every PR.

## 2. Decisions locked (2026-06-14)

- **Config locus = store-canonical (SQLite).** Workflows, the stage catalog, profiles, skills, and
  MCP servers are SQLite rows, created/edited via verbs through the Library GUI; the store is the
  single source of truth and the engine reads config straight from it. Consequences:
  1. **Bootstrap by seeding**, not config files — `dmn init` / first `serve` seeds the bundled
     defaults (default catalog, one implement→review→merge workflow, starter profiles).
  2. **`dmn.config.ts` shrinks to identity + wiring** (D-7): repo identity, secrets/tokens,
     container-backend endpoints, worktree mechanics — *not* the composable config.
  3. The **Library GUI is the only config editor**; every change is a verb → ledger event
     (auditable). Cross-repo export/versioning is deferred to the D-line.
- **Events are a typed discriminated union.** Each event type has a typed payload, registered
  next to the verb that emits it (`verb → emits event X`). Replay-safe, self-documenting, pairs
  cleanly with the verb registry.
- **One `Run` spans the whole pipeline passage.** The envelope re-resolves and freezes at each
  stage boundary, so the run's model legitimately changes mid-route; a spec-side custom stage is
  its own short `kind:"stage"` run (§4.7).
- **Web-first delivery** (D-31): the daemon serves the GUI; Electron is a deferred thin wrapper.

## 3. Architecture

### 3.1 Component boundaries

v2 grows in this repo/package as new sibling modules under `src/`; the `dmn` binary gains `serve`;
the web client lives in `web/` with its own `package.json` (React 19). v1 is **frozen in place** on
`main` until a post-MVP prune chore; Mandala and the builder run from the `~/.dmn-stable` pin.

| Module | Responsibility |
|---|---|
| `src/store` | `bun:sqlite`, one WAL-mode db per repo. The `events` table **is** the ledger (monotonic `seq`, append-only); entity tables hold current state; every verb = one transaction (event row + state rows). The engine works on an in-memory store loaded at boot, write-through per mutation; state is always rebuildable from events. |
| `src/verbs` | The single write surface. One **verb registry**: `name → payload schema → handler (validate → transaction → poke tick)`. Two thin facades generated from it — MCP tools (agents + plan chat) and `POST /api/verb/<name>` (browser). Grants = filtering the registry (per-run token for agents, session for the browser). |
| `src/engine` | The **resolver** (defaulting chain → frozen Dispatch Envelope) and the pure, idempotent **5-phase tick** (ADVANCE / ROUTE / MERGE / SCHEDULE / GATES). Event-poked reconciliation: fired immediately on any event plus a ~5s heartbeat fallback. Unit-testable exactly like the prototype engine. |
| `src/server` | Bun HTTP+WS. Serves the verb facades, the WS snapshot+tail bus, the HTTP MCP agent channel (per-run bearer tokens), and the static web client. |
| `web/` | React 19 client, graduated from `prototype/dmn-v2-gui/app/ui/`. WS connect → entity snapshot → live event tail → client-side store. History/Stats are server-side SQL projections. |

### 3.2 Data model — four entity groups + the ledger

The prototype's `RepoState` is one in-memory blob with sim-only fields (`fate`, tick-time, scripted
chat phases). The real model splits into SQLite tables, drops the sim fields (real timestamps
replace ticks), and makes the `events` table the ledger spine.

| Group | Entities | Notes |
|---|---|---|
| **Spec** (authored) | `Project`, `Milestone`, `Item`, `BlockerEdge` | Item = markdown body + labels (organizational only) + position (stageId) + the **three config fields** (`workflow`/`modelProfile`/`infraProfile`) + lint-derived `acs`/`filesToModify`/`testCmds`. |
| **Config** (the "Agents" side) | `Stage` catalog, `Workflow`(+`Binding`), `ModelProfile`, `InfraProfile`, `Skill`, `McpServer`, `Memory` | Catalog is repo-global + ordered; a stage carries `cls` + optional `engineBind`. A binding = handler + optional stage-default profiles (🔒 lockable) + skills + `onPass`/`onFail`. Seeded on init; store-canonical. |
| **Execution** (engine-produced) | `Run`, `Attempt`, `DispatchEnvelope`, `Escalation`, `MergeEntry`, `Verdict`, `Finding` | One `Run` = one item passage; `Attempt` = a container invocation with an exit class. The envelope is first-class and frozen per (item × stage). |
| **Ledger** (the spine) | `Event` { `seq`, `ts`, `type`, `actor`, refs, `payload` } | The events table **is** the ledger; all entity tables are projections rebuildable from it. |

(Plus view/bookkeeping: `View`, `Notification`, `Session`.)

### 3.3 The three interfaces

1. **Resolver → Dispatch Envelope.** The defaulting chain
   `item ?? binding ?? workflow ?? project ?? repo`, resolved per config field, with 🔒 locks
   beating finer levels (repo > project > workflow > stage; items cannot lock), skills **union**ed
   through the chain, and memory **queried** by item facets (file overlap, project, stage role).
   Everything freezes into a per-(item × stage) **Dispatch Envelope**: handler + routing, model
   profile, infra profile, toolbox, context, scope, verbs. One pure function powers both the
   dispatch-plan *preview* (the future tense) and the run's *frozen past* — the twin tables.
2. **Engine tick.** A pure idempotent function over the store running the five phases: ADVANCE
   (classify attempt exits) → ROUTE (onPass/onFail; custom-stage findings park → Inbox; exhausted →
   `needs_human`) → MERGE (queue head: rebase → re-test → land; conflict → re-review → bounce) →
   SCHEDULE (fill slots under repo cap ∧ governor leases, DAG ∧ file-overlap gated) → GATES (hold
   for human verbs). Event-poked + heartbeat.
3. **Agent channel.** The daemon serves its MCP toolset over **HTTP**; each dispatch mints a
   per-run bearer token that *enforces* the envelope's verb grant; agents end a stage via a `report`
   verb; a container that dies silently is classified by exit code (137/network → transient, else
   persistent). The v1 status-file + `watcher.ts` mechanism is retired. The same channel works from
   local Docker (`host.docker.internal`) through Stage-E remote backends (https + same tokens)
   unchanged.

### 3.4 Tech-stack decisions

- **Runtime/HTTP/WS:** Bun-native server (`Bun.serve`), no Node-only framework. Bun ≥1.3,
  TypeScript strict; no npm.
- **Persistence:** `bun:sqlite`, WAL mode, one db per repo. Typed event schema = a discriminated
  union keyed by event `type`, co-located with the emitting verb.
- **Web client:** React 19 in `web/` with its own `package.json`, built with Bun; served as static
  assets by `src/server`. The prototype's `app/store` shape graduates into the client store;
  `app/ui/*` graduates into the surfaces; `app/store/engine.ts` and `seed.ts` are throwaway.
- **Container backend:** the v1 `AgentExecutor` abstraction is reused — local Docker first; remote
  Docker / cloud backends are the same abstraction, deferred to Stage E.

## 4. v1 reuse map

Verdict per top-level module under `src/` (keep / adapt / replace / retire / freeze).

| Module | Verdict | Justification |
|---|---|---|
| `executor/` (`AgentExecutor`, `claude-code`, `codex`) | **adapt** | Container spawn + status/verdict parse survive; rewire to the new agent channel + envelope. |
| `spawner.ts` | **adapt** | Worktree + docker argv builder reused under the new scheduler. |
| `vcs/` (`VcsProvider`, `github`) | **keep** | PR / review / merge interface unchanged; drives the MERGE phase. |
| `lint.ts` | **adapt** | Derives `acs`/`filesToModify`/`testCmds`; now runs at save and gates only the Queued transition. |
| `config.ts` | **adapt** | Shrinks to identity + wiring (D-7); composable config moves into the store. |
| `doctor.ts`, `init.ts`, `notifier.ts` | **adapt** | `init` seeds the store; `doctor` validates daemon + backend; `notifier` → web-push. |
| `skills/` (`loader`/`parser`/`types`) | **adapt** | Skill = prompt fragment + MCP refs; attaches on bindings, unions in the resolver. |
| `workflows/` (`loader`/`parser`/`executor`) | **replace** | New binding/route model; the v1 YAML step-list interpreter is gone. |
| `scheduler.ts` | **replace** | New 5-phase tick (DAG + file-overlap + governor leases). |
| `state.ts` | **replace** | SQLite store + ledger replaces the JSON active-run files. |
| `snapshot.ts` | **replace** | No snapshot freeze; the store is live and the envelope freezes config. |
| `mcp/server.ts`, `mcp/runner.ts`, `mcp/run-store.ts` | **replace** | New HTTP MCP over the verb registry; per-run tokens. |
| `watcher.ts` | **retire** | Status-file polling replaced by the `report` verb + exit-code classification. |
| `mcp/orchestration.ts` | **retire** | Orchestration becomes verbs. |
| `validate-plan.ts` | **retire** | Phase plans are gone. |
| `tracker/` (+ `linear.ts`) | **freeze** | Revives as the D-line Linear-mirror adapter. |
| `board/`, `watch/` (Ink TUIs) | **freeze** | Replaced by the web GUI; left intact, not linked. |
| `issue`/`pr`/`project`/`milestone`/`run-phase` CLI | **freeze** | The v1 CLI surface; `dmn serve` is the v2 entry. |

## 5. Milestone roadmap

Engine-first; the blocker DAG is the spine **M0 → M1 → M2 → M3 → M4 → M5**. Every PRODUCT-V2 §6
ship-line feature is owned by exactly one milestone.

- **M0 — Walking skeleton.** The thinnest end-to-end vertical: store + ledger, the verb-registry
  scaffold, `dmn serve` HTTP+WS, and one verb that round-trips store → ledger → WS tail. Proves the
  architecture's core loop. *Owns:* the append-only ledger; the MCP verb-toolset spine.
- **M1 — Canonical store & spec side.** The full entity schema, seeded bundled defaults, the spec +
  config verbs, lint, and per-project item templates. *Owns:* stage catalog + classes; items +
  templates + three fields; the workflow / profile / skill / MCP / memory data; the
  merge-queue/governor *tables* (their behavior lands in M3).
- **M2 — Resolver & envelope.** The defaulting chain + locks + skills-union + backend-reachability +
  memory-query → the frozen Dispatch Envelope + the dispatch-plan projection. Pure logic, fully
  `auto`. *Owns:* the defaulting chain + locks + frozen envelopes; toolbox union + reachability;
  memory querying.
- **M3 — Engine & execution.** The 5-phase tick, runs / attempts / exit-classes, scope derivation,
  governor leases, the merge queue, escalation, and the agent channel (HTTP MCP + per-run tokens).
  Adapts `executor/`, `spawner.ts`, `vcs/`. *Owns:* workflows *executing* (composable steps, graph
  routing + visit bounds, gates); the merge queue; governor leases; the agent verb-toolset behavior.
- **M4 — Web client: dispatch & observe.** Boot `web/`, the WS client store, the projects index,
  the project board/list (drag-to-Queued = launch), the issue panel + dispatch-plan table, Fleet,
  run detail, History (read), ⌘K.
- **M5 — Web client: intervene & author.** The Inbox, the escalation workspace + steer chat, the
  plan-chat panel, the Library (workflow + both profile editors; skills/MCP browse + attach; memory
  browse), web-push notifications, and the ⌂ read-only dashboard.

## 6. §6 ship-line → milestone ownership

| §6 feature | Milestone |
|---|---|
| append-only ledger; MCP verb toolset (spine) | M0 |
| stage catalog + classes; items + templates + three fields; workflow/profile/skill/MCP/memory data | M1 |
| two atomic profile types + defaulting chain + locks + frozen envelopes; skills/MCP toolbox union + reachability; memory querying | M2 |
| workflows executing (composable steps, graph routing + visit bounds, gates anywhere); merge queue; governor leases; agent verb toolset (plan chat MCP-first) | M3 |
| projects index; project page (board/list pills); issue panel + dispatch plan; Fleet; run detail; History (read); ⌘K | M4 |
| Inbox; escalation workspace incl. steer chat; plan-chat panel; Library (editors + browse/attach); web-push; ⌂ read-only | M5 |

## 7. D-n → component traceability (MVP-relevant)

| D | Component that enforces it |
|---|---|
| D-1 Queued = trigger · D-3 lint gates Queued · D-4 lint parses | `lint` + queue verb + SCHEDULE phase |
| D-5/D-18 frozen envelope · D-19 merge semantics | resolver → DispatchEnvelope (M2), frozen on the Run |
| D-6 host store + governor | `src/store` + SCHEDULE governor leases |
| D-11 plan chat = MCP | verb registry MCP facade |
| D-16/D-27/D-30 routing, composable steps, visit bounds | workflow/binding model (M1) + ROUTE phase (M3) |
| D-20/D-21 skills on the WHAT side | skill model + binding + resolver union |
| D-22 memory queried | resolver memory-query (M2) |
| D-23 scope derived | engine scope derivation (M3) |
| D-24 verb surfaces per handler | verb registry grants + agent channel (M3) |
| D-25 templates · D-29 labels organizational + three fields | Item model + lint (M1) |
| D-26 two atomic profiles · D-28 global catalog | Config entities (M1) + resolver (M2) |
| D-31 web-first · D-32 ⌂ read-only | `src/server` + `web/` (M4/M5) |

## 8. Open technical questions (each with a recommendation)

1. **Envelope storage shape.** Store the frozen envelope as a JSON column on the run/attempt vs a
   normalized set of rows. **Recommend:** a JSON column keyed by (run, stageId) — it is read as a
   whole, never queried field-wise, and freezing a blob is the honest representation.
2. **Verb payload validation.** Hand-written schemas vs a runtime validator library. **Recommend:**
   a tiny in-repo schema helper (no npm); the registry needs only validate + type-infer, and Bun
   has no first-party validator.
3. **In-memory store vs query-on-read.** Load the whole store into memory at boot (prototype-style,
   fast tick) vs query SQLite per access. **Recommend:** in-memory + write-through for the engine
   working set; History/Stats query SQLite directly (paged). Matches the locked architecture.
4. **Run-log transport.** Ledger events vs an ephemeral WS topic. **Recommend:** ephemeral WS topic
   (not ledger events) — log tails are high-volume and not state.
5. **D-17 (QA-by-default).** Whether new projects include the Human QA gate. **Recommend:** moot
   under the converged model — QA is a per-workflow gate binding, not a global default; the bundled
   default workflow ships *with* a Human QA gate, and any workflow can omit it. Fold the prototype's
   `newProjectQa` flag away.

## 9. Out of scope (named, deferred)

- **D-line:** Monaco editor + terminal dock; Stats pill; merge-queue verbs; configurable ⌂ pinned
  views; library deep editors; graph view; the Linear mirror; worktree manager; Electron wrapper.
- **Post-MVP model generalizations:** worktree-side custom handlers; parallel stage fan-out;
  cross-item batch stages; custom exit-class taxonomies; configurable verb grants; workflow
  forking/deltas.
- **Stage E — scale-out:** hosted daemons + auth (`wss://`); schedules; more tracker adapters;
  bidirectional sync; persistent-container sessions.
- **Still not building:** a general IDE; custom fields/item types; cloud before Stage E.
