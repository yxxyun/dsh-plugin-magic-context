# DSH ↔ OpenCode / Pi: effective-behavior parity

This document records the **effective-behavior contract** between the DSH adapter
(`src/` in this repository) and the two upstream adapters — OpenCode 1/2
(`packages/plugin`) and Pi (`packages/pi-plugin`). Comparison target as of
**2026-12-29: upstream v0.49.182, re-verified release by release from
v0.49.141** (40 release notes; sweep in §G). The host anchor is the
0.4.0-rc.2 desktop line (`package.json` `engines.dsh: ^0.3.0-rc.4 || ^0.4.0-rc.1`).

| Item | Value |
|---|---|
| Magic Context | **v0.49.182** (`C:\data\code\mc-upstream` tag `v0.49.182`, commit `3417173f12d2317aedc44e31cc4bb05a3f1aa53b`, 2026-12-29) |
| MC store contract | shape inherited at the v95 cutover, **own lineage since 2026-10-13** (`src/core/memory-bridge.ts:45`; `MEMORY_SCHEMA_MAX_VERSION = 95`) |
| DeepSeek Harness | **0.4.0-rc.2** (`engines.dsh: ^0.3.0-rc.4 || ^0.4.0-rc.1`; compatibility verified against `0.4.1-alpha.1`) |
| Adapter | `dsh-plugin-magic-context` **0.12.1**, own store **schema v24** (`src/core/stores.ts:26`) |

Scope split: `docs/dsh-plugin-upgrade-followup.md` says **how** to follow an
upgrade; this file says **where we differ**. Three verdicts are used below:

- **aligned** — same effective behavior, different plumbing;
- **host-imposed** — the DSH surface cannot express MC's mechanism; every entry
  cites the host file that constrains it;
- **intentional** — decided and recorded; do not "fix" these on an upgrade.

**Latest sweep: 2026-12-15, v0.49.92 → v0.49.141 (46 release notes).** The
per-mechanism verdicts and the §B/§C/§D re-check are in §F at the bottom of this
file. The older v0.49.48 → v0.49.50 notes below are kept as history.

Sweep log: **2026-11-11, v0.49.48 → v0.49.50** (45 commits). Two host-side rules
were checked against this adapter and neither needs a port:

