/**
 * The adapter's own SQLite stores, on `node:sqlite` (no native addons: the
 * DSH desktop host is an Electron RunAsNode process where ABI-compiled
 * modules are not portable; node:sqlite is built in on Node >= 22.19).
 *
 * Schema discipline mirrors Magic Context's storage layer: a version fence
 * that fails closed when the database is newer than this build knows, and a
 * forward-only migration chain. (The Phase 1+ plan of moving these rows into
 * the shared context.db was superseded 2026-10-13: the corpus became the
 * plugin's own memories.db, and this store stays the adapter's runtime side.)
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { parseShareCategories, serializeShareCategories } from "./domains.js";
import { computeWorkMetrics, toAssistantUsageRow } from "./work-metrics.js";
import { openCompartmentLease } from "./compartment-lease.js";
import { openDreamLease } from "./dream-lease.js";
export const SCHEMA_VERSION = 23;
export function defaultDataDir() {
    return join(homedir(), '.local', 'share', 'cortexkit', 'magic-context-dsh-poc');
}
const MIGRATIONS = [
    {
        version: 1,
        up: (db) => {
            db.exec(`
        CREATE TABLE meta(
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE tags(
          session_id TEXT NOT NULL,
          target_kind TEXT NOT NULL,
          target_id TEXT NOT NULL,
          tag_number INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(session_id, target_kind, target_id)
        );
        CREATE TABLE tag_counters(
          session_id TEXT PRIMARY KEY,
          next_tag INTEGER NOT NULL
        );
        CREATE TABLE usage_records(
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          turn INTEGER NOT NULL,
          step INTEGER NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_read_tokens INTEGER,
          cache_write_tokens INTEGER,
          recorded_at INTEGER NOT NULL,
          PRIMARY KEY(session_id, seq)
        );
      `);
        },
    },
    {
        // v2: the agent-facing drop queue (ctx_reduce marks, the execute band
        // lands) — Magic Context's pending_ops vocabulary on the DSH adapter.
        version: 2,
        up: (db) => {
            db.exec(`
        CREATE TABLE pending_drops(
          session_id TEXT NOT NULL,
          tag_number INTEGER NOT NULL,
          queued_at INTEGER NOT NULL,
          landed_event_seq INTEGER,
          PRIMARY KEY(session_id, tag_number)
        );
      `);
        },
    },
    {
        // v3: the historian's compartments and the m[0]/m[1] baseline identity.
        // A compartment is a durable digest of a covered surface span; it lands
        // as a `[compacted §C<n>§]` placeholder on the next execute band, and its
        // text is injected through the composed baseline node.
        version: 3,
        up: (db) => {
            db.exec(`
        CREATE TABLE compartments(
          session_id TEXT NOT NULL,
          compartment_id INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          covered_start_seq INTEGER NOT NULL,
          covered_end_seq INTEGER NOT NULL,
          covered_seqs TEXT NOT NULL,
          covered_tokens INTEGER NOT NULL,
          importance INTEGER NOT NULL,
          tier_p1 TEXT NOT NULL,
          tier_p2 TEXT NOT NULL,
          tier_p3 TEXT NOT NULL,
          tier_p4 TEXT NOT NULL,
          facts TEXT NOT NULL,
          events TEXT NOT NULL,
          baseline_epoch INTEGER NOT NULL,
          landed_event_seq INTEGER,
          PRIMARY KEY(session_id, compartment_id)
        );
        CREATE TABLE compartment_counters(
          session_id TEXT PRIMARY KEY,
          next_compartment INTEGER NOT NULL
        );
        CREATE TABLE baseline_state(
          session_id TEXT PRIMARY KEY,
          epoch INTEGER NOT NULL,
          node_seq INTEGER,
          provider TEXT,
          model TEXT,
          frozen_at INTEGER NOT NULL,
          memories_digest TEXT,
          updated_at INTEGER NOT NULL
        );
      `);
        },
    },
    {
        // v4: the activity journal — the validation-period audit trail. The
        // harness logger is not persisted by the Desktop app, so decisions and
        // outcomes get their own append-only table (see core/journal.ts).
        version: 4,
        up: (db) => {
            db.exec(`
        CREATE TABLE journal(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          level TEXT NOT NULL,
          kind TEXT NOT NULL,
          session_id TEXT,
          summary TEXT NOT NULL,
          data TEXT
        );
        CREATE INDEX journal_at ON journal(at);
        CREATE INDEX journal_kind ON journal(kind);
        CREATE INDEX journal_session ON journal(session_id, at);
      `);
        },
    },
    {
        // v5: the additive-memory watermark (Magic Context's `maxMemoryId`), so a
        // newly written memory surfaces in m[1] `<new-memories>` instead of
        // changing the recall digest and forcing a HARD rebuild of m[0].
        version: 5,
        up: (db) => {
            db.exec('ALTER TABLE baseline_state ADD COLUMN max_memory_id INTEGER');
        },
    },
    {
        // v6: the m[1] *mutation* delta lane. `max_memory_mutation_id` is Magic
        // Context's `cached_m0_max_memory_mutation_id` (watermark into the shared
        // `memory_mutation_log`); `project_epoch_fingerprint` is the
        // `project_state.project_memory_epoch` identity the baseline was built
        // against. Both are additive columns: an existing v5 database is upgraded
        // in place, and rows written before this version simply have NULL there
        // (the pass folds them once, see management-pass.ts).
        version: 6,
        up: (db) => {
            db.exec(`
        ALTER TABLE baseline_state ADD COLUMN max_memory_mutation_id INTEGER;
        ALTER TABLE baseline_state ADD COLUMN project_epoch_fingerprint TEXT;
      `);
        },
    },
    {
        // v7: the fusion additions (borrowed from mon3stera/dsh-magic-context
        // @0.1.0, audited 2026-10-09; see docs/ for the fusion plan).
        //  - compartments.landed_reason: a TERMINAL non-publish outcome.
        //    `not-shrinkable`: the publish guard proved the digest does not pay
        //    for its own baseline render. `superseded-entrants`: substantive
        //    nodes entered the positional range after drafting. A reasoned row
        //    is never published and never retried (listUnlandedCompartments
        //    excludes it), ending the old rejected-draft-retried-forever shape.
        //  - compartments.superseded: retires a drifted draft AND RELEASES its
        //    covered-seq claims, so the next historian run re-digests the whole
        //    span (originals plus the entrants) instead of leaking it.
        //    NOTE (2026-10-16): the publish guard that called these two was
        //    RETIRED (0 hits in its whole window); the column and both store APIs
        //    remain for schema-v7 compatibility, historical rows and tests.
        //  - memory_stats: the S(t) scoring sidecar. Hits/injections for rows of
        //    the SHARED memory store are tracked HERE, adapter-local — the
        //    shared store is never written for scoring (writer-contract
        //    discipline: only the bridge's contract actions touch it).
        version: 7,
        up: (db) => {
            db.exec(`
        ALTER TABLE compartments ADD COLUMN landed_reason TEXT;
        ALTER TABLE compartments ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE memory_stats(
          project_identity TEXT NOT NULL,
          memory_id INTEGER NOT NULL,
          hits INTEGER NOT NULL DEFAULT 0,
          last_hit_at INTEGER,
          injections INTEGER NOT NULL DEFAULT 0,
          last_injected_at INTEGER,
          local_archived INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(project_identity, memory_id)
        );
        CREATE INDEX memory_stats_archived ON memory_stats(project_identity, local_archived);
      `);
        },
    },
    {
        // v8: the global-domain substrate (docs/dsh-plugin-execution-plan-2026-10-09.md,
        // WP1). Magic Context, its dashboard and every other host are being removed,
        // so the adapter becomes the sole owner of: which global domains exist, which
        // project identities activate them, the cross-project candidate pool for
        // org/machine, and the confirmation queue that directive-shaped profile
        // candidates must pass through. All of it lives HERE (the adapter's own
        // store) — the own corpus (memories.db) deliberately carries none of it.
        //
        //  - domains: one row per global domain. `cap` is DERIVED from a token
        //    target by the caller, so the admission limit and the budget cannot
        //    drift apart.
        //  - domain_members: the activation rule (the only sharing membership
        //    since the 2026-10-13 corpus cutover).
        //  - global_candidates / global_candidate_observations: the cross-project
        //    recurrence gate — a fact promoted to a global domain must have been
        //    observed independently by at least two DIFFERENT project identities.
        //  - profile_confirmations: the human gate for directive-shaped content.
        //    Unconfirmed entries never enter the injected pool.
        //  - baseline_state.profile_watermark / profile_m0_digest: the additive
        //    watermark and the m[0] content digest for the profile, so a new
        //    profile row rides the m[1] delta while a rewritten or retired one
        //    forces a HARD rebuild (deliberately unlike Magic Context, which kept
        //    serving a stale m[0] profile block).
        version: 8,
        up: (db) => {
            db.exec(`
        CREATE TABLE domains(
          domain_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK(kind IN ('user','org','machine')),
          enabled INTEGER NOT NULL DEFAULT 0,
          budget_tokens INTEGER NOT NULL,
          cap INTEGER NOT NULL,
          share_categories TEXT NOT NULL DEFAULT '["CONSTRAINTS"]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE domain_members(
          domain_id TEXT NOT NULL REFERENCES domains(domain_id) ON DELETE CASCADE,
          identity TEXT NOT NULL,
          added_at INTEGER NOT NULL,
          PRIMARY KEY(domain_id, identity)
        );
        CREATE INDEX domain_members_identity ON domain_members(identity);
        CREATE TABLE global_candidates(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          domain_id TEXT NOT NULL,
          content TEXT NOT NULL,
          normalized_hash TEXT NOT NULL,
          first_identity TEXT NOT NULL,
          session_id TEXT,
          compartment_start INTEGER,
          compartment_end INTEGER,
          distinct_identities INTEGER NOT NULL DEFAULT 1,
          observation_count INTEGER NOT NULL DEFAULT 1,
          state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','rejected','expired')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX global_candidates_domain_hash ON global_candidates(domain_id, normalized_hash);
        CREATE INDEX global_candidates_state ON global_candidates(domain_id, state);
        CREATE TABLE global_candidate_observations(
          candidate_id INTEGER NOT NULL REFERENCES global_candidates(id) ON DELETE CASCADE,
          identity TEXT NOT NULL,
          session_id TEXT NOT NULL,
          compartment_start INTEGER,
          compartment_end INTEGER,
          observations INTEGER NOT NULL DEFAULT 1,
          first_seen_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          PRIMARY KEY(candidate_id, identity, session_id)
        );
        CREATE INDEX global_observations_identity ON global_candidate_observations(identity);
        CREATE TABLE profile_confirmations(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          contract_candidate_id INTEGER NOT NULL,
          question TEXT NOT NULL,
          content TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','rejected')),
          created_at INTEGER NOT NULL,
          decided_at INTEGER
        );
        CREATE INDEX profile_confirmations_state ON profile_confirmations(state);
        ALTER TABLE baseline_state ADD COLUMN profile_watermark INTEGER;
        ALTER TABLE baseline_state ADD COLUMN profile_m0_digest TEXT;
      `);
        },
    },
    {
        // v9: what a global candidate will be published AS.
        //
        // v8 stored a candidate's content and hash but not its category, because the
        // only intended source was the historian's recurrence scan. Naming the
        // category up front matters for two reasons: the category decides whether
        // the row will be visible at all once published (per-domain allowlist), and
        // `source_memory_id` keeps the provenance so a reviewer can see which
        // project memory a candidate came from. Both are nullable: a candidate
        // created by the recurrence scan has no single source memory, and a human
        // promotion always has one.
        version: 9,
        up: (db) => {
            db.exec(`
        ALTER TABLE global_candidates ADD COLUMN category TEXT;
        ALTER TABLE global_candidates ADD COLUMN source_memory_id INTEGER;
      `);
        },
    },
    {
        // v10: the LLM domain classification that routes an auto-staged candidate
        // into machine or org — and, when classification fails, leaves the memory
        // at PROJECT level (nothing staged). `suggested_domain` and
        // `suggestion_reason` ride the candidate row so the review card can show
        // the classifier's verdict and the operator can overrule it (the card's
        // "publish to another domain" option). Both nullable: a human promotion or
        // a pre-v10 auto-stage has no suggestion.
        version: 10,
        up: (db) => {
            db.exec(`
        ALTER TABLE global_candidates ADD COLUMN suggested_domain TEXT;
        ALTER TABLE global_candidates ADD COLUMN suggestion_reason TEXT;
      `);
        },
    },
    {
        // v11: pending intentions (`ctx_note`).
        //
        // Magic Context's notes vocabulary, narrowed to the shape DSH can honor:
        // the upstream table carries the whole dreamer machinery (compiled_*,
        // check_status, surface_condition, anchor_block_id) because an external
        // checker polls it on a schedule. DSH has no cron and no out-of-band
        // checker, so smart notes would be a table nobody ever advances — this
        // version stores the half that pays for itself: a queue of "come back to
        // this" items with a status, an anchor message and a dismissal path, which
        // ctx_search can surface and ctx_note can retire.
        //
        // `type` is kept even though only 'session' is written today: the column is
        // what a future smart-note lane would filter on, and adding it later would
        // mean a second migration over the same rows for no gain. `status` mirrors
        // upstream's active|pending|ready|dismissed; only active/dismissed are
        // reachable without a checker, and the machine reads no meaning from the
        // others — they are just non-active.
        version: 11,
        up: (db) => {
            db.exec(`
        CREATE TABLE notes(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL DEFAULT 'session',
          status TEXT NOT NULL DEFAULT 'active',
          content TEXT NOT NULL,
          session_id TEXT,
          project_path TEXT,
          surface_condition TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          ready_at INTEGER,
          ready_reason TEXT,
          anchor_ordinal INTEGER
        );
        CREATE INDEX idx_notes_session_status ON notes(session_id, status);
        CREATE INDEX idx_notes_project_status ON notes(project_path, status);
        CREATE INDEX idx_notes_type_status ON notes(type, status);
      `);
        },
    },
    {
        version: 12,
        up: (db) => {
            // Smart notes: `surface_condition` and `ready_at` already exist from v11,
            // so the only new state is how many consecutive checks ERRORED. A plain
            // "condition is false" is progress and resets it; an error increments it,
            // so a note whose check is broken can be surfaced with a warning rather
            // than parking silently forever.
            db.exec('ALTER TABLE notes ADD COLUMN check_failure_count INTEGER NOT NULL DEFAULT 0');
        },
    },
    {
        // v13: background-task scheduling (`dream_schedule` + `dream_runs`).
        //
        // Nothing in this adapter ran on a clock before: every write was triggered
        // by a turn the user started. A scheduler needs two things that have to
        // survive a restart, because the whole point is running while nobody is
        // watching — the next due instant per task, and a record of what the last
        // run did. A restart must not re-fire a task it already ran today, so the
        // due instant is persisted rather than computed from process start.
        //
        // `project_path` is in the primary key: one machine holds many projects and
        // each keeps its own cadence. `next_due_at` is NULL for `''` (never) and for
        // an expression that can never fire (Feb 31) — the scheduler skips those
        // instead of retrying every tick.
        //
        // `consecutive_failures` drives backoff: a task that keeps failing must stop
        // being retried every minute, and the count is also what the dashboard shows
        // to explain why a task went quiet.
        version: 13,
        up: (db) => {
            // `IF NOT EXISTS` throughout: a real upgrade never re-runs a migration
            // (the `meta.schema_version` guard prevents it), but the migration is also
            // the schema definition that tooling and downgrade fixtures replay, and a
            // replayed `CREATE TABLE` must not abort the whole chain.
            db.exec(`
        CREATE TABLE IF NOT EXISTS dream_schedule(
          project_path TEXT NOT NULL,
          task TEXT NOT NULL,
          cron TEXT NOT NULL,
          next_due_at INTEGER,
          last_run_at INTEGER,
          last_status TEXT,
          last_error TEXT,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(project_path, task)
        );
        CREATE INDEX IF NOT EXISTS idx_dream_schedule_due ON dream_schedule(next_due_at);
        CREATE TABLE IF NOT EXISTS dream_runs(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_path TEXT NOT NULL,
          task TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          finished_at INTEGER,
          status TEXT NOT NULL CHECK(status IN ('running','ok','failed','skipped')),
          items_processed INTEGER NOT NULL DEFAULT 0,
          items_changed INTEGER NOT NULL DEFAULT 0,
          tokens_used INTEGER NOT NULL DEFAULT 0,
          summary TEXT,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_dream_runs_project_task ON dream_runs(project_path, task, started_at DESC);
      `);
        },
    },
    {
        // v14: NO SCHEMA CHANGE. Kept as a numbered placeholder.
        //
        // It was written to add `reviewed_at` to `user_memory_candidates`, and that
        // was a mistake worth recording: this migration runs against the ADAPTER
        // store (journal, compartments, dream_*), while the candidates table lives in
        // the upstream MEMORY store — a different file that this adapter reads but
        // never migrates. The ALTER found no table, the guard returned quietly, and
        // the version still advanced, so the change looked applied and never was.
        //
        // The queue-advance problem it was meant to solve is handled instead by a
        // cursor in the adapter's `meta` table (`profile:review:cursor`), which needs
        // no column and no cooperation from the upstream schema.
        version: 14,
        up: () => {
            /* no-op by design — see above */
        },
    },
    {
        // v15: per-session drain accounting — the rolling budget window and the
        // emergency latch. Both are derived from upstream mc-upstream a1ca346
        // (`protectedTailDrainWindowStartedAt` / `protectedTailDrainTokens` /
        // `emergencyDrainActive` / `historianDrainFailureAt`), which store them in
        // its `session_meta` table; this adapter keeps one row per session here.
        //
        // Why it must be persisted rather than held in memory: the budget is a
        // 10-minute window and the latch a 30-minute backstop. Both outlive a
        // process restart far more often than not, and an in-memory latch would
        // silently re-admit the drain exactly when the irreducible floor is what
        // keeps pressure high.
        //
        // `IF NOT EXISTS` matches v13: a migration chain replayed against a database
        // that was rewound by hand (the schema tests do exactly this) must not abort
        // on a table an earlier pass already created.
        version: 15,
        up: (db) => {
            db.exec(`
        CREATE TABLE IF NOT EXISTS drain_state(
          session_id TEXT PRIMARY KEY,
          window_started_at INTEGER NOT NULL DEFAULT 0,
          spent_tokens INTEGER NOT NULL DEFAULT 0,
          latch_active_since INTEGER NOT NULL DEFAULT 0,
          failure_at INTEGER NOT NULL DEFAULT 0
        );
      `);
        },
    },
    {
        // v16: renderer format stamp for the composed baseline. Upstream gates a HARD
        // rebuild on `compartmentRenderEpoch` (inject-compartments.ts:1816): when the
        // renderer's output changes, a baseline composed by the old one must be
        // folded once. Without the stamp, changing how tiers are chosen (the decay
        // curve) left every existing baseline rendering at the old tiers forever —
        // the cached bytes still matched the cached bytes.
        //
        // `IF NOT EXISTS` is not available for ADD COLUMN in SQLite before 3.35 and
        // the guard here is the migration version itself; the schema tests rewind and
        // replay the chain, which walks each version exactly once.
        version: 16,
        up: (db) => {
            const columns = db.prepare('PRAGMA table_info(baseline_state)').all();
            if (columns.some(column => column.name === 'render_epoch'))
                return;
            db.exec('ALTER TABLE baseline_state ADD COLUMN render_epoch INTEGER NOT NULL DEFAULT 0');
        },
    },
    {
        // v17: the m[0] boundary is a compartment SEQUENCE, not a timestamp.
        //
        // Upstream marks it with `cachedM0MaxCompartmentSeq` (inject-compartments.ts:972)
        // and this adapter used `createdAt <= frozenAt`. Timestamps make the split
        // ambiguous exactly where it matters: two compartments created in the same
        // millisecond land on either side depending on iteration order, and a clock
        // step backwards moves compartments out of m[0] on the next render — a silent
        // rewrite of the frozen prefix, which is the one thing m[0] must not do.
        version: 17,
        up: (db) => {
            const columns = db.prepare('PRAGMA table_info(baseline_state)').all();
            if (columns.some(column => column.name === 'max_compartment_id'))
                return;
            db.exec('ALTER TABLE baseline_state ADD COLUMN max_compartment_id INTEGER NOT NULL DEFAULT 0');
        },
    },
    {
        // v18: the system-prompt fingerprint the m[0] baseline was composed under.
        //
        // Upstream keys a HARD fold on it (`system-prompt-hash.ts:739`): the system
        // prompt precedes every message, so when it changes the provider rewrites its
        // cache from that point onward no matter what the messages pass does — which
        // makes folding the baseline on the same turn free. Without the stamp the
        // adapter kept serving a prefix the provider had already invalidated.
        version: 18,
        up: (db) => {
            const columns = db.prepare('PRAGMA table_info(baseline_state)').all();
            if (columns.some(column => column.name === 'system_hash'))
                return;
            db.exec('ALTER TABLE baseline_state ADD COLUMN system_hash TEXT');
        },
    },
    {
        // v19: emergency arming, per session.
        //
        // Upstream keeps `needsEmergencyRecovery` + `emergencyRecoveryOrigin` beside
        // the detected limit (storage-meta-persisted.ts:2138). The pairing matters:
        // the emergency fail-closed gate refuses a request only when the session is
        // armed BY A PROVIDER OVERFLOW, so an origin-less flag may not abort. The
        // limit itself lives in `meta` keyed by provider+model, which also gives the
        // model-match rule for free — a limit detected on one model says nothing
        // about another.
        version: 19,
        up: (db) => {
            const columns = db.prepare('PRAGMA table_info(drain_state)').all();
            if (columns.some(column => column.name === 'overflow_armed_at'))
                return;
            db.exec('ALTER TABLE drain_state ADD COLUMN overflow_armed_at INTEGER NOT NULL DEFAULT 0');
            db.exec('ALTER TABLE drain_state ADD COLUMN overflow_origin TEXT');
        },
    },
    {
        // v20: the broad-verify cycle watermark, one row per project.
        //
        // `verify-broad` exists because a full re-verification of a large pool cannot
        // finish in one tick. Upstream stores the cycle's start timestamp and drains
        // oldest-first across runs, so the pool is covered eventually rather than
        // reselected from the top every week. Without the watermark each run would
        // start a fresh cycle and re-check the same newest-sorted head forever.
        version: 20,
        up: (db) => {
            const columns = db.prepare('PRAGMA table_info(dream_schedule)').all();
            if (columns.some(column => column.name === 'last_broad_run_at'))
                return;
            db.exec('ALTER TABLE dream_schedule ADD COLUMN last_broad_run_at INTEGER');
        },
    },
    {
        // v21: two pieces of cross-run memory that a single pass cannot have.
        //
        // 1. `curate_refusals` — upstream refuses an unsafe curate and then tells the model
        //    "leave this one alone for this run; do not try it again" once the same memory has
        //    been refused three times (`tools/ctx-memory/tools.ts`, v0.49.93+). Without the
        //    count, every pass re-offers a decision the gate will refuse again.
        // 2. `model_failure_streak` — the classifier for a failed model call, per project and
        //    task, so a lane that keeps getting `empty`/`timeout` shares one at a time instead
        //    of retrying the same batch size forever. Every batch-size change in this adapter
        //    so far was made by hand after reading a journal line.
        version: 21,
        up: (db) => {
            db.exec(`
        CREATE TABLE IF NOT EXISTS curate_refusals(
          project_path TEXT NOT NULL,
          memory_id INTEGER NOT NULL,
          reason TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 0,
          last_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (project_path, memory_id)
        );
        CREATE TABLE IF NOT EXISTS model_failure_streak(
          project_path TEXT NOT NULL,
          task TEXT NOT NULL,
          klass TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 0,
          last_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (project_path, task)
        );
      `);
        },
    },
    {
        // v22: the m[1] anchor's own node.
        //
        // The split into two anchors was implemented but never engaged on this host:
        // `deltaTarget` was the last ordinary USER node, and the surface exposes one,
        // so `deltaTarget.seq === target.seq` and every soft pass rewrote the node
        // carrying the frozen prefix. Measured 2026-12-11 (7 days): 84 `soft refresh`
        // rows, ZERO `delta refresh (m[1])`, 65 of them with the provider cache still
        // live — 14,189,560 tokens of next-step input.
        //
        // The delta now rides a synthetic `magic-context` NOTICE appended at the tail
        // (`seams.ts: magicContextSource` sets `form: 'notice'`, so the host renders
        // it as a notice rather than a user bubble). Its seq has to survive restarts,
        // hence the column; 0/NULL means "no delta node yet".
        version: 22,
        up: (db) => {
            // Same guard as v16/v17/v18: the schema tests rewind and replay the whole
            // chain, and a `baseline_state` rebuilt by an earlier version may already
            // carry the column.
            const columns = db.prepare('PRAGMA table_info(baseline_state)').all();
            if (columns.some(column => column.name === 'delta_node_seq'))
                return;
            db.exec('ALTER TABLE baseline_state ADD COLUMN delta_node_seq INTEGER');
        },
    },
    {
        // v23: per-session opt-out.
        //
        // Every switch in this adapter was global: one profile, one config, and the
        // only way to stop Magic Context inside ONE conversation was to switch it off
        // for all of them. `/ctx-off` and `/ctx-on` need somewhere to remember the
        // answer per session, and it has to survive a restart — a user who turns the
        // adapter off for a conversation expects it to still be off tomorrow.
        //
        // Deliberately one narrow table rather than columns on an existing row: a
        // muted session must be identifiable without the pass/baseline machinery
        // having ever run for it (a brand-new conversation can be muted on its first
        // turn), and `baseline_state` only exists once a baseline landed.
        //
        // `resume_epoch` is the MUTING moment, kept after the un-mute so the resume
        // fold has something to compare against. `/ctx-on` clears `muted_at` and
        // leaves `resume_epoch` set; the baseline refresher consumes it once and
        // clears it. Without the second column the un-mute would delete the only
        // record of when the session went quiet, and the first pass after `/ctx-on`
        // would reuse a prefix frozen before it — describing a conversation the user
        // has already moved past.
        version: 23,
        up: (db) => {
            db.exec(`
        CREATE TABLE IF NOT EXISTS session_mute(
          session_id TEXT PRIMARY KEY,
          muted_at INTEGER,
          resume_epoch INTEGER,
          reason TEXT,
          updated_at INTEGER NOT NULL
        );
      `);
        },
    },
];
export const EMPTY_DRAIN_STATE = {
    overflowArmedAt: 0,
    windowStartedAt: 0,
    spentTokens: 0,
    latchActiveSince: 0,
    failureAt: 0,
};
export class StoreAheadOfAdapterError extends Error {
    // Declared explicitly rather than as constructor parameter properties: the
    // scripts in scripts/ load this module with plain Node (type stripping), and
    // parameter properties are not erasable syntax. Keeping the class erasable
    // lets migration tooling reuse the real store instead of re-implementing its
    // SQL — one source of truth for the adapter schema.
    dbVersion;
    adapterVersion;
    constructor(dbVersion, adapterVersion) {
        super(`magic-context dsh adapter: store schema v${dbVersion} is newer than this build supports (v${adapterVersion}); `
            + 'update the adapter (or roll it back together with its database) before continuing');
        this.name = 'StoreAheadOfAdapterError';
        this.dbVersion = dbVersion;
        this.adapterVersion = adapterVersion;
    }
}
function targetKey(target) {
    return target.kind === 'user-message'
        ? { kind: 'user-message', id: target.messageId }
        : { kind: 'tool-result', id: target.callId };
}
export function openStores(dataDir) {
    const dbPath = join(dataDir, 'dsh-magic-context.db');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL');
    // Without a busy timeout every concurrent writer fails instantly with
    // SQLITE_BUSY instead of waiting. Two writers are real here: the host can
    // remount the plugin under HMR while an in-flight pass still holds the handle,
    // and a second agent session on the same machine shares this database. WAL
    // permits the concurrent readers either way; this is what makes the writers
    // queue instead of erroring. Same 5s ceiling SQLite recommends for desktop
    // workloads — long enough to ride out a pass, short enough not to hang a turn.
    db.exec('PRAGMA busy_timeout = 5000');
    let closed = false;
    let persisted = 0;
    const hasMetaTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    if (hasMetaTable !== undefined) {
        const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
        persisted = row === undefined ? 0 : Number(row.value);
        if (!Number.isInteger(persisted) || persisted < 0) {
            db.close();
            throw new Error(`magic-context dsh adapter: invalid persisted schema version ${String(row?.value)}`);
        }
    }
    if (persisted > SCHEMA_VERSION) {
        db.close();
        throw new StoreAheadOfAdapterError(persisted, SCHEMA_VERSION);
    }
    for (const migration of MIGRATIONS) {
        if (migration.version <= persisted)
            continue;
        db.exec('BEGIN');
        try {
            migration.up(db);
            db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
                .run('schema_version', String(migration.version));
            db.exec('COMMIT');
        }
        catch (error) {
            db.exec('ROLLBACK');
            db.close();
            throw error;
        }
    }
    const allocateTag = (sessionId, target, now) => {
        const { kind, id } = targetKey(target);
        const existing = db
            .prepare('SELECT tag_number FROM tags WHERE session_id = ? AND target_kind = ? AND target_id = ?')
            .get(sessionId, kind, id);
        if (existing !== undefined)
            return existing.tag_number;
        const insert = db.prepare('INSERT INTO tags(session_id, target_kind, target_id, tag_number, created_at) VALUES(?, ?, ?, ?, ?)');
        const bump = db.prepare('INSERT INTO tag_counters(session_id, next_tag) VALUES(?, 2) ON CONFLICT(session_id) DO UPDATE SET next_tag = next_tag + 1 RETURNING next_tag - 1');
        db.exec('BEGIN');
        try {
            const allocated = bump.get(sessionId);
            const tagNumber = allocated === undefined ? 1 : allocated['next_tag - 1'];
            insert.run(sessionId, kind, id, tagNumber, now);
            db.exec('COMMIT');
            return tagNumber;
        }
        catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const getTag = (sessionId, target) => {
        const { kind, id } = targetKey(target);
        const row = db
            .prepare('SELECT tag_number FROM tags WHERE session_id = ? AND target_kind = ? AND target_id = ?')
            .get(sessionId, kind, id);
        return row?.tag_number;
    };
    const usageColumns = 'session_id, seq, turn, step, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, recorded_at';
    const recordUsage = (record) => {
        db.exec('BEGIN');
        try {
            db.prepare(`INSERT OR IGNORE INTO usage_records(${usageColumns}) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(record.sessionId, record.seq, record.turn, record.step, record.provider, record.model, record.inputTokens ?? null, record.outputTokens ?? null, record.cacheReadTokens ?? null, record.cacheWriteTokens ?? null, record.recordedAt);
            db.exec('COMMIT');
        }
        catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const listUsageSince = (since) => db.prepare(`SELECT * FROM usage_records WHERE recorded_at > ? ORDER BY recorded_at`).all(since).map(row => ({
        sessionId: row.session_id,
        seq: row.seq,
        turn: row.turn,
        step: row.step,
        provider: row.provider,
        model: row.model,
        inputTokens: row.input_tokens ?? undefined,
        outputTokens: row.output_tokens ?? undefined,
        cacheReadTokens: row.cache_read_tokens ?? undefined,
        cacheWriteTokens: row.cache_write_tokens ?? undefined,
        recordedAt: row.recorded_at,
    }));
    const listUsage = (sessionId) => db.prepare(`SELECT * FROM usage_records WHERE session_id = ? ORDER BY seq`).all(sessionId).map(row => ({
        sessionId: row.session_id,
        seq: row.seq,
        turn: row.turn,
        step: row.step,
        provider: row.provider,
        model: row.model,
        inputTokens: row.input_tokens ?? undefined,
        outputTokens: row.output_tokens ?? undefined,
        cacheReadTokens: row.cache_read_tokens ?? undefined,
        cacheWriteTokens: row.cache_write_tokens ?? undefined,
        recordedAt: row.recorded_at,
    }));
    const listTags = (sessionId) => db.prepare('SELECT * FROM tags WHERE session_id = ? ORDER BY tag_number').all(sessionId).map(row => ({
        sessionId: row.session_id,
        tagNumber: row.tag_number,
        target: row.target_kind === 'user-message'
            ? { kind: 'user-message', messageId: row.target_id }
            : { kind: 'tool-result', callId: row.target_id },
        createdAt: row.created_at,
    }));
    const latestUsage = (sessionId) => {
        const row = db.prepare('SELECT * FROM usage_records WHERE session_id = ? ORDER BY seq DESC LIMIT 1').get(sessionId);
        if (row === undefined)
            return undefined;
        return {
            sessionId: row.session_id,
            seq: row.seq,
            turn: row.turn,
            step: row.step,
            provider: row.provider,
            model: row.model,
            inputTokens: row.input_tokens ?? undefined,
            outputTokens: row.output_tokens ?? undefined,
            cacheReadTokens: row.cache_read_tokens ?? undefined,
            cacheWriteTokens: row.cache_write_tokens ?? undefined,
            recordedAt: row.recorded_at,
        };
    };
    const workMetrics = (sessionId) => computeWorkMetrics(listUsage(sessionId).map(toAssistantUsageRow));
    /**
     * Cross-process lease, opened lazily on first use. Lazy because most
     * constructions (tests, drift checks) never touch it, and creating the table
     * is a write — opening eagerly would make every reader take a write lock.
     */
    let leaseInstance;
    const compartmentLease = (options = {}) => {
        leaseInstance ??= openCompartmentLease({ db: db, ...options });
        return leaseInstance;
    };
    const latestHistoryChangeAt = (sessionId) => {
        try {
            const row = db.prepare('SELECT MAX(t) AS t FROM ('
                + 'SELECT MAX(created_at) AS t FROM compartments WHERE session_id = ?'
                + ' UNION ALL SELECT MAX(updated_at) AS t FROM baseline_state WHERE session_id = ?)').get(sessionId, sessionId);
            const value = row?.t;
            return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
        }
        catch {
            // A freshness probe must never fail the turn that asked for it.
            return undefined;
        }
    };
    const getDrainState = (sessionId) => {
        try {
            const row = db.prepare('SELECT window_started_at, spent_tokens, latch_active_since, failure_at, '
                + 'overflow_armed_at, overflow_origin FROM drain_state WHERE session_id = ?').get(sessionId);
            if (row === undefined)
                return EMPTY_DRAIN_STATE;
            return {
                windowStartedAt: typeof row.window_started_at === 'number' ? row.window_started_at : 0,
                spentTokens: typeof row.spent_tokens === 'number' ? row.spent_tokens : 0,
                latchActiveSince: typeof row.latch_active_since === 'number' ? row.latch_active_since : 0,
                failureAt: typeof row.failure_at === 'number' ? row.failure_at : 0,
                overflowArmedAt: typeof row.overflow_armed_at === 'number' ? row.overflow_armed_at : 0,
                ...row.overflow_origin === 'provider_overflow' || row.overflow_origin === 'proactive_model_shrink'
                    ? { overflowOrigin: row.overflow_origin }
                    : {},
            };
        }
        catch {
            // Accounting must never fail the turn that asked for it. A neutral state
            // admits the pass, which is the pre-latch behaviour.
            return EMPTY_DRAIN_STATE;
        }
    };
    const putDrainState = (sessionId, state) => {
        db.prepare('INSERT INTO drain_state(session_id, window_started_at, spent_tokens, latch_active_since, failure_at, '
            + 'overflow_armed_at, overflow_origin) '
            + 'VALUES(?, ?, ?, ?, ?, ?, ?) '
            + 'ON CONFLICT(session_id) DO UPDATE SET window_started_at = excluded.window_started_at, '
            + 'spent_tokens = excluded.spent_tokens, latch_active_since = excluded.latch_active_since, '
            + 'failure_at = excluded.failure_at, overflow_armed_at = excluded.overflow_armed_at, '
            + 'overflow_origin = excluded.overflow_origin').run(sessionId, state.windowStartedAt, state.spentTokens, state.latchActiveSince, state.failureAt, state.overflowArmedAt ?? 0, state.overflowOrigin ?? null);
    };
    const sessionMute = (sessionId) => {
        try {
            const row = db.prepare('SELECT session_id, muted_at, resume_epoch, reason, updated_at FROM session_mute WHERE session_id = ?').get(sessionId);
            if (row === undefined)
                return undefined;
            return {
                sessionId: row.session_id,
                ...row.muted_at === null ? {} : { mutedAt: row.muted_at },
                ...row.resume_epoch === null ? {} : { resumeEpoch: row.resume_epoch },
                ...row.reason === null ? {} : { reason: row.reason },
                updatedAt: row.updated_at,
            };
        }
        catch {
            // A read that fails must not silence a session: an unreadable table reads
            // as "not muted", which is the behaviour every session had before v23.
            return undefined;
        }
    };
    const isSessionMuted = (sessionId) => sessionMute(sessionId)?.mutedAt !== undefined;
    const setSessionMuted = (sessionId, muted, now, reason) => {
        if (muted) {
            db.prepare('INSERT INTO session_mute(session_id, muted_at, resume_epoch, reason, updated_at) VALUES(?, ?, ?, ?, ?) '
                + 'ON CONFLICT(session_id) DO UPDATE SET muted_at = excluded.muted_at, '
                + 'resume_epoch = excluded.resume_epoch, reason = excluded.reason, updated_at = excluded.updated_at').run(sessionId, now, now, reason ?? null, now);
            return;
        }
        // Un-muting clears `muted_at` but KEEPS `resume_epoch` (the mute moment), so
        // the next pass can still tell that its frozen prefix predates the quiet
        // stretch. A row with nothing left to say is deleted rather than kept empty.
        db.prepare('UPDATE session_mute SET muted_at = NULL, updated_at = ? '
            + 'WHERE session_id = ? AND resume_epoch IS NOT NULL').run(now, sessionId);
        db.prepare('DELETE FROM session_mute WHERE session_id = ? AND muted_at IS NULL AND resume_epoch IS NULL').run(sessionId);
    };
    const clearSessionResume = (sessionId, now) => {
        db.prepare('UPDATE session_mute SET resume_epoch = NULL, updated_at = ? WHERE session_id = ?').run(now, sessionId);
        db.prepare('DELETE FROM session_mute WHERE session_id = ? AND muted_at IS NULL AND resume_epoch IS NULL').run(sessionId);
    };
    const queueDrop = (sessionId, tagNumber, now) => {
        db.prepare('INSERT INTO pending_drops(session_id, tag_number, queued_at) VALUES(?, ?, ?) '
            + 'ON CONFLICT(session_id, tag_number) DO UPDATE SET queued_at = excluded.queued_at, landed_event_seq = NULL '
            + 'WHERE landed_event_seq IS NOT NULL').run(sessionId, tagNumber, now);
    };
    const listPendingDrops = (sessionId) => db.prepare('SELECT tag_number FROM pending_drops WHERE session_id = ? AND landed_event_seq IS NULL ORDER BY queued_at, tag_number').all(sessionId).map(row => row.tag_number);
    const markDropLanded = (sessionId, tagNumber, landedEventSeq) => {
        // DELETE, not a flag: upstream consumes a landed drop inside the commit
        // transaction (`DELETE FROM pending_agent_drops WHERE session_id = ?1 AND id = ?2`,
        // mc-store/src/lib.rs:11106), and this queue is a work queue, not a log.
        //
        // Measured 2026-12-11: keeping the row with `landed_event_seq` set left 3,345
        // rows in the table, oldest 2026-11-09, while only ~84 tags had ever landed —
        // nothing deletes them, so the table grew for the life of the install. The
        // `landed_event_seq` column survives only for the one-shot prune below, which
        // clears the rows the old code left behind.
        void landedEventSeq;
        db.prepare('DELETE FROM pending_drops WHERE session_id = ? AND tag_number = ?')
            .run(sessionId, tagNumber);
    };
    /** Sentinel for {@link retireDrop}: "left the queue without landing". */
    const DROP_RETIRED = -1;
    const retireDrop = (sessionId, tagNumber) => {
        // Same reason as {@link markDropLanded}: a tag that left the queue is gone,
        // and a row that stays would be re-examined by every later pending-drop scan.
        db.prepare('DELETE FROM pending_drops WHERE session_id = ? AND tag_number = ?')
            .run(sessionId, tagNumber);
    };
    /**
     * Clear the rows the append-only queue accumulated: anything already landed or
     * retired under the old behaviour, plus unlanded rows older than `before`
     * (their session is over; nothing will ever land them).
     */
    const prunePendingDrops = (before) => {
        const result = db.prepare('DELETE FROM pending_drops WHERE landed_event_seq IS NOT NULL OR queued_at < ?').run(before);
        return Number(result.changes);
    };
    /**
     * Distinct sessions with a queued drop.
     *
     * Deliberately unfiltered by `landed_event_seq`: a row that landed but was not
     * yet pruned is still this session's, and the sweep below removes the whole
     * session at once when the session itself is gone.
     */
    const listPendingDropSessions = () => db.prepare('SELECT DISTINCT session_id FROM pending_drops ORDER BY session_id')
        .all().map(row => row.session_id);
    /** The upstream `delete_session` cascade, scoped to this one table. */
    const deletePendingDropsForSession = (sessionId) => {
        const result = db.prepare('DELETE FROM pending_drops WHERE session_id = ?').run(sessionId);
        return Number(result.changes);
    };
    const toCompartment = (row) => ({
        sessionId: row.session_id,
        compartmentId: row.compartment_id,
        createdAt: row.created_at,
        coveredStartSeq: row.covered_start_seq,
        coveredEndSeq: row.covered_end_seq,
        coveredSeqs: JSON.parse(row.covered_seqs),
        coveredTokens: row.covered_tokens,
        importance: row.importance,
        tiers: { p1: row.tier_p1, p2: row.tier_p2, p3: row.tier_p3, p4: row.tier_p4 },
        facts: JSON.parse(row.facts),
        events: JSON.parse(row.events),
        baselineEpoch: row.baseline_epoch,
        ...row.landed_event_seq === null ? {} : { landedEventSeq: row.landed_event_seq },
        ...row.landed_reason === null ? {} : { landedReason: row.landed_reason },
    });
    const allocateCompartment = (sessionId, draft, covered, baselineEpoch, now) => {
        db.exec('BEGIN');
        try {
            const bumped = db.prepare('INSERT INTO compartment_counters(session_id, next_compartment) VALUES(?, 2) '
                + 'ON CONFLICT(session_id) DO UPDATE SET next_compartment = next_compartment + 1 '
                + 'RETURNING next_compartment - 1').get(sessionId);
            const compartmentId = bumped === undefined ? 1 : bumped['next_compartment - 1'];
            db.prepare('INSERT INTO compartments(session_id, compartment_id, created_at, covered_start_seq, covered_end_seq, '
                + 'covered_seqs, covered_tokens, importance, tier_p1, tier_p2, tier_p3, tier_p4, facts, events, baseline_epoch) '
                + 'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(sessionId, compartmentId, now, covered.startSeq, covered.endSeq, JSON.stringify([...covered.seqs]), covered.tokens, draft.importance, draft.tiers.p1, draft.tiers.p2, draft.tiers.p3, draft.tiers.p4, JSON.stringify([...draft.facts]), JSON.stringify([...draft.events]), baselineEpoch);
            db.exec('COMMIT');
            return {
                sessionId,
                compartmentId,
                createdAt: now,
                coveredStartSeq: covered.startSeq,
                coveredEndSeq: covered.endSeq,
                coveredSeqs: [...covered.seqs],
                coveredTokens: covered.tokens,
                importance: draft.importance,
                tiers: draft.tiers,
                facts: [...draft.facts],
                events: [...draft.events],
                baselineEpoch,
            };
        }
        catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const listCompartments = (sessionId) => db.prepare('SELECT * FROM compartments WHERE session_id = ? ORDER BY compartment_id')
        .all(sessionId).map(toCompartment);
    const listUnlandedCompartments = (sessionId) => db.prepare('SELECT * FROM compartments WHERE session_id = ? AND landed_event_seq IS NULL '
        + 'AND superseded = 0 AND landed_reason IS NULL ORDER BY compartment_id')
        .all(sessionId).map(toCompartment);
    const markCompartmentLanded = (sessionId, compartmentId, landedEventSeq) => {
        db.prepare('UPDATE compartments SET landed_event_seq = ? WHERE session_id = ? AND compartment_id = ?').run(landedEventSeq, sessionId, compartmentId);
    };
    const markCompartmentRejected = (sessionId, compartmentId, reason) => {
        db.prepare('UPDATE compartments SET landed_reason = ? WHERE session_id = ? AND compartment_id = ? '
            + 'AND landed_event_seq IS NULL').run(reason, sessionId, compartmentId);
    };
    const supersedeCompartment = (sessionId, compartmentId, reason) => {
        db.prepare('UPDATE compartments SET superseded = 1, landed_reason = ? WHERE session_id = ? AND compartment_id = ?').run(reason, sessionId, compartmentId);
    };
    const replaceCompartmentDraft = (sessionId, compartmentId, draft) => {
        db.prepare('UPDATE compartments SET importance = ?, tier_p1 = ?, tier_p2 = ?, tier_p3 = ?, tier_p4 = ?, facts = ?, events = ? '
            + 'WHERE session_id = ? AND compartment_id = ?').run(draft.importance, draft.tiers.p1, draft.tiers.p2, draft.tiers.p3, draft.tiers.p4, JSON.stringify([...draft.facts]), JSON.stringify([...draft.events]), sessionId, compartmentId);
    };
    const coveredSeqs = (sessionId) => {
        // Superseded drafts release their claims: their span (originals plus the
        // nodes that drifted in) goes back into the historian's eligibility pool.
        const rows = db.prepare('SELECT covered_seqs FROM compartments WHERE session_id = ? AND superseded = 0')
            .all(sessionId);
        const seqs = new Set();
        for (const row of rows) {
            for (const seq of JSON.parse(row.covered_seqs))
                seqs.add(seq);
        }
        return seqs;
    };
    const baselineState = (sessionId) => {
        const row = db.prepare('SELECT * FROM baseline_state WHERE session_id = ?').get(sessionId);
        if (row === undefined)
            return undefined;
        return {
            sessionId: row.session_id,
            epoch: row.epoch,
            ...row.node_seq === null ? {} : { nodeSeq: row.node_seq },
            ...row.provider === null ? {} : { provider: row.provider },
            ...row.model === null ? {} : { model: row.model },
            frozenAt: row.frozen_at,
            ...row.memories_digest === null ? {} : { memoriesDigest: row.memories_digest },
            ...row.max_memory_id === null ? {} : { maxMemoryId: row.max_memory_id },
            ...row.max_memory_mutation_id === null ? {} : { maxMemoryMutationId: row.max_memory_mutation_id },
            ...row.project_epoch_fingerprint === null ? {} : { projectEpochFingerprint: row.project_epoch_fingerprint },
            ...row.profile_watermark === null ? {} : { profileWatermark: row.profile_watermark },
            ...row.profile_m0_digest === null ? {} : { profileM0Digest: row.profile_m0_digest },
            ...row.delta_node_seq === null || row.delta_node_seq === 0 ? {} : { deltaNodeSeq: row.delta_node_seq },
            ...row.render_epoch === null || row.render_epoch === 0 ? {} : { renderEpoch: row.render_epoch },
            ...row.max_compartment_id === null || row.max_compartment_id === 0
                ? {}
                : { maxCompartmentId: row.max_compartment_id },
            ...row.system_hash === null ? {} : { systemHash: row.system_hash },
            updatedAt: row.updated_at,
        };
    };
    const saveBaselineState = (state) => {
        db.prepare('INSERT INTO baseline_state(session_id, epoch, node_seq, provider, model, frozen_at, memories_digest, '
            + 'max_memory_id, max_memory_mutation_id, project_epoch_fingerprint, profile_watermark, profile_m0_digest, delta_node_seq, render_epoch, max_compartment_id, system_hash, updated_at) '
            + 'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
            + 'ON CONFLICT(session_id) DO UPDATE SET epoch = excluded.epoch, node_seq = excluded.node_seq, '
            + 'provider = excluded.provider, model = excluded.model, frozen_at = excluded.frozen_at, '
            + 'memories_digest = excluded.memories_digest, max_memory_id = excluded.max_memory_id, '
            + 'max_memory_mutation_id = excluded.max_memory_mutation_id, '
            + 'project_epoch_fingerprint = excluded.project_epoch_fingerprint, '
            + 'profile_watermark = excluded.profile_watermark, '
            + 'profile_m0_digest = excluded.profile_m0_digest, delta_node_seq = excluded.delta_node_seq, '
            + 'render_epoch = excluded.render_epoch, '
            + 'max_compartment_id = excluded.max_compartment_id, system_hash = excluded.system_hash, '
            + 'updated_at = excluded.updated_at').run(state.sessionId, state.epoch, state.nodeSeq ?? null, state.provider ?? null, state.model ?? null, state.frozenAt, state.memoriesDigest ?? null, state.maxMemoryId ?? null, state.maxMemoryMutationId ?? null, state.projectEpochFingerprint ?? null, state.profileWatermark ?? null, state.profileM0Digest ?? null, state.deltaNodeSeq ?? null, state.renderEpoch ?? 0, state.maxCompartmentId ?? 0, state.systemHash ?? null, state.updatedAt);
    };
    const toDomain = (row) => ({
        domainId: row.domain_id,
        kind: row.kind,
        enabled: row.enabled !== 0,
        budgetTokens: row.budget_tokens,
        cap: row.cap,
        shareCategories: parseShareCategories(row.share_categories),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    });
    const upsertDomain = (domain, now) => {
        // serializeShareCategories rejects an unknown category here, at the write,
        // rather than letting a row become permanently invisible later.
        const shareCategories = serializeShareCategories(domain.shareCategories);
        db.prepare('INSERT INTO domains(domain_id, kind, enabled, budget_tokens, cap, share_categories, created_at, updated_at) '
            + 'VALUES(?, ?, ?, ?, ?, ?, ?, ?) '
            + 'ON CONFLICT(domain_id) DO UPDATE SET kind = excluded.kind, enabled = excluded.enabled, '
            + 'budget_tokens = excluded.budget_tokens, cap = excluded.cap, '
            + 'share_categories = excluded.share_categories, updated_at = excluded.updated_at').run(domain.domainId, domain.kind, domain.enabled ? 1 : 0, domain.budgetTokens, domain.cap, shareCategories, now, now);
    };
    const listDomains = () => db.prepare('SELECT * FROM domains ORDER BY kind, domain_id').all().map(toDomain);
    const getDomain = (domainId) => {
        const row = db.prepare('SELECT * FROM domains WHERE domain_id = ?').get(domainId);
        return row === undefined ? undefined : toDomain(row);
    };
    const setDomainEnabled = (domainId, enabled, now) => {
        db.prepare('UPDATE domains SET enabled = ?, updated_at = ? WHERE domain_id = ?').run(enabled ? 1 : 0, now, domainId);
    };
    const addDomainMember = (domainId, identity, now) => {
        db.prepare('INSERT INTO domain_members(domain_id, identity, added_at) VALUES(?, ?, ?) '
            + 'ON CONFLICT(domain_id, identity) DO NOTHING').run(domainId, identity, now);
    };
    const removeDomainMember = (domainId, identity) => {
        db.prepare('DELETE FROM domain_members WHERE domain_id = ? AND identity = ?').run(domainId, identity);
    };
    const listDomainMembers = (domainId) => {
        const rows = (domainId === undefined
            ? db.prepare('SELECT * FROM domain_members ORDER BY domain_id, identity').all()
            : db.prepare('SELECT * FROM domain_members WHERE domain_id = ? ORDER BY identity').all(domainId));
        return rows.map(row => ({ domainId: row.domain_id, identity: row.identity, addedAt: row.added_at }));
    };
    /**
     * The enabled domains this identity belongs to, each with its FULL membership.
     *
     * `members` is what decides whose rows are visible: upstream's
     * `FOREIGN_VISIBLE_SQL` filters `project_path IN (SELECT project_path FROM
     * workspace_members WHERE workspace_id = ?)`, i.e. the SIBLING PROJECTS' rows.
     * Until 2026-11-29 this returned only `domain_id` and the reader fetched rows
     * stored under that domain path — rows a separate staging lane had COPIED
     * there. `domain_members` is the workspace_members equivalent this adapter
     * already had; the copy lane was never needed.
     */
    const activeDomainIdentities = (identity) => {
        const rows = db.prepare('SELECT d.domain_id AS domain_id, d.kind AS kind FROM domain_members m '
            + 'JOIN domains d ON d.domain_id = m.domain_id '
            + 'WHERE m.identity = ? AND d.enabled = 1 ORDER BY d.kind, d.domain_id').all(identity);
        const membersOf = db.prepare('SELECT identity FROM domain_members WHERE domain_id = ? ORDER BY identity');
        return rows.map(row => ({
            domainId: row.domain_id,
            kind: row.kind,
            identity: row.domain_id,
            members: membersOf.all(row.domain_id)
                .map(member => member.identity),
        }));
    };
    const toGlobalCandidate = (row) => ({
        id: row.id,
        domainId: row.domain_id,
        content: row.content,
        normalizedHash: row.normalized_hash,
        firstIdentity: row.first_identity,
        ...row.session_id === null ? {} : { sessionId: row.session_id },
        ...row.compartment_start === null ? {} : { compartmentStart: row.compartment_start },
        ...row.compartment_end === null ? {} : { compartmentEnd: row.compartment_end },
        distinctIdentities: row.distinct_identities,
        observationCount: row.observation_count,
        ...row.category === null ? {} : { category: row.category },
        ...row.source_memory_id === null ? {} : { sourceMemoryId: row.source_memory_id },
        ...row.suggested_domain === null ? {} : { suggestedDomain: row.suggested_domain },
        ...row.suggestion_reason === null ? {} : { suggestionReason: row.suggestion_reason },
        state: row.state,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    });
    const getGlobalCandidateByHash = (domainId, normalizedHash) => {
        const row = db
            .prepare('SELECT * FROM global_candidates WHERE domain_id = ? AND normalized_hash = ?')
            .get(domainId, normalizedHash);
        return row === undefined ? undefined : toGlobalCandidate(row);
    };
    /** Recompute the recurrence weight from the observation rows (never from a counter the caller passes). */
    const refreshCandidateWeight = (candidateId, now) => {
        db.prepare('UPDATE global_candidates SET '
            + 'distinct_identities = (SELECT COUNT(*) FROM global_candidate_observations WHERE candidate_id = ?), '
            + 'observation_count = (SELECT COALESCE(SUM(observations), 0) FROM global_candidate_observations WHERE candidate_id = ?), '
            + 'updated_at = ? WHERE id = ?').run(candidateId, candidateId, now, candidateId);
    };
    const upsertGlobalCandidate = (candidate, now) => {
        db.prepare('INSERT INTO global_candidates(domain_id, content, normalized_hash, first_identity, session_id, '
            + 'compartment_start, compartment_end, distinct_identities, observation_count, category, source_memory_id, '
            + 'suggested_domain, suggestion_reason, '
            + "state, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, 'pending', ?, ?) "
            + 'ON CONFLICT(domain_id, normalized_hash) DO UPDATE SET content = excluded.content, '
            // A later sighting that does not carry the metadata must not erase it.
            + 'category = COALESCE(excluded.category, global_candidates.category), '
            + 'source_memory_id = COALESCE(excluded.source_memory_id, global_candidates.source_memory_id), '
            + 'suggested_domain = COALESCE(excluded.suggested_domain, global_candidates.suggested_domain), '
            + 'suggestion_reason = COALESCE(excluded.suggestion_reason, global_candidates.suggestion_reason), '
            + 'updated_at = excluded.updated_at, '
            + "state = CASE WHEN global_candidates.state = 'expired' THEN 'pending' ELSE global_candidates.state END").run(candidate.domainId, candidate.content, candidate.normalizedHash, candidate.firstIdentity, candidate.sessionId ?? null, candidate.compartmentStart ?? null, candidate.compartmentEnd ?? null, candidate.category ?? null, candidate.sourceMemoryId ?? null, candidate.suggestedDomain ?? null, candidate.suggestionReason ?? null, now, now);
        const row = getGlobalCandidateByHash(candidate.domainId, candidate.normalizedHash);
        if (row === undefined)
            throw new Error('magic-context dsh adapter: global candidate upsert did not land');
        return row;
    };
    const getGlobalCandidate = (id) => {
        const row = db.prepare('SELECT * FROM global_candidates WHERE id = ?').get(id);
        return row === undefined ? undefined : toGlobalCandidate(row);
    };
    const listGlobalCandidates = (filter) => {
        const where = [];
        const params = [];
        if (filter?.domainId !== undefined) {
            where.push('domain_id = ?');
            params.push(filter.domainId);
        }
        if (filter?.state !== undefined) {
            where.push('state = ?');
            params.push(filter.state);
        }
        const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`;
        const rows = db
            .prepare(`SELECT * FROM global_candidates${clause} ORDER BY updated_at DESC, id DESC`)
            .all(...params);
        return rows.map(toGlobalCandidate);
    };
    const setGlobalCandidateState = (id, state, now) => {
        db.prepare('UPDATE global_candidates SET state = ?, updated_at = ? WHERE id = ?').run(state, now, id);
    };
    const recordCandidateObservation = (observation, now) => {
        db.exec('BEGIN');
        try {
            db.prepare('INSERT INTO global_candidate_observations(candidate_id, identity, session_id, compartment_start, '
                + 'compartment_end, observations, first_seen_at, last_seen_at) VALUES(?, ?, ?, ?, ?, 1, ?, ?) '
                + 'ON CONFLICT(candidate_id, identity, session_id) DO UPDATE SET observations = observations + 1, '
                + 'last_seen_at = excluded.last_seen_at').run(observation.candidateId, observation.identity, observation.sessionId, observation.compartmentStart ?? null, observation.compartmentEnd ?? null, now, now);
            refreshCandidateWeight(observation.candidateId, now);
            db.exec('COMMIT');
        }
        catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const listCandidateObservations = (candidateId) => db.prepare('SELECT * FROM global_candidate_observations WHERE candidate_id = ? ORDER BY identity, session_id').all(candidateId).map(row => ({
        candidateId: row.candidate_id,
        identity: row.identity,
        sessionId: row.session_id,
        ...row.compartment_start === null ? {} : { compartmentStart: row.compartment_start },
        ...row.compartment_end === null ? {} : { compartmentEnd: row.compartment_end },
        observations: row.observations,
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
    }));
    const toProfileConfirmation = (row) => ({
        id: row.id,
        contractCandidateId: row.contract_candidate_id,
        question: row.question,
        content: row.content,
        state: row.state,
        createdAt: row.created_at,
        ...row.decided_at === null ? {} : { decidedAt: row.decided_at },
    });
    const enqueueProfileConfirmation = (input, now) => {
        // Idempotent per pending candidate: a retried historian pass must not
        // produce a second question for the same observation.
        const existing = db.prepare("SELECT * FROM profile_confirmations WHERE contract_candidate_id = ? AND state = 'pending'").get(input.contractCandidateId);
        if (existing !== undefined)
            return toProfileConfirmation(existing);
        const inserted = db.prepare("INSERT INTO profile_confirmations(contract_candidate_id, question, content, state, created_at) "
            + "VALUES(?, ?, ?, 'pending', ?) RETURNING *").get(input.contractCandidateId, input.question, input.content, now);
        return toProfileConfirmation(inserted);
    };
    const listProfileConfirmations = (state) => {
        const rows = (state === undefined
            ? db.prepare('SELECT * FROM profile_confirmations ORDER BY created_at, id').all()
            : db.prepare('SELECT * FROM profile_confirmations WHERE state = ? ORDER BY created_at, id').all(state));
        return rows.map(toProfileConfirmation);
    };
    const decideProfileConfirmation = (id, state, now) => {
        db.prepare('UPDATE profile_confirmations SET state = ?, decided_at = ? WHERE id = ?').run(state, now, id);
    };
    const toNote = (row) => ({
        id: row.id,
        type: row.type,
        status: row.status,
        content: row.content,
        ...row.session_id === null ? {} : { sessionId: row.session_id },
        ...row.project_path === null ? {} : { projectPath: row.project_path },
        ...row.surface_condition === null ? {} : { surfaceCondition: row.surface_condition },
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...row.ready_at === null ? {} : { readyAt: row.ready_at },
        ...row.ready_reason === null ? {} : { readyReason: row.ready_reason },
        ...row.anchor_ordinal === null ? {} : { anchorOrdinal: row.anchor_ordinal },
        ...row.check_failure_count === undefined || row.check_failure_count === null
            ? {}
            : { checkFailureCount: row.check_failure_count },
    });
    const createNote = (input, now) => {
        const smart = input.surfaceCondition !== undefined;
        const row = db.prepare('INSERT INTO notes(type, status, content, session_id, project_path, created_at, updated_at, '
            + 'anchor_ordinal, surface_condition, ready_at) '
            + 'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *').get(
        // A smart note is a project-scoped row waiting on an external check; a
        // plain note is an active session intention. Keeping the type distinct
        // means `listNotes({status:'open'})` still shows only real intentions.
        input.type ?? (smart ? 'smart' : 'session'), 
        // A smart note starts parked, not active: its content is not actionable
        // until the condition holds.
        smart ? 'pending' : 'active', input.content, input.sessionId ?? null, input.projectPath ?? null, now, now, input.anchorOrdinal ?? null, input.surfaceCondition ?? null, input.nextCheckAt ?? null);
        return toNote(row);
    };
    const getNote = (id) => {
        const row = db.prepare('SELECT * FROM notes WHERE id = ?').get(id);
        return row === undefined ? undefined : toNote(row);
    };
    const listNotes = (filter) => {
        const clauses = [];
        const parameters = [];
        if (filter.status === 'open') {
            // "Open" is the read view's default (aligned with upstream `ctx_note`
            // read): active session notes plus all current smart notes — including
            // `pending` parked ones, so a note never appears to vanish after write.
            clauses.push("status IN ('active', 'ready', 'pending')");
        }
        else if (filter.status !== undefined) {
            clauses.push('status = ?');
            parameters.push(filter.status);
        }
        // Session scope and project scope are alternatives, not a conjunction: a
        // session's own notes belong to it, and a project's notes survive across
        // sessions of the same project, so either match is relevant.
        const scopes = [];
        if (filter.sessionId !== undefined) {
            scopes.push('session_id = ?');
            parameters.push(filter.sessionId);
        }
        if (filter.projectPath !== undefined) {
            scopes.push('project_path = ?');
            parameters.push(filter.projectPath);
        }
        if (scopes.length > 0)
            clauses.push(`(${scopes.join(' OR ')})`);
        const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
        const limit = filter.limit === undefined ? 25 : Math.max(1, Math.min(100, filter.limit));
        // OFFSET without a deterministic ORDER BY would page over a shifting window,
        // so the ordering above is part of this contract, not decoration.
        const offset = filter.offset === undefined ? 0 : Math.max(0, filter.offset);
        // Upstream `orderGlanceNotes`: ready smart notes first, then pending smart
        // notes, then everything else; each group newest-touched first. Keeping
        // this in SQL makes limit/offset page over the same order the agent sees.
        const rows = db.prepare(`SELECT * FROM notes${where}
       ORDER BY CASE status WHEN 'ready' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                updated_at DESC, id DESC
       LIMIT ? OFFSET ?`).all(...parameters, limit, offset);
        return rows.map(toNote);
    };
    const updateNote = (id, content, now) => {
        const row = db.prepare('UPDATE notes SET content = ?, updated_at = ? WHERE id = ? RETURNING *').get(content, now, id);
        return row === undefined ? undefined : toNote(row);
    };
    const updateSmartNote = (id, input, now) => {
        const row = db.prepare("UPDATE notes SET content = COALESCE(?, content), surface_condition = ?, status = 'pending', "
            + 'ready_at = ?, ready_reason = NULL, check_failure_count = 0, updated_at = ? '
            + "WHERE id = ? AND type = 'smart' RETURNING *").get(input.content ?? null, input.surfaceCondition, input.nextCheckAt, now, id);
        return row === undefined ? undefined : toNote(row);
    };
    const retireNotes = (ids, mode, now) => {
        if (ids.length === 0)
            return 0;
        const placeholders = ids.map(() => '?').join(', ');
        const result = mode === 'dismiss'
            ? db.prepare(`UPDATE notes SET status = 'dismissed', updated_at = ? WHERE id IN (${placeholders})`).run(now, ...ids)
            : db.prepare(`DELETE FROM notes WHERE id IN (${placeholders})`).run(...ids);
        return Number(result.changes);
    };
    const listDueSurfaceChecks = (now, limit) => {
        // `ready_at` doubles as the next-check deadline for a parked smart note:
        // the column is unused while the note is pending, and reusing it keeps the
        // schema at v11 (no migration for a feature that is purely additive).
        const rows = db.prepare("SELECT * FROM notes WHERE status = 'pending' AND surface_condition IS NOT NULL "
            + 'AND (ready_at IS NULL OR ready_at <= ?) '
            + 'ORDER BY ready_at IS NULL DESC, ready_at ASC, id ASC LIMIT ?').all(now, Math.max(1, Math.min(100, limit ?? 25)));
        return rows.map(toNote);
    };
    const recordSurfaceCheck = (input, now) => {
        const existing = db.prepare('SELECT * FROM notes WHERE id = ?').get(input.id);
        if (existing === undefined)
            return undefined;
        const failures = Number(existing.check_failure_count) || 0;
        if (input.met) {
            const row = db.prepare("UPDATE notes SET status = 'ready', ready_at = ?, ready_reason = ?, updated_at = ?, "
                + 'check_failure_count = 0 WHERE id = ? RETURNING *').get(now, input.reason ?? 'the condition holds', now, input.id);
            return toNote(row);
        }
        const row = db.prepare('UPDATE notes SET updated_at = ?, ready_at = ?, check_failure_count = ? WHERE id = ? RETURNING *').get(now, input.nextCheckAt ?? now + 60_000, 
        // A false condition is progress, not a failure: only an ERROR increments
        // the counter, so a note waiting on a genuinely false condition never
        // looks broken.
        input.failed === true ? failures + 1 : 0, input.id);
        return toNote(row);
    };
    const pruneNotes = (before) => {
        const result = db.prepare("DELETE FROM notes WHERE status = 'dismissed' AND updated_at < ?").run(before);
        return Number(result.changes);
    };
    const toDreamSchedule = (row) => ({
        projectPath: row.project_path,
        task: row.task,
        cron: row.cron,
        ...row.next_due_at === null ? {} : { nextDueAt: row.next_due_at },
        ...row.last_run_at === null ? {} : { lastRunAt: row.last_run_at },
        ...row.last_status === null ? {} : { lastStatus: row.last_status },
        ...row.last_error === null ? {} : { lastError: row.last_error },
        consecutiveFailures: row.consecutive_failures,
        // Stored as 0/1 for SQLite's benefit; the interface stays boolean so no
        // caller has to remember which way the integer points.
        enabled: row.enabled !== 0,
        updatedAt: row.updated_at,
    });
    const toDreamRun = (row) => ({
        id: row.id,
        projectPath: row.project_path,
        task: row.task,
        startedAt: row.started_at,
        ...row.finished_at === null ? {} : { finishedAt: row.finished_at },
        status: row.status,
        itemsProcessed: row.items_processed,
        itemsChanged: row.items_changed,
        tokensUsed: row.tokens_used,
        ...row.summary === null ? {} : { summary: row.summary },
        ...row.error === null ? {} : { error: row.error },
    });
    const getDreamSchedule = (projectPath, task) => {
        const row = db.prepare('SELECT * FROM dream_schedule WHERE project_path = ? AND task = ?')
            .get(projectPath, task);
        return row === undefined ? undefined : toDreamSchedule(row);
    };
    const deleteDreamSchedule = (projectPath, task) => {
        db.prepare('DELETE FROM dream_schedule WHERE project_path = ? AND task = ?')
            .run(projectPath, task);
    };
    /**
     * The open broad cycle's start, or a fresh one.
     *
     * The watermark lives on the `verify-broad` schedule row because that row is
     * already per (project, task) and already exists. A separate table would need
     * its own cleanup and would still have to key on the same pair.
     */
    const broadCycleStartAt = (projectPath, now) => {
        const task = 'verify-broad';
        const row = db.prepare('SELECT last_broad_run_at FROM dream_schedule WHERE project_path = ? AND task = ?').get(projectPath, task);
        // No schedule row yet: the cycle starts now and the first run creates the row
        // through the ordinary seeding path.
        if (row === undefined || row.last_broad_run_at === null) {
            db.prepare('UPDATE dream_schedule SET last_broad_run_at = ? WHERE project_path = ? AND task = ?')
                .run(now, projectPath, task);
            return now;
        }
        return Number(row.last_broad_run_at);
    };
    const clearBroadCycleStart = (projectPath) => {
        db.prepare('UPDATE dream_schedule SET last_broad_run_at = NULL WHERE project_path = ? AND task = ?')
            .run(projectPath, 'verify-broad');
    };
    const listUnknownDreamTasks = (known) => {
        const rows = db.prepare('SELECT task, project_path FROM dream_schedule ORDER BY task, project_path')
            .all();
        const allowed = new Set(known);
        const grouped = new Map();
        for (const row of rows) {
            if (allowed.has(row.task))
                continue;
            grouped.set(row.task, [...grouped.get(row.task) ?? [], row.project_path]);
        }
        return [...grouped.entries()].map(([task, projects]) => ({ task, projects }));
    };
    const listDreamSchedules = (projectPath) => db.prepare('SELECT * FROM dream_schedule WHERE project_path = ? ORDER BY task')
        .all(projectPath).map(toDreamSchedule);
    const recordCurateRefusal = (projectPath, memoryId, reason, at) => {
        db.prepare('INSERT INTO curate_refusals(project_path, memory_id, reason, count, last_at) VALUES (?, ?, ?, 1, ?)'
            + ' ON CONFLICT(project_path, memory_id) DO UPDATE SET count = count + 1, reason = excluded.reason, last_at = excluded.last_at').run(projectPath, memoryId, reason, at);
        const row = db.prepare('SELECT count FROM curate_refusals WHERE project_path = ? AND memory_id = ?')
            .get(projectPath, memoryId);
        return Number(row?.count ?? 0);
    };
    const listCurateRefusals = (projectPath) => {
        const rows = db.prepare('SELECT memory_id, reason, count FROM curate_refusals WHERE project_path = ?')
            .all(projectPath);
        return new Map(rows.map(row => [Number(row.memory_id), { reason: row.reason, count: Number(row.count) }]));
    };
    const clearCurateRefusal = (projectPath, memoryId) => {
        db.prepare('DELETE FROM curate_refusals WHERE project_path = ? AND memory_id = ?').run(projectPath, memoryId);
    };
    const recordModelFailure = (projectPath, task, klass, at) => {
        // A different class starts a new streak: two `timeout`s followed by a `size-refusal`
        // is one size problem, not three of the timeouts.
        db.prepare('INSERT INTO model_failure_streak(project_path, task, klass, count, last_at) VALUES (?, ?, ?, 1, ?)'
            + ' ON CONFLICT(project_path, task) DO UPDATE SET'
            + ' count = CASE WHEN klass = excluded.klass THEN count + 1 ELSE 1 END,'
            + ' klass = excluded.klass, last_at = excluded.last_at').run(projectPath, task, klass, at);
        const row = db.prepare('SELECT klass, count FROM model_failure_streak WHERE project_path = ? AND task = ?')
            .get(projectPath, task);
        return { klass: row?.klass ?? klass, count: Number(row?.count ?? 1) };
    };
    const modelFailureStreak = (projectPath, task) => {
        const row = db.prepare('SELECT klass, count FROM model_failure_streak WHERE project_path = ? AND task = ?')
            .get(projectPath, task);
        return row === undefined ? undefined : { klass: row.klass, count: Number(row.count) };
    };
    const clearModelFailure = (projectPath, task) => {
        db.prepare('DELETE FROM model_failure_streak WHERE project_path = ? AND task = ?').run(projectPath, task);
    };
    const listDreamProjects = () => db.prepare('SELECT DISTINCT project_path FROM dream_schedule ORDER BY project_path').all()
        .map(row => row.project_path);
    const upsertDreamSchedule = (row) => {
        db.prepare('INSERT INTO dream_schedule(project_path, task, cron, next_due_at, last_run_at, last_status, '
            + 'last_error, consecutive_failures, enabled, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
            + 'ON CONFLICT(project_path, task) DO UPDATE SET cron = excluded.cron, '
            + 'next_due_at = excluded.next_due_at, last_run_at = excluded.last_run_at, '
            + 'last_status = excluded.last_status, last_error = excluded.last_error, '
            + 'consecutive_failures = excluded.consecutive_failures, enabled = excluded.enabled, '
            + 'updated_at = excluded.updated_at').run(row.projectPath, row.task, row.cron, row.nextDueAt ?? null, row.lastRunAt ?? null, row.lastStatus ?? null, row.lastError ?? null, row.consecutiveFailures, row.enabled ? 1 : 0, row.updatedAt);
    };
    /**
     * Due rows, in an order that cannot starve a task.
     *
     * The SQL sorts by due instant, which is what the clock says but NOT what a
     * scheduler wants: a short-period task with many due rows (12 projects, each
     * every 30 minutes) fills the front of the list, and when one tick cannot
     * drain everything the next tick starts at the same head. Measured 2026-12-04
     * 00:43–01:49 on the live table: `curate` sat due for 21 minutes while
     * `compress-cues` (whose skipped runs carry `retryInMs`, so it re-arms at once)
     * took the head on every tick; `index-commits` had 12 rows due from 00:43 and
     * did not run until 01:47. Before that, on 2026-11-19, the same shape kept
     * `verify` from getting a slot for two hours (the comment below records it).
     *
     * The fix is round-robin over TASKS: emit each task's earliest row, then each
     * task's second row, and so on. Any task is then at most `taskCount - 1`
     * positions from the front no matter how many rows its neighbours have, while
     * a single task's own rows keep their due order. Upstream needs no such
     * interleaving because it plans ONE project at a time and walks the canonical
     * task list (`planDueTasks`, dreamer/task-scheduler.ts:267) — this table spans
     * every project, so fairness has to be encoded here.
     */
    const listDueDreamTasks = (now, limit) => {
        const cap = Math.max(1, Math.min(1_000, limit ?? 1_000));
        const rows = db.prepare('SELECT * FROM dream_schedule WHERE enabled = 1 AND next_due_at IS NOT NULL AND next_due_at <= ? '
            + 'ORDER BY next_due_at ASC, task ASC').all(now);
        // Lanes keyed by task; insertion order is the first row's due instant, so
        // the task that has waited longest opens the round.
        const lanes = new Map();
        for (const row of rows) {
            const lane = lanes.get(row.task);
            if (lane === undefined)
                lanes.set(row.task, [row]);
            else
                lane.push(row);
        }
        const ordered = [];
        const members = [...lanes.values()];
        for (let round = 0; ordered.length < Math.min(cap, rows.length); round += 1) {
            let emitted = false;
            for (const lane of members) {
                const row = lane[round];
                if (row === undefined)
                    continue;
                ordered.push(row);
                emitted = true;
                if (ordered.length >= cap)
                    break;
            }
            if (!emitted)
                break;
        }
        return ordered.map(toDreamSchedule);
    };
    const recordDreamRun = (input) => {
        // Both writes in one transaction: a crash between them would leave a task
        // that ran but is still due, which is the double-fire this table exists to
        // prevent. The run row is the history; the schedule row is the clock.
        db.exec('BEGIN');
        try {
            db.prepare('INSERT INTO dream_runs(project_path, task, started_at, finished_at, status, '
                + 'items_processed, items_changed, tokens_used, summary, error) '
                + 'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(input.projectPath, input.task, input.startedAt, input.finishedAt, input.status, input.itemsProcessed ?? 0, input.itemsChanged ?? 0, input.tokensUsed ?? 0, input.summary ?? null, input.error ?? null);
            db.prepare('UPDATE dream_schedule SET next_due_at = ?, last_run_at = ?, last_status = ?, last_error = ?, '
                + 'consecutive_failures = ?, updated_at = ? WHERE project_path = ? AND task = ?').run(input.nextDueAt, input.finishedAt, input.status, input.error ?? null, input.consecutiveFailures, input.finishedAt, input.projectPath, input.task);
            db.exec('COMMIT');
        }
        catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const listDreamRuns = (projectPath, limit) => db.prepare('SELECT * FROM dream_runs WHERE project_path = ? ORDER BY started_at DESC, id DESC LIMIT ?')
        .all(projectPath, Math.max(1, Math.min(200, limit ?? 20))).map(toDreamRun);
    /**
     * Dream lease, opened lazily on first use — same reasoning as the compartment
     * lease: creating the table is a write, so eager opening would make every
     * reader take a write lock.
     */
    let dreamLeaseInstance;
    const dreamLease = (options = {}) => {
        dreamLeaseInstance ??= openDreamLease({ db: db, ...options });
        return dreamLeaseInstance;
    };
    /**
     * The dashboard's session list.
     *
     * One query over the union of the per-session tables rather than N queries per
     * Session: an install with a few hundred sessions must not walk each one. The
     * counters are `LEFT JOIN`ed subqueries because a Session missing from any one
     * table must still appear (that is the point of the union).
     */
    const listSessions = (limit) => {
        const rows = db.prepare(`
      WITH known(session_id) AS (
        SELECT session_id FROM journal WHERE session_id IS NOT NULL
        UNION SELECT session_id FROM usage_records
        UNION SELECT session_id FROM compartments
        UNION SELECT session_id FROM tags
        UNION SELECT session_id FROM notes WHERE session_id IS NOT NULL
      ),
      j AS (
        SELECT session_id, COUNT(*) AS rows, MIN(at) AS firstAt, MAX(at) AS lastAt
        FROM journal WHERE session_id IS NOT NULL GROUP BY session_id
      ),
      u AS (SELECT session_id, COUNT(*) AS rows FROM usage_records GROUP BY session_id),
      c AS (
        SELECT session_id, COUNT(*) AS all_rows,
               SUM(CASE WHEN landed_event_seq IS NOT NULL THEN 1 ELSE 0 END) AS landed
        FROM compartments GROUP BY session_id
      ),
      t AS (SELECT session_id, COUNT(*) AS rows FROM tags GROUP BY session_id),
      d AS (
        SELECT session_id, COUNT(*) AS rows FROM pending_drops
        WHERE landed_event_seq IS NULL GROUP BY session_id
      ),
      n AS (
        SELECT session_id, COUNT(*) AS rows FROM notes
        WHERE session_id IS NOT NULL AND status <> 'dismissed' GROUP BY session_id
      )
      SELECT k.session_id AS sessionId,
             COALESCE(j.rows, 0) AS journalRows,
             COALESCE(u.rows, 0) AS usageRows,
             COALESCE(c.all_rows, 0) AS compartments,
             COALESCE(c.landed, 0) AS landedCompartments,
             COALESCE(t.rows, 0) AS tags,
             COALESCE(d.rows, 0) AS pendingDrops,
             COALESCE(n.rows, 0) AS notes,
             j.firstAt AS firstAt,
             j.lastAt AS lastAt
      FROM known k
      LEFT JOIN j ON j.session_id = k.session_id
      LEFT JOIN u ON u.session_id = k.session_id
      LEFT JOIN c ON c.session_id = k.session_id
      LEFT JOIN t ON t.session_id = k.session_id
      LEFT JOIN d ON d.session_id = k.session_id
      LEFT JOIN n ON n.session_id = k.session_id
      ORDER BY COALESCE(j.lastAt, 0) DESC
      LIMIT ?
    `).all(limit ?? 200);
        /**
         * The newest pressure reading per Session.
         *
         * Read separately and only for the Sessions the page shows: the correlated
         * form of this probe (`data` is JSON text) cannot use `journal_at` well, and
         * the scan is bounded by `journal_at` anyway.
         */
        const reading = db.prepare(`SELECT data FROM journal
       WHERE session_id = ? AND data IS NOT NULL AND kind IN ('context-pressure', 'pass')
       ORDER BY at DESC, id DESC LIMIT 12`);
        return rows.map((row) => {
            const base = {
                sessionId: row.sessionId,
                journalRows: Number(row.journalRows),
                usageRows: Number(row.usageRows),
                compartments: Number(row.compartments),
                landedCompartments: Number(row.landedCompartments),
                tags: Number(row.tags),
                pendingDrops: Number(row.pendingDrops),
                notes: Number(row.notes),
                ...row.firstAt === null ? {} : { firstAt: row.firstAt },
                ...row.lastAt === null ? {} : { lastAt: row.lastAt },
            };
            let latestPressure;
            let latestTokens;
            let latestContextWindow;
            try {
                for (const candidate of reading.all(row.sessionId)) {
                    let parsed;
                    try {
                        parsed = JSON.parse(candidate.data);
                    }
                    catch {
                        continue;
                    }
                    if (latestContextWindow === undefined && typeof parsed.contextWindow === 'number') {
                        latestContextWindow = parsed.contextWindow;
                    }
                    if (latestTokens === undefined) {
                        if (typeof parsed.projectedTokens === 'number')
                            latestTokens = parsed.projectedTokens;
                        else if (typeof parsed.tokensBefore === 'number')
                            latestTokens = parsed.tokensBefore;
                    }
                    if (latestPressure === undefined) {
                        if (typeof parsed.pressure === 'number')
                            latestPressure = parsed.pressure;
                        else if (typeof latestTokens === 'number' && typeof latestContextWindow === 'number' && latestContextWindow > 0) {
                            latestPressure = latestTokens / latestContextWindow * 100;
                        }
                    }
                    if (latestPressure !== undefined && latestTokens !== undefined && latestContextWindow !== undefined)
                        break;
                }
            }
            catch {
                /* a corrupted row must not hide the Session */
            }
            return {
                ...base,
                ...latestPressure === undefined ? {} : { latestPressure },
                ...latestTokens === undefined ? {} : { latestTokens },
                ...latestContextWindow === undefined ? {} : { latestContextWindow },
            };
        });
    };
    return {
        dbPath,
        upsertDomain,
        listDomains,
        getDomain,
        setDomainEnabled,
        addDomainMember,
        removeDomainMember,
        listDomainMembers,
        activeDomainIdentities,
        enqueueProfileConfirmation,
        listProfileConfirmations,
        decideProfileConfirmation,
        createNote,
        getNote,
        listNotes,
        updateNote,
        updateSmartNote,
        retireNotes,
        pruneNotes,
        getDreamSchedule,
        deleteDreamSchedule,
        broadCycleStartAt,
        clearBroadCycleStart,
        listUnknownDreamTasks,
        listDreamSchedules,
        recordCurateRefusal,
        listCurateRefusals,
        clearCurateRefusal,
        recordModelFailure,
        modelFailureStreak,
        clearModelFailure,
        listDreamProjects,
        upsertDreamSchedule,
        listDueDreamTasks,
        recordDreamRun,
        listDreamRuns,
        dreamLease,
        listDueSurfaceChecks,
        recordSurfaceCheck,
        listSessions,
        allocateTag,
        getTag,
        listTags,
        recordUsage,
        listUsage,
        listUsageSince,
        latestUsage,
        workMetrics,
        compartmentLease,
        latestHistoryChangeAt,
        getDrainState,
        putDrainState,
        isSessionMuted,
        sessionMute,
        setSessionMuted,
        clearSessionResume,
        queueDrop,
        listPendingDrops,
        markDropLanded,
        retireDrop,
        allocateCompartment,
        listCompartments,
        listUnlandedCompartments,
        markCompartmentLanded,
        markCompartmentRejected,
        supersedeCompartment,
        replaceCompartmentDraft,
        coveredSeqs,
        baselineState,
        saveBaselineState,
        setMeta: (key, value) => {
            db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
                .run(key, value);
        },
        getMeta: (key) => {
            const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
            return row?.value;
        },
        appendJournal: (entry) => {
            db.prepare('INSERT INTO journal(at, level, kind, session_id, summary, data) VALUES(?, ?, ?, ?, ?, ?)')
                .run(entry.at, entry.level, entry.kind, entry.sessionId ?? null, entry.summary, entry.data === undefined ? null : JSON.stringify(entry.data));
        },
        listJournal: (filter = {}) => {
            const clauses = [];
            const parameters = [];
            if (filter.since !== undefined) {
                clauses.push('at >= ?');
                parameters.push(filter.since);
            }
            if (filter.until !== undefined) {
                clauses.push('at <= ?');
                parameters.push(filter.until);
            }
            if (filter.sessionId !== undefined) {
                clauses.push('session_id = ?');
                parameters.push(filter.sessionId);
            }
            if (filter.kinds !== undefined && filter.kinds.length > 0) {
                clauses.push(`kind IN (${filter.kinds.map(() => '?').join(', ')})`);
                parameters.push(...filter.kinds);
            }
            if (filter.levels !== undefined && filter.levels.length > 0) {
                clauses.push(`level IN (${filter.levels.map(() => '?').join(', ')})`);
                parameters.push(...filter.levels);
            }
            const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
            const limit = filter.limit === undefined ? '' : ` LIMIT ${String(Math.max(1, Math.floor(filter.limit)))}`;
            const rows = db.prepare(`SELECT * FROM journal${where} ORDER BY id DESC${limit}`)
                .all(...parameters);
            return rows.map((row) => {
                let data;
                if (row.data !== null) {
                    try {
                        data = JSON.parse(row.data);
                    }
                    catch {
                        data = { unparsable: true };
                    }
                }
                return {
                    at: row.at,
                    level: row.level,
                    kind: row.kind,
                    summary: row.summary,
                    ...row.session_id === null ? {} : { sessionId: row.session_id },
                    ...data === undefined ? {} : { data },
                };
            });
        },
        journalByKind: (since, sessionId) => {
            const clauses = [];
            const parameters = [];
            if (since !== undefined) {
                clauses.push('at >= ?');
                parameters.push(since);
            }
            if (sessionId !== undefined) {
                clauses.push('session_id = ?');
                parameters.push(sessionId);
            }
            const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
            return db.prepare(`SELECT kind, level, COUNT(*) AS count FROM journal${where} GROUP BY kind, level ORDER BY count DESC`).all(...parameters);
        },
        journalSumField: (kind, field, since, sessionId) => {
            const clauses = ['kind = ?'];
            const parameters = [kind];
            if (since !== undefined) {
                clauses.push('at >= ?');
                parameters.push(since);
            }
            if (sessionId !== undefined) {
                clauses.push('session_id = ?');
                parameters.push(sessionId);
            }
            const rows = db.prepare(`SELECT data FROM journal WHERE ${clauses.join(' AND ')}`).all(...parameters);
            let total = 0;
            for (const row of rows) {
                if (row.data === null || row.data === undefined)
                    continue;
                try {
                    const parsed = JSON.parse(row.data);
                    const value = parsed[field];
                    if (typeof value === 'number' && Number.isFinite(value))
                        total += value;
                }
                catch {
                    /* one malformed payload must not void the whole sum */
                }
            }
            return total;
        },
        pruneJournal: (before) => {
            const result = db.prepare('DELETE FROM journal WHERE at < ?').run(before);
            return Number(result.changes);
        },
        pruneTags: (before) => {
            const result = db.prepare('DELETE FROM tags WHERE created_at < ?').run(before);
            return Number(result.changes);
        },
        prunePendingDrops,
        listPendingDropSessions,
        deletePendingDropsForSession,
        recordMemoryEvent: (projectIdentity, memoryId, kind, now) => {
            // Two statements on purpose: the upsert seeds the row, the bump applies
            // the one counter the event names. ≤ ~46 events per pass (memoryLimit +
            // search rows), so the extra prepare is noise next to correctness.
            db.prepare('INSERT INTO memory_stats(project_identity, memory_id, updated_at) VALUES(?, ?, ?) '
                + 'ON CONFLICT(project_identity, memory_id) DO NOTHING').run(projectIdentity, memoryId, now);
            if (kind === 'hit') {
                db.prepare('UPDATE memory_stats SET hits = hits + 1, last_hit_at = ?, updated_at = ? '
                    + 'WHERE project_identity = ? AND memory_id = ?').run(now, now, projectIdentity, memoryId);
            }
            else {
                db.prepare('UPDATE memory_stats SET injections = injections + 1, last_injected_at = ?, updated_at = ? '
                    + 'WHERE project_identity = ? AND memory_id = ?').run(now, now, projectIdentity, memoryId);
            }
        },
        listMemoryStats: (projectIdentity, memoryIds) => {
            const toStat = (row) => ({
                projectIdentity: row.project_identity,
                memoryId: row.memory_id,
                hits: row.hits,
                ...row.last_hit_at === null ? {} : { lastHitAt: row.last_hit_at },
                injections: row.injections,
                ...row.last_injected_at === null ? {} : { lastInjectedAt: row.last_injected_at },
                localArchived: row.local_archived !== 0,
                updatedAt: row.updated_at,
            });
            if (memoryIds !== undefined && memoryIds.length === 0)
                return [];
            if (memoryIds === undefined) {
                return db.prepare('SELECT * FROM memory_stats WHERE project_identity = ?')
                    .all(projectIdentity).map(toStat);
            }
            const out = [];
            // Chunked IN lists stay under SQLite's bound-parameter ceiling.
            for (let index = 0; index < memoryIds.length; index += 500) {
                const chunk = memoryIds.slice(index, index + 500);
                const placeholders = chunk.map(() => '?').join(', ');
                const rows = db.prepare(`SELECT * FROM memory_stats WHERE project_identity = ? AND memory_id IN (${placeholders})`).all(projectIdentity, ...chunk);
                out.push(...rows.map(toStat));
            }
            return out;
        },
        // NOTE: no setter for `local_archived` any more — it had zero production
        // callers from birth (2026-10-10 TTL 排查定案), and S(t) retirement is
        // computed live at recall (memory-bridge pick) and live in the report
        // meter. The column + the read in pick() stay as a manual-retire hook.
        pruneMemoryStats: (projectIdentity, keepIds) => {
            // One statement: orphans are rows whose memory_id left the known pool.
            // keepIds is the project's whole visible pool (memoryLimit-bounded
            // rendering aside, pools stay in the hundreds — well under SQLite's
            // bound-parameter ceiling).
            if (keepIds.length === 0) {
                const result = db.prepare('DELETE FROM memory_stats WHERE project_identity = ?').run(projectIdentity);
                return Number(result.changes);
            }
            const placeholders = keepIds.map(() => '?').join(', ');
            const result = db.prepare(`DELETE FROM memory_stats WHERE project_identity = ? AND memory_id NOT IN (${placeholders})`).run(projectIdentity, ...keepIds);
            return Number(result.changes);
        },
        journalBounds: () => {
            const row = db.prepare('SELECT COUNT(*) AS rows, MIN(at) AS oldest, MAX(at) AS newest FROM journal')
                .get();
            return {
                rows: row.rows,
                ...row.oldest === null ? {} : { oldest: row.oldest },
                ...row.newest === null ? {} : { newest: row.newest },
            };
        },
        get closed() {
            return closed;
        },
        close: () => {
            closed = true;
            db.close();
        },
    };
}
