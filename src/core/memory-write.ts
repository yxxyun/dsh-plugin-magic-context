/**
 * The memory WRITE path — the other half of Magic Context's memory feature.
 *
 * This module writes into Magic Context's shared `context.db`, so every
 * statement and default here is a replication of MC's storage contract, not an
 * invention. The contract (verified against `packages/plugin/src/features/
 * magic-context/memory/promotion.ts`, `storage-memory.ts` and the live v94
 * schema) is:
 *
 *  - identity: `git:<root-commit-sha>` / `dir:<md5(path.resolve(dir))[:12]>`;
 *  - hash: `md5(content.toLowerCase().replace(/\s+/g,' ').trim())`, the
 *    dedup key is `UNIQUE(project_path, category, normalized_hash)`;
 *  - a duplicate fact only bumps `seen_count` + `last_seen_at`/`updated_at`
 *    (never resurrects an archived row, because the UNIQUE covers all statuses);
 *  - a new row is `importance = 50`, `scope = 'project'`, `shareable = 0`,
 *    `source_type = 'historian'`, `status = 'active'`, `verification_status =
 *    'unverified'`, `seen_count = 1`, `retrieval_count = 0`, all four
 *    timestamps equal to `now`, and `expires_at` only for the TTL categories;
 *  - promotion is a PURE APPEND: it writes neither `memory_mutation_log` nor
 *    `project_memory_epoch`. New rows become visible through the
 *    `maxMemoryId` watermark in m[1], never by rebuilding m[0].
 *
 * Deliberate divergence, recorded for the review: MC promotes inside the
 * compartment publish transaction, so a failed promotion rolls the publish
 * back. Our compartments are already durable when promotion runs, so we
 * fail-open, journal the error, and let a later pass retry from the stored
 * facts — reclaim must not stall on a memory bug, and no fact is lost.
 *
 * The agent write path below (`writeMemory` / `updateMemory` / `archiveMemory`
 * / `mergeMemory` / `getMemory` / `listMemories`) replicates §11 of the same
 * contract and adds the non-additive machinery promotion deliberately omits:
 * `memory_mutation_log` deltas for `update`/`archive`/`superseded` and the
 * §4.5 clear-on-content-change invariants. It never bumps
 * `project_memory_epoch` (contract §5.2: in-session mutations route through
 * m[1]) and never touches FTS or the embedding tables beyond invalidation.
 * (The §8.4 module-authority guard was retired with the 2026-10-13 corpus
 * cutover — no authority tables exist in the own corpus.)
 */
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { MEMORY_SCHEMA_MAX_VERSION, normalizeMemoryContent } from './memory-bridge.ts'
import { V2_MEMORY_CATEGORIES, isPromotableCategory, resolveExpiresAt, resolveHistorianExpiresAt } from './memory-categories.ts'
import { errText } from './types.ts'
import { assessShareability } from './shareable-guard.ts'

/** MC's `normalize-hash.ts`: md5 of the whitespace/case-normalized content. */
export function normalizedMemoryHash(content: string): string {
  return createHash('md5').update(normalizeMemoryContent(content), 'utf8').digest('hex')
}

/**
 * Content identity for remembered verify SKIPS (`skip` = "cannot judge from the
 * text alone"). Deliberately sha256 over the EXACT content rather than the dedup
 * md5: a skip must expire the moment the text changes in any way (a `stale`
 * rewrite, a human edit, a re-promotion), and the dedup key normalizes
 * whitespace/case, which would let a cosmetic edit look like the same row. The
 * digest is truncated to 32 hex chars — this is an equality token, not a
 * security boundary.
 */
export function memoryContentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 32)
}

export interface MemoryFact {
  readonly category: string
  readonly content: string
}

export interface PromoteOutcome {
  readonly identity: string
  readonly inserted: ReadonlyArray<{ id: number; category: string; content: string }>
  readonly seenAgain: ReadonlyArray<{ id: number; category: string }>
  /** Facts MC would silently drop, with the reason (never an error). */
  readonly skipped: ReadonlyArray<{ category: string; content: string; reason: string }>
  /** Highest memory id for this project after the write (the new watermark). */
  readonly maxMemoryId: number
}

/**
 * One `memories` row through the contract's read projection (§11.1). Numeric
 * columns that legacy rows may hold as NULL keep the NULL (`seen_count`,
 * `retrieval_count`); the COALESCE defaults are applied only where MC's own
 * projection applies them (`importance`, `scope`, `shareable`).
 */
export interface MemoryRecord {
  readonly id: number
  readonly projectPath: string
  readonly category: string
  readonly content: string
  readonly normalizedHash: string
  readonly importance: number
  readonly scope: string
  readonly shareable: number
  readonly sourceSessionId: string | null
  readonly sourceType: string | null
  readonly seenCount: number | null
  readonly retrievalCount: number | null
  readonly firstSeenAt: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly lastSeenAt: number
  readonly lastRetrievedAt: number | null
  readonly status: string
  readonly expiresAt: number | null
  readonly verificationStatus: string | null
  readonly verifiedAt: number | null
  readonly supersededByMemoryId: number | null
  readonly mergedFrom: string | null
  readonly metadataJson: string | null
  /**
   * When the importance score was last banked, or null if it never was.
   *
   * Exposed because `classify-memories` needs to tell "never scored" apart from
   * "scored before the pool grew": the verification sweep only scores rows it
   * verifies, so a row that was verified a year ago keeps its score forever even
   * as the memories around it change what "important" means.
   */
  readonly classifiedAt: number | null
}

export type MemoryWriteFailureReason =
  /** The writer never attached to the database (missing file, probe failure). */
  | 'unavailable'
  | 'invalid-argument'
  | 'invalid-category'
  /** The text carries a credential, a local path or a local endpoint, so it must
   *  not enter the shared store. Distinct from `invalid-category` so a caller can
   *  tell "wrong shape" from "this material cannot leave the machine". */
  | 'shareable-check-failed'
  | 'empty-content'
  /** `source_type = 'user'` is reserved for the dashboard (contract §1.3). */
  | 'source-type-reserved'
  | 'not-found'
  /** The row exists but belongs to another project identity (§8.1 OWNED). */
  | 'not-owned'
  | 'archived-or-superseded'
  /** The normalized hash already exists on another row (§2.3). */
  | 'duplicate'
  | 'category-mismatch'
  /**
   * `schema_migrations` reports a version above {@link MEMORY_SCHEMA_MAX_VERSION}:
   * Magic Context has moved on, so the adapter downgrades to read-only rather
   * than writing rows a newer storage layer may not accept.
   */
  | 'corpus-version-unsupported'
  /**
   * The contract lacks the table this write needs (a trimmed or older shape,
   * e.g. no `memory_embeddings`). Distinct from a version problem: the store is
   * readable and current, it simply has nothing to write into.
   */
  | 'unsupported'
  | 'database-error'

export interface MemoryWriteFailure {
  readonly ok: false
  readonly reason: MemoryWriteFailureReason
  readonly detail: string
}

export interface MemoryWriteSuccess {
  readonly ok: true
  readonly id: number
  /** `writeMemory` only: false when the hash already existed and only `seen_count` advanced. */
  readonly created?: boolean
  /** `writeMemory` only: the row's `seen_count` after the call. */
  readonly seenCount?: number
}

export type MemoryWriteResult = MemoryWriteSuccess | MemoryWriteFailure

export interface MemoryMergeSuccess {
  /** The canonical (target) memory id. */
  readonly ok: true
  readonly id: number
  /** Source ids archived with `superseded_by_memory_id = id`. */
  readonly superseded: readonly number[]
  /** The aggregated `merged_from` id set, ascending and deduplicated (§11.4). */
  readonly mergedFrom: readonly number[]
}

export type MemoryMergeResult = MemoryMergeSuccess | MemoryWriteFailure

/** `write` — the agent-authored memory (contract §11.1). */
export interface WriteMemoryInput {
  /** Resolved identity (`git:<sha>` / `dir:<hash>`), never a raw path (§1.4). */
  readonly identity: string
  /** Must be one of `V2_MEMORY_CATEGORIES` (§3.1). */
  readonly category: string
  readonly content: string
  /** Defaults to 50 (§1.2). */
  readonly importance?: number
  readonly sessionId?: string | null
  /** Defaults to `'agent'`; `'user'` is rejected (§1.3). */
  readonly sourceType?: string
  /** Absolute epoch ms; defaults to the category TTL mapped by `resolveExpiresAt`. */
  readonly expiresAt?: number | null
  readonly metadataJson?: string | null
}

/** `update` — content, category and (adapter extension) importance (§11.3). */
export interface UpdateMemoryInput {
  readonly identity: string
  readonly id: number
  readonly content: string
  /** Omitted = keep the row's category; an explicit value must be a v2 category. */
  readonly category?: string
  /** Omitted = keep the row's importance. Adapter extension over MC's update SQL. */
  readonly importance?: number
}

/** `archive` — with an optional reason and/or supersede link (§11.5). */
export interface ArchiveMemoryInput {
  readonly identity: string
  readonly id: number
  /** Stored as `metadata_json.archive_reason` (merged over any existing object). */
  readonly reason?: string
  /** When set the row is superseded by this id and the delta is `superseded`. */
  readonly supersededBy?: number
}

/** `merge` — one existing canonical target plus one or more absorbed sources (§11.4). */
export interface MergeMemoryInput {
  readonly identity: string
  readonly targetId: number
  readonly sourceIds: readonly number[]
  /** The merged canonical content (required by MC's merge action). */
  readonly content: string
  /** Omitted = the (single) category shared by every affected row. */
  readonly category?: string
}

/**
 * One row of the dashboard's project list (see `MemoryWriter.listProjects`).
 *
 * Every field is a count already materialised in `memories`, so the list is one
 * `GROUP BY` and never touches row content.
 */
export interface CorpusProjectRow {
  readonly identity: string
  /** Every row, archived included. */
  readonly memories: number
  /** Rows in `active`/`permanent`: the injectable set. */
  readonly active: number
  readonly archived: number
  readonly verified: number
  readonly unverified: number
  readonly categories: number
  readonly lastUpdatedAt?: number
}

export interface ListMemoriesOptions {
  /** Rows returned; omitted = every injectable row. */
  readonly limit?: number
  /** Frozen expiry cutoff (§4.4); defaults to the writer's `now()`. */
  readonly now?: number
  /**
   * Keep only rows whose verification is still pending. The maintenance sweep
   * needs this at SQL level: filtering a fixed 64-row render window after the
   * fact stalls forever once those rows are verified (they keep their place —
   * verification deliberately does not touch `updated_at`), leaving every row
   * outside the window unreachable.
   */
  readonly unverifiedOnly?: boolean
  /**
   * Keep only rows whose importance score is older than this epoch instant, or
   * that were never scored at all.
   *
   * This is the `classify-memories` window, and it is deliberately NOT the
   * unverified pool: the verification sweep scores the rows it verifies, so
   * those all carry a score from the moment they were judged. What goes stale is
   * the rest — a memory scored when the project had 40 rows is ranked against a
   * pool that may now hold 400, and "important" means something different. A
   * re-read of the whole pool on a schedule is the only way that score keeps
   * describing the pool it is ranked in.
   *
   * Filtered in SQL for the same reason as `unverifiedOnly`: a fixed render
   * window would keep returning the same already-fresh rows.
   */
  readonly classificationStaleBefore?: number
}

/** The v2 taxonomy is the only category set the agent write path accepts (§3.1). */
export function isWritableMemoryCategory(category: unknown): category is string {
  return typeof category === 'string' && (V2_MEMORY_CATEGORIES as readonly string[]).includes(category)
}

export interface MemoryWriterLogger {
  info(message: string): void
  warn(message: string): void
}

export interface MemoryWriterOptions {
  readonly dbPath: string
  readonly logger: MemoryWriterLogger
  /** SQLite busy timeout while another host (OpenCode's MC) holds the write lock. */
  readonly busyTimeoutMs?: number
  readonly now?: () => number
}

/** The writer's own health, surfaced by /ctx-status and the telemetry summary. */
export interface MemoryWriterStatus {
  readonly ok: boolean
  readonly detail?: string
  /** MC's `schema_migrations` version observed at open (undefined = table absent). */
  readonly corpusVersion?: number
  /**
   * True when `corpusVersion > MEMORY_SCHEMA_MAX_VERSION`: every write is
   * refused with `corpus-version-unsupported`, reads keep working.
   */
  readonly readOnly?: boolean
}

