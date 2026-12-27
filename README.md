# dsh-plugin-magic-context — Magic Context adapter for DeepSeek Harness

[![CI](https://github.com/yxxyun/dsh-plugin-magic-context/actions/workflows/ci.yml/badge.svg)](https://github.com/yxxyun/dsh-plugin-magic-context/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19-brightgreen.svg)](package.json)
[![DeepSeek Harness](https://img.shields.io/badge/DSH-0.4.0--rc.1-blue.svg)](package.json)

> **English** | [简体中文](README.zh-CN.md)

Bring [Magic Context](https://github.com/cortexkit/magic-context) to **DeepSeek Harness (DSH)**:
project memories that outlive a session, an out-of-band historian that folds old turns into
four-tier digests, reversible context reclaim, and a cache-aware m[0]/m[1] baseline.

This is the **yxxyun standalone line** (`github.com/yxxyun/dsh-plugin-magic-context`). It was
detached from the original fork network on 2026-12-15; the upstream parity ledger is tracked
against Magic Context **v0.49.141** and the host against **DSH 0.4.0-rc.1** (with 0.3.0-rc.4+
compatibility). State at this commit: adapter **0.12.1**, own store **schema v23**,
**208 spec files / 2,055 tests**.

> **Install this line from the plugin market index or a local checkout, not from npm.** The npm package name
> `dsh-plugin-magic-context` belongs to the original author's repository
> (`wk544863858/dsh-plugin-magic-context`, 0.11.4) and does not contain this line's changes.
> This line is distributed as pinned prebuilt Git snapshots; channels, naming constraints
> and the release steps are in [docs/publishing.md](docs/publishing.md).

Requires **Node ≥ 22.19** (CI covers 22.x and 24.x) and a **DSH `^0.3.0-rc.4 || ^0.4.0-rc.1`** host.

## Install

### Recommended: install from the plugin market index

Add this format-1 index source in DSH:

```text
https://yxxyun.github.io/dsh-plugin-magic-context/index.json
```

Open **Plugins → Experimental plugins → Custom plugin market → Discover → Add index source**,
paste the URL, then install **Magic Context**. The index is served by GitHub Pages after the
repository's Pages source is set to **GitHub Actions** and a stable release tag has run the
market snapshot and publish workflows.

Index entries pin a full commit on the `market-packages` branch; that commit's tree is the
unpacked prebuilt package, so the install does not depend on the npm package name owned by the
upstream author and does not require a local build.

### Install from a local checkout

```bash
git clone https://github.com/yxxyun/dsh-plugin-magic-context
cd dsh-plugin-magic-context
npm install
npm run build
dsh plugin --profile desktop add <path to this repo>
```

The package ships compiled `lib/` to a profile; a development checkout can also be linked. The
built browser half is `lib/client.js` (copied from `src/client/index.js`). After changing code,
run `npm run build` and reload the plugin in DSH — Host-half changes are not hot-applied by the
client HMR.

## Quick start

After the plugin loads in the next session:

- Tool results carry `§N§` tags. The composer dock shows the **status pill** (`MC · …`: cache
  hit %, pressure, pass count or error count); the `shell.overlay` badge is the fallback seat.
- **Settings → Magic Context** is a new page with two tabs: **Settings** (the config form) and
  **Dashboard**. The Plugins page also carries the config card for this bundle.
- Five tools are registered: `ctx_reduce`, `ctx_expand`, `ctx_search`, `ctx_memory`, `ctx_note`.
  Project memory is on by default.

Reclaim in one exchange (real parameter names):

```text
you:   ctx_reduce {"drop": "4-7"}      # four tool outputs are no longer worth the tokens
agent: queued 4 item(s) — the drops land as placeholders in the next reclaim band
…later in the transcript…
[dropped §4§] [dropped §5§] [dropped §6§] [dropped §7§]
you:   ctx_expand {"tags": "5"}        # wait — what was in §5 again?
agent: the original text of §5 is restored in place
```

Reclaim is always agent-driven: `ctx_reduce` only queues a drop; the next permitted pass turns
it into a `[dropped §N§]` placeholder, and `ctx_expand` brings the original back from the
event log. A `§N§` tag alone reclaims nothing.

## What it does

| Capability | Mechanism |
|---|---|
| **Project memory (own corpus)** | Plugin-owned SQLite `memories.db`; identity auto-derived (`git:<root-sha>` / `dir:<hash>`); historian facts auto-promote; hybrid retrieval with FTS weight 0.7 / vector 0.3; `ctx_memory` handles `get / write / update / archive / merge / review_global / promote` |
| **Local vector lane** | MiniLM embeddings through bundled onnxruntime-web WASM — no native build, no API key; model download pinned by revision + sha256, cached in the data directory; query-side inline vectors plus maintenance-tick backfill; any failure fails open to FTS |
| **m[0]/m[1] memory baseline** | A frozen baseline node plus delta lanes (`<new-memories>`, `<memory-updates>`, `<user-profile>`), each with its own watermark; unchanged content produces no rewrite. The overflow cue index (`<mural>`) is text, capped at 363 lines and its own 6,000-token budget |
| **Global domains + user profile** | Machine/org domains: staging can be automated, publishing is always human (approval cards / `/ctx-profile`); profile render / collect / review are separate switches |
| **Reversible reclaim** | Tool results are tagged; `ctx_reduce` queues, the execute band lands placeholders, `ctx_expand` restores by tag or event-seq range; nothing is reclaimed unasked |
| **Pressure scheduling** | Persistent usage (including cache reads/writes) → pressure score → execute/defer (65% execute, 85% force band, 5 min cache TTL); provider request errors enter the emergency reclaim lane; tiered reduce guidance |
| **Historian (out-of-band digest)** | Replays the real prefix, returns four-tier p1–p4 summary + facts/events, writes the store only; a later execute pass publishes it as a `[compacted §C<n>§]` range replacement; `/ctx-recomp` re-digests a stored compartment in place |
| **Dreamer** | 15 scheduled background tasks (`dream_schedule`, cron + per-project lease): the 12 upstream canonical tasks (`map-memories`, `verify`, `verify-broad`, `curate`, `compress-cues`, `classify-memories`, `retrospective`, `maintain-docs`, `evaluate-smart-notes`, `review-user-memories`, `promote-primers`, `refresh-primers`) plus three DSH-own tasks (`backfill-vectors`, `index-commits`, `prune-journal`). 5 of the 7 upstream tool-loop lanes run a real loop; `curate` and `retrospective` use the adapter's host-evidence path |
| **Compaction seam** | `registerCompactionEngine` can take over `ctx.compaction`; default **off**, so the host `compaction-basic` engine stays in place |
| **Settings + dashboard** | Settings section with config and a diagnostic dashboard (overview / sessions / project memory / cache / user directives / journal); config card on the Plugins page; dock status pill with a live operation record; session notices; zh/en UI |

## Tools & commands

| Tool | Purpose |
|---|---|
| `ctx_reduce` | Parse Magic Context tag ranges (`"3-5, 8,12-15"`) and queue them for reclaim; landing happens in the next execute band |
| `ctx_expand` | Recover original content: by `tags` while a placeholder exists, or by `message=N` / `start`–`end` event seqs after the message was folded into a compartment |
| `ctx_search` | Search the archive; `sources`: `memory`, `message`, `git_commit`, `primer`, `note` (omit for all). Text search over memory lives here |
| `ctx_memory` | Read by id with `get`; write with `write / update / archive / merge`; `review_global` raises approval cards for global-domain candidates; `promote` stages a single project memory manually. Actions: `get, write, update, archive, merge, review_global, promote` |
| `ctx_note` | Session notes / pending intentions: `write`, `read`, `update`, `dismiss`; optional declarative `surface_condition` makes a smart note that maintenance re-checks |

Slash commands:

| Command | Purpose |
|---|---|
| `/ctx-status` | Pressure / decisions / reclaim ledger / compartments / baseline / policy |
| `/ctx-recomp` `all` \| `last:<n>` \| `<startSeq>-<endSeq>` | Re-run the historian and replace stored summaries in place |
| `/ctx-profile` `confirm` \| `reject` \| `retire` | Answer the user-profile confirmation queue |
| `/ctx-dream` `<task>` | Run a background (dreamer) task now instead of waiting for its schedule |
| `/ctx-embed` `start` | Semantic-embedding coverage and a manual backfill tick |
| `/ctx-flush` | Land queued drops now instead of waiting for the next execute band |
| `/ctx-wrapup` `[messages_to_keep]` | Collapse the working history into a checkpoint before moving on |

## Configuration

Two ways to change configuration:

- **GUI** — the Settings → Magic Context form covers the schema in `src/index.ts` (the current
  top-level fields are listed below). Saving takes effect at the next decision point because the
  Host reads volatile fields through live getters. One exception: `memoryEnabled` is
  **non-volatile** because the memory lane opens its stores at mount and a change needs a
  remount/restart. `registerCompactionEngine` likewise needs a restart to switch engines.
- **Profile override rows** — a config object **replaces** the bundle's config wholesale; it is
  not a deep merge. Spell out every key you want to keep.

The bundle's own patch (`cordis.patch.yml`) sets only `registerCompactionEngine: false`.

### Config reference (`Config` schema, `src/index.ts`)

| Group | Keys (default) | Notes |
|---|---|---|
| Master switches | `memoryEnabled` (true, non-volatile) · `memoryLive` (true) · `machineDomainEnabled` (true) · `historianEnabled` (true) · `sessionNotices` (true) · `searchHint` (true) · `registerCompactionEngine` (false) | `memoryLive` is the volatile use switch; `memoryEnabled` opens/closes the lane at mount |
| Maintenance | `maintenance.enabled` (true) · `intervalMs` (1800000 = 30 min) · `verifyProvider` / `verifyModel` (`''` = off / follow stored route) | TTL expiry plus optional LLM verification |
| Historian route | `historian.provider` / `historian.model` (`''` = follow the session's routed model) | Both halves must be set to pin a pair |
| Dreamer tunables | `dream.classifyStaleAfterMs` (14 d) · `classifyBatchSize` (16) · `verifyBatchSize` (16) · `curateDryRun` (true) · `curateSimilarityFloor` (0.92) · `curateMaxPairs` (6) · `retrospectiveWindowMs` (7 d) · `profileReviewBatch` (12) · `profileReviewMinSessions` (1) · `verifyExtraRoots` ([]) | Schedules live in the `dream_schedule` table, not in config; `curateDryRun: false` is the only value that lets curate write |
| Observability | `journal.enabled` (true) · `journal.level` (info) · `journal.retentionDays` (30) · `journal.mirror` (true) · `tags.retentionDays` (30) | `retentionDays` has a min of 1 |
| Policy — pressure | `executeThreshold` (65) · `executeThresholdTokens` (0) · `forceThreshold` (85; effective floor = max(85, executeThreshold+2)) · `assumedContextWindow` (256000) · `ttlMs` (300000) · `ttlRebuild` (true) · `protectedToolResults` (8) · `dropSmallResultFloor` (1024) | Migrated thresholds apply at the next decision point |
| Policy — historian | `historianProtectedNodes` (8) · `historianMinNodes` (3) · `historianMaxSpanTokens` (0 = uncapped) · `historianTimeoutMs` (120000) · `historianMaxTokens` (8192; lower values raised to 8192) · `historianMaxTokensCeiling` (32768) · `historianAssumedWindow` (128000) · `historianMinBudgetTokens` (5000) | |
| Policy — memory / mural | `baselineTokens` (24000) · `memoryBudgetTokens` (8000) · `memoryLimit` (0 = budget-only) · `muralCueLimit` (363) · `muralBudgetTokens` (6000) · `forceWaitReadyMs` (0) | The mural has its own token budget, separate from the project-memory budget |
| Internal profile-JSON fields | `memory.*` (paths, domains, `embedBackfill` default true, `vectorBackfill` default true, scoring/global/profile switches), `dream` extras, `dataDir` | These stay on the detailed type in `src/dsh/config.ts` and are not all exposed by the settings form |

## UI & telemetry

- **Settings → Magic Context** (`settings.section`, id `magic-context-dsh`) hosts both the config
  form and the **Dashboard**. The dashboard is also its own HTTP page at `/mc-dashboard`
  (`?embed=1` for the iframe) with tabs: Overview, Sessions, Project memory, Cache, User
  directives, Journal. Its API is read-only telemetry: `/mc-dashboard/api/{overview,sessions,projects,cache,directives,trend,journal,models,session}`.
- **Plugins page config card** (`plugins.bundle.config`) is the config form only.
- **Status pill** (`conversation.composer.dock`, with `shell.overlay` as fallback): collapsed
  text shows `MC · —` / `…` / `N err` / cache hit % / pressure / pass count. The panel shows live
  metrics, pass state and the recent operation record.
- **Telemetry routes** (loopback only, no token auth; counts and one-line summaries only — no
  message bodies, file paths or credentials):
  - `GET /mc-telemetry/summary` — one-shot snapshot
  - `GET /mc-telemetry/events` — SSE tail
- **Languages**: browser dictionaries for zh/en switch live with the UI language; model-visible
  `session-notice` rows stay English constants to avoid cache-prefix churn.

## Observability & operations

DSH Desktop does not persist `ctx.logger` output, so the plugin writes its own append-only journal:

- `~/.local/share/cortexkit/magic-context-dsh-poc/dsh-magic-context.db` → `journal` table
  (columns `id, at, level, kind, session_id, summary, data`)
- `~/.local/share/cortexkit/magic-context-dsh-poc/activity.log` → single-line text mirror for
  `tail`/grep

**Privacy**: message bodies are not logged; only counts, tag numbers, token estimates and
reasons, with strings truncated and arrays capped.

Journal groups include lifecycle (`boot`, `config-drift`, `session-first-seen`); reclaim and
compaction (`pass`, `drop-landed`, `compartment-published`, `baseline`, `context-pressure`,
`emergency-reclaim`); historian (`historian` start/done/failed with usage, `baseline`); memory
(`memory-recall`, `profile-recall`, `memory-promote`, `vector-lane`, `search-hint`,
`project-drift`); dream tasks (`dream-run`, `dream-<task>`); maintenance; tools and engine
(`tool-call`, `engine`, `error`).

`memory-recall` rows report `budgetTokens` + `memoryEstTokens` and `muralBudgetTokens` +
`muralEstTokens` separately, plus their sum in `estTokens`.

```sh
npm test               # vitest run
npm run typecheck      # tsc --noEmit
npm run build          # tsc build + copy client to lib/client.js
npm run gate           # full gate: typecheck + suite + build + acceptance + memory audit + records
npm run doctor         # read-only health report
npm run phase          # phase gate

node scripts/mc-report.mjs --days 7 [--json] [--session <id>]   # journal retrospective report
node scripts/mc-acceptance.mjs [--hours 72 --json]              # corpus acceptance
npm run check:i18n     # UI dictionary check
```

`scripts/` specialists: retrieval-weight A/B (`retrieval-eval`), S(t) ranking offline diff
(`score-diff`), dilution report (`report-dilution`), domain-hit stats (`report-hits`),
historian failure classification (`report-classify`), embedder precheck (`embedder-precheck`),
reference-seed rebuild (`npm run build:seeds`), panel record validation (`mc-records-check`).

## Architecture

```
src/
  dsh/     # ONLY directory allowed to import @deepseek-ai/* (anti-corruption layer):
           # seams, surface lenses, historian, dreamer handlers, dashboard, telemetry
  core/    # Host-neutral logic and storage: policy, stores, journal, memory, dream registry
  client/  # Browser half (settings, dashboard iframe, status pill), plain JS; copied to lib/client.js
  index.ts # Composition root: boot probe → seam listeners → neutral stores
```

- **Two SQLite databases** in `~/.local/share/cortexkit/magic-context-dsh-poc/`:
  - `dsh-magic-context.db` — adapter store, **schema v23** (tags, usage, pending drops,
    compartments, baseline state, domains, dream schedule, journal, …)
  - `memories.db` — own corpus, **schema v96** (`MEMORY_SCHEMA_MAX_VERSION = 96`, inherited
    v95 numbering plus the v96 step); project memories, global-domain rows, profile,
    embeddings. No storage compatibility with upstream `context.db`.
- **Host seams**: `agent/pre-step`, `agent/request-finish` (DSH 0.4; legacy `agent/request-error` on 0.3), `tools`, `commands`, `webServer`,
  settings slots; DSH 0.3 service injection is honoured (tools register inside `ctx.inject`).
- **Upstream parity ledger**: [PARITY.md](PARITY.md) tracks the effective-behavior contract
  against OpenCode/Pi (aligned / host-imposed / intentional), baseline **v0.49.141** (sweep in
  §F); [ALIGNMENT.md](ALIGNMENT.md) holds the longer dreamer/transport notes.
- **Tool surface**: the same five tools upstream exposes. `ctx_memory` actions are
  `get, write, update, archive, merge, review_global, promote`; `list` and `search` are not
  offered (text search moved to `ctx_search` with `sources: ["memory"]`).

## Known limits

- **Three functional gaps remain open** (PARITY.md §C2): mural is rendered as text rather than
  the upstream 1092×1092 PNG (PNG needs a vision-capable route and `AttachmentStore` image
  attachments); `search-rerank` is not ported; past-conversation semantic search (history chunk
  embeddings) is not ported — message search uses the host's FTS.
- Token estimates come from a per-character-class estimator plus measured fixed overhead, not a
  per-model tokenizer; images are not token-costed.
- Dreamer tool-loop transport is **5 / 7** upstream `requiresTools` lanes (`curate`, `retrospective`
  run on the host-evidence path).
- `review_global` approval cards must be raised inside an agent turn; a headless run refuses
  without state change.
- Compaction takeover is off by default; keeping the host `compaction-basic` is the shipped mode.
- DSH is in preview; this line declares `engines.dsh: ^0.3.0-rc.4 || ^0.4.0-rc.1` and is verified
  on DSH `0.4.0-rc.1` and `0.3.0-rc.5`.

## Contributing & docs

- [CONTRIBUTING.md](CONTRIBUTING.md) — environment, conventions, release
- [docs/publishing.md](docs/publishing.md) — npm status and plugin-market submission channels
- [SECURITY.md](SECURITY.md) — private vulnerability reports
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- [CHANGELOG.md](CHANGELOG.md)

Contract and design docs (mostly Chinese): [memory write](docs/dsh-plugin-memory-write-contract.md),
[memory promotion](docs/dsh-plugin-memory-promotion-contract.md),
[memory acceptance](docs/dsh-plugin-memory-acceptance.md),
[config UI](docs/dsh-plugin-config-ui-contract.md),
[UI telemetry](docs/dsh-plugin-ui-telemetry-contract.md),
[upgrade follow-up](docs/dsh-plugin-upgrade-followup.md),
[operations runbook](docs/dsh-plugin-operations-runbook-2026-10-10.md),
[test design audit](docs/dsh-plugin-test-design-audit-2026-10-07.md),
[local embedding runtime audit](docs/local-embedding-runtime-audit-2026-10-15.md),
[PARITY.md](PARITY.md), [ALIGNMENT.md](ALIGNMENT.md).

CI runs `npm ci` → `npm run typecheck` → `npm test` → `npm run build` → `npm run check:i18n` on
Node 22.x and 24.x. Only `package-lock.json` (npm) is authoritative.

## Provenance & license

- **magic-context** (MIT © 2025 Ufuk Altinok): the derivative origin. Early code was extracted
  from upstream tag v0.46.0 (`651c105a9`) and the adapter's commits replayed from `e34eda955`;
  the parity target is now **v0.49.141** (`3fce18ff2`). See [NOTICE](NOTICE).
- **DeepSeek Harness** (MIT): consumed as a dependency. This line targets **0.4.0-rc.1**
  (`engines.dsh: ^0.3.0-rc.4 || ^0.4.0-rc.1`; devDependencies are pinned to the 0.4.0-rc.1 release line).
- Vendored: `vendor/onnx/` (onnxruntime-web WASM subset, MIT © Microsoft),
  `tests/helpers/mock-adapter.ts` (DSH test tree, verbatim). Details in [NOTICE](NOTICE),
  license in [LICENSE](LICENSE).