- **Force-band worth threshold (#886, `aa013de3b`).** Upstream now requires the
  span it would summarise to be ≥ **2 % of the resolved usable window** before a
  routine force-band historian run (`protected-tail-boundary.ts`,
  `hasRunnableCompartmentWindow`), exempting manual wrapup/recomp, ≥95 % and
  overflow recovery. This adapter is already **stricter**: `historianTriggerBudget`
  wants `max(5k, min(50k, window × 5 %))` — 50k at a 1M window against upstream's
  20k, 12.8k at 256k against 5.1k. Manual and region paths bypass it through
  `forcedRange` (`src/dsh/historian.ts:987`), the same exemption set. One
  deliberate difference: at ≥95 % pressure an automatic span below the 5 % floor
  is still skipped here, and the overflow case is served by the drop lane (§A
  emergency fit guard) rather than by an extra historian call.
- **Cache lifetime from request breakpoints (v0.49.50).** `eeb2a6af9` and
  `fdc878710` change `packages/plugin/scripts/analyze-cache-busts.ts` — the
  diagnostic analyzer, not the band decision, so `ttlMs` semantics here are
  untouched. The idea (derive the effective lifetime from what the request
  declared instead of assuming 5 m) is recorded in §E.

When a new upstream tag appears (re-clone cortexkit/magic-context as needed —
`dsh-track` is retired, see `docs/dsh-plugin-upgrade-followup.md` §0), walk the
numbered entries of §B/§C/§D and re-verify the cited lines: line numbers drift
with every refactor, the semantics behind them do not.

---

## Coverage at a glance (2026-12-15, enumerated — not recalled)

Counted by listing both surfaces, not by reading this document's history.

| Surface | Upstream | Here | |
|---|---|---|---|
| Tools | `ctx_search`, `ctx_expand`, `ctx_memory`, `ctx_note`, `ctx_reduce` | same five | **5/5** |
| Slash commands | `ctx-dream`, `ctx-embed`, `ctx-flush`, `ctx-recomp`, `ctx-status`, `ctx-wrapup` | same six, plus `ctx-profile`, `ctx-off`, `ctx-on` | **6/6 + 3** |
| Dream tasks | **12 canonical** (`CANONICAL_DREAM_TASKS` in `dreamer/task-registry.ts`) | **12/12 upstream + 3 DSH-own**: `backfill-vectors`, `index-commits`, `prune-journal` → 15 registry entries | **12/12 + 3** |
| Dream tool-loop transport | 7 lanes need a tool loop (v0.49.182 `DREAM_TASK_CAPABILITIES`) | 5 lanes run `runToolLoop` (`verify`, `verify-broad`, `maintain-docs`, `map-memories`, `refresh-primers`); `curate` and `retrospective` run host-evidence single-shot/route | **5/7** |
| Prompt sections | project-docs, project-memory, user-profile, new-user-profile, session-history, memory-updates, mural | **7/7** (`project-docs` opt-in via `dream.injectDocs`; `mural` as text; `subagentMode` minimal desk section) | **7/7** carriers |
| Functional gaps with no recorded reason | — | mural-as-image, search rerank, history vector search | **3 open** (see §C2) |

**The honest headline**: the user-facing interfaces are covered; three capability
differences remain. The old "15 canonical" dream row was wrong in both directions:
upstream has **12** canonical tasks and this adapter carries **three of its own**
(`backfill-vectors`, `index-commits`, `prune-journal`) for a 15-entry registry. That
is why this table is enumerated against source rather than summarised.

## A. Aligned effective behavior

- **Reclaim lane.** Tags are stamped on tool results only
  (`src/dsh/seams.ts:78`), resolved from the surface
  (`src/dsh/seams.ts:131`), dropped as `[dropped §N§]` placeholders, and restored
  by `ctx_expand` from the referenced event — the same contract as
  `packages/plugin` and `packages/pi-plugin`.
- **Memory write contract.** 29 columns, `UNIQUE` normalized hash, promotion as
  a pure append (`docs/dsh-plugin-memory-write-contract.md`, `src/core/memory-write.ts`).
- **Fusion retrieval.** 0.7/0.3 keyword↔vector fusion, id lookup, merge rules
  (upgrade guide §4, `src/core/memory-search.ts`).
- **Historian chunking.** ≤4 consecutive blocks plus the merge instruction
  (`src/dsh/historian.ts:380`); the adapter's per-call timeout is 120 s
  (`src/dsh/historian.ts:65`, `src/core/policy.ts:158`) with a 600 s whole-run
  cap — an intentional divergence from upstream v0.49.141's 600 s default
  (see §B9).
- **Maintenance tick** — the adapter's slice of MC's dreamer: TTL expiry through
  the archive contract, then batched LLM verification
  (`src/core/maintenance.ts:200`, wired at `src/dsh/maintenance-wiring.ts:40`;
  first sweep 60 s after mount, then every 30 min, floor 60 s —
  `src/dsh/maintenance-wiring.ts:97`).
- **Reduce guidance.** Desk section plus the dynamic reduce context, thresholds
  copied verbatim from MC (60k/25k floors, 20/40/60 % ladder, channel 2 at ≥75 %
  and ≥50k, sticky 5 turns) — upgrade guide §4, `src/dsh/reduce-guidance.ts`.
- **Emergency fit guard (#731, upstream `selection.rs` `floor_above_ceiling`).**
  The drop lane refuses to fire when the fixed floor alone busts the window:
  `surfaceEstimate − reclaimableTokens > contextWindow` ⇒ `skipped:'cannot-fit'`,
  results preserved, no retry (`src/dsh/emergency.ts`, both call sites pass the
  whole-surface estimate).
- **Historian no-progress gate (#802, upstream e9075bfec).** After an automatic
  run that published nothing, the next automatic run waits until a surface node
  NEWER than the failed span's end exists; manual/forced spans bypass. Watermark
  is a store-meta kv entry (`historian_no_progress:<sessionId>`, own store — no
  schema change), released by a stored compartment (`src/dsh/historian.ts`).
- **Failed historian reservation release (DSH divergence, 2026-12-26).** Upstream
  keeps the pre-run drain reservation after a genuine historian failure as a
  retry throttle; in production a chunk 4/4 response with reasoning but zero
  output text left a 54% session blocked by the 10-minute window. DSH now
  releases the failed run's reservation and holds retries only for
  `DRAIN_FAILURE_BACKOFF_MS` (60 s); the journal records
  `historian failure released …` and `historian held: failure backoff …`.
- **User-observation production toggle (upstream d02292d0d).** Observations are
  requested only when a profile-collect sink is armed; otherwise the per-call
  USER instruction carries `<user_observation_extraction>disabled</...>` and
  asks for `"userObservations": []`. The JSON contract bytes are unchanged
  (`src/dsh/historian.ts`).

## B. Host-imposed mechanism differences

### B1. No pre-request injection seam → the decision lives in `agent/pre-step`

The DSH request is derived from the append-only log; replacements are model-only
material (`host: packages/core/session/src/surface.ts:85`). The only interception
point is the `agent/pre-step` waterfall
(`host: packages/core/agent-loop/src/agent.ts:277`, payload shape
`host: packages/core/agent/src/runtime-types.ts:320`), which is where the adapter
composes m[0]/m[1]/`<memory-updates>` and takes its pressure decision
(`src/dsh/pre-step.ts:9`, `src/dsh/seams.ts:40`).

**Consequence:** tags are durable surface content, not a wire-level rewrite.
OpenCode mutates `output.messages` and Pi returns a replacement array; neither
touches the session log. Anything the adapter writes to the surface is visible to
the model *and* the GUI, and survives as the same artifact.

### B2. `§N§` can only be stamped on tool results

Because the model face and the UI face are one surface (B1) and the reclaim lanes
resolve tool results only (`src/dsh/seams.ts:131`), a tag on a user message is a
dead handle: `ctx_reduce` refuses it, and it pollutes the deterministic session
title, which reads the first message whose `source.kind === 'user'`
(`host: packages/session/session-title/src/normalize.ts:70` and
`host: packages/session/session-title/src/index.ts:788`).

**Consequence:** admission tagging was removed; `tools/post-execute` stamping
stays (`src/dsh/seams.ts:41`, `src/dsh/seams.ts:72`). Tool-result cards in the
transcript still carry `§N§` — a model needs the handle, and this host has no
per-request projection seam to hide it. Without a host seam this cannot be
aligned with OpenCode/Pi (see §C, `per-request projection`).

### B3. Synthetic surface nodes must carry a real source

The GUI renders only append-surface events
(`host: packages/core/session/src/surface.ts:89`, used by
`host: packages/client/ui-chat/src/client/conversation-nodes/message.ts:67`,
`.../tool.ts:303`, `.../fallback.ts:19`), and the title fallback folds the first
`kind === 'user'` message (B2). A synthetic node that claims
`{ kind: 'user' }` therefore hijacks both.

**Consequence:** the adapter emits `{ kind: 'magic-context', form: 'notice',
summary }` for session notices (`src/dsh/seams.ts:441`,
`src/dsh/session-notice.ts:104`) and `{ kind: 'compact-checkpoint', compactionId,
sourceCommandId? }` for compaction checkpoints (`src/dsh/seams.ts:457`), mirroring
the host's own shape (`host: packages/compaction/compaction/src/checkpoint.ts:19`)
so the GUI's command node correlates its card
(`host: packages/client/ui-chat/src/client/conversation-nodes/command.ts:23`).

### B4. A surface replacement may change `content` only

The host validator rejects anything else for tool results:
`tool/result surface replacement may change only content`
(`host: packages/core/session/src/surface.ts:482`). `replaceSurfaceRange`
(`src/dsh/seams.ts:474`) therefore rewrites content and leaves the appended
event's type, id and source untouched; recovery works because the original event
stays in the log.

### B5. Occupancy is read from the host projection, not recomputed

The native meter reports `projectedTokens ?? pressureTokens`
(`host: packages/client/ui-conversation/src/client/context-occupancy.ts:18`),
where `projectedTokens` is the sample plus the surface's signed movement since it
was taken (`host: packages/llm/token-meter/src/usage-projection.ts:69`,
`:215`). Recomputing occupancy from the last billing row gave a number that never
moved after a compaction.

**Consequence:** the adapter subscribes to the `sessionProjections` service
(`src/index.ts:429`) and journals the `contextPressure` key
(`src/index.ts:439`, `src/dsh/context-pressure.ts:4`), so the panel and the
native pill show the same figure.

### B6. Project identity is per call, not per turn

DSH has no OpenCode-style per-turn working directory (the session header's `cwd`
is frozen at creation), so MC's three-layer `session_projects` cannot be ported
directly. The adapter instead takes an optional `project` argument on every
`ctx_memory` action (absolute path, `git:` or `dir:` identity) and observes
foreign roots per turn in `src/dsh/project-drift.ts`.

**Consequence:** an unresolvable `project` is rejected structurally (`ok:false`)
rather than guessed; facts written without it belong to the session's project.

### B7. Configuration loading

`cordis.patch.yml` config is **replaced wholesale, not deep-merged** — every key
that must survive has to be repeated in the patch — and the plugin's `Config`
must come off the **default export**; a named-only `Config` is silently ignored
by the loader (upgrade guide §3.3).

### B8. Storage boundary

Superseded 2026-10-13: the adapter owns its corpus. `memories.db` (own
data dir, shape inherited verbatim from the upstream v95 store) is read and
written directly; `MEMORY_SCHEMA_MAX_VERSION = 95`
(`src/core/memory-bridge.ts`) guards the plugin's OWN migration lineage —
a corpus newer than the build degrades the write path to read-only. The
legacy shared `context.db` is never opened. The adapter's own runtime store
keeps its `SCHEMA_VERSION` chain (`src/core/stores.ts`). Upstream MC is
followed for FEATURES only; there is no storage-compatibility obligation.

### B9. Historian budget shape

The adapter uses a per-call timeout of 120 s (default `historianTimeoutMs`) and
caps the whole chunked run at `Math.min(600_000, timeoutMs × plannedCalls + merge)`
(`src/dsh/historian.ts:806`). Upstream v0.49.141 defaults `historian_timeout_ms`
to 600 s. Keeping the per-call cap smaller prevents one stalled chunk from
consuming the whole multi-chunk run budget; empty `finishReason: 'stop'` replies
now also fall back to `block-end` text and record `usage` / `reasoningChars` on
failed journal rows.

### B10. Intentional divergences kept (2026-12-26)

- **Grouped `<project-memory>` line format:** aligned to `#id: content` inside
  `<CATEGORY>...</CATEGORY>` (matching `reduce-guidance.ts` and upstream
  `renderMemoryLineV2`), with wrapper/category/newline token overhead counted in
  `recall()`. `<new-memories>` (m[1] additions plus forced recall rows) now uses
  the same grouped `#id: content` form; only the flat fallback
  (`<project-memories>` without `memoryGroups`, and legacy callers without
  rows) keeps `renderMemoryLine`.
- **S(t) decay filter stays enabled:** measured read-only against the live corpus
  on 2026-12-26 — 19 of 5,828 active rows (0.3%) sit below `archiveThreshold: 2`,
  0 with `importance IS NULL`. No aggressive hiding observed.
- **`ctx_note`:** default `read` includes `pending` smart notes alongside
  `active` and `ready` (non-active rows show `· <status>`); rows are ordered
  ready → pending → rest, newest-touched first; `update` accepts `content`
  and/or `surface_condition` (a smart note is re-parked as `pending` with a
  fresh check deadline). Declarative 6-predicate conditions stay instead of
  upstream's LLM compiler + QuickJS WASM sandbox.
- **`baselineTokens: 24_000`:** kept fixed (within 4% of upstream's
  `256k × 0.65 × 0.15 = 24,960` at the default window); revisit only for
  predominantly 128k or 1M windows.
- **Not aligned (low ROI):** `ctx_note` full reply templates / `↳ @msg N` /
  `setNoteLastReadAt`, `historianMaxTokens` initial cap (8192 escalates to
  32,768 on truncation), XML escaping in historian/profile blocks, and
  `ctx_expand`/`ctx_memory` schema aliases (`tags`/`id` match DSH's exposed tool
  schemas).

## C. Not ported

| MC module | Status here | Why |
|---|---|---|
| `dreamer` — full task set (~90 files) | **ported** — upstream **12 canonical** tasks (`CANONICAL_DREAM_TASKS`, v0.49.141) all present, plus **3 DSH-own** tasks (`backfill-vectors`, `index-commits`, `prune-journal`); 15 registry entries, cron + per-project lease (`src/core/dream-registry.ts` + `dream-runner.ts` + `dream-lease.ts`) | The old row said "15 canonical" and that was wrong: upstream lists 12 canonical tasks; 3 more are adapter-specific and are marked here as own. Remaining dreamer gap is transport-only: 5 of upstream's 7 `requiresTools` lanes run a tool loop (see §F and ALIGNMENT.md). |
| `caveman`, `decay_render` | **partly ported** (`caveman.ts` used by `search-hint.ts`; decay curve ported in `decay-curve.ts`) | history-text caveman rewrite stays off on DSH because the surface is shared with the GUI transcript |
| `decision_calibration`, `divergence` | absent | analysis lanes with no consumer in this host |
| `healing` | absent | relies on MC's WAL recovery sweep (see §D) |
| `reply_pages` | absent | host-specific pagination UX |
| `historian_chunk` (MC side) | replaced | adapter implements chunk planning directly (`src/dsh/historian.ts:380`) |
| per-request projection seam | absent | it would violate the host's reconstructability rule (`host: packages/core/session/src/surface.ts:85`), which is why §B2 stays host-imposed |
| `protected_tools` holds (per-tool kept results) | absent | not ported: the lane reached v0.46.0 through introduce → revert → restore → restrict, so it is not yet a stable target. This adapter's emergency model keeps the protection *window* (`clamp(contextWindow × 5%, 8k, 64k)`) plus a count floor (`src/dsh/emergency.ts`), which is what §B's reclaim lane needs |
| `/ctx-recomp` recompaction | **ported** (different carrier) | `src/dsh/recomp.ts` + the `ctx-recomp` command: it re-runs the historian over the compartment's original span — the shadowed events are still in the log (`seams.nodesForSeqs`) — and replaces the stored digest in place. Upstream's staging promotion, placeholder rewriting and compartment lease are unnecessary here because the digest is rendered from the store, not from the wire; the placeholder node only marks the span |
| watermark age reclaim (`tool-reclaim`) | absent | upstream auto-drops active tool tags at or below a watermark once they are worth `AGE_RECLAIM_MIN_TOKENS`; this adapter reclaims only on model stamps and in the force band |
| historian calibration anchors (`reference-retrieval` + 60 seeds) | **ported** — static 60 scored anchors (`src/core/reference-seeds.ts`) + per-run `<session_references>` (last 4 session compartments via `renderSessionReferences` in `src/dsh/historian.ts`) | Upstream v2 additionally rotates 3 cross-project full examples + 3 diversity-sampled older compartments; DSH keeps the compact 60-anchor block plus recent session references. |
| per-model tokenizer calibration, image token estimate, decision calibration | **image pricing ported** (`estimateImageBlockTokens` in `src/dsh/seams.ts`: 0.70 tok/char for inline data, 1,590-token tile baseline for refs); per-model calibration ratios deliberately not ported | `src/core/token-estimate.ts` estimates by character class (ASCII 4, CJK 1, other 2 chars/token) plus a measured fixed overhead; upstream's per-model `systemRatio`/`toolsRatio` table corrects a local tokenizer this adapter does not run. |
| `edit-marker` (trim old edit/write inputs) | absent | only tool-result content is rewritten (§B4), so giant `edit` diffs stay resident |
| LKG replay + degraded-pass refusal | absent (structurally unnecessary) | the wire is derived from the append-only log: a failed pass appends nothing, so there is no degraded wire to replace. The premise would return with any in-place rewrite of landed messages — see the survey §3.4 |

### C1. `compress-cues` throughput: aligned to upstream's outcome, not its constant

Upstream: `COMPRESS_CUES_CHUNK_SIZE = 40`, "First run on a 470-memory pool is ~12 chunks",
per-chunk slice `min(remaining, max(240_000, remaining/chunksRemaining))`, run bounded by
`timeout_minutes` (≥5).

This adapter originally ran 10 per chunk under a 240 s **whole-run** budget and drained 30
memories a night, leaving the corpus at 19% cued.

Taking upstream's 40 literally produced **zero cues**:

```
batch 40 → reasoningChars 55 821, answerChars 0, finish "aborted"   (240 s slice)
batch 30 → 31 443 once, 81 311 the next (max-tokens)
batch 10 → completes in ~10 s
```

Reasoning scales superlinearly with the batch on `deepseek-v4.1-flash`, and upstream's own
slice formula still yields 240 s when twelve chunks remain — so upstream's constant assumes
a model that does not behave this way.

**Decision: 20 per chunk**, which is the largest size measured to complete:

```
batch 20 → three chunks, 20 + 20 + 19 cues in one run (~60 s per chunk)
```

Plus the two budgets upstream actually has: a multi-minute run budget (600 s, under the
900 s lease) and a chunk ceiling that cannot become the real limit (32 × 20 = 640).

**Recorded as a deviation on purpose**: the constant differs (20 vs 40), the outcome does
not (drain the backlog in one run). Re-check this number if the routed model changes — it is
a property of the model's reasoning behaviour, not of the task.

### C1b. The cue pipeline, measured end to end (2026-12-03)

The mural block was empty for reasons that had nothing to do with the renderer. Fixed in
order, each with its own measurement:

| Defect | Evidence | Fix |
|---|---|---|
| Cue queue walked ascending id while recall reads `compareMemoryPriority` | lowest 40 ids were 40/40 cued; the 40 actually recalled carried 8 | rank the queue by `compareMemoryPriority` |
| `priority` was built from `scoreMemory` | 19 cues written, `muralCandidates` 8 → 11 | `scoreOf` is consulted only for the archive threshold, never for ordering (`memory-bridge.ts:1258` said otherwise — comment corrected) |
| `seenCount` was substituted with `retrievalCount` | queue picked ids 219/221 (`retrieval_count` 7/8) while the block rendered 550/554 (`seen_count` all 1) | read `seen_count`, its own column |
| Only the own project was cued | recall spanned 3 projects (`members: 12`); peers had 0 cued rows | cue every domain member, round-robin, biggest backlog first |
| `muralCueState` filtered by `project_path` | 84.5% coverage, 2 103/2 103 hashes valid, `muralCandidates` flat at 14 for eight hours | look cues up by id only |
| Daily cron + 20/chunk could not drain the backlog | one run = ~5 chunks = 100 cues against 2 461 memories | hourly; a no-op run costs one SQL read |

**Measured result: `muralCandidates` 40 of 40, corpus coverage 2 282 / 2 511 = 90.9%.**

Three identities remain at 0 cued (`dir:ecf308ef693e` 46 rows, `dir:global:machine` 4,
`git:2da2d3af` 1). They are not domain members and have no schedule row of their own, so
they are seeded — and cued — the first time a session mounts them. That is lazy, not broken.

### C2. Functional gaps that are NOT platform differences

These three are real capability differences found by enumerating the two surfaces on
2026-11-30, not by reading this file. None has a documented reason for existing, so each
needs a decision: port, or record why not.

| Upstream | Here | Difference that shows |
|---|---|---|
| `mural/render-mural.ts` + `mural-font.generated.ts` — cues rasterised into a **1092×1092 PNG** (Spleen 5×8 cells, 3 columns, 28px vision tiles, `deflateSync`) and shipped as an **image block** | `<mural>` renders the same cues as **text lines** (`src/core/compartments.ts:561`), now line-capped at 363 **and** token-budgeted separately (`muralBudgetTokens`, default 6,000; `src/dsh/pre-step.ts` `muralCuesFor`) | **Measured 2026-12-15 the break-even is passed: 363 cues = 24,944 chars ≈ 6,236 tokens of text vs a fixed ~1,590 vision tokens for the PNG (w·h/750) — ~3.9× cheaper at current load.** The old note (2026-11-30: 4 cues ≈ 40 tokens) was correct for that day; coverage is now 363 lines. Still **not ported this round** for three concrete reasons: (a) DSH images are `ImageBlock` + durable `ImageAttachmentRef` owned by `AttachmentStore` (`dsh-llm/src/types.ts:86-99`), not inline base64 — a mural PNG must be saved through `ctx.attachments` and rebuilt on every baseline refresh; (b) it must sit behind a vision gate (route model `inputModalities.includes('image')`, `dsh-llm/src/index.ts:1101`), because a text-only route gets nothing — fallback stays the text mural; (c) pixel text cannot be grepped, so the cues leave the prompt-text search surface. Verdict: **do it only if the main routed model accepts images**; otherwise the independent 6,000-token text budget is the correct terminal state. |
| `search-rerank.ts` — a cross-encoder pass over the fused candidate pool via `@cortexkit/subc-client` | **absent** (`grep -rln rerank src/` = 0) | Result ORDER. Fusion (0.7/0.3) still runs, so recall is unaffected; the top of the list is ordered without a reranker. |
| `compartment-chunk-embedding.ts` + `chunk-embedding-writer.ts` + `recursive-text-splitter.ts` — 512-token windows of session history embedded for semantic search, consumed by `auto-search-worker` | message search is the host's **FTS only** (`ctx.sessionSearch.searchSession` on DSH 0.4, with `ctx.sessionQuery.searchEvents` as the 0.3 fallback; `src/core/message-search.ts`) | Semantic recall over PAST CONVERSATION. Keyword search over history works; "find the time we discussed X" without the right words does not. Upstream also pays for this with an embedding lane we do not run. |

Adding any of these is a product decision, not an upgrade task: record the
decision here before writing code. The 2026-10-08 ruling in
`docs/dsh-plugin-dreamer-vector-decision-2026-10-08.md` predates the current
adapter: the primer pipeline and the vector backfill were later built,
`backfill-vectors` is now one of the three DSH-own dream tasks, and
`memory.vectorBackfill` / `memory.embedBackfill` both default **on**
(`src/dsh/config.ts:184-193`, `src/dsh/memory-lane.ts:339`). The three C2 gaps
above — mural-as-image, search rerank, history chunk embeddings — remain open;
this sweep queues none of them (mural PNG verdict is in its row).

## D. Intentional deviations — do not "fix" on upgrade

- **`ctx_memory` carries upstream's action set exactly**: `write`, `update`, `archive`,
  `merge`, `get` (`tools/ctx-memory/types.ts` CTX_MEMORY_ACTIONS), plus this adapter's two
  domain-approval extensions `review_global` and `promote` (upstream promotes through the
  dreamer's recurrence gate instead of an agent-visible card). `list` is dreamer-only
  upstream and is **not** offered here; text retrieval lives on `ctx_search` with
  `sources: ["memory"]`. Both were once exposed on `ctx_memory` as `list`/`search`, which
  gave one capability two entry points and let the agent bulk-enumerate what upstream
  deliberately keeps out of its reach.
- `get` follows upstream's visibility pair verbatim: **own rows are readable in every
  status**, foreign rows must satisfy the canonical predicate
  (`shareable = 1` ∧ `category ∈ shareCategories` ∧ `active`/`permanent` ∧ unexpired ∧
  `scope ∈ project|ecosystem|universe`) "even when the caller requests a specific id"
  (`memory-bridge.ts` `getVisibleMemory`, mirroring
  `workspace_union_memory_visibility_filter_for_column`).
- **Changing the tool surface is a multi-file edit, not a schema edit.** `ctx_memory`'s
  action set appears in five places that no compiler links: the tool's own `parameters`
  enum, `buildDeskSection()` in `reduce-guidance.ts` (injected once per session — the model
  reads it as authoritative instruction, so a stale line there is worse than a stale
  schema), the `search-hint.ts` module comment, the README tool table, and
  `src/client/index.js`'s `readish`/`writeish` lists that decide how a journal record
  renders. The 2026-12-06 removal of `list`/`search` missed the desk section and shipped a
  prompt telling the model to call an action the host rejects (`f977104` fixed it). Note the
  client lists are the one place the removed names must STAY: they render historical
  journal rows (59 at the time of writing), and an action absent from both lists is dropped
  from the record view.
- `recordRetrieval` does **not** write `updated_at` (MC does), keeping the m[0]
  digest `id:updatedAt` stable.
- Above v94 the write path degrades to read-only; `seen_count` uses `COALESCE`;
  errors surface as `{ ok: false, reason }` instead of throwing.
- Tool-result cards keep their `§N§` prefix (§B2 — architectural, not cosmetic).
- Historian `start` rows that never get a terminal row inside the process are
  repaired on remount; MC's WAL scan is the counterpart we do not port.
- Proactive 95 % band, mid-turn deferral and leases are impossible with only
  `agent/pre-step`: there is no seam between a request and its response.
- `memory.embedBackfill` and `memory.vectorBackfill` default **on** since the
  WASM embedding stack ships with the package and this adapter owns the
  single-writer store (`src/dsh/config.ts:180-193`, `src/dsh/memory-lane.ts:339`).
  The old "opt-in because it loads a local model" note was stale.
- Emergency reclaim rides the `agent/request-finish` waterfall (legacy
  `agent/request-error` on DSH 0.3) rather than a pre-request decision
  (`src/dsh/emergency.ts:3`, `src/dsh/seams.ts:44`).

## E. Pending parity (observation, no verdict yet)

- Historian done-rate under long sessions.
- `verify` quota rejections (provider 429) surfacing as `llm-failed` tick reasons.
- `project-drift` frequency — decides whether per-fact ownership or a DSH
  `session_projects` equivalent is worth building.
- Physical TTL cleanup (rows archived, bytes still on disk) — awaits a ruling.
- Cache lifetime is assumed (5 m default via `ttlMs`) rather than derived from the
  request's declared breakpoints; upstream's analyzer derives it
  (`analyze-cache-busts.ts`, v0.49.50). Report-accuracy item only — no band
  behavior depends on it.
- Storage-compat observations R3–R9 from the MC↔DSH audit (TTL asymmetry,
  owned-path equality, git-fault fallback, symlinked dirs, missing embeddings).

---

## F. v0.49.92 → v0.49.141 sweep (2026-12-15)

Upstream target: `FETCH_HEAD` `3fce18ff2cf4a98fa38fe3ba505892a24435a824`
(`release: v0.49.141`, 2026-12-14; `packages/plugin/package.json` version
`0.49.141`). Measured diff `v0.49.92..FETCH_HEAD`: **1,238 files changed,
+140,947 / −15,432 lines** (343 added, 5 deleted, 890 modified); 46 release notes
from `v0.49.93` through `v0.49.141` were read; 33 new non-test source files
appear under `packages/plugin/src`. The large new surface is `src/v2/` —
OpenCode 2's setup/draft/context-hook adapter, not a new shared core.

### F1. New v2 mechanisms vs DSH

| v2 mechanism (new/changed in this range) | What it does | DSH verdict |
|---|---|---|
| `v2/fold/*` (`native-replay.ts`, `native-replay-v3.ts`, `owner.ts`, `restore.ts`, `host-media.ts`, `markers.ts`) | OpenCode 2 owns compaction checkpoints (`session.compact` / compaction hook). Fold ownership binds Magic Context's m[0]/m[1] to the host checkpoint row, replays host-native message objects around it, and proves a fold with digests. | **Not portable as code; goal already met another way.** DSH has no host checkpoint rows to own. This adapter writes m[0]/m[1] into the live surface with `replaceSurfaceRange` (`src/dsh/seams.ts:691`) and records its own `baseline_state` epoch/system hash. No DSH equivalent of a pre-cut checkpoint draft exists. |
| `v2/fold/idle.ts`, `fold/policy.ts` | After the idle TTL and ≥1,000 rows past the host checkpoint, asks the host to run `session.compact`. | Host-imposed: DSH has no `session.compact` host API. Our TTL HARD rebuild lives in `agent/pre-step` + management pass. |
| `v2/fold/instruction-supersession.ts`, `v2/checkpoint-instruction-status.ts` | Retires superseded OpenCode 2 `session_message` rows whose `metadata.notice === 'instructions'` after a checkpoint/undo. | Not applicable: DSH carries instructions in the system prompt; this adapter writes no instruction-notice rows. Our `systemHashChanged` already gates a HARD fold. |
| `v2/hooks/event-subscription-worker.ts` | Reconnect loop for the OpenCode 2 event stream. | Not applicable: DSH events are in-process cordis `ctx.on`; no external stream subscription exists. |
| `v2/hooks/http-refusal-count.ts` + `hooks/magic-context/provider-refusal-count.ts` | Pairs an in-flight OpenCode 2 HTTP request with a provider "request too large" refusal to count tokens for the retry. | **Partial analogue only.** DSH has no plugin-level HTTP seam. We classify model failures in `src/core/refusal-signal.ts` (batch adaptation) and handle provider request failures via the `agent/request-finish` emergency lane (`src/dsh/emergency.ts`; legacy `agent/request-error` on DSH 0.3). Refusal→request-shrink accounting is not implemented. |
| `v2/hooks/image-budget.ts` | Mirrors OpenCode 2.4.6+ 25/15 MiB image budget applied after the hook. | Host/version-specific, not portable. The general rule — image value ≈ 0.70 tokens per character of encoded data (issue 1087) — is a **portable candidate**; our token estimate does not price images today. |
| `v2/hidden-*`, `v2/shutdown-budget.ts`, `v2/tool-result.ts` | Hidden child sessions through a `generate` executor; bounded shutdown wait. | Not applicable: DSH already gives us `ctx.agents.create` caller-owned child handles and our own session sweep (`src/core/session-sweep.ts`). |
| `v2/fold/native-replay-v3.ts` admission/effort controls, `v2/fold/manual-baseline.ts` | Admission evidence, source digests, effort-control positions preserved across folds. | OpenCode-only. DSH's counterpart of a baseline proof is `baseline_state` epoch + `system_hash`; no action. |

**Conclusion: `v2/` is entirely the OpenCode 2 host adapter — no file in it is a
direct port candidate for DSH.** The ideas that survive are cross-host behaviours
listed next.

### F2. Cross-host behaviour added in this range — what can land in DSH

| Upstream change | Behaviour | State in DSH |
|---|---|---|
| v0.49.120 (#1083), refined v0.49.123/124 | Before a summary is published, compare what the model was given with the current stored message span; if any message in the span changed, publish nothing (no summary, no memories, no drops); 3 consecutive hits count as a failure with backoff. | **Not implemented — first portable candidate.** `runHistorian` holds `input.nodes` from before the call and calls `allocateCompartment` after the model returns (`src/dsh/historian.ts:1382-1405`) without re-reading the surface. DSH drop landing / `replaceSurfaceRange` can change the span while a historian runs, so the race is real. |
| v0.49.127 + v0.49.139 | `ctx_reduce` guidance: stamp at most once per turn, at the end, in the last batch of tool calls; never call it alone after the final answer; first reminder reworded ("In your next batch, add one ctx_reduce …"). Upstream text at `crates/mc-module/assets/guidance_primary.txt:19` / `tool_catalog_v1.json`. | **Not synced.** `src/dsh/reduce-guidance.ts:170` still says "Stamp as soon as it has served its purpose, not at the end of the turn"; the reminder at `:129-132` says "as soon as you've taken what you need". Prompt-only, portable. |
| v0.49.102 | Curate leaves a memory alone after three refusals. | **Landed earlier** (`LEAVE_ALONE_AFTER = 3`, `src/core/curate-memories.ts`; `curate_refusals` since schema v21). |
| v0.49.95 | `ctx_search` and range `ctx_expand` reach dropped messages. | **Landed earlier** (dropped-tail search fix; `tests/search-dropped-tail.spec.ts`). |
| v0.49.134 | Per-model provider calibration for gateway/router/custom providers; newest tool output no longer double-counted. | **Not ported.** `src/core/token-estimate.ts` uses fixed per-character classes + measured fixed overhead; no provider-calibrated ratios (deliberate, see §C). |
| v0.49.136 + v0.49.138 | Project rules protected from automated memory merge; Chinese project rules protected too; CJK short-term search. | `src/core/curate-safety.ts` has `isDirectiveShapedProjectRule` (PROJECT_RULES, English phrase regexes). CJK patterns and the upstream v0.49.138 word-index change are **not verified as landed**; recorded as open candidates, not claimed. |
| v0.49.105, v0.49.126/127 | Housekeeping scan gating; no server-wide stalls while reading history. | Not measured against these upstream issues; no claim. |

### F3. §B, §C, §D re-check at v0.49.141

- **§B1–B9: all still hold.** They describe DSH host constraints (pre-step seam,
  tool-result-only tags, synthetic sources, content-only replacement, projection
  occupancy, per-call project identity, config loading, own store, historian
  budget shape), not upstream code. None of the v0.49.93–141 notes alter the
  cited DSH host anchors. §B2's per-request projection gap stays listed in §C as
  host-imposed.
- **§C table: every listed upstream module still exists at `FETCH_HEAD`**
  (`caveman` 13 path hits, `decay_render` 1, `decision_calibration` 1,
  `divergence` 5, `healing` 1, `reply_pages` 1, `edit-marker` 4, `lkg` 54,
  `rerank` 10, `chunk-embedding` 7, `mural/render-mural` 2 — `git ls-tree -r
  FETCH_HEAD | grep -ic`). Rows corrected in this sweep: the dreamer row
  (12 upstream canonical + 3 DSH-own, was "15 canonical"); the historian
  calibration-anchor row (partly ported: 60 scored anchors are already in the
  prompt via `src/core/reference-seeds.ts` → `src/dsh/historian.ts:29,392-395`;
  upstream v2 `reference-retrieval.ts` dynamic per-session references are not);
  the tokenizer/image/decision accounting row (class-based estimate exists,
  provider-calibrated ratios deliberately not ported, images not priced).
  Everything else stays as written.
- **§C2**: three gaps remain open (mural PNG, search rerank, history chunk
  embeddings). The mural row carries the new 2026-12-15 cost measurement and
  PNG verdict; the "vector backfill stays off" sentence from the 2026-10-08
  decision was stale and is corrected (backfill now runs).
- **§D intentional deviations: re-read, all still apply** except the
  `memory.embedBackfill` bullet, which was stale (now default **on**, together
  with `memory.vectorBackfill`; `src/dsh/config.ts:180-193`,
  `src/dsh/memory-lane.ts:339`). `ctx_memory` action set confirmed at
  `src/dsh/tool-bridge.ts:615`: `get, write, update, archive, merge,
  review_global, promote`.

### F4. Measured state after `efc42be` / `1e2b41a` and this round (2026-12-15)

- `efc42be` — 12-class parity repair (historian range skip, m[0] budget pressure,
  no-progress gate, mural overflow semantics, cue ordering, decay formula,
  verify write-back, route persistence, fail-closed latches, dreamer fan-out,
  command result kind …). Runtime after it surfaced the mural explosion.
- `1e2b41a` — line cap `muralCueLimit = 363` (upstream canvas capacity), journal
  `estTokens` includes mural cues, `muralDropped` reported. Live reading:
  363 cues ≈ 6,236 tokens of mural on top of the memory block, **14,597 /
  8,000 reported** because the mural is appended after the memory trim.
- **This round's runtime fix (uncommitted at time of writing):** `muralCuesFor`
  takes `tokenBudget`; `DEFAULT_POLICY.muralBudgetTokens = 6_000` and
  `policy.muralBudgetTokens` is a `.volatile()` config field. Journal now
  reports `memoryEstTokens` (against `budgetTokens`), `muralEstTokens` and
  `muralBudgetTokens` separately plus combined `estTokens`. The `memory-recall`
  row therefore shows two budgets instead of one overrun.
- **C14 inverted compartment (seq 5748 > 5507):** root cause was not the
  placeholder path fixed earlier — node 5748 was the adapter's **m[1] delta
  baseline** (`mc-baseline-…`, `<magic-context-delta>`, 40,407 chars,
  `source.kind='magic-context'`). `selectHistorianRange` excluded only
  `baselineState.nodeSeq` (m[0]); the delta node (`baselineState.deltaNodeSeq`)
  was not excluded and became the first of 8 digested nodes. Fix: every
  `sourceKind === 'magic-context'` node is skipped as a span edge **and**
  filtered out of the returned digest node set (`src/dsh/historian.ts:246-283`);
  `pickManualSpan` and the pre-step `historyRemains` check use the same rule.
  Live DB row repaired: `covered_start_seq 5748 → 5497`, `covered_end_seq
  5507 → 5748` (numeric extent of its `covered_seqs`); remaining
  `covered_start_seq > covered_end_seq` rows in the adapter DB: **0**.
  Backup: `dsh-magic-context.db.bak-cid14-20261215`.

---

## G. v0.49.141 → v0.49.182 sweep & parity round (2026-12-29)

Upstream target: tag **`v0.49.182`** (`3417173f1`, 2026-12-29; 40 release notes / 603 commits past `v0.49.141`). Most commits are OpenCode 2 (`src/v2/`) and Pi / Oh My Pi host fixes. Cross-host behaviours and previously open prompt/runtime gaps landed in this round:

- **Desk & tool prompts (`src/dsh/reduce-guidance.ts`, `src/dsh/tool-bridge.ts`, `src/dsh/pre-step.ts`):**
  - Added `ctx_note` + `surface_condition` guidance and complete markings list (`<ctx-search-hint>`, `<mural>`, `<user-profile>`, `<project-docs>`, `<magic-context*>`…) to `buildDeskSection`.
  - Added `subagentMode` minimal desk section, selected dynamically in `injectReduceGuidance` from `session.header.origin === 'subagent'` / `delegationDepth > 0`.
  - Removed the contradictory user-paste stamping clause from `ctx_reduce`; added parameter descriptions to `ctx_search` and `ctx_note`; replaced OpenCode example strings.
- **Historian prompts, schema v24 & stale-span guard (`src/dsh/historian.ts`, `src/dsh/recomp.ts`, `src/core/compartments.ts`, `src/core/stores.ts`):**
  - Switched `HISTORIAN_INSTRUCTION` to first-person framing, fixed the `importance="0"` example anchor to `"70"`, added `title` attribute (persisted in schema v24 `compartments.title` and rendered in `compartmentHeader`), added `<primer_candidates>` to `HISTORIAN_MERGE_INSTRUCTION`, and appended `HISTORIAN_TRANSCRIPT_GUARD`.
  - Added `extractionFree` (wired into `/ctx-recomp`), `memoryEnabled=false` (`<fact_extraction>disabled</fact_extraction>`), and `<session_references>` (last 4 compartments).
  - Landed upstream v0.49.120 (#1083) pre-publish span fingerprint verification (`spanFingerprint` + `stale-span` counter).
- **Chinese `PROJECT_RULES` guard (v0.49.138, `src/core/curate-safety.ts`):** ported `CHINESE_DIRECTIVE` regex into `isDirectiveShapedProjectRule`.
- **Visible memory suppression timing (v0.49.172 #1214, `src/dsh/pre-step.ts`, `src/dsh/management-pass.ts`):** `visibleMemoryIdsBySession` now updates only from `ManagementPassResult.renderedMemoryIds` after `refreshBaseline` confirms the live surface, instead of ahead of `runManagementPass`.
- **Dreamer optimistic concurrency (v0.49.182, `src/core/classify-memories.ts`, `src/core/profile-review.ts`):** re-reads current rows before write-back and skips any memory/candidate whose content changed while the model was running (`skippedStale`).
- **PTC inner-call guard (v0.49.149, `src/index.ts`):** `isProgrammaticToolCall` skips `§N§` tagging and Channel 1 `<system-reminder>` on nested PTC program calls (`exec.parent` / `rootCallId !== callId`).
- **`<project-docs>` m[0] injection (`src/core/project-docs.ts`, `src/dsh/config.ts`, `src/core/compartments.ts`, `src/dsh/pre-step.ts`, `src/dsh/management-pass.ts`):** opt-in via `dream.injectDocs` / `dream.injectDocsMaxTokens` (default `false` / 4,000 tokens).
- **Image wire-token pricing (`src/dsh/seams.ts`):** `estimateImageBlockTokens` prices inline data at 0.70 tok/char (clamped 1,000–16,000) and durable attachment refs at 1,590 tokens.