/** Explicit retrieval telemetry (contract §9.1). */
export interface MemoryRetrievalInput {
  readonly identity: string
  /** Rows the agent explicitly retrieved. */
  readonly ids: readonly number[]
}

/**
 * `retrieval_count` / `last_retrieved_at` telemetry. Telemetry is not
 * correctness (contract §9.1): a fenced/database failure is
 * reported, never thrown, and never fails the tool call that triggered it.
 */
export type MemoryRetrievalOutcome =
  | { readonly ok: true; readonly recorded: readonly number[]; readonly skipped: readonly number[] }
  | {
    readonly ok: false
    readonly recorded: readonly number[]
    readonly skipped: readonly number[]
    readonly reason: MemoryWriteFailureReason
  }

/** WP9/WP10 domain publish: the row id, whether this call created it, and
 *  whether it revived a withdrawn copy of the same text. */
export type DomainPublishResult =
  | { readonly ok: true; readonly id: number; readonly created: boolean; readonly revived?: boolean }
  | MemoryWriteFailure

/** WP11 vector write: the memory id, and whether a row was actually added. */
export type EmbeddingStoreResult =
  | { readonly ok: true; readonly id: number; readonly created: boolean }
  | MemoryWriteFailure

export interface MemoryWriter {
  readonly dbPath: string
  readonly status: MemoryWriterStatus
  /** Promote historian facts for one project (idempotent, append-only). */
  promoteFacts(input: {
    readonly identity: string
    readonly facts: readonly MemoryFact[]
    readonly sessionId?: string
  }): PromoteOutcome
  /** Read-only counters used by the observability layer and the tests. */
  stats(identity: string): {
    readonly rows: number
    readonly mutationLog: number
    readonly epoch: number
    /** Verification coverage (the dreamer slice's KPI): verified_at banked vs pending. */
    readonly verified: number
    readonly unverified: number
  }
  /**
   * `write`: dedup on `(project_path, category, normalized_hash)` inside one
   * `BEGIN IMMEDIATE`; a hit bumps `seen_count` only. Additive — no mutation
   * log row, no epoch bump (contract §6.2, §11.1).
   */
  writeMemory(input: WriteMemoryInput): MemoryWriteResult
  /** `update`: content/category/importance + the §4.5 clears, plus an `update` delta. */
  updateMemory(input: UpdateMemoryInput): MemoryWriteResult
  /**
   * WP9/WP10: insert (or re-encounter) one DOMAIN memory under a synthetic
   * identity, with `scope`/`shareable` written explicitly so peer projects can
   * actually read it. Idempotent on the contract's
   * `UNIQUE(project_path, category, normalized_hash)`: a repeat bumps
   * `seen_count` and reports `created: false` rather than duplicating the row.
   */
  publishDomainMemory(input: {
    readonly identity: string
    readonly category: string
    readonly content: string
    readonly importance?: number
  }): DomainPublishResult
  /**
   * Live rows under a domain identity (`active`/`permanent`). Read-only, and the
   * ONLY input to the approval gate's admission check: a domain's `cap` is
   * derived from its token budget, so without this count the number was
   * displayed and never enforced (2026-10-16).
   */
  countDomainMemories(identity: string): number
  /**
   * WP11: the content behind a backfill plan's ids, in the order asked.
   * Unscoped by identity on purpose — a vector is a property of the row, not of
   * the project that happens to read it.
   */
  readContents(ids: readonly number[]): ReadonlyArray<{ readonly id: number; readonly content: string }>
  /**
   * WP11: store one vector under `modelId`. This is the ONLY writer of
   * `memory_embeddings`, and the caller must have proved shared-space parity
   * first (see `vector-lane.ts` / the lane's shared-space gate): a vector in a
   * space this adapter cannot reproduce is a poison pill for every read.
   */
  storeEmbedding(input: {
    readonly memoryId: number
    readonly modelId: string
    readonly vector: Float32Array
  }): EmbeddingStoreResult
  /** `archive`: `status = 'archived'` (± reason/supersede) plus an `archive`/`superseded` delta. */
  archiveMemory(input: ArchiveMemoryInput): MemoryWriteResult
  /** `merge`: sources superseded into the aggregated target; `superseded` + `update` deltas. */
  mergeMemory(input: MergeMemoryInput): MemoryMergeResult
  /** `get`: one row owned by `identity` (archived rows included), else undefined (§8.1). */
  getMemory(identity: string, id: number): MemoryRecord | undefined
  /** `list`: injectable rows of `identity`, in MC's render order (§11.6). */
  listMemories(identity: string, options?: ListMemoriesOptions): readonly MemoryRecord[]
  /**
   * The dashboard's project list: every identity in the corpus with its tallies,
   * newest activity first. Read-only and aggregate-only.
   *
   * The corpus is the ONLY source here, on purpose: the adapter's in-memory
   * `seenIdentities` set is process-local (empty after a restart) and would make
   * the list depend on which Sessions happened to run since boot.
   */
  listProjects(limit?: number): readonly CorpusProjectRow[]
  /**
   * Explicit-retrieval telemetry (§9.1): `retrieval_count + 1` and a fresh
   * `last_retrieved_at` for rows the agent explicitly retrieved, in one
   * `BEGIN IMMEDIATE`. Never touches `seen_count` (that is write dedup) and
   * never throws: a fenced, module-managed or failing database is reported.
   */
  recordRetrieval(input: MemoryRetrievalInput): MemoryRetrievalOutcome
  /**
   * Maintenance: ids of this project's active rows whose TTL has lapsed
   * (`expires_at <= now`). The caller archives them through `archiveMemory`
   * (the contract action — expiry is a plain archive with a reason), which
   * keeps the mutation log in the loop.
   */
  listExpired(identity: string, now: number, limit?: number): readonly number[]
  /**
   * Maintenance: bank per-memory `verified_at` for rows the verifier judged
   * still-true (MC dreamer verify: per-memory verified_at, no global
   * watermark; metadata only — no mutation log, no content change).
   */
  markVerified(identity: string, ids: readonly number[], verifiedAt: number): number
  /**
   * Maintenance/classify: bank an importance score with `classified_at` (MC's
   * classify-memories slice). Metadata only — no mutation log, no `updated_at`,
   * embeddings/verifications untouched: a score is not a content change, so
   * the §4.5 clears must not fire. Clamped to MC's 1..100 band. Returns the
   * number of rows actually scored (archived/superseded and foreign rows
   * self-filter through the WHERE clause).
   */
  classifyMemories(
    identity: string,
    entries: ReadonlyArray<{
      readonly id: number
      readonly importance: number
      /**
       * The sharing judgement, applied ONLY to rows that are still private.
       *
       * `scope` is the audience and `shareable` the gate; a row already carrying
       * `shareable = 1` is skipped entirely by the sharing statement, so a later
       * re-score cannot withdraw a publication or widen one.
       */
      readonly shareable?: boolean
      readonly scope?: 'project' | 'ecosystem' | 'universe'
      /** Pre-computed verdict from `shareable-guard`. When false, the writer
       *  forces `shareable = 0` regardless of what the entry asked for. */
      readonly blocked?: boolean
    }>,
    classifiedAt: number,
  ): number
  /**
   * Maintenance: remember that the verifier could NOT judge these rows
   * (`skip`). Metadata only (`metadata_json.verify_skip = {hash, at}`) — the
   * status stays `unverified`, because a skip is inconclusive, not a verdict.
   *
   * The row keeps its place in the unverified pool; {@link verifySkipHashes}
   * lets the sweep step over it instead of asking the model the same question on
   * every tick. Fail-soft like the other maintenance writes.
   */
  recordVerifySkip(input: {
    readonly identity: string
    readonly id: number
    readonly contentHash: string
    readonly at: number
  }): void
  /** Remembered skip hashes for the given rows (content-hash keyed). */
  verifySkipHashes(identity: string, ids: readonly number[]): ReadonlyMap<number, string>
  /**
   * The same skips WITH the time each was recorded.
   *
   * The hash alone cannot express an expiry, and without one a skip is permanent: in a
   * project where git is unavailable the gate has no other signal, so a row skipped once
   * would never be verified again. Measured 2026-11-29 22:53, `verify` returned
   * `empty-pool` on a 913-row project for exactly this reason.
   */
  verifySkipState(identity: string, ids: readonly number[]): ReadonlyMap<number, { hash: string; at: number }>
  /**
   * The cached cue for each memory, keyed by id.
   *
   * `hash` is sha256 of the RAW content the cue was compressed from, so the
   * caller can tell a current cue from one describing text that has since been
   * edited — including edits normalization would erase.
   */
  muralCueState(identity: string, ids: readonly number[]): ReadonlyMap<number, {
    readonly cue: string | null
    readonly hash: string | null
    readonly rejectionCount?: number
  }>
  /** Store a cue with the hash of the content it was compressed from. */
  setMuralCue(input: {
    identity: string
    memoryId: number
    cue: string
    contentHash: string
    now: number
  }): void
  /**
   * Latch a cue that failed validation for its content.
   *
   * `contentHash` names the text that could not be compressed, so the latch
   * releases when the memory is edited: a count alone would freeze the row
   * against text it never saw.
   */
  recordCueRejection(input: {
    identity: string
    memoryId: number
    contentHash: string
  }): void
  /**
   * Record which repository files back a memory.
   *
   * `verifiedAt: 0` means mapped-but-not-yet-checked, which is the state
   * `map-memories` writes. An empty file list records the file-independent
   * sentinel — a decision, not an absence, so the mapper is never asked again.
   */
  recordMemoryMapping(input: {
    identity: string
    memoryId: number
    files: readonly string[]
    now: number
    origin?: 'mapper' | 'host'
  }): number
  /**
   * Forget every mapping for this project, so the next mapper pass rewrites them.
   *
   * Needed because the mapper is idempotent by design — it only considers rows
   * with NO mapping row — which also means a mapping written by an earlier, worse
   * resolver is never revisited. Measured 2026-11-29: 145 of 390 rows in one
   * project carried bare filenames (`stores.ts`) written before the resolver
   * existed; without this they would keep pointing the gate at paths that do not
   * exist, and every one of those rows would be re-verified forever.
   */
  clearMemoryMappings(identity: string): number
  /** Mark every mapped file of one memory as checked at `now`. */
  recordMemoryVerification(input: { identity: string; memoryId: number; now: number }): number
  /**
   * The files each memory is mapped to, keyed by memory id. A memory whose only
   * row is the sentinel maps to an empty array.
   */
  memoryFileMappings(identity: string, ids: readonly number[]): ReadonlyMap<number, readonly string[]>
  /**
   * Active rows of this project that have no mapping row yet.
   *
   * The mapper's queue. Returns ids rather than rows because the caller already
   * has the pool and only needs to know which of it is unmapped.
   */
  unmappedMemoryIds(identity: string, ids: readonly number[]): readonly number[]
  /**
   * Ids whose mapping was checked before `changedFiles` were modified.
   *
   * This is the incremental verify's whole question: "which memories cite a file
   * that has moved since I last looked at it". `changedFiles` are repository
   * paths; a memory citing any of them is a candidate for re-verification even
   * though its own text never changed.
   */
  memoriesTouchedBy(identity: string, changedFiles: readonly string[]): readonly number[]
  /**
   * Maintenance/curate: live rows of one project that carry a vector in
   * `modelId`'s space, newest first.
   *
   * The consolidation task's whole job is finding pairs of memories that say the
   * same thing, and a vector is the only signal that catches a duplicate phrased
   * differently. Rows with no vector are simply absent — the task then reports
   * "nothing to compare" rather than falling back to text matching, because a
   * hash-equal pair never reaches it at all (dedup already refused that insert).
   */
  listVectors(
    identity: string,
    modelId: string,
    limit?: number,
  ): ReadonlyArray<{
    readonly id: number
    readonly category: string
    readonly content: string
    readonly importance: number
    readonly seenCount: number
    readonly createdAt: number
    readonly embedding: Float32Array
  }>
  /**
   * Maintenance/curate: remember that the curator could not decide a row
   * (`skip`). Metadata only, same shape and reasoning as
   * {@link recordVerifySkip}: a pair the model declined is not re-asked every
   * run, and an edit re-opens it because the key is the content hash.
   */
  recordCurateSkip(input: {
    readonly identity: string
    readonly id: number
    readonly contentHash: string
    readonly at: number
  }): void
  /** Remembered curate skip hashes for the given rows (content-hash keyed). */
  curateSkipHashes(identity: string, ids: readonly number[]): ReadonlyMap<number, string>
  close(): void
}

/**
 * Historian promotion: `importance` is written as NULL, not 50.
 *
 * Upstream `to_store_fact` (`historian.rs:216-227`) sets `importance: None`, and
 * the selection comparator reads a NULL score as `i32::MIN`
 * (`m0_compose.rs:175-181`) — an unscored row ranks BELOW every scored one, then
 * ties break by recency. Writing 50 instead made all 1 518 historian rows share
 * one score (69.5 % of the active pool), so ranking fell through to content
 * length and id and 98.6 % of the pool was never recalled.
 *
 * The historian has no calibrated scale for a single fact: its `importance`
 * attribute scores a COMPARTMENT ("how much this span matters for continuing the
 * work"), which is a different question. NULL says "not scored" honestly, and
 * `classify-memories` is the task that assigns a real score later.
 */
const INSERT_MEMORY = `
  INSERT INTO memories(
    project_path, category, content, normalized_hash, importance, scope, shareable,
    source_session_id, source_type, seen_count, retrieval_count,
    first_seen_at, created_at, updated_at, last_seen_at,
    status, expires_at, verification_status
  ) VALUES(?, ?, ?, ?, NULL, 'project', 0, ?, 'historian', 1, 0, ?, ?, ?, ?, 'active', ?, 'unverified')
`

/**
 * Rolling window for {@link HISTORIAN_DAILY_CAP}: 24 hours of wall clock, not a
 * calendar day — no timezone, no reset hour, nothing to get wrong.
 */
const HISTORIAN_DAILY_CAP_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * Soft ceiling on NEW historian rows per rolling 24h (user decision
 * 2026-10-16). Measured inflow was ~120/day with a 166 peak, so this is a
 * guard against runaway extraction, not a throttle on normal operation: the
 * excess is skipped for THIS pass with `reason: 'daily-cap'` in the promotion
 * journal row (the facts are still in the compartment, and the next pass
 * re-promotes idempotently). Re-encounters of an existing hash are free — they
 * insert nothing.
 */
const HISTORIAN_DAILY_CAP = 150

/**
 * WP9/WP10 — a DOMAIN memory: owned by a synthetic domain identity and readable
 * by every peer project.
 *
 * The two columns that make it visible are written explicitly:
 * `scope = 'universe'` and `shareable = 1`. Every other insert path here leaves
 * them to the schema (`'project'` / `0`), which is correct for a project fact
 * and would make a domain row invisible to the very projects it exists for —
 * published, and seen by nobody.
 *
 * `expires_at` is NULL on purpose. The contract's TTL categories are the two
 * legacy ones; organisation knowledge does not rot, and a domain row that
 * silently expired would take its visibility with it.
 *
 * `source_type = 'user'` records that a HUMAN published it (the approval gate),
 * not the historian: MC reserves the distinction and it is the only way to tell
 * afterwards which rows were machine-derived.
 */
const INSERT_DOMAIN_MEMORY = `
  INSERT INTO memories(
    project_path, category, content, normalized_hash, importance, scope, shareable,
    source_session_id, source_type, seen_count, retrieval_count,
    first_seen_at, created_at, updated_at, last_seen_at,
    status, expires_at, verification_status
  ) VALUES(?, ?, ?, ?, ?, 'universe', 1, ?, 'user', 1, 0, ?, ?, ?, ?, 'active', NULL, 'unverified')
`

/**
 * MC's `getMemorySelectColumns` (§11.1), verbatim column list and aliases.
 * Every reader/writer below projects through this so a row always comes back
 * in the same shape the storage layer would return.
 */
const MEMORY_SELECT_COLUMNS = `
  memories.id AS id,
  memories.project_path AS projectPath,
  memories.category AS category,
  memories.content AS content,
  memories.normalized_hash AS normalizedHash,
  COALESCE(memories.importance, 50) AS importance,
  COALESCE(memories.scope, 'project') AS scope,
  COALESCE(memories.shareable, 0) AS shareable,
  memories.source_session_id AS sourceSessionId,
  memories.source_type AS sourceType,
  memories.seen_count AS seenCount,
  memories.retrieval_count AS retrievalCount,
  memories.first_seen_at AS firstSeenAt,
  memories.created_at AS createdAt,
  memories.updated_at AS updatedAt,
  memories.last_seen_at AS lastSeenAt,
  memories.last_retrieved_at AS lastRetrievedAt,
  memories.status AS status,
  memories.expires_at AS expiresAt,
  memories.verification_status AS verificationStatus,
  memories.verified_at AS verifiedAt,
  memories.superseded_by_memory_id AS supersededByMemoryId,
  memories.merged_from AS mergedFrom,
  memories.metadata_json AS metadataJson,
  memories.classified_at AS classifiedAt
`

/** The 21-value agent INSERT (§11.1): 13 bound parameters, the rest literals. */
const INSERT_AGENT_MEMORY = `
  INSERT INTO memories
    (project_path, category, content, normalized_hash, importance,
     source_session_id, source_type, seen_count, retrieval_count,
     first_seen_at, created_at, updated_at, last_seen_at, last_retrieved_at,
     status, expires_at, verification_status, verified_at,
     superseded_by_memory_id, merged_from, metadata_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, NULL,
          'active', ?, 'unverified', NULL, NULL, NULL, ?)
`

/**
 * `seen_count` bump for content duplicates. `COALESCE` matches the Rust
 * facade's NULL-tolerant form (contract §9.2); the promotion statement above
 * keeps MC's literal `seen_count + 1` untouched.
 */
const BUMP_SEEN_COUNT = `
  UPDATE memories SET seen_count = COALESCE(seen_count, 0) + 1, last_seen_at = ?, updated_at = ? WHERE id = ?
`

/**
 * Explicit-retrieval telemetry (contract §9.1).
 *
 * DELIBERATE DIVERGENCE from MC's `updateMemoryRetrievalCount` statement,
 * which also writes `updated_at = ?`. Here `updated_at` is load-bearing:
 * `memory-bridge.ts` composes the m[0] pool digest from `id:updated_at` and
 * renders the pool in `updated_at DESC` order, so bumping it on every read
 * would rebuild the cached prefix and reorder the injected block — precisely
 * the cache break the m[0]/m[1] split exists to prevent. MC's own comment
 * calls this counter "telemetry, not correctness", so the counter and
 * `last_retrieved_at` move while `updated_at` deliberately does not.
 */
const BUMP_RETRIEVAL_COUNT = `
  UPDATE memories SET retrieval_count = COALESCE(retrieval_count, 0) + 1, last_retrieved_at = ? WHERE id = ?
`

/** Ownership probe for id-addressed writes (§8.1 OWNED). */
const SELECT_OWNER = 'SELECT project_path AS projectPath FROM memories WHERE id = ?'

/**
 * `update` (§11.3 tool-layer content/category, Rust facade's connected
 * clears) plus `importance` so the tool layer can re-rank a memory. The
 * `shareable = 0` reset is MC's fail-closed invariant (§4.3): the classify
 * judgement was scored against the old content.
 */
const UPDATE_MEMORY_CONTENT = `
  UPDATE memories
     SET content = ?, category = ?, normalized_hash = ?, updated_at = ?,
         importance = COALESCE(?, importance),
         shareable = 0, classified_at = NULL,
         mural_cue = NULL, mural_cue_hash = NULL, mural_cue_at = NULL,
         mural_cue_rejection_count = 0
   WHERE id = ?
`

const ARCHIVE_MEMORY = `
  UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?
`

const ARCHIVE_MEMORY_WITH_REASON = `
  UPDATE memories SET status = 'archived', metadata_json = ?, updated_at = ? WHERE id = ?
`

/** Merge/archive source that is being replaced by another memory (§11.4). */
const SUPERSEDE_MEMORY = `
  UPDATE memories
     SET status = 'archived', superseded_by_memory_id = ?,
         metadata_json = COALESCE(?, metadata_json), updated_at = ?
   WHERE id = ?
`

/** Classify scoring (metadata only — see the interface note): the importance
 * score plus the `classified_at` stamp, ownership- and status-scoped. */
const CLASSIFY_MEMORY = `
  UPDATE memories SET importance = ?, classified_at = ?
   WHERE project_path = ? AND id = ? AND status IN ('active','permanent')
`

/**
 * The sharing half of a classification, deliberately a SEPARATE statement.
 *
 * Two reasons it cannot be folded into {@link CLASSIFY_MEMORY}:
 *
 *  - importance must be re-banked on every row on its own schedule, while the
 *    sharing decision must never touch a row that is already shared (that row's
 *    visibility was decided when it was published, and a later re-score must not
 *    quietly withdraw or widen it);
 *  - `AND shareable = 0` is the whole guard, and it has to apply to the sharing
 *    columns only. Putting it on the combined statement would silently freeze the
 *    importance of every shared row.
 */
/**
 * Sharing columns, writable in BOTH directions.
 *
 * The `AND shareable = 0` guard that used to be here made this a one-way
 * promotion: a row could go private → shared, never back. Upstream has no such
 * guard — `setMemoryClassification` (storage-memory.ts:1134+) updates whichever
 * columns actually changed, so a later run that scores a row private takes the
 * share away. The guard was this adapter's own invention, and it is the reason
 * `CLASSIFY_SHARING` could leave a row shared forever while its content drifted
 * toward something the guard would now block.
 *
 * Safety does not depend on the guard: `assessShareability` (shareable-guard.ts,
 * ported from upstream `shared/redaction.ts`) runs in classify-memories.ts
 * before any verdict is applied, and a `blocked` entry is forced private. That
 * is the same fail-closed rule upstream enforces at classify.ts:762-766.
 */
const CLASSIFY_SHARING = `
  UPDATE memories SET shareable = ?, scope = ?
   WHERE project_path = ? AND id = ? AND status IN ('active','permanent')
`

/** Merge target (canonical) aggregation (§11.4). */
const MERGE_MEMORY_TARGET = `
  UPDATE memories
     SET content = ?, normalized_hash = ?, seen_count = ?, retrieval_count = ?,
         merged_from = ?, status = ?, updated_at = ?, shareable = 0, classified_at = NULL
   WHERE id = ?
`

/** The mutation-log primitive (§6.2): `update` / `archive` / `superseded`. */
const APPEND_MUTATION = `
  INSERT INTO memory_mutation_log
    (project_path, mutation_type, target_memory_id, superseded_by_id, category, new_content, queued_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`

/**
 * The restore half of §4.3 (WP4 — this adapter becomes the owner of sharing).
 *
 * MC clears `shareable` on every content change, because its classify judgement
 * was scored against the old text. That is coherent while MC's classify task
 * owns the flag and will re-score the row. Once this adapter owns sharing,
 * nothing re-scores it: a rewritten org memory would drop out of every other
 * project's view, and a rewritten shared fact would quietly stop crossing
 * projects — a withdrawal nobody asked for.
 *
 * `scope` needs no restore: neither reset statement touches it. The
 * `AND shareable = 0` guard only keeps the write a no-op when something already
 * put the value back; the DECISION to restore is made before the mutation runs
 * (see {@link sharingToRestore}), never by the guard.
 */
const RESTORE_SHARING = 'UPDATE memories SET shareable = ? WHERE id = ? AND shareable = 0'

/**
 * Whether a content mutation must put a row's sharing back, and to what value.
 *
 * One-directional on purpose: a row that WAS shared (`shareable = 1`) keeps its
 * sharing; a row that was not is never promoted. The reverse direction is the
 * one that leaks — an edit must never be able to widen visibility.
 *
 * `shareable` is read through the §11.1 projection, which COALESCEs a legacy
 * NULL to 0, so a NULL row is treated as private rather than unknown.
 */
export function sharingToRestore(row: { readonly shareable: number } | undefined | null): number | undefined {
  if (row === null || row === undefined) return undefined
  return row.shareable === 1 ? 1 : undefined
}

/** `list` (§11.6): injectable rows of one project, in MC's render order. */
const listMemoriesSql = (
  unverifiedOnly: boolean,
  recurrenceFirst = false,
  classificationStaleBefore?: number,
): string =>
  `SELECT ${MEMORY_SELECT_COLUMNS} FROM memories
   WHERE project_path = ? AND status IN ('active','permanent') AND (expires_at IS NULL OR expires_at > ?)`
  + (unverifiedOnly ? ` AND verification_status = 'unverified'` : '')
  + (classificationStaleBefore === undefined
    ? ''
    // Bound as a parameter, not interpolated: the cutoff moves every run, and
    // splintering the prepared-statement cache by timestamp would prepare a new
    // statement for every tick. NULL sorts first in SQLite's default comparison,
    // which is exactly right — "never scored" is the stalest possible state.
    : " AND (classified_at IS NULL OR classified_at <= ?)")
  + (recurrenceFirst
    ? // Sweep-internal order, maintenance only — the §11.6 render order above is
      // untouched. A fact re-derived across sessions (seen_count ≥ 2) is the
      // strongest keep-evidence short of the verdict itself, so the sweep
      // adjudicates it first.
      ' ORDER BY COALESCE(seen_count, 0) >= 2 DESC, category ASC, updated_at DESC, id ASC'
    : ' ORDER BY category ASC, updated_at DESC, id ASC')

const LIST_MEMORIES = listMemoriesSql(false)


/** Candidates for the maintenance sweep: the ORDER BY window stays the same,
 * but the unverified filter is applied BEFORE the limit, so verification
 * progress always advances through the whole project — and recurrence jumps
 * the queue (see listMemoriesSql). */
const LIST_MEMORIES_UNVERIFIED = listMemoriesSql(true, true)

/** The `classify-memories` window: rows whose score is stale, recurrence first
 *  so a fact the project keeps re-deriving is re-ranked before a one-off. The
 *  cutoff is the one bound parameter (see `classificationStaleBefore`). */
const LIST_MEMORIES_CLASSIFY_STALE = listMemoriesSql(false, true, 0)

// (The 2026-10-13 corpus cutover removed the module-managed authority guard:
//  the own corpus carries no authority tables and no Rust module exists —
//  the writer's §8.4 yield/abort translation went with it.)

/**
 * Merge an `archive_reason` into `metadata_json` exactly like MC's
 * `mergeMemoryMetadata` (§11.5): a malformed object is replaced by a fresh one.
 */
function mergeArchiveMetadata(raw: string | null, reason: string): string {
  let base: Record<string, unknown> = {}
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>
      }
    } catch {
      // A malformed object is discarded, not propagated.
    }
  }
  return JSON.stringify({ ...base, archive_reason: reason })
}

/** Parse a `merged_from` JSON array of ids, tolerating NULL/malformed values. */
/**
 * Merge a remembered skip into `metadata_json` (`{<key>:{hash,at}}`), exactly
 * like {@link mergeArchiveMetadata}: a malformed object is replaced by a fresh
 * one rather than propagated. A skip is bookkeeping, so it must never break the
 * row it annotates.
 *
 * Keyed rather than fixed because two lanes now remember skips — the verify
 * sweep (`verify_skip`) and the curator (`curate_skip`) — and a shared key would
 * let one lane's refusal silence the other's question.
 */
function mergeSkipMetadata(raw: string | null, key: string, contentHash: string, at: number): string {
  let base: Record<string, unknown> = {}
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>
      }
    } catch {
      // A malformed object is discarded, not propagated.
    }
  }
  return JSON.stringify({ ...base, [key]: { hash: contentHash, at } })
}

/** The remembered skip hash in `metadata_json`, when one is well-formed. */
/** The whole recorded skip: hash plus when it was recorded. */
function parseSkipState(raw: string | null, key: string): { hash: string; at: number } | undefined {
  if (raw === null) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const skip = (parsed as Record<string, unknown>)[key]
    if (typeof skip !== 'object' || skip === null || Array.isArray(skip)) return undefined
    const hash = (skip as { hash?: unknown }).hash
    const at = (skip as { at?: unknown }).at
    if (typeof hash !== 'string' || hash.length === 0) return undefined
    return { hash, at: typeof at === 'number' && Number.isFinite(at) ? at : 0 }
  } catch {
    return undefined
  }
}

function parseSkipHash(raw: string | null, key: string): string | undefined {
  return parseSkipState(raw, key)?.hash
}


const VERIFY_SKIP_KEY = 'verify_skip'
const CURATE_SKIP_KEY = 'curate_skip'

function mergeVerifySkipMetadata(raw: string | null, contentHash: string, at: number): string {
  return mergeSkipMetadata(raw, VERIFY_SKIP_KEY, contentHash, at)
}

function parseVerifySkipHash(raw: string | null): string | undefined {
  return parseSkipHash(raw, VERIFY_SKIP_KEY)
}

function mergeCurateSkipMetadata(raw: string | null, contentHash: string, at: number): string {
  return mergeSkipMetadata(raw, CURATE_SKIP_KEY, contentHash, at)
}

function parseCurateSkipHash(raw: string | null): string | undefined {
  return parseSkipHash(raw, CURATE_SKIP_KEY)
}

function parseMergedFrom(raw: string | null): number[] {
  if (raw === null) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((value): value is number => typeof value === 'number' && Number.isInteger(value))
  } catch {
    return []
  }
}

/**
 * `StatementSync` hands back raw SQL rows (`Record<string, SQLOutputValue>`);
 * `MEMORY_SELECT_COLUMNS` pins the shape, which TypeScript cannot see through
 * that record type, so every read funnels through these two casts.
 */
function asMemoryRecord(row: unknown): MemoryRecord | undefined {
  return row as MemoryRecord | undefined
}

function asMemoryRecords(rows: unknown): MemoryRecord[] {
  return rows as MemoryRecord[]
}

/**
 * Open the memory corpus read-write. Missing file / newer schema disable
 * writing with a warning instead of throwing: the adapter must never break a
 * turn because memory is unavailable.
 */
export function openMemoryWriter(options: MemoryWriterOptions): MemoryWriter {
  const now = options.now ?? Date.now
  const unavailable = (detail: string): MemoryWriter => {
    options.logger.warn(`magic-context memory writer disabled: ${detail} (${options.dbPath})`)
    const refused: MemoryWriteFailure = { ok: false, reason: 'unavailable', detail }
    const noTelemetry: MemoryRetrievalOutcome = {
      ok: false,
      recorded: [],
      skipped: [],
      reason: 'unavailable',
    }
    return {
      dbPath: options.dbPath,
      status: { ok: false, detail },
      promoteFacts: input => ({
        identity: input.identity,
        inserted: [],
        seenAgain: [],
        skipped: [],
        maxMemoryId: 0,
      }),
      stats: () => ({ rows: 0, mutationLog: 0, epoch: 0, verified: 0, unverified: 0 }),
      writeMemory: () => refused,
      publishDomainMemory: () => refused,
      countDomainMemories: () => 0,
      readContents: () => [],
      storeEmbedding: () => refused,
      updateMemory: () => refused,
      archiveMemory: () => refused,
      mergeMemory: () => refused,
      getMemory: () => undefined,
      listMemories: () => [],
      listProjects: () => [],
      listExpired: () => [],
      markVerified: () => 0,
      classifyMemories: () => 0,
      recordVerifySkip: () => undefined,
      verifySkipState: () => new Map<number, { hash: string; at: number }>(),
      verifySkipHashes: () => new Map<number, string>(),
      muralCueState: () => new Map(),
      setMuralCue: () => undefined,
      recordCueRejection: () => undefined,
      recordMemoryMapping: () => 0,
      clearMemoryMappings: () => 0,
      recordMemoryVerification: () => 0,
      memoryFileMappings: () => new Map<number, readonly string[]>(),
      unmappedMemoryIds: () => [],
      memoriesTouchedBy: () => [],
      listVectors: () => [],
      recordCurateSkip: () => undefined,
      curateSkipHashes: () => new Map<number, string>(),
      recordRetrieval: () => noTelemetry,
      close: () => undefined,
    }
  }
  if (!existsSync(options.dbPath)) return unavailable('database not found')

  let db: DatabaseSync
  try {
    db = new DatabaseSync(options.dbPath)
    // Connection order is load-bearing (contract §10.1): the busy timeout must
    // precede WAL (acquiring the mode itself can need the lock), and
    // foreign_keys must be ON before the first read/write or the
    // `memory_embeddings` cascade is a no-op. WAL is a database-level,
    // persistent setting, so re-applying it is a harmless no-op.
    db.exec(`PRAGMA busy_timeout = ${String(options.busyTimeoutMs ?? 5_000)}`)
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA journal_mode = WAL')
  } catch (error) {
    return unavailable(`cannot open (${errText(error)})`)
  }

  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
        .map(row => row.name),
    )
    if (!tables.has('memories')) {
      db.close()
      return unavailable('memories table missing')
    }

    // Contract fence: MC's storage version, read exactly like the bridge reads
    // it (main lane `version < 10000`). A NEWER database downgrades this writer
    // to read-only — the adapter must not write rows a storage layer it does
    // not understand may interpret differently. An absent table means a legacy
    // or trimmed database, which keeps today's (unfenced) behaviour.
    const corpusVersion = (() => {
      if (!tables.has('schema_migrations')) return undefined
      try {
        const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations WHERE version < 10000')
          .get() as { version: number | null } | undefined
        return row?.version ?? undefined
      } catch {
        return undefined
      }
    })()
    const corpusFenced = corpusVersion !== undefined && corpusVersion > MEMORY_SCHEMA_MAX_VERSION
    if (corpusFenced) {
      options.logger.warn(
        `magic-context memory: corpus v${String(corpusVersion)} is newer than the adapter understands `
          + `(v${String(MEMORY_SCHEMA_MAX_VERSION)}); the writer is READ-ONLY and every write is refused`,
      )
    }

    const byHash = db.prepare(
      'SELECT id, status FROM memories WHERE project_path = ? AND category = ? AND normalized_hash = ?',
    )
    const bumpSeen = db.prepare(
      'UPDATE memories SET seen_count = seen_count + 1, last_seen_at = ?, updated_at = ? WHERE id = ?',
    )
    // Reviving a withdrawn copy of the SAME text (same range key). Publish is a
    // human decision and UNIQUE(project_path, category, normalized_hash) leaves
    // no other way to honour it: measured 2026-10-16, approving candidate #1
    // while row #1420 stayed archived marked the candidate approved and put
    // NOTHING live.
    const reviveArchived = db.prepare(
      "UPDATE memories SET status = 'active', seen_count = seen_count + 1, last_seen_at = ?, updated_at = ? WHERE id = ?",
    )
    // T90 (2026-10-16): MAX() keeps the window monotonic — a refresh may extend
    // a row's life but never shorten one, so two lanes can never race a fact to
    // an earlier expiry than one of them already granted.
    const refreshHistorianExpiry = db.prepare(
      'UPDATE memories SET expires_at = MAX(COALESCE(expires_at, 0), ?) WHERE id = ?',
    )
    // L150: only NEW rows count against the rolling window (a re-encounter
    // inserts nothing, so it must never consume budget).
    const countPromotedSince = db.prepare(
      "SELECT COUNT(*) AS c FROM memories WHERE project_path = ? AND source_type = 'historian' AND created_at > ?",
    )
    const insert = db.prepare(INSERT_MEMORY)
    const insertDomain = db.prepare(INSERT_DOMAIN_MEMORY)
    const maxId = db.prepare('SELECT MAX(id) AS id FROM memories WHERE project_path = ?')
    const statsRows = db.prepare('SELECT COUNT(*) AS c FROM memories WHERE project_path = ?')
    const statsMutations = db.prepare('SELECT COUNT(*) AS c FROM memory_mutation_log WHERE project_path = ?')
    const statsEpoch = db.prepare('SELECT project_memory_epoch AS e FROM project_state WHERE project_path = ?')
    // Verification coverage for the telemetry panel: the dreamer slice's own KPI.
    // Admission cap input: the live rows of ONE domain identity. `permanent`
    // counts too — a permanent row occupies the domain exactly like an active one.
    const countDomainRows = db.prepare(
      "SELECT COUNT(*) AS c FROM memories WHERE project_path = ? AND status IN ('active','permanent')",
    )
    const statsVerification = db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN verified_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS verified,
         COALESCE(SUM(CASE WHEN verified_at IS NULL THEN 1 ELSE 0 END), 0) AS unverified
       FROM memories WHERE project_path = ? AND status IN ('active','permanent')`,
    )

    // Agent write path (contract §11). Prepared once; the whole projection is
    // required, so a pre-v94 database disables the writer at probe time rather
    // than failing mid-write.
    const selectByHash = db.prepare(
      `SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE project_path = ? AND category = ? AND normalized_hash = ?`,
    )
    const selectById = db.prepare(`SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE id = ?`)
    const insertAgentMemory = db.prepare(INSERT_AGENT_MEMORY)
    const bumpSeenCount = db.prepare(BUMP_SEEN_COUNT)
    const bumpRetrieval = db.prepare(BUMP_RETRIEVAL_COUNT)
    const selectOwner = db.prepare(SELECT_OWNER)
    const updateMemoryContent = db.prepare(UPDATE_MEMORY_CONTENT)
    const archiveMemory = db.prepare(ARCHIVE_MEMORY)
    const archiveMemoryWithReason = db.prepare(ARCHIVE_MEMORY_WITH_REASON)
    const supersedeMemory = db.prepare(SUPERSEDE_MEMORY)
    const mergeMemoryTarget = db.prepare(MERGE_MEMORY_TARGET)
    const restoreSharing = db.prepare(RESTORE_SHARING)
    const appendMutation = db.prepare(APPEND_MUTATION)
    const listMemoriesAll = db.prepare(LIST_MEMORIES)
    const listMemoriesLimited = db.prepare(`${LIST_MEMORIES} LIMIT ?`)
    const listUnverifiedAll = db.prepare(LIST_MEMORIES_UNVERIFIED)
    const listUnverifiedLimited = db.prepare(`${LIST_MEMORIES_UNVERIFIED} LIMIT ?`)
    const listClassifyStaleAll = db.prepare(LIST_MEMORIES_CLASSIFY_STALE)
    const listClassifyStaleLimited = db.prepare(`${LIST_MEMORIES_CLASSIFY_STALE} LIMIT ?`)
    // Content changes invalidate the classify/verify artefacts (§4.5). Both
    // tables are absent on trimmed databases, hence the table guard.
    const deleteEmbeddings = tables.has('memory_embeddings')
      ? db.prepare('DELETE FROM memory_embeddings WHERE memory_id = ?')
      : undefined
    // WP11: the vector backfill is the only writer of this table. Both
    // statements are prepared together so "can I read the table" and "can I
    // write it" can never disagree.
    const selectEmbedding = tables.has('memory_embeddings')
      ? db.prepare('SELECT 1 AS one FROM memory_embeddings WHERE memory_id = ? AND model_id = ?')
      : undefined
    const insertEmbeddingStatement = tables.has('memory_embeddings')
      ? db.prepare('INSERT INTO memory_embeddings(memory_id, embedding, model_id) VALUES(?, ?, ?)')
      : undefined
    const deleteVerifications = tables.has('memory_verifications')
      ? db.prepare('DELETE FROM memory_verifications WHERE memory_id = ?')
      : undefined

    const maxFor = (identity: string): number => {
      const row = maxId.get(identity) as { id: number | null } | undefined
      return row?.id ?? 0
    }

    /** A refused write: logged, never thrown (the caller owns the turn). */
    const refusal = (
      operation: string,
      reason: MemoryWriteFailureReason,
      detail: string,
    ): MemoryWriteFailure => {
      options.logger.info(`magic-context memory: ${operation} refused (${reason}): ${detail}`)
      return { ok: false, reason, detail }
    }

    const databaseFailure = (operation: string, error: unknown): MemoryWriteFailure => {
      const detail = errText(error)
      options.logger.warn(`magic-context memory: ${operation} failed: ${detail}`)
      return { ok: false, reason: 'database-error', detail }
    }

    /**
     * The contract fence: a database newer than the adapter understands stays
     * READ-ONLY. Reads (`getMemory`/`listMemories`/`stats`) keep working; every
     * mutation — including promotion — is refused with a diagnosable reason.
     */
    const fenceRefusal = (operation: string): MemoryWriteFailure => refusal(
      operation,
      'corpus-version-unsupported',
      `corpus schema v${String(corpusVersion)} is newer than the adapter understands `
        + `(v${String(MEMORY_SCHEMA_MAX_VERSION)}); the memory write path is READ-ONLY. `
        + 'Update the adapter before writing.',
    )

    /**
     * `BEGIN IMMEDIATE` (contract §10.2): a read-then-write must take the write
     * lock up front, and SQLite does not honour `busy_timeout` while upgrading.
     */
    const runImmediate = <T>(body: () => T): T | MemoryWriteFailure => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const value = body()
        db.exec('COMMIT')
        return value
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* the transaction may already be gone */
        }
        throw error
      }
    }

    const writerStatus: MemoryWriterStatus = corpusFenced
      ? {
        ok: true,
        readOnly: true,
        detail: `corpus schema v${String(corpusVersion)} is newer than the adapter understands `
          + `(v${String(MEMORY_SCHEMA_MAX_VERSION)}); the memory write path is READ-ONLY.`,
        ...(corpusVersion === undefined ? {} : { corpusVersion }),
      }
      : { ok: true, ...(corpusVersion === undefined ? {} : { corpusVersion }) }

    return {
      dbPath: options.dbPath,
      status: writerStatus,
      stats: identity => {
        try {
          const coverage = statsVerification.get(identity) as { verified: number; unverified: number }
          return {
            rows: (statsRows.get(identity) as { c: number }).c,
            mutationLog: (statsMutations.get(identity) as { c: number }).c,
            epoch: ((statsEpoch.get(identity) as { e: number } | undefined)?.e) ?? 0,
            verified: Number(coverage.verified),
            unverified: Number(coverage.unverified),
          }
        } catch {
          return { rows: 0, mutationLog: 0, epoch: 0, verified: 0, unverified: 0 }
        }
      },
      promoteFacts: (input) => {
        const outcomeBase = {
          identity: input.identity,
          inserted: [] as Array<{ id: number; category: string; content: string }>,
          seenAgain: [] as Array<{ id: number; category: string }>,
          skipped: [] as Array<{ category: string; content: string; reason: string }>,
        }
        if (corpusFenced) {
          options.logger.warn(
            `magic-context memory: promotion refused, schema v${String(corpusVersion)} is newer than `
              + `the adapter understands (v${String(MEMORY_SCHEMA_MAX_VERSION)})`,
          )
          return { ...outcomeBase, maxMemoryId: maxFor(input.identity) }
        }
        // Validated first, so an invalid fact neither aborts the batch nor
        // leaves a half-written row behind.
        const accepted: Array<{ category: string; content: string; hash: string }> = []
        for (const fact of input.facts) {
          const category = typeof fact.category === 'string' ? fact.category : ''
          const content = typeof fact.content === 'string' ? fact.content : ''
          if (!isPromotableCategory(category)) {
            outcomeBase.skipped.push({ category, content, reason: 'category-not-promotable' })
            continue
          }
          if (content.trim().length === 0) {
            outcomeBase.skipped.push({ category, content, reason: 'empty-content' })
            continue
          }
          accepted.push({ category, content, hash: normalizedMemoryHash(content) })
        }
        if (accepted.length === 0) return { ...outcomeBase, maxMemoryId: maxFor(input.identity) }

        const timestamp = now()
        // L150 — see HISTORIAN_DAILY_CAP. Counted once per call, then spent:
        // nothing inside the transaction can raise the count.
        const promotedLast24h = Number(
          (countPromotedSince.get(input.identity, timestamp - HISTORIAN_DAILY_CAP_WINDOW_MS) as { c: number }).c,
        )
        let budget = Math.max(0, HISTORIAN_DAILY_CAP - promotedLast24h)
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const fact of accepted) {
            const existing = byHash.get(input.identity, fact.category, fact.hash) as
              | { id: number; status: string | null }
              | undefined
            if (existing !== undefined) {
              bumpSeen.run(timestamp, timestamp, existing.id)
              // T90: re-observed means alive. Without this refresh a fact the
              // historian keeps re-deriving would still expire on its first
              // window, which is precisely the row we must NOT lose.
              refreshHistorianExpiry.run(resolveHistorianExpiresAt(fact.category, timestamp), existing.id)
              outcomeBase.seenAgain.push({ id: existing.id, category: fact.category })
              continue
            }
            if (budget <= 0) {
              // Soft, per-pass, and visible: the fact stays in the compartment
              // and the next pass re-proposes it (the dedup makes that free).
              outcomeBase.skipped.push({ category: fact.category, content: fact.content, reason: 'daily-cap' })
              continue
            }
            budget -= 1
            const expiresAt = resolveHistorianExpiresAt(fact.category, timestamp)
            const result = insert.run(
              input.identity,
              fact.category,
              fact.content,
              fact.hash,
              input.sessionId ?? null,
              timestamp,
              timestamp,
              timestamp,
              timestamp,
              expiresAt ?? null,
            )
            outcomeBase.inserted.push({
              id: Number(result.lastInsertRowid),
              category: fact.category,
              content: fact.content,
            })
          }
          db.exec('COMMIT')
        } catch (error) {
          try {
            db.exec('ROLLBACK')
          } catch {
            /* the transaction may already be gone */
          }
          throw error
        }
        return { ...outcomeBase, maxMemoryId: maxFor(input.identity) }
      },
      writeMemory: (input) => {
        if (typeof input.identity !== 'string' || input.identity.length === 0) {
          return refusal('write', 'invalid-argument', 'a resolved project identity is required')
        }
        if (!isWritableMemoryCategory(input.category)) {
          return refusal(
            'write',
            'invalid-category',
            `Unknown memory category '${String(input.category)}'. The agent write path accepts only: ${V2_MEMORY_CATEGORIES.join(', ')}.`,
          )
        }
        if (typeof input.content !== 'string' || input.content.trim().length === 0) {
          return refusal('write', 'empty-content', "Error: 'content' is required when action is 'write'.")
        }
        const sourceType = input.sourceType ?? 'agent'
        if (sourceType === 'user') {
          return refusal(
            'write',
            'source-type-reserved',
            'sourceType "user" is reserved for future dashboard manual entry and cannot be written by agent paths',
          )
        }
        if (corpusFenced) return fenceRefusal('write')
        const category = input.category
        const hash = normalizedMemoryHash(input.content)
        const timestamp = now()
        try {
          return runImmediate<MemoryWriteResult>(() => {
            const existing = asMemoryRecord(selectByHash.get(input.identity, category, hash))
            if (existing !== undefined) {
              bumpSeenCount.run(timestamp, timestamp, existing.id)
              const after = asMemoryRecord(selectById.get(existing.id))
              return { ok: true, id: existing.id, created: false, seenCount: after?.seenCount ?? 1 }
            }
            const expiresAt = input.expiresAt ?? resolveExpiresAt(category, timestamp) ?? null
            // Clamp to MC's 1..100 band (storage-memory.ts:1132-1135) so an
            // out-of-range tool argument can't skew ranking on either side.
            const importance = Math.min(100, Math.max(1, input.importance ?? 50))
            const result = insertAgentMemory.run(
              input.identity,
              category,
              input.content,
              hash,
              importance,
              input.sessionId ?? null,
              sourceType,
              timestamp,
              timestamp,
              timestamp,
              timestamp,
              expiresAt,
              input.metadataJson ?? null,
            )
            return { ok: true, id: Number(result.lastInsertRowid), created: true, seenCount: 1 }
          })
        } catch (error) {
          return databaseFailure('write', error)
        }
      },
      publishDomainMemory: (input) => {
        const content = input.content.trim()
        if (content.length === 0) {
          return refusal('publish-domain', 'invalid-argument', 'Error: a domain memory needs content.')
        }
        if (!isWritableMemoryCategory(input.category)) {
          return refusal(
            'publish-domain',
            'invalid-argument',
            `Error: '${input.category}' is not a writable memory category.`,
          )
        }
        if (input.identity.trim().length === 0) {
          return refusal('publish-domain', 'invalid-argument', 'Error: a domain memory needs an identity.')
        }
        // The shareability gate, at the one place a memory becomes visible to
        // other projects. This is the last line, not the first: callers upstream
        // of it also screen, but a row reaching the shared store with a local
        // path or a credential in it cannot be un-shared from the other
        // projects' context, so the write itself refuses.
        const shareability = assessShareability(content)
        if (!shareability.safe) {
          return refusal(
            'publish-domain',
            'shareable-check-failed',
            `Error: this memory is not safe to share (${String(shareability.refusal)}: `
              + `${shareability.fragment ?? 'unscannable'}). Remove the local path, endpoint or credential first.`,
          )
        }
        if (corpusFenced) return fenceRefusal('publish-domain')
        const hash = normalizedMemoryHash(content)
        try {
          const outcome = runImmediate<DomainPublishResult>(() => {
            // The contract's UNIQUE(project_path, category, normalized_hash)
            // makes republishing idempotent: the row is already visible, so the
            // only honest change is the recurrence counter. When it is NOT
            // visible (withdrawn since), the same key means this publication is
            // that exact text coming back — revive the tombstone instead of
            // reporting success for a row nobody can read.
            const existing = byHash.get(input.identity, input.category, hash) as
              | { id: number; status: string | null }
              | undefined
            if (existing !== undefined) {
              const timestamp = now()
              if (existing.status !== 'active' && existing.status !== 'permanent') {
                reviveArchived.run(timestamp, timestamp, existing.id)
                return { ok: true, id: existing.id, created: false, revived: true }
              }
              bumpSeen.run(timestamp, timestamp, existing.id)
              return { ok: true, id: existing.id, created: false }
            }
            const timestamp = now()
            const result = insertDomain.run(
              input.identity,
              input.category,
              content,
              hash,
              Math.max(1, Math.min(100, Math.round(input.importance ?? 50))),
              `domain:${input.identity}`,
              timestamp,
              timestamp,
              timestamp,
              timestamp,
            )
            return { ok: true, id: Number(result.lastInsertRowid), created: true }
          })
          return outcome
        } catch (error) {
          return databaseFailure('publish-domain', error)
        }
      },
      countDomainMemories: (identity) => {
        try {
          return Number((countDomainRows.get(identity) as { c: number }).c)
        } catch {
          // Never a gate the publisher cannot evaluate: an unreadable count is
          // reported as an empty domain, and the write below fails on its own
          // terms if it cannot proceed.
          return 0
        }
      },
      readContents: (ids) => {
        const out: Array<{ id: number; content: string }> = []
        for (const id of ids) {
          try {
            const row = selectById.get(id) as { id: number; content: string } | undefined
            if (row !== undefined) out.push({ id: Number(row.id), content: String(row.content) })
          } catch {
            // A row that cannot be read is simply not a backfill candidate.
          }
        }
        return out
      },
      storeEmbedding: (input) => {
        if (input.modelId.trim() === '') {
          return refusal('store-embedding', 'invalid-argument', 'Error: an embedding needs a model id.')
        }
        if (input.vector.length === 0) {
          return refusal('store-embedding', 'invalid-argument', 'Error: an embedding needs at least one dimension.')
        }
        if (corpusFenced) return fenceRefusal('store-embedding')
        if (selectEmbedding === undefined || insertEmbeddingStatement === undefined) {
          return refusal(
            'store-embedding',
            'unsupported',
            'Error: this contract has no memory_embeddings table, so the vector lane cannot be filled.',
          )
        }
        try {
          return runImmediate<EmbeddingStoreResult>(() => {
            // The contract keys this table `(memory_id, model_id)`; checking
            // first makes the outcome deterministic and gives an honest
            // `created`, and the key makes a concurrent second writer harmless.
            if (selectEmbedding.get(input.memoryId, input.modelId) !== undefined) {
              return { ok: true, id: input.memoryId, created: false }
            }
            insertEmbeddingStatement.run(
              input.memoryId,
              Buffer.from(input.vector.buffer, input.vector.byteOffset, input.vector.byteLength),
              input.modelId,
            )
            return { ok: true, id: input.memoryId, created: true }
          })
        } catch (error) {
          return databaseFailure('store-embedding', error)
        }
      },
      updateMemory: (input) => {
        if (!Number.isInteger(input.id) || input.id <= 0) {
          return refusal(
            'update',
            'invalid-argument',
            "Error: 'ids' must contain exactly one integer memory ID when action is 'update'.",
          )
        }
        if (typeof input.content !== 'string' || input.content.trim().length === 0) {
          return refusal('update', 'empty-content', "Error: 'content' is required when action is 'update'.")
        }
        if (input.category !== undefined && !isWritableMemoryCategory(input.category)) {
          return refusal('update', 'invalid-category', `Unknown memory category '${String(input.category)}'.`)
        }
        if (corpusFenced) return fenceRefusal('update')
        const hash = normalizedMemoryHash(input.content)
        try {
          return runImmediate<MemoryWriteResult>(() => {
            const row = asMemoryRecord(selectById.get(input.id))
            if (row === undefined) {
              return refusal('update', 'not-found', `Error: Memory with ID ${input.id} was not found.`)
            }
            if (row.projectPath !== input.identity) {
              // Not leaking existence: a foreign row reads as absent (§8.3).
              return refusal('update', 'not-owned', `Error: Memory with ID ${input.id} was not found.`)
            }
            if (row.status === 'archived' || row.supersededByMemoryId !== null) {
              return refusal(
                'update',
                'archived-or-superseded',
                `Error: Memory with ID ${input.id} is archived or superseded; restore it before updating.`,
              )
            }
            const category = input.category ?? row.category
            // Dedup inside the transaction, excluding the row itself (§11.3).
            const duplicate = asMemoryRecord(selectByHash.get(input.identity, category, hash))
            if (duplicate !== undefined && duplicate.id !== row.id) {
              return refusal(
                'update',
                'duplicate',
                `Error: Memory content already exists as ID ${duplicate.id}; merge or archive duplicates instead.`,
              )
            }
            const timestamp = now()
            const clampedImportance = input.importance === undefined
              ? null
              : Math.min(100, Math.max(1, Math.round(input.importance)))
            updateMemoryContent.run(
              input.content,
              category,
              hash,
              timestamp,
              clampedImportance,
              row.id,
            )
            // Only restore `shareable` when the EDITED content still passes the
            // shareability guard (fail-closed: an edit that introduces a secret
            // or local path must never stay shared).
            const restore = sharingToRestore(row)
            if (restore !== undefined && (restore !== 1 || assessShareability(input.content).safe)) {
              restoreSharing.run(restore, row.id)
            }
            deleteEmbeddings?.run(row.id)
            deleteVerifications?.run(row.id)
            appendMutation.run(input.identity, 'update', row.id, null, category, input.content, timestamp)
            return { ok: true, id: row.id }
          })
        } catch (error) {
          return databaseFailure('update', error)
        }
      },
      archiveMemory: (input) => {
        if (!Number.isInteger(input.id) || input.id <= 0) {
          return refusal(
            'archive',
            'invalid-argument',
            "Error: 'ids' must contain at least one integer memory ID when action is 'archive'.",
          )
        }
        if (input.supersededBy !== undefined && (!Number.isInteger(input.supersededBy) || input.supersededBy <= 0)) {
          return refusal('archive', 'invalid-argument', "Error: 'supersededBy' must be an integer memory ID.")
        }
        if (corpusFenced) return fenceRefusal('archive')
        const reason = typeof input.reason === 'string' && input.reason.trim().length > 0
          ? input.reason.trim()
          : undefined
        try {
          return runImmediate<MemoryWriteResult>(() => {
            const row = asMemoryRecord(selectById.get(input.id))
            if (row === undefined) {
              return refusal('archive', 'not-found', `Error: Memory with ID ${input.id} was not found.`)
            }
            if (row.projectPath !== input.identity) {
              return refusal('archive', 'not-owned', `Error: Memory with ID ${input.id} was not found.`)
            }
            if (row.status === 'archived' || row.supersededByMemoryId !== null) {
              return refusal(
                'archive',
                'archived-or-superseded',
                `Error: Memory with ID ${input.id} is archived or superseded; restore it before archiving.`,
              )
            }
            const timestamp = now()
            const metadata = reason === undefined ? null : mergeArchiveMetadata(row.metadataJson, reason)
            if (input.supersededBy !== undefined) {
              supersedeMemory.run(input.supersededBy, metadata, timestamp, row.id)
            } else if (metadata !== null) {
              archiveMemoryWithReason.run(metadata, timestamp, row.id)
            } else {
              archiveMemory.run(timestamp, row.id)
            }
            appendMutation.run(
              input.identity,
              input.supersededBy === undefined ? 'archive' : 'superseded',
              row.id,
              input.supersededBy ?? null,
              null,
              null,
              timestamp,
            )
            return { ok: true, id: row.id }
          })
        } catch (error) {
          return databaseFailure('archive', error)
        }
      },
      mergeMemory: (input) => {
        if (!Number.isInteger(input.targetId) || input.targetId <= 0) {
          return refusal(
            'merge',
            'invalid-argument',
            "Error: 'ids' must include at least two integer memory IDs when action is 'merge'.",
          )
        }
        if (
          input.sourceIds.length === 0
          || input.sourceIds.some(id => !Number.isInteger(id) || id <= 0)
        ) {
          return refusal(
            'merge',
            'invalid-argument',
            "Error: 'ids' must include at least two integer memory IDs when action is 'merge'.",
          )
        }
        const sourceIds = [...new Set(input.sourceIds)].filter(id => id !== input.targetId)
        if (sourceIds.length === 0) {
          return refusal(
            'merge',
            'invalid-argument',
            "Error: 'ids' must include at least two distinct memory IDs when action is 'merge'.",
          )
        }
        if (typeof input.content !== 'string' || input.content.trim().length === 0) {
          return refusal('merge', 'empty-content', "Error: 'content' is required when action is 'merge'.")
        }
        if (input.category !== undefined && !isWritableMemoryCategory(input.category)) {
          return refusal('merge', 'invalid-category', `Unknown memory category '${String(input.category)}'.`)
        }
        if (corpusFenced) return fenceRefusal('merge')
        const hash = normalizedMemoryHash(input.content)
        try {
          return runImmediate<MemoryMergeResult>(() => {
            const target = asMemoryRecord(selectById.get(input.targetId))
            if (target === undefined) {
              return refusal('merge', 'not-found', `Error: Memory with ID ${input.targetId} was not found.`)
            }
            const sources: MemoryRecord[] = []
            for (const id of sourceIds) {
              const row = asMemoryRecord(selectById.get(id))
              if (row === undefined) {
                return refusal('merge', 'not-found', `Error: Memory with ID ${id} was not found.`)
              }
              sources.push(row)
            }
            // Every affected row must be OWNED and primary-mutable (§8.1, §8.2).
            const foreign = [target, ...sources].find(row => row.projectPath !== input.identity)
            if (foreign !== undefined) {
              return refusal('merge', 'not-owned', `Error: Memory with ID ${foreign.id} was not found.`)
            }
            const stale = [target, ...sources].find(
              row => row.status === 'archived' || row.supersededByMemoryId !== null,
            )
            if (stale !== undefined) {
              return refusal(
                'merge',
                'archived-or-superseded',
                `Error: Memory with ID ${stale.id} is archived or superseded; restore it before merging.`,
              )
            }
            // Cross-category merge is structurally refused (§3.3).
            const categories = [...new Set([target, ...sources].map(row => row.category))]
            if (categories.length > 1) {
              return refusal(
                'merge',
                'category-mismatch',
                `Error: Cannot merge memories from different categories (${categories.join(', ')}). If they are genuine duplicates, one is miscategorized — archive the redundant one instead of merging across categories.`,
              )
            }
            const category = input.category ?? target.category
            if (category !== target.category) {
              return refusal(
                'merge',
                'category-mismatch',
                `Error: Cannot merge memories from different categories (${target.category}, ${category}). If they are genuine duplicates, one is miscategorized — archive the redundant one instead of merging across categories.`,
              )
            }
            const duplicate = asMemoryRecord(selectByHash.get(input.identity, category, hash))
            if (duplicate !== undefined && ![target, ...sources].some(row => row.id === duplicate.id)) {
              return refusal(
                'merge',
                'duplicate',
                `Error: Memory content already exists as ID ${duplicate.id}; merge or archive duplicates instead.`,
              )
            }
            const timestamp = now()
            // Aggregation rules (§11.4): sums of the non-negative counters, the
            // permanent flag OR-ed, and the id set unioned with each source's
            // own `merged_from` chain.
            const counters = [target, ...sources]
            const seenCount = counters.reduce((sum, row) => sum + Math.max(row.seenCount ?? 0, 0), 0)
            const retrievalCount = counters.reduce((sum, row) => sum + Math.max(row.retrievalCount ?? 0, 0), 0)
            const status = counters.some(row => row.status === 'permanent') ? 'permanent' : 'active'
            const mergedFrom = [...new Set([
              ...counters.map(row => row.id),
              ...sources.flatMap(row => parseMergedFrom(row.mergedFrom)),
            ])].sort((left, right) => left - right)
            mergeMemoryTarget.run(
              input.content,
              hash,
              seenCount,
              retrievalCount,
              JSON.stringify(mergedFrom),
              status,
              timestamp,
              target.id,
            )
            // Only restore `shareable` when the merged content still passes the
            // shareability guard (fail-closed on content edits).
            const restoreTarget = sharingToRestore(target)
            if (restoreTarget !== undefined && (restoreTarget !== 1 || assessShareability(input.content).safe)) {
              restoreSharing.run(restoreTarget, target.id)
            }
            for (const source of sources) {
              supersedeMemory.run(target.id, null, timestamp, source.id)
              appendMutation.run(input.identity, 'superseded', source.id, target.id, null, null, timestamp)
            }
            if (input.content !== target.content || category !== target.category) {
              appendMutation.run(
                input.identity,
                'update',
                target.id,
                null,
                category,
                input.content,
                timestamp,
              )
            }
            return { ok: true, id: target.id, superseded: sources.map(row => row.id), mergedFrom }
          })
        } catch (error) {
          return databaseFailure('merge', error)
        }
      },
      getMemory: (identity, id) => {
        if (!Number.isInteger(id) || id <= 0) return undefined
        try {
          const row = asMemoryRecord(selectById.get(id))
          if (row === undefined || row.projectPath !== identity) return undefined
          return row
        } catch {
          return undefined
        }
      },
      /**
       * The dashboard's project list: one `GROUP BY` over `memories`, no content.
       * A project with zero live rows still appears (its history is real); the
       * archived count is what tells the two apart.
       */
      listProjects: (limit) => {
        try {
          const rows = db.prepare(`
            SELECT project_path AS identity,
                   COUNT(*) AS memories,
                   SUM(CASE WHEN status IN ('active','permanent') THEN 1 ELSE 0 END) AS active,
                   SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS archived,
                   SUM(CASE WHEN status IN ('active','permanent') AND verified_at IS NOT NULL THEN 1 ELSE 0 END) AS verified,
                   SUM(CASE WHEN status IN ('active','permanent') AND verified_at IS NULL THEN 1 ELSE 0 END) AS unverified,
                   COUNT(DISTINCT category) AS categories,
                   MAX(updated_at) AS lastUpdatedAt
            FROM memories
            GROUP BY project_path
            ORDER BY MAX(updated_at) DESC
            LIMIT ?
          `).all(limit ?? 200) as Array<{
            identity: string
            memories: number
            active: number
            archived: number
            verified: number
            unverified: number
            categories: number
            lastUpdatedAt: number | null
          }>
          return rows.map(row => ({
            identity: row.identity,
            memories: Number(row.memories),
            active: Number(row.active),
            archived: Number(row.archived),
            verified: Number(row.verified),
            unverified: Number(row.unverified),
            categories: Number(row.categories),
            ...row.lastUpdatedAt === null ? {} : { lastUpdatedAt: row.lastUpdatedAt },
          }))
        } catch {
          return []
        }
      },
      listMemories: (identity, listOptions) => {
        try {
          const cutoff = listOptions?.now ?? now()
          const limit = listOptions?.limit
          const staleBefore = listOptions?.classificationStaleBefore
          // Three windows, and only one of them binds a fourth parameter. Kept as
          // a flat branch rather than a builder so the arity of each `.all()`
          // stays visible at the call site — a mismatched parameter list here
          // fails silently as "no rows".
          const all = staleBefore !== undefined
            ? listClassifyStaleAll
            : listOptions?.unverifiedOnly === true ? listUnverifiedAll : listMemoriesAll
          const limited = staleBefore !== undefined
            ? listClassifyStaleLimited
            : listOptions?.unverifiedOnly === true ? listUnverifiedLimited : listMemoriesLimited
          const bind = (statement: typeof all): unknown => staleBefore !== undefined
            ? limit !== undefined ? statement.all(identity, cutoff, Math.trunc(staleBefore), limit) : statement.all(identity, cutoff, Math.trunc(staleBefore))
            : limit !== undefined ? statement.all(identity, cutoff, limit) : statement.all(identity, cutoff)
          if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) return []
          return asMemoryRecords(bind(limit !== undefined ? limited : all))
        } catch {
          return []
        }
      },
      /**
       * Explicit-retrieval telemetry (§9.1). Never throws and never fails the
       * caller: telemetry is not correctness, so a fenced or module-managed
       * database reports `{ok:false, reason}` instead of raising, and rows the
       * caller does not own are skipped rather than counted.
       */
      recordRetrieval: (input) => {
        // `skipped` is always derived as "requested minus recorded", so it keeps
        // the caller's order and cannot disagree with `recorded`.
        const requested = [...new Set(input.ids)]
        const countable = requested.filter(id => Number.isInteger(id) && id > 0)
        const recorded: number[] = []
        if (typeof input.identity !== 'string' || input.identity.length === 0) {
          return { ok: false, recorded, skipped: requested, reason: 'invalid-argument' }
        }
        if (countable.length === 0) return { ok: true, recorded, skipped: requested }
        if (corpusFenced) {
          options.logger.warn(
            `magic-context memory: retrieval telemetry refused, schema v${String(corpusVersion)} is newer `
              + `than the adapter understands (v${String(MEMORY_SCHEMA_MAX_VERSION)})`,
          )
          return { ok: false, recorded, skipped: requested, reason: 'corpus-version-unsupported' }
        }
        const skipped = (): number[] => requested.filter(id => !recorded.includes(id))
        try {
          const outcome = runImmediate<{ ok: true }>(() => {
            const timestamp = now()
            for (const id of countable) {
              const owner = selectOwner.get(id) as { projectPath: string } | undefined
              if (owner === undefined || owner.projectPath !== input.identity) continue
              bumpRetrieval.run(timestamp, id)
              recorded.push(id)
            }
            return { ok: true }
          })
          if (!outcome.ok) return { ok: false, recorded, skipped: skipped(), reason: outcome.reason }
          return { ok: true, recorded, skipped: skipped() }
        } catch (error) {
          const detail = errText(error)
          options.logger.warn(`magic-context memory: retrieval telemetry failed: ${detail}`)
          return { ok: false, recorded, skipped: skipped(), reason: 'database-error' }
        }
      },
      listExpired: (identity, nowAt, limit = 200) => {
        try {
          if (corpusFenced) return []
          const rows = db.prepare(
            `SELECT id FROM memories`
            + ` WHERE project_path = ? AND status = 'active'`
            + ` AND expires_at IS NOT NULL AND expires_at <= ?`
            + ` ORDER BY id ASC LIMIT ?`,
          ).all(identity, nowAt, Math.max(1, Math.min(500, limit))) as Array<{ id: number }>
          return rows.map(row => row.id)
        } catch (error) {
          options.logger.warn(`magic-context memory: listExpired failed: ${errText(error)}`)
          return []
        }
      },
      markVerified: (identity, ids, verifiedAt) => {
        if (ids.length === 0) return 0
        try {
          if (corpusFenced) return 0
          const stamp = runImmediate<{ ok: true; changed: number }>(() => {
            // MC writes verification_status and verified_at as a pair
            // (storage-memory.ts:464) — writing only verified_at left rows
            // that MC still read as unverified (audit R1).
            const statement = db.prepare(
              `UPDATE memories SET verification_status = 'verified', verified_at = ?`
                + ` WHERE project_path = ? AND id = ? AND status IN ('active','permanent')`,
            )
            let changed = 0
            for (const id of ids) {
              // node:sqlite reports `changes` as `number | bigint`.
              changed += Number(statement.run(verifiedAt, identity, id).changes)
            }
            return { ok: true, changed }
          })
          return stamp.ok ? stamp.changed : 0
        } catch (error) {
          options.logger.warn(`magic-context memory: markVerified failed: ${errText(error)}`)
          return 0
        }
      },
      classifyMemories: (identity, entries, classifiedAt) => {
        if (entries.length === 0) return 0
        try {
          if (corpusFenced) return 0
          const scored = runImmediate<{ ok: true; changed: number }>(() => {
            const statement = db.prepare(CLASSIFY_MEMORY)
            const sharing = db.prepare(CLASSIFY_SHARING)
            let changed = 0
            for (const entry of entries) {
              if (!Number.isInteger(entry.id) || entry.id <= 0) continue
              // Same 1..100 clamp as writeMemory (storage-memory.ts:1132-1135),
              // so an out-of-range verdict can't skew m[0] ranking either side.
              const importance = Math.min(100, Math.max(1, Math.round(entry.importance)))
              changed += Number(statement.run(importance, classifiedAt, identity, entry.id).changes)
              if (entry.shareable === undefined) continue
              // A blocked entry is recorded as private rather than skipped: the
              // point of the block is that the row stays project-local, and
              // leaving the columns untouched would let a previous score stand.
              const wanted = entry.shareable && entry.blocked !== true
              const scope = wanted ? (entry.scope ?? 'project') : 'project'
              if (entry.blocked === true) {
                // Keep the audience honest when sharing is refused: a row marked
                // universe but not shareable renders for nobody and reads as
                // already-done to the auto-stage scan.
                sharing.run(0, 'project', identity, entry.id)
                continue
              }
              sharing.run(wanted ? 1 : 0, scope, identity, entry.id)
            }
            return { ok: true, changed }
          })
          return scored.ok ? scored.changed : 0
        } catch (error) {
          options.logger.warn(`magic-context memory: classifyMemories failed: ${errText(error)}`)
          return 0
        }
      },
      recordVerifySkip: ({ identity, id, contentHash, at }) => {
        try {
          if (corpusFenced) return
          if (!Number.isInteger(id) || id <= 0 || contentHash.length === 0) return
          runImmediate<{ ok: true }>(() => {
            const row = db.prepare(
              'SELECT metadata_json FROM memories WHERE project_path = ? AND id = ?',
            ).get(identity, id) as { metadata_json?: string | null } | undefined
            // Foreign/vanished row: nothing to annotate, and no error worth a log.
            if (row === undefined) return { ok: true }
            db.prepare('UPDATE memories SET metadata_json = ? WHERE project_path = ? AND id = ?')
              .run(mergeVerifySkipMetadata(row.metadata_json ?? null, contentHash, at), identity, id)
            return { ok: true }
          })
        } catch (error) {
          options.logger.warn(`magic-context memory: recordVerifySkip failed: ${errText(error)}`)
        }
      },
      verifySkipState: (identity, ids) => {
        const remembered = new Map<number, { hash: string; at: number }>()
        if (ids.length === 0) return remembered
        try {
          const placeholders = ids.map(() => '?').join(',')
          const rows = db.prepare(
            `SELECT id, metadata_json FROM memories WHERE project_path = ? AND id IN (${placeholders})`,
          ).all(identity, ...ids) as Array<{ id: number; metadata_json?: string | null }>
          for (const row of rows) {
            const state = parseSkipState(row.metadata_json ?? null, VERIFY_SKIP_KEY)
            if (state !== undefined) remembered.set(Number(row.id), state)
          }
        } catch (error) {
          options.logger.warn(`magic-context memory: verifySkipState failed: ${errText(error)}`)
        }
        return remembered
      },
      verifySkipHashes: (identity, ids) => {
        const remembered = new Map<number, string>()
        if (ids.length === 0) return remembered
        try {
          const placeholders = ids.map(() => '?').join(',')
          const rows = db.prepare(
            `SELECT id, metadata_json FROM memories WHERE project_path = ? AND id IN (${placeholders})`,
          ).all(identity, ...ids) as Array<{ id: number; metadata_json?: string | null }>
          for (const row of rows) {
            const hash = parseVerifySkipHash(row.metadata_json ?? null)
            if (hash !== undefined) remembered.set(Number(row.id), hash)
          }
        } catch (error) {
          // Fail-open: an unreadable annotation must not stop the sweep.
          options.logger.warn(`magic-context memory: verifySkipHashes failed: ${errText(error)}`)
        }
        return remembered
      },
      /**
       * The mapping side table. Guarded on the table's existence because a
       * corpus created before schema 96 has no `memory_verifications`, and a
       * verify run against it must degrade to "nothing mapped" rather than throw
       * inside a maintenance tick nobody is watching.
       */
      /**
       * The mural cue cache. Guarded on the column set because a corpus created
       * before these columns existed must degrade to "no cues" rather than throw
       * from inside a maintenance tick.
       */
      // `identity` is kept in the signature for callers that pass it, but the lookup is
      // by id alone — see the comment on the query below.
      muralCueState: (_identity, ids) => {
        const out = new Map<number, { cue: string | null; hash: string | null; rejectionCount?: number }>()
        if (ids.length === 0) return out
        try {
          const placeholders = ids.map(() => '?').join(',')
          // NO `project_path` filter, deliberately.
          //
          // `memories.id` is unique across the single table, and every caller has already
          // chosen the rows it asks about. Scoping the lookup to one identity silently
          // returned nothing for the rows of DOMAIN PEERS — and the injection path passes
          // exactly that mixed set, because `memory-bridge`'s `peersFor` puts sibling
          // projects in the same pool.
          //
          // Measured 2026-12-02: corpus coverage reached 84.5% (2 103 of 2 488) with a
          // verified 2 103/2 103 hash match, yet `muralCandidates` sat at 14 of 40 for
          // eight hours. Those 14 were this project's rows; the ~26 peer rows in the same
          // recall set reported `cue: null` purely because of this clause.
          const rows = db.prepare(
            'SELECT id, mural_cue, mural_cue_hash, COALESCE(mural_cue_rejection_count, 0) AS rejection_count'
              + ` FROM memories WHERE id IN (${placeholders})`,
          ).all(...ids) as Array<{
            id: number
            mural_cue: string | null
            mural_cue_hash: string | null
            rejection_count: number
          }>
          for (const row of rows) {
            const count = Number(row.rejection_count)
            out.set(Number(row.id), {
              cue: row.mural_cue ?? null,
              hash: row.mural_cue_hash ?? null,
              ...count > 0 ? { rejectionCount: count } : {},
            })
          }
        } catch (error) {
          options.logger.warn(`magic-context memory: muralCueState failed: ${errText(error)}`)
        }
        return out
      },
      setMuralCue: ({ identity, memoryId, cue, contentHash, now }) => {
        try {
          // Column-only: the memory's content is not touched, so no mutation-log
          // row and no epoch bump. A cue is a render cache, not a fact.
          db.prepare(
            'UPDATE memories SET mural_cue = ?, mural_cue_hash = ?, mural_cue_at = ?'
              + ' WHERE project_path = ? AND id = ?',
          ).run(cue, contentHash, now, identity, memoryId)
        } catch (error) {
          options.logger.warn(`magic-context memory: setMuralCue failed: ${errText(error)}`)
        }
      },
      recordCueRejection: ({ identity, memoryId, contentHash }) => {
        try {
          // The hash is written alongside the count so the latch is scoped to the
          // text that failed: an edit changes the hash and releases the row.
          db.prepare(
            'UPDATE memories SET mural_cue_rejection_count = COALESCE(mural_cue_rejection_count, 0) + 1,'
              + ' mural_cue_hash = ?, mural_cue = NULL'
              + ' WHERE project_path = ? AND id = ?',
          ).run(contentHash, identity, memoryId)
        } catch (error) {
          options.logger.warn(`magic-context memory: recordCueRejection failed: ${errText(error)}`)
        }
      },
      recordMemoryMapping: ({ identity, memoryId, files, now, origin }) => {
        if (!tables.has('memory_verifications')) return 0
        try {
          // Sentinel for "this memory has no backing file": an empty string, not
          // NULL — a recorded decision, so the mapper skips it next time.
          const unique = [...new Set(files.filter(file => file.length > 0))].sort()
          const rows = unique.length > 0 ? unique : ['']
          db.exec('BEGIN')
          try {
            db.prepare('DELETE FROM memory_verifications WHERE memory_id = ?').run(memoryId)
            const insert = db.prepare(
              'INSERT INTO memory_verifications(memory_id, file_path, verified_at, mapped_at, mapping_origin)'
                + ' VALUES (?, ?, 0, ?, ?)',
            )
            for (const file of rows) insert.run(memoryId, file, now, origin ?? 'mapper')
            db.exec('COMMIT')
          } catch (error) {
            db.exec('ROLLBACK')
            throw error
          }
          void identity
          return rows.length
        } catch (error) {
          options.logger.warn(`magic-context memory: recordMemoryMapping failed: ${errText(error)}`)
          return 0
        }
      },
      /**
       * Drop every mapping row of this project.
       *
       * A deliberate, whole-project reset rather than a per-row flag: a mapping
       * written by an earlier resolver has no marker saying it is suspect, so the
       * only honest way to use a better resolver is to redo the work.
       */
      clearMemoryMappings: (identity) => {
        if (!tables.has('memory_verifications')) return 0
        try {
          const result = db.prepare(
            'DELETE FROM memory_verifications WHERE memory_id IN (SELECT id FROM memories WHERE project_path = ?)',
          ).run(identity)
          return Number(result.changes)
        } catch (error) {
          options.logger.warn(`magic-context memory: clearMemoryMappings failed: ${errText(error)}`)
          return 0
        }
      },
      recordMemoryVerification: ({ memoryId, now }) => {
        if (!tables.has('memory_verifications')) return 0
        try {
          const result = db.prepare(
            'UPDATE memory_verifications SET verified_at = ?, mapped_at = ? WHERE memory_id = ?',
          ).run(now, now, memoryId)
          return Number(result.changes)
        } catch (error) {
          options.logger.warn(`magic-context memory: recordMemoryVerification failed: ${errText(error)}`)
          return 0
        }
      },
      memoryFileMappings: (identity, ids) => {
        const out = new Map<number, readonly string[]>()
        if (ids.length === 0 || !tables.has('memory_verifications')) return out
        try {
          const placeholders = ids.map(() => '?').join(',')
          const rows = db.prepare(
            'SELECT memory_id, file_path FROM memory_verifications'
              + ` WHERE memory_id IN (${placeholders}) ORDER BY memory_id, file_path`,
          ).all(...ids) as Array<{ memory_id: number; file_path: string }>
          for (const row of rows) {
            const id = Number(row.memory_id)
            const files = out.get(id) ?? []
            // The sentinel is dropped here: callers want "which files", and an
            // empty array already says "none", which is the same answer as
            // file-independent. Keeping '' would make every caller special-case it.
            out.set(id, row.file_path.length === 0 ? files : [...files, row.file_path])
          }
          // A memory whose only row was the sentinel must still appear, so the
          // caller can tell "mapped as independent" from "never mapped".
          for (const row of rows) out.set(Number(row.memory_id), out.get(Number(row.memory_id)) ?? [])
          void identity
        } catch (error) {
          options.logger.warn(`magic-context memory: memoryFileMappings failed: ${errText(error)}`)
        }
        return out
      },
      unmappedMemoryIds: (identity, ids) => {
        if (ids.length === 0 || !tables.has('memory_verifications')) return [...ids]
        try {
          const placeholders = ids.map(() => '?').join(',')
          const rows = db.prepare(
            'SELECT DISTINCT memory_id FROM memory_verifications'
              + ` WHERE memory_id IN (${placeholders})`,
          ).all(...ids) as Array<{ memory_id: number }>
          const mapped = new Set(rows.map(row => Number(row.memory_id)))
          void identity
          return ids.filter(id => !mapped.has(id))
        } catch (error) {
          options.logger.warn(`magic-context memory: unmappedMemoryIds failed: ${errText(error)}`)
          return []
        }
      },
      memoriesTouchedBy: (identity, changedFiles) => {
        if (changedFiles.length === 0 || !tables.has('memory_verifications')) return []
        try {
          const placeholders = changedFiles.map(() => '?').join(',')
          const rows = db.prepare(
            'SELECT DISTINCT memory_id FROM memory_verifications'
              + ` WHERE file_path IN (${placeholders})`,
          ).all(...changedFiles) as Array<{ memory_id: number }>
          void identity
          return rows.map(row => Number(row.memory_id))
        } catch (error) {
          options.logger.warn(`magic-context memory: memoriesTouchedBy failed: ${errText(error)}`)
          return []
        }
      },
      listVectors: (identity, modelId, limit = 500) => {
        if (!tables.has('memory_embeddings')) return []
        if (modelId.length === 0) return []
        try {
          if (corpusFenced) return []
          const rows = db.prepare(
            `SELECT m.id AS id, m.category AS category, m.content AS content,
                    COALESCE(m.importance, 50) AS importance,
                    COALESCE(m.seen_count, 0) AS seenCount,
                    m.created_at AS createdAt,
                    e.embedding AS embedding
               FROM memory_embeddings e INNER JOIN memories m ON m.id = e.memory_id
              WHERE m.project_path = ? AND e.model_id = ?
                AND m.status IN ('active','permanent')
                AND (m.expires_at IS NULL OR m.expires_at > ?)
              ORDER BY m.updated_at DESC, m.id DESC
              LIMIT ?`,
          ).all(identity, modelId, now(), Math.max(1, Math.min(2_000, limit))) as Array<{
            id: number; category: string; content: string; importance: number
            seenCount: number; createdAt: number; embedding: Buffer
          }>
          return rows.map(row => ({
            id: Number(row.id),
            category: String(row.category),
            content: String(row.content),
            importance: Number(row.importance),
            seenCount: Number(row.seenCount),
            createdAt: Number(row.createdAt),
            // node:sqlite hands back a Buffer whose byteOffset may be non-zero,
            // so the view has to be built from the buffer, offset and length —
            // `new Float32Array(buffer)` alone would read the wrong bytes.
            embedding: new Float32Array(
              row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4,
            ),
          }))
        } catch (error) {
          options.logger.warn(`magic-context memory: listVectors failed: ${errText(error)}`)
          return []
        }
      },
      recordCurateSkip: ({ identity, id, contentHash, at }) => {
        try {
          if (corpusFenced) return
          if (!Number.isInteger(id) || id <= 0 || contentHash.length === 0) return
          runImmediate<{ ok: true }>(() => {
            const row = db.prepare(
              'SELECT metadata_json FROM memories WHERE project_path = ? AND id = ?',
            ).get(identity, id) as { metadata_json?: string | null } | undefined
            if (row === undefined) return { ok: true }
            db.prepare('UPDATE memories SET metadata_json = ? WHERE project_path = ? AND id = ?')
              .run(mergeCurateSkipMetadata(row.metadata_json ?? null, contentHash, at), identity, id)
            return { ok: true }
          })
        } catch (error) {
          options.logger.warn(`magic-context memory: recordCurateSkip failed: ${errText(error)}`)
        }
      },
      curateSkipHashes: (identity, ids) => {
        const remembered = new Map<number, string>()
        if (ids.length === 0) return remembered
        try {
          const placeholders = ids.map(() => '?').join(',')
          const rows = db.prepare(
            `SELECT id, metadata_json FROM memories WHERE project_path = ? AND id IN (${placeholders})`,
          ).all(identity, ...ids) as Array<{ id: number; metadata_json?: string | null }>
          for (const row of rows) {
            const hash = parseCurateSkipHash(row.metadata_json ?? null)
            if (hash !== undefined) remembered.set(Number(row.id), hash)
          }
        } catch (error) {
          options.logger.warn(`magic-context memory: curateSkipHashes failed: ${errText(error)}`)
        }
        return remembered
      },
      close: () => db.close(),
    }
  } catch (error) {
    try {
      db.close()
    } catch {
      /* best effort */
    }
    return unavailable(`probe failed (${errText(error)})`)
  }
}
