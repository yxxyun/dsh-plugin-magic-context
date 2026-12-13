/**
 * Handlers for the background tasks this build can actually finish.
 *
 * Two shapes live here, and the difference is what a host without a tool loop
 * can and cannot do:
 *
 * - `promote-primers` — pure database work. No model, no budget, no prompt.
 * - `classify-memories` — one no-tool completion plus host-side apply. The host
 *   reads the rows and writes the scores; the model only judges.
 *
 * Phases 3..5 add their handlers here. The runner never learns what a task does:
 * it hands over a project, a clock and a token ceiling, and reads back a verdict.
 */

import type { DreamTaskHandler, DreamTaskResult } from '../core/dream-runner.ts'

/**
 * An environmental skip (no LLM route yet, project root not registered yet)
 * retries on this cadence instead of waiting out the task's whole cron period.
 * Both conditions are resolved by the next conversation step, so a five-minute
 * retry is the difference between "ran an hour late" and "lost a day" —
 * measured 2026-11-17: a remount left verify and index-commits skipped, and each
 * skip pushed them to the next day.
 */
const PRECONDITION_RETRY_MS = 5 * 60_000
import { runClassifyTick, type ClassifyLlm } from '../core/classify-memories.ts'
import { runVerifyTick, type VerifyLlm } from '../core/verify-memories.ts'
import { runToolLoop, type ToolLoopTools } from '../core/tool-loop.ts'
import { compareMemoryPriority } from '../core/memory-budget.ts'
import { batchSizeForStreak } from '../core/refusal-signal.ts'

/** Refusals before a curate decision is left alone; upstream's number (`ctx_memory` tools). */
const CURATE_LEAVE_ALONE_AFTER = 3
import { scoreMemory } from '../core/memory-scoring.ts'
import { makeDomainResolver } from './memory-lane.ts'
import { runMapMemoriesTick } from '../core/map-memories.ts'
import { openRepoFileIndexes } from '../core/repo-files.ts'
import { runCompressCuesTick, type CompressCuesLlm } from '../core/compress-cues.ts'
import { runRefreshPrimersTick, type RefreshPrimersLlm } from '../core/refresh-primers.ts'
import { runMaintainDocsTick, type MaintainDocsLlm } from '../core/maintain-docs.ts'
import { runCurateTick, type CurateLlm } from '../core/curate-memories.ts'
import { archiveExpiredMemories } from '../core/expire-memories.ts'
import { runSmartNoteTick } from './smart-notes.ts'
import type { ProfileWriter } from '../core/profile-write.ts'
import { PROFILE_REVIEW_META_KEY, runProfileReview, type ProfileReviewLlm } from '../core/profile-review.ts'
import type { VectorBackfillOutcome } from '../core/vector-backfill.ts'
import { memorySample } from '../core/maintenance.ts'
import { runRetrospectiveTick, type RetrospectiveLlm } from '../core/retrospective.ts'
import type { AdapterStores } from '../core/stores.ts'
import { DEFAULT_DREAM_CONFIG, type DreamRuntimeConfig } from './dream-config.ts'
import type { Journal } from '../core/journal.ts'
import type { MemoryWriter } from '../core/memory-write.ts'

/**
 * The primer promotion entry point, as the memory lane already exposes it.
 *
 * Typed structurally rather than by importing the lane, so this module stays
 * testable without a database: a test passes a fake that records its calls.
 * `undefined` return means the memory store could not be opened, which is a
 * skip — not a failure — because the next tick retries.
 */
export type PromotePrimers = (input: {
  readonly projectPath: string
}) => Promise<{
  readonly created: readonly number[]
  readonly refreshed: readonly number[]
  /** Candidates in the age window. */
  readonly candidates: number
  /** Of those, how many had no vector to cluster with. */
  readonly withoutVector: number
  /** Vectors filled in by this run. */
  readonly embedded: number
} | undefined>

/** Everything `classify-memories` needs, all of it optional so a host without a
 *  model route simply skips the task instead of failing it. */
export interface ClassifyHandlerDeps {
  readonly writer?: MemoryWriter
  readonly llm?: ClassifyLlm
  /**
   * The route to use, resolved PER RUN rather than captured at mount.
   *
   * The background lane follows the main conversation's latest route, and that
   * changes during the process's life (model switch, provider failover). A
   * captured route would pin the task to whatever was configured at boot — which
   * is how a "nightly" task silently stops working after a model change.
   */
  readonly route?: () => { readonly provider: string; readonly model: string } | undefined
  readonly journal?: Journal
  /** Stamped on the LLM request; there is no live session behind a dream run. */
  readonly sessionId?: string
  /** A score older than this is re-ranked. */
  readonly staleAfterMs?: number
  readonly batchSize?: number
  /**
   * Live tunables, resolved PER RUN.
   *
   * Preferred over the fixed fields above, which exist for tests. A settings
   * commit mutates the volatile reference without remounting the fiber, so a
   * value read at mount would ignore the edit until the next restart.
   */
  readonly config?: () => DreamRuntimeConfig
}

export interface VerifyHandlerDeps {
  readonly writer?: MemoryWriter
  readonly llm?: VerifyLlm
  readonly route?: () => { readonly provider: string; readonly model: string } | undefined
  readonly journal?: Journal
  readonly sessionId?: string
  /**
   * The project's directory on disk, for the file-evidence index.
   *
   * Resolved per run from the identity, because the identity is a hash: a task
   * that reads files must be handed the path that produced it, and only the
   * pre-step ever holds both. Undefined means "this identity was registered
   * without a root", which is a skip — the task cannot read anything.
   */
  readonly projectRootOf?: (identity: string) => string | undefined
  readonly batchSize?: number
  /** Additional trees to search for cited files (see `config.dream.verifyExtraRoots`). */
  readonly extraRoots?: readonly string[]
  /** Live tunables, resolved per run — see `ClassifyHandlerDeps.config`. */
  readonly config?: () => DreamRuntimeConfig
  /**
   * Read-only tools for the verify lane, when the host exposes them.
   *
   * A function, not a value: the service may mount after this seam is built, and
   * a captured `undefined` would keep the lane in paste mode forever. Undefined
   * at call time ⇒ paste mode, which still works — it just pays for every cited
   * file instead of the ones the model asks about.
   */
  readonly tools?: () => ToolLoopTools | undefined
  /**
   * One model turn on the host's own agent loop.
   *
   * Preferred over `tools`, which drives a hand-assembled request: see
   * `src/dsh/host-turn.ts` for the six contract corrections that still left the follow-up
   * rejected. Either may be absent; `verify` falls back and then to pasted evidence.
   */
  readonly hostTurn?: (request: {
    readonly prompt: string
    readonly allowTools: readonly string[]
    readonly timeoutMs: number
    readonly route?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string }
  }) => Promise<{
    readonly text: string
    readonly report: {
      readonly sessionId: string
      readonly stages: readonly string[]
      readonly allowedTools: readonly string[]
      readonly events: number
      readonly assistantMessages: number
      readonly readback?: string
      readonly route?: string
      readonly error?: string
    }
  }>
  /** The read-only tool names this build will let a maintenance turn use. */
  readonly readOnlyToolNames?: readonly string[]
  /**
   * The adapter store, for the broad cycle watermark.
   *
   * `verify-broad` needs one fact that is neither in the memory corpus nor on
   * disk: since when has the current sweep been running. That lives on the
   * schedule row, which only the store can read.
   */
  readonly stores?: AdapterStores
}

export interface CurateHandlerDeps {
  readonly writer?: MemoryWriter
  readonly llm?: CurateLlm
  readonly route?: () => { readonly provider: string; readonly model: string } | undefined
  readonly journal?: Journal
  readonly sessionId?: string
  /**
   * The embedding space to compare in, resolved PER RUN.
   *
   * The dominant space changes when the corpus is re-embedded (a backfill under
   * a new model), and a captured id would silently compare nothing afterwards —
   * `listVectors` returns rows for the id it is given, so a stale id reads as an
   * empty pool rather than as an error.
   */
  readonly embeddingSpace?: () => string | undefined
  /** Default true. Only an explicit false lets the task write. */
  readonly dryRun?: boolean
  readonly similarityFloor?: number
  readonly maxPairs?: number
  /** Live tunables, resolved per run — see `ClassifyHandlerDeps.config`. */
  readonly config?: () => DreamRuntimeConfig
}

export interface RetrospectiveHandlerDeps {
  readonly stores?: AdapterStores
  readonly llm?: RetrospectiveLlm
  readonly route?: () => { readonly provider: string; readonly model: string } | undefined
  readonly journal?: Journal
  readonly sessionId?: string
  readonly windowMs?: number
  /** Default true. False reports the summary without persisting a note. */
  readonly writeNote?: boolean
  /** Live tunables, resolved per run — see `ClassifyHandlerDeps.config`. */
  readonly config?: () => DreamRuntimeConfig
}

export interface DreamHandlerDeps {
  readonly promotePrimers?: PromotePrimers
  readonly classify?: ClassifyHandlerDeps
  readonly verify?: VerifyHandlerDeps
  readonly curate?: CurateHandlerDeps
  readonly retrospective?: RetrospectiveHandlerDeps
  /** Smart-note evaluation (host-only: a note carries a declarative condition). */
  readonly smartNotes?: SmartNotesHandlerDeps
  /** User-memory promotion review (upstream's `review-user-memories`). */
  readonly reviewUserMemories?: ReviewUserMemoriesHandlerDeps
  /**
   * The three lanes with no upstream task equivalent, moved off the fixed-interval
   * sweep: machine-domain auto-staging, vector backfill, and the commit index.
   *
   * Upstream runs the last two from session hooks (auto-embed) and has no
   * auto-staging at all; this adapter has no equivalent hook points, so they
   * become tasks rather than a second scheduler.
   */
  readonly housekeeping?: HousekeepingHandlerDeps
}

/**
 * The primer side table, as far as this handler is concerned.
 *
 * A narrow port rather than the whole `primer-store` module: the handler needs
 * to list, answer and (optionally) locate, and nothing else. Keeping it this
 * small is what lets `refresh-primers` be tested against a three-method object.
 */
export interface PrimerStorePort {
  activePrimers(projectPath: string): readonly import('../core/primer-store.ts').Primer[]
  updateAnswer(primerId: number, answer: string, now: number): void
  /**
   * Orientation text for a primer, if the host can find any.
   *
   * Absent means the lane answers closed-book — which the prompt states — so a
   * host without session search still refreshes, just with less context.
   */
  orientationOf?: (primer: import('../core/primer-store.ts').Primer) => Promise<string>
}

export interface HousekeepingHandlerDeps {
  readonly stores: AdapterStores
  readonly journal?: Journal
  readonly writer?: { readonly dbPath: string }
  /**
   * The full memory writer, when the memory lane is up.
   *
   * Distinct from `writer` above, which only carries `dbPath` for the lanes that
   * read the file directly. `map-memories` has to WRITE mapping rows, so it needs
   * the real contract — and it must be absent, not faked, when the lane is down,
   * so the task reports "no memory corpus" instead of a silent zero.
   */
  readonly memoryWriter?: MemoryWriter
  /**
   * The primer side table, resolved per run.
   *
   * A function for the same reason `memoryWriter` is resolved late: the memory
   * lane mounts after the seam is built, and a captured `undefined` would keep
   * the lane reporting "no primer store" forever.
   */
  readonly primerStore?: () => PrimerStorePort | undefined
  /**
   * The recall scorer the injection path uses, resolved per run.
   *
   * `compress-cues` must cue the rows recall will actually render, and recall keeps a
   * `scoreMemory`-ordered prefix (`memory-bridge.ts` `pick()`). Sharing this accessor —
   * rather than re-deriving a config — is what keeps the two lanes on one ordering.
   * Absent on a host whose memory lane is down: the cue queue then stays id-ordered.
   */
  readonly memoryScoring?: (identity: string) => {
    readonly config: { readonly enabled: boolean; readonly archiveThreshold: number }
    readonly statsById: ReadonlyMap<number, { readonly hits: number; readonly lastHitAt?: number; readonly localArchived?: boolean }>
  }
  /**
   * Doc files `maintain-docs` should consider.
   *
   * Defaults to upstream's two names inside the task. Overridable because those
   * names encode one project's convention, and a lane that can only ever report
   * `no-docs` is indistinguishable from one that is broken.
   */
  /**
   * Every project root this host knows about.
   *
   * Used instead of a hand-configured list. A memory written in one project can
   * cite another project's files — measured 2026-11-29, a conversation-directory
   * project had all 16 of its memories citing this plugin's repository — and the
   * host already persists each project's root (`meta` key `dream.root.*`). Asking
   * a person to retype what the database already holds is a configuration step
   * that only ever gets forgotten.
   */
  readonly knownRoots?: () => readonly string[]
  /** Doc files `maintain-docs` should consider (defaults to upstream's two names). */
  readonly docFiles?: readonly string[]
  /**
   * Live tunables, resolved per run.
   *
   * Present so a handler can read `verifyExtraRoots` without the caller having to
   * duplicate the config into each lane: `verify` and `map-memories` must agree on
   * where a cited file can live, and they agree by reading the same field.
   */
  readonly config?: () => DreamRuntimeConfig
  /**
   * Files changed since the docs were last edited.
   *
   * Injected rather than computed here: whether this project can answer at all
   * depends on git, and the task treats "cannot answer" as a normal state
   * (closed-book) rather than a failure.
   */
  readonly changedSince?: (projectRoot: string, docPaths: readonly string[]) => Promise<{
    readonly files: readonly string[]
    readonly unavailable?: string
  }>
  readonly llm?: { readonly stream: unknown }
  readonly route?: () => { readonly provider: string; readonly model: string } | undefined
  readonly autoStageEnabled?: () => boolean
  readonly vectorBackfill?: (limit: number, journal: Journal) => Promise<VectorBackfillOutcome | undefined>
  readonly vectorBackfillEnabled?: () => boolean
  readonly vectorBackfillLimit?: () => number
  readonly indexCommits?: (input: {
    readonly projectPath: string
    readonly readLimit: number
    readonly embedLimit: number
  }) => Promise<{ read: number; inserted: number; updated: number; embedded: number; failure?: string } | undefined>
  readonly indexCommitsEnabled?: () => boolean
  /** Wall-clock budget for one `git log` read (default 20s); injectable for tests. */
  readonly indexCommitsTimeoutMs?: number
  readonly projectRootOf?: (identity: string) => string | undefined
  /**
   * `auto-stage-global`: where a gated candidate is published.
   *
   * Present → staging publishes immediately (upstream's shape: no approval
   * card). Absent → candidates stay pending, the old behaviour.
   */
  readonly domainWriter?: {
    publishDomainMemory(input: {
      readonly identity: string
      readonly category: string
      readonly content: string
      readonly importance?: number
    }): { readonly ok: true; readonly id: number; readonly created: boolean; readonly revived?: boolean }
      | { readonly ok: false; readonly detail: string }
    countDomainMemories(identity: string): number
  }
  /** `prune-journal`: the store call that does the DELETE. */
  readonly pruneJournal?: (cutoff: number) => number
  /**
   * `prune-journal`: drain the pending-drop queue. Rows landed or retired by the
   * old append-only code are removed unconditionally; unlanded rows older than
   * the cutoff go too, because a finished session can never land them.
   */
  readonly prunePendingDrops?: (cutoff: number) => number
  /**
   * `prune-journal`: delete queued drops whose session directory is gone.
   *
   * Separate from {@link prunePendingDrops} because the trigger is different —
   * upstream cascades on session deletion, and the time window is only the
   * fallback for rows no scan can attribute. Returns rows removed; absent when
   * the build has no store wired, in which case the time window still applies.
   */
  readonly sweepOrphanedDrops?: () => number
  /** `prune-journal`: retention window in days, live-read from config. */
  readonly journalRetentionDays?: () => number
}

export interface ReviewUserMemoriesHandlerDeps {
  readonly profileWriter?: ProfileWriter
  readonly stores: AdapterStores
  readonly journal?: Journal
  readonly llm?: ProfileReviewLlm
  readonly route?: () => { readonly provider: string; readonly model: string } | undefined
  /** Candidates per call; see `PROFILE_REVIEW_BATCH` for why the default is small. */
  readonly config?: () => DreamRuntimeConfig
}

export interface SmartNotesHandlerDeps {
  readonly stores: Parameters<typeof runSmartNoteTick>[0]['stores']
  /** A build without a journal still evaluates notes; it just cannot report. */
  readonly journal?: Journal
}

/** Two weeks: long enough that a normal project's ranking stays stable, short
 *  enough that a pool which doubled gets re-ranked within a month. */
export const DEFAULT_CLASSIFY_STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1000

/**
 * `promote-primers`: cluster recurring questions into primers.
 *
 * The work is idempotent — running it twice on the same data refreshes the same
 * primers rather than creating duplicates — which is exactly why it is the task
 * that runs on a default schedule while the others ship disabled.
 */
export function buildPromotePrimersHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const promote = deps.promotePrimers
    if (promote === undefined) {
      return {
        status: 'skipped',
        summary: 'the memory store is not available in this build',
      }
    }
    const outcome = await promote({ projectPath: context.projectPath })
    if (outcome === undefined) {
      return {
        status: 'skipped',
        summary: 'the memory store could not be opened; retrying on the next tick',
      }
    }
    const changed = outcome.created.length + outcome.refreshed.length
    // `itemsProcessed` counts TARGETS (primers touched), `itemsChanged` counts
    // the subset that mutated state. They differ when a cluster was already
    // eligible and only its support moved — worth seeing separately in a
    // dashboard, and the distinction is free here.
    return {
      status: 'ok',
      itemsProcessed: changed,
      itemsChanged: outcome.created.length,
      tokensUsed: 0,
      summary: outcome.created.length === 0 && outcome.refreshed.length === 0
        // Says WHICH reason, not just "nothing happened". A pool with no vectors
        // cannot cluster no matter how often a question recurs, and for three
        // months this line named the wrong one.
        ? `no primer: ${String(outcome.candidates)} candidates, `
          + `${String(outcome.withoutVector)} without a vector, ${String(outcome.embedded)} embedded this run`
        : `created ${String(outcome.created.length)}, refreshed ${String(outcome.refreshed.length)}, `
          + `${String(outcome.embedded)} embedded`,
    }
  }
}

/**
 * `classify-memories`: re-rank the importance of memories whose score went stale.
 *
 * The task reports `skipped` — never `failed` — when a precondition is missing
 * (no route, no writer, read-only corpus). Those are this host's configuration,
 * not a bug in the run, and marking them failed would drive the failure backoff
 * for a condition that cannot improve by retrying sooner.
 */
export function buildClassifyHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    // Every early return states its zero cost explicitly rather than omitting
    // the fields. The runner treats a 0 budget as a real ceiling (any reported
    // token fails the run), so "spent nothing" must be a declaration, not an
    // absence the runner has to infer.
    const skip = (summary: string, retryInMs?: number): DreamTaskResult => ({
      status: 'skipped',
      itemsProcessed: 0,
      itemsChanged: 0,
      tokensUsed: 0,
      summary,
      ...retryInMs === undefined ? {} : { retryInMs },
    })
    const classify = deps.classify
    if (classify === undefined || classify.writer === undefined || classify.llm === undefined) {
      return skip('the memory writer or llm seam is unavailable in this build')
    }
    if (classify.journal === undefined) {
      return skip('no journal to report a classify run through')
    }
    const route = classify.route?.()
    if (route === undefined) {
      // No route means no model to ask, and no session to inherit one from.
      return skip('no llm route is known yet (no conversation has run in this process)', PRECONDITION_RETRY_MS)
    }
    const cfg = classify.config?.()
    // Already-scored rows, for calibration. Read from the same pool the task
    // draws its batch from, so the examples are the distribution the scores have
    // actually settled into rather than a snapshot from another era.
    const scoredRows = classify.writer === undefined
      ? undefined
      : (() => {
        const all = classify.writer.listMemories(context.projectPath, { now: context.now, limit: 200 })
        // Prefer rows that were actually calibrated (`classifiedAt !== null`) so
        // uncalibrated agent writes (e.g. 1-10 values) and default-50 historian
        // rows do not pollute the calibration anchors.
        const calibrated = all.filter(row => row.classifiedAt !== null && typeof row.importance === 'number' && row.importance > 0)
        const source = calibrated.length > 0
          ? calibrated
          : all.filter(row => typeof row.importance === 'number' && row.importance > 0)
        return source.map(row => ({ id: row.id, content: row.content, importance: row.importance as number }))
      })()
    const outcome = await runClassifyTick({
      writer: classify.writer,
      identity: context.projectPath,
      llm: classify.llm,
      route,
      sessionId: classify.sessionId ?? 'mc-dreamer',
      journal: classify.journal,
      now: () => context.now,
      staleAfterMs: cfg?.classifyStaleAfterMs ?? classify.staleAfterMs ?? DEFAULT_CLASSIFY_STALE_AFTER_MS,
      ...(cfg?.classifyBatchSize ?? classify.batchSize) === undefined
        ? {}
        : { batchSize: (cfg?.classifyBatchSize ?? classify.batchSize) as number },
      // Calibration examples: this project's own already-scored rows. Reading them
      // from the same store the run writes to means the anchors always reflect the
      // distribution the scores have actually settled into, not a snapshot.
      ...scoredRows === undefined ? {} : { anchorPool: scoredRows },
    })
    const summary = outcome.reason === undefined
      ? `scored ${String(outcome.scored)} of ${String(outcome.scanned)} (${String(outcome.stale)} stale)`
      : `no scores banked: ${outcome.reason}`
    return {
      status: outcome.reason === 'llm-failed' || outcome.reason === 'parse-failed' ? 'failed' : 'ok',
      itemsProcessed: outcome.scanned,
      itemsChanged: outcome.scored,
      tokensUsed: outcome.tokensUsed,
      summary,
      ...outcome.reason === 'llm-failed' || outcome.reason === 'parse-failed'
        ? { error: outcome.reason }
        : {},
    }
  }
}

/**
 * `verify`: check memories against the files they cite.
 *
 * Distinct from the maintenance sweep's verify, which judges from text alone:
 * this one reads the files first and reports `skipped` — not `failed` — when it
 * cannot (no route, no project root). A missing root is a registration gap, and
 * retrying it sooner does not close it.
 */
export function buildVerifyHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const skip = (summary: string, retryInMs?: number): DreamTaskResult => ({
      status: 'skipped',
      itemsProcessed: 0,
      itemsChanged: 0,
      tokensUsed: 0,
      summary,
      ...retryInMs === undefined ? {} : { retryInMs },
    })
    const verify = deps.verify
    if (verify === undefined || verify.writer === undefined || verify.llm === undefined) {
      return skip('the memory writer or llm seam is unavailable in this build')
    }
    if (verify.journal === undefined) return skip('no journal to report a verify run through')
    const route = verify.route?.()
    if (route === undefined) return skip('no llm route is known yet (no conversation has run in this process)', PRECONDITION_RETRY_MS)
    const projectRoot = verify.projectRootOf?.(context.projectPath)
    if (projectRoot === undefined) {
      // Without a directory there is no index, and without an index every
      // reference would read as missing — a verdict assembled from a missing
      // measurement is worse than no verdict.
      return skip('no directory is registered for this project, so files cannot be read', PRECONDITION_RETRY_MS)
    }
    const cfg = verify.config?.()
    const verifyBatch = cfg?.verifyBatchSize ?? verify.batchSize
    // Live roots win: the whole point of the getter is that a settings edit
    // applies to the NEXT run. An explicitly empty live list means "search only
    // the project root", so it must not fall back to the fixed field.
    const verifyRoots = cfg === undefined ? verify.extraRoots : cfg.verifyExtraRoots
    // `verify-broad` shares this handler and differs only in selection: the gate
    // ignores what moved and walks the pool, oldest-verified first, bounded by a
    // watermark that persists across ticks so the tail is eventually reached.
    const broad = context.task === 'verify-broad'
    const cycleStartAt = broad
      ? verify.stores?.broadCycleStartAt(context.projectPath, context.now)
      : undefined
    const outcome = await runVerifyTick({
      writer: verify.writer,
      identity: context.projectPath,
      projectRoot,
      llm: verify.llm,
      route,
      sessionId: verify.sessionId ?? 'mc-dreamer',
      journal: verify.journal,
      now: () => context.now,
      ...(verifyBatch ?? 0) === 0 ? {} : { batchSize: verifyBatch as number },
      ...(verifyRoots === undefined || verifyRoots.length === 0 ? {} : { extraRoots: verifyRoots }),
      ...verify.tools === undefined ? {} : (() => {
        const tools = verify.tools()
        return tools === undefined ? {} : { tools }
      })(),
      ...verify.hostTurn === undefined ? {} : { hostTurn: verify.hostTurn },
      ...verify.readOnlyToolNames === undefined ? {} : { readOnlyToolNames: verify.readOnlyToolNames },
      ...broad ? { forceBroad: true, ...cycleStartAt === undefined ? {} : { broadCycleStartAt: cycleStartAt } } : {},
    })
    // A broad cycle whose pool is exhausted closes, so the next one starts fresh
    // rather than re-walking rows it just visited.
    if (broad && outcome.reason === 'empty-pool' && cycleStartAt !== undefined) {
      verify.stores?.clearBroadCycleStart(context.projectPath)
    }
    const failed = outcome.reason === 'llm-failed' || outcome.reason === 'parse-failed'
    const changed = outcome.verified + outcome.updated + outcome.archived + outcome.skipped
    return {
      status: failed ? 'failed' : 'ok',
      itemsProcessed: outcome.scanned,
      itemsChanged: changed,
      tokensUsed: outcome.tokensUsed,
      summary: outcome.reason === undefined
        ? `${String(outcome.verified)} verified, ${String(outcome.updated)} rewritten, `
          + `${String(outcome.archived)} archived, ${String(outcome.skipped)} skipped `
          + `(${String(outcome.referencesFound)} refs found, ${String(outcome.referencesMissing)} missing, `
          + `${String(outcome.referencesUnreadable)} cited lines gone)`
        : `nothing applied: ${outcome.reason}`,
      ...failed ? { error: outcome.reason } : {},
    }
  }
}

/**
 * `curate`: consolidate memories that say the same thing.
 *
 * Dry run unless the config explicitly says otherwise. The task is `skipped`
 * when it cannot start (no space, no route), `failed` only when a call it made
 * came back broken — the same split as the other model-backed tasks.
 */
export function buildCurateHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const skip = (summary: string, retryInMs?: number): DreamTaskResult => ({
      status: 'skipped',
      itemsProcessed: 0,
      itemsChanged: 0,
      tokensUsed: 0,
      summary,
      ...retryInMs === undefined ? {} : { retryInMs },
    })
    const curate = deps.curate
    if (curate === undefined || curate.writer === undefined) {
      return skip('the memory writer is unavailable in this build')
    }
    // TTL expiry runs FIRST, inside this task and its lease, exactly where
    // upstream puts it ("Curate owns the TTL lifecycle transition"). An expired
    // row and a merged-away row are the same write — archive through the contract
    // action with a reason — so they belong to one lane holding one lease rather
    // than to a fixed-interval tick racing this one.
    //
    // It runs BEFORE the model checks on purpose: expiry needs no route, no
    // prompt and no tokens. Gating it behind `llm` meant a profile with no route
    // never expired anything, which is how rows outlive their TTL forever.
    const expiry = archiveExpiredMemories(curate.writer, context.projectPath, context.now)
    if (expiry.archived > 0) {
      curate.journal?.info('dream-curate', `curate: archived ${String(expiry.archived)} expired memories (ttl)`, {
        candidates: expiry.candidates,
        archived: expiry.archived,
      })
    }
    if (curate.llm === undefined || curate.journal === undefined) {
      // Consolidation needs the model; expiry already happened. Reporting the
      // work that DID run is more honest than a bare skip.
      return {
        status: 'ok',
        itemsProcessed: expiry.candidates,
        itemsChanged: expiry.archived,
        tokensUsed: 0,
        summary: expiry.archived === 0
          ? 'consolidation unavailable (no llm seam); nothing had expired'
          : `consolidation unavailable (no llm seam); ${String(expiry.archived)} expired by TTL`,
      }
    }
    const route = curate.route?.()
    if (route === undefined) return skip('no llm route is known yet (no conversation has run in this process)', PRECONDITION_RETRY_MS)
    const modelId = curate.embeddingSpace?.()
    if (modelId === undefined) {
      // No shared embedding space means no pair can be scored; falling back to
      // text matching would find nothing (dedup already refused exact matches).
      return skip('no embedding space is available, so no pair can be compared')
    }
    const cfg = curate.config?.()
    // `dryRun` stays true unless something explicitly said otherwise, and the
    // live value is consulted first: a settings edit that turns writing ON must
    // take effect on the next run, and one that turns it OFF must take effect
    // immediately — the reverse (a stale snapshot keeping writes enabled) is the
    // failure that matters.
    const dryRun = cfg === undefined ? curate.dryRun !== false : cfg.curateDryRun
    // Cross-run refusal memory: a row the gate has refused three times is not offered
    // again until its content changes, and a decision that lands clears the count.
    // Upstream spells the rule out in the tool's reply ("left as it is for this run;
    // do not try it again"); here it is a table, because this adapter applies decisions
    // itself instead of handing the model a mutating tool.
    const refusals = deps.housekeeping?.stores?.listCurateRefusals(context.projectPath)
      ?? new Map<number, { reason: string; count: number }>()
    const leaveAlone = new Set(
      [...refusals].filter(([, entry]) => entry.count >= CURATE_LEAVE_ALONE_AFTER).map(([id]) => id),
    )
    if (leaveAlone.size > 0) {
      deps.housekeeping?.journal?.info(
        'dream-curate',
        `curate: ${String(leaveAlone.size)} memory(ies) left alone after ${String(CURATE_LEAVE_ALONE_AFTER)} refusals`,
        { leaveAlone: [...leaveAlone] },
      )
    }
    // Which category this run takes. Upstream keeps `{curate: {cursor}}` in the
    // task state (`curate-category-rotation.ts`); here it rides the main store's
    // meta row, keyed by project identity so each project rotates on its own.
    const cursorKey = `curate.cursor.${context.projectPath}`
    const storedCursor = deps.housekeeping?.stores?.getMeta(cursorKey)
    const categoryCursor = storedCursor === undefined ? 0 : Number.parseInt(storedCursor, 10)
    const outcome = await runCurateTick({
      writer: curate.writer,
      identity: context.projectPath,
      leaveAlone,
      categoryCursor: Number.isFinite(categoryCursor) ? categoryCursor : 0,
      ...deps.housekeeping?.stores === undefined ? {} : {
        onCategoryTurn: (_category: string, nextCursor: number) => {
          deps.housekeeping?.stores?.setMeta(cursorKey, String(nextCursor))
        },
      },
      ...deps.housekeeping?.stores === undefined ? {} : {
        recordRefusal: (memoryId: number, reason: string) =>
          deps.housekeeping?.stores?.recordCurateRefusal(context.projectPath, memoryId, reason, context.now) ?? 1,
        clearRefusal: (memoryId: number) =>
          deps.housekeeping?.stores?.clearCurateRefusal(context.projectPath, memoryId),
      },
      llm: curate.llm,
      route,
      modelId,
      sessionId: curate.sessionId ?? 'mc-dreamer',
      journal: curate.journal,
      now: () => context.now,
      dryRun,
      ...(cfg?.curateSimilarityFloor ?? curate.similarityFloor) === undefined
        ? {}
        : { similarityFloor: (cfg?.curateSimilarityFloor ?? curate.similarityFloor) as number },
      ...(cfg?.curateMaxPairs ?? curate.maxPairs) === undefined
        ? {}
        : { maxPairs: (cfg?.curateMaxPairs ?? curate.maxPairs) as number },
    })
    const failed = outcome.reason === 'llm-failed' || outcome.reason === 'parse-failed'
    // Expiry is not a dry run: a lapsed TTL is not a judgement call, and upstream
    // archives it regardless of what the merge pass decides. Counted separately
    // so the dashboard does not attribute it to consolidation.
    const changed = outcome.merged + outcome.archived + expiry.archived
    const mode = outcome.dryRun ? 'dry run' : 'applied'
    return {
      status: failed ? 'failed' : 'ok',
      itemsProcessed: outcome.asked,
      // In a dry run nothing was written, so `itemsChanged` reports 0 while the
      // summary still names what WOULD change: a dashboard reading only the
      // counter must not show writes that never happened.
      itemsChanged: outcome.dryRun ? 0 : changed,
      tokensUsed: outcome.tokensUsed,
      summary: outcome.reason === undefined
        ? `${mode}: ${String(outcome.merged)} merge, ${String(outcome.archived)} archive, `
          + `${String(outcome.kept)} keep, ${String(outcome.skipped)} skip, ${String(outcome.refused)} refused `
          + `(${String(outcome.candidates)} candidate pairs)`
          + (expiry.archived === 0 ? '' : `; ${String(expiry.archived)} expired by TTL`)
        : `nothing decided: ${outcome.reason}`,
      ...failed ? { error: outcome.reason } : {},
    }
  }
}

/**
 * `retrospective`: explain the week's friction and leave a note.
 *
 * Never `failed` for missing preconditions (no route, no stores): those are this
 * host's configuration. A quiet window is `ok` with zero changes — that IS the
 * finding, and paying a model to say so would be the task inventing work.
 */
export function buildRetrospectiveHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const skip = (summary: string, retryInMs?: number): DreamTaskResult => ({
      status: 'skipped',
      itemsProcessed: 0,
      itemsChanged: 0,
      tokensUsed: 0,
      summary,
      ...retryInMs === undefined ? {} : { retryInMs },
    })
    const retro = deps.retrospective
    if (retro === undefined || retro.stores === undefined || retro.llm === undefined) {
      return skip('the adapter store or llm seam is unavailable in this build')
    }
    if (retro.journal === undefined) return skip('no journal to report a retrospective through')
    const route = retro.route?.()
    if (route === undefined) return skip('no llm route is known yet (no conversation has run in this process)', PRECONDITION_RETRY_MS)
    const cfg = retro.config?.()
    const outcome = await runRetrospectiveTick({
      stores: retro.stores,
      identity: context.projectPath,
      llm: retro.llm,
      route,
      sessionId: retro.sessionId ?? 'mc-dreamer',
      journal: retro.journal,
      now: () => context.now,
      ...(cfg?.retrospectiveWindowMs ?? retro.windowMs) === undefined
        ? {}
        : { windowMs: (cfg?.retrospectiveWindowMs ?? retro.windowMs) as number },
      ...retro.writeNote === undefined ? {} : { writeNote: retro.writeNote },
    })
    const failed = outcome.reason === 'llm-failed'
    return {
      status: failed ? 'failed' : 'ok',
      itemsProcessed: outcome.signals,
      itemsChanged: outcome.noteId === undefined ? 0 : 1,
      tokensUsed: outcome.tokensUsed,
      summary: outcome.reason === undefined
        ? `${String(outcome.signals)} friction signals over ${String(outcome.rows)} journal rows; `
          + (outcome.noteId === undefined ? 'no note written' : `note #${String(outcome.noteId)}`)
        : outcome.reason === 'no-friction'
          ? `nothing went wrong in ${String(outcome.rows)} journal rows`
          : `no retrospective: ${outcome.reason}`,
      ...failed ? { error: outcome.reason } : {},
    }
  }
}

/** Every handler this build provides, keyed by registry task name. */
/**
 * `evaluate-smart-notes`: wake the notes whose declarative condition now holds.
 *
 * Host-only and cheap: the condition is a stored predicate (file-exists,
 * git-head, http-status, …), so evaluation is filesystem/git/http work in this
 * process with no prompt and no tokens. Upstream runs this as its own scheduled
 * task; here it used to be the last step of the maintenance sweep, which tied a
 * note's wake-up to a cadence it has no relationship with.
 *
 * A note that cannot be evaluated is counted as failed inside the tick and left
 * for the next run — the tick never throws.
 */
export function buildEvaluateSmartNotesHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const seam = deps.smartNotes
    if (seam === undefined) {
      return { status: 'skipped', summary: 'smart-note evaluation is not wired in this build' }
    }
    const outcome = await runSmartNoteTick({
      stores: seam.stores,
      journal: seam.journal,
      now: () => context.now,
      limit: 5,
    })
    return {
      status: 'ok',
      itemsProcessed: outcome.checked,
      itemsChanged: outcome.woken.length,
      tokensUsed: 0,
      summary: outcome.checked === 0
        ? 'no smart note was due'
        : `checked ${String(outcome.checked)}, woke ${String(outcome.woken.length)}`
          + (outcome.failed.length === 0 ? '' : `, failed ${String(outcome.failed.length)}`),
    }
  }
}

/**
 * `review-user-memories`: promote parked user-memory candidates.
 *
 * Upstream runs this as its own task, and the ordering inside matters: candidate
 * TTL expiry happens FIRST and unconditionally, so the pool stays bounded even
 * when there is no route, no model, or the call fails. Turning the task off does
 * not leak candidates — it just stops promoting them.
 *
 * Every model failure is `skipped`, not `failed`: a missing route is this host's
 * configuration, and driving the failure backoff would not fix it.
 */
export function buildReviewUserMemoriesHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const seam = deps.reviewUserMemories
    if (seam === undefined || seam.profileWriter === undefined || seam.journal === undefined) {
      return { status: 'skipped', summary: 'no profile writer or no journal in this build' }
    }
    const lastRaw = Number(seam.stores.getMeta(PROFILE_REVIEW_META_KEY) ?? '')
    const route = seam.route?.()
    const outcome = await runProfileReview({
      writer: seam.profileWriter,
      sessionId: 'mc-dreamer',
      journal: seam.journal,
      now: () => context.now,
      // Expiry is unconditional; the model halves are only offered when a route
      // exists, because `runProfileReview` needs both to attempt a call.
      ...seam.llm === undefined || route === undefined
        ? {}
        : { llm: seam.llm, route },
      ...Number.isFinite(lastRaw) && lastRaw > 0 ? { lastReviewAt: lastRaw } : {},
      ...seam.config === undefined
        ? {}
        : { batch: seam.config().profileReviewBatch, minSessions: seam.config().profileReviewMinSessions },
      stores: seam.stores,
    })
    // Stamped only when a call was ATTEMPTED, so a failure is retried rather than
    // silenced for a day by its own error.
    if (outcome.attempted === true) seam.stores.setMeta(PROFILE_REVIEW_META_KEY, String(context.now))
    const changed = outcome.promoted + outcome.consumed + outcome.expired
    return {
      status: 'ok',
      // Processed counts every candidate the model actually judged, so a run that
      // promoted nothing does not look identical to one that never called out.
      itemsProcessed: outcome.promoted + outcome.consumed + (outcome.kept ?? 0),
      itemsChanged: changed,
      tokensUsed: 0,
      summary: outcome.ran
        ? `promoted ${String(outcome.promoted)}, consumed ${String(outcome.consumed)}, `
          + `kept ${String(outcome.kept ?? 0)}, expired ${String(outcome.expired)}`
        : `expired ${String(outcome.expired)} candidates; no promotion pass`
          + (outcome.reason === undefined ? '' : ` (${outcome.reason})`),
    }
  }
}

/**
 * A `locate` that reads the tree, for rows mechanical extraction cannot place.
 *
 * Upstream declares its mapper `requiresTools: true` because a memory like "the scheduler
 * retries a failed dream twice" names no path — it is a description of code, and the file
 * has to be FOUND. Recorded as `file-independent`, such a row claims that nothing on disk
 * can contradict it, and the gate then never looks at it again.
 *
 * The model returns `{"files": {"<id>": ["<path>", …]}}` and every path is resolved
 * through the same index the mechanical pass uses, so a hallucinated path is dropped
 * rather than stored (storing it would make the memory permanently stale).
 *
 * Returns `undefined` when the host offers no tools or no route: the lane then behaves
 * exactly as before, which is the honest degradation rather than a silent empty answer.
 */
/**
 * Rank a tracked path by how many of the batch's words its name shares.
 *
 * The list sent to the model is capped, so ORDER is a correctness question, not a
 * cosmetic one: a global alphabetical slice put `src/core/*` past the cap once enough
 * sibling repositories were unioned in, and the model then received a list that did not
 * contain the answer it was asked for.
 */
function pathScorer(text: string): (path: string) => number {
  const words = new Set(
    text.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length >= 4),
  )
  return (path: string) => {
    const lower = path.toLowerCase()
    let score = 0
    for (const word of words) if (lower.includes(word)) score += 1
    return score
  }
}

function buildLocateByReading(
  deps: DreamHandlerDeps,
  projectPath: string,
  index: Awaited<ReturnType<typeof openRepoFileIndexes>> | undefined,
): ((rows: readonly { readonly id: number; readonly content: string }[]) => Promise<ReadonlyMap<number, readonly string[]>>) | undefined {
  return async (rows) => {
    // The same seam `verify` uses: the tool set and route are per-run resolvers, so a
    // lane that mounted late is still picked up on the next tick.
    const verify = deps.verify
    const tools = verify?.tools?.()
    const llm = verify?.llm
    const route = verify?.route?.()
    if (tools === undefined || llm === undefined || route === undefined || rows.length === 0) {
      return new Map()
    }
    // A bounded copy of the tracked paths. The cap keeps one pathological repository from
    // spending the whole output budget on its own file list; a hit is stated, not hidden.
    const LIST_CAP = 1_200
    const score = pathScorer(rows.map(row => row.content).join(' '))
    // Own files first.
    //
    // `openRepoFileIndexes(searchRoots)` unions EVERY known project's tree, and a global
    // alphabetical slice put this repository's `src/…` past the cap once enough sibling
    // projects existed — the model then had a list that did not contain the answer.
    const tracked = index === undefined ? [] : [...index.files]
      .map(path => ({ path, score: score(path) }))
      .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
      .map(entry => entry.path)
    const fileList = tracked.length === 0
      ? undefined
      : tracked.slice(0, LIST_CAP).concat(
          tracked.length > LIST_CAP ? [`… ${String(tracked.length - LIST_CAP)} more path(s) not shown`] : [],
        )
    const prompt = [
      'You are locating code for a memory store. Each entry below is a MEMORY with an id.',
      'Some name a file; most do not. For each entry, decide which file in this repository the memory describes.',
      `Repository root: ${projectPath}`,
      // The tools do NOT run in the repository.
      //
      // Measured 2026-11-30 09:47: asked to place a memory about the incremental gate, the
      // model answered with paths under `skills/story*` — files that exist in the host's
      // session workspace, not in this repository. Tool calls resolve relative to that
      // workspace, so every relative path it tried pointed at the wrong tree, and its
      // earlier empty answers were "I found nothing" about a directory it should not have
      // been reading.
      `IMPORTANT: the tools run with the working directory of a DIFFERENT project. A relative`,
      `path resolves somewhere else. Always pass ABSOLUTE paths that start with`,
      `${JSON.stringify(projectPath)} — for example a listing of that directory, not of ".".`,
      // A PROCEDURE, not an invitation — the same lesson `VERIFY_TOOL_INSTRUCTION` records:
      // "use them" produced 92 text deltas and ZERO tool calls. Measured here 2026-11-30
      // 09:23: two runs in a row answered `{"files": {"<id>": []}}` in 23 characters without
      // calling a single tool, so "found nothing" was never a judgement about the code.
      // The file list is IN THE PROMPT, not discovered by the model.
      //
      // Measured 2026-11-30 09:56: told to use absolute paths, the model still answered
      // with `skills/story-review/SKILL.md` — files from the host's session workspace —
      // because its tools resolve relative to a DIFFERENT directory, and the repo does not
      // appear in any listing it can reach by habit. Ten steps and thirteen calls were
      // spent rediscovering a tree the host already has from git.
      ...fileList === undefined ? [] : [
        `THE REPOSITORY'S TRACKED FILES (${String(fileList.length)} paths). Answer from THIS list:`,
        ...fileList,
        '',
      ],
      'PROCEDURE — follow it in order:',
      '  1. Match each memory against the file list above. Read a candidate with the tools',
      '     when its name alone is not enough to decide.',
      '  2. For each entry, list the paths you picked FROM THE LIST ABOVE.',
      '  3. Only then answer. If the entry describes behaviour of code you can find, you MUST',
      '     name at least one path you actually saw. Never answer with an empty array for such',
      '     an entry: "I could not decide" is not a finding, and an empty array tells the caller',
      '     that nothing on disk can ever contradict the memory.',
      '     Empty is reserved for an entry that is purely a process rule or preference with no',
      '     code behind it at all — and it must be rare.',
      'Do not guess a path you have not seen listed.',
      // The same three conditions `verify` needed, and for the same reasons — a budget as
      // a NUMBER, a step ceiling that can reach it, and enough output room for reasoning.
      // Measured 2026-11-30 09:08: without them this lane returned 0 characters and the
      // journal said only `resolved 0`, which reads like "the model found nothing".
      'BUDGET: you may make at most 8 tool calls in total. Spend them on the entries you can',
      'place from what you have already seen, then STOP CALLING TOOLS and answer.',
      'Answering with an empty array is correct when an entry names no single file.',
      `Return ONLY JSON: {"files": {"<id>": ["<repo-relative path>", ...]}}`,
      'Use an empty array for an entry that genuinely describes no single file (a process rule, a preference).',
      '',
      'MEMORIES:',
      ...rows.map(row => `- id ${String(row.id)}: ${row.content}`),
    ].join('\n')
    let locateSteps = 0
    let locateCalls = 0
    try {
      const outcome = await runToolLoop({
        llm: llm as unknown as Parameters<typeof runToolLoop>[0]['llm'],
        tools,
        route,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: 32_000,
        maxSteps: 10,
        // Steps taken, so "answered without looking" is visible: measured 2026-11-30
        // 09:23, a run that called no tool at all still produced valid JSON, and the only
        // way to tell it from a run that searched was to count the steps.
        onStep: (step) => { locateSteps = step.index + 1; locateCalls += step.calls },
      })
      const parsed = parseLocatedFiles(outcome.text)
      // The three ways this can come back empty look identical from the outside:
      // no JSON, JSON with no entries, and entries whose paths the index rejects. One
      // journal line separates them, which is what turned `resolved 0` from a mystery
      // into a diagnosis (measured 2026-11-30 08:58: asked 1, resolved 0).
      const kept = new Map<number, readonly string[]>()
      let rejected = 0
      if (parsed !== undefined) {
        for (const [id, paths] of parsed) {
          const resolved = paths
            .map(path => (index === undefined ? path : index.resolve(path)))
            .filter((path): path is string => path !== undefined && path.length > 0)
          rejected += paths.length - resolved.length
          if (resolved.length > 0) kept.set(id, [...new Set(resolved)])
        }
      }
      deps.housekeeping?.journal?.info(
        'dream-map-memories',
        `map-memories locate: ${String(outcome.text.length)} chars, `
          + `${parsed === undefined ? 'no parsable JSON' : `${String(parsed.size)} entr(ies)`}, `
          + `${String(kept.size)} kept, ${String(rejected)} path(s) rejected by the index`
          + `${outcome.truncated ? ', hit the step ceiling with no answer' : ''}`
          + `, ${String(locateCalls)} tool call(s) over ${String(locateSteps)} step(s)`
          + `, file list ${String(fileList === undefined ? 0 : fileList.length)} path(s)`,
        {
          chars: outcome.text.length,
          entries: parsed?.size ?? 0,
          kept: kept.size,
          rejected,
          truncated: outcome.truncated,
          locateSteps,
          locateCalls,
          listSize: fileList === undefined ? 0 : fileList.length,
          listFirst: fileList?.slice(0, 3) ?? [],
          head: outcome.text.slice(0, 400),
        },
      )
      return kept
    } catch {
      // The core treats a throw as "no lookup this tick"; the rows stay unmapped and the
      // next tick retries. Losing the run over a model failure would be worse.
      return new Map()
    }
  }
}

/** `{"files": {"12": ["src/a.ts"]}}` → `Map(12 → ["src/a.ts"])`, or undefined. */
function parseLocatedFiles(text: string): Map<number, string[]> | undefined {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
  const files = (parsed as { files?: unknown }).files
  if (typeof files !== 'object' || files === null || Array.isArray(files)) return undefined
  const out = new Map<number, string[]>()
  for (const [key, value] of Object.entries(files as Record<string, unknown>)) {
    const id = Number(key)
    if (!Number.isInteger(id)) continue
    if (!Array.isArray(value)) continue
    const paths = value.filter((entry): entry is string => typeof entry === 'string')
    if (paths.length > 0) out.set(id, paths)
  }
  return out
}

/** `map-memories`: record which repository files back each memory. */
export function buildMapMemoriesHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const seam = deps.housekeeping
    if (seam === undefined || seam.memoryWriter === undefined) {
      return { status: 'skipped', summary: 'no memory corpus in this build' }
    }
    // Resolve cited shorthands against the repository's tracked files.
    //
    // Without this a memory saying `stores.ts` is mapped to `stores.ts`, the gate
    // looks for that next to the root, does not find it, and re-verifies forever
    // — the exact cost the mapping exists to remove. The index is one
    // `git ls-files`, so it is built per run and shared by every row.
    const root = seam.projectRootOf?.(context.projectPath)
    // The project's own tree first, then the configured siblings: a citation that
    // matches the project itself is about the project, not about a sibling that
    // happens to share a filename.
    //
    // `verifyExtraRoots` is the same list `verify` already searches for evidence,
    // so the mapping and the verifier agree on where a cited file can live. Without
    // it, a memory written in a conversation directory about another repository
    // resolves to nothing and is then re-verified forever.
    const cfg = seam.config?.()
    // Own tree first, then every other project this host knows. The configured
    // `verifyExtraRoots` is appended for a tree no project is registered under.
    const known = seam.knownRoots?.() ?? []
    const extraRoots = cfg === undefined ? undefined : cfg.verifyExtraRoots
    const searchRoots = [
      ...root === undefined ? [] : [root],
      ...known.filter(candidate => candidate !== root),
      ...extraRoots ?? [],
    ]
    const index = searchRoots.length === 0 ? undefined : await openRepoFileIndexes(searchRoots)
    // Pass the filesystem `root` (NOT hashed `context.projectPath` like
    // `dir:af36666a8eb6`!), otherwise the locate prompt instructs the model to
    // pass absolute paths starting with `dir:af36666a8eb6`.
    const locate = root === undefined ? undefined : buildLocateByReading(deps, root, index)
    const outcome = await runMapMemoriesTick({
      writer: seam.memoryWriter,
      identity: context.projectPath,
      ...index === undefined ? {} : { resolvePath: (cited: string) => index.resolve(cited) },
      ...seam.journal === undefined ? {} : { journal: seam.journal },
      now: () => context.now,
      // Locate by reading, for the rows extraction cannot place.
      //
      // Upstream's mapper declares `requiresTools: true` for exactly this: a memory that
      // says "the scheduler retries twice" names no path, and only reading the tree can
      // bind it to `src/core/scheduler.ts`. Recorded `file-independent`, such a row is
      // declared to have nothing on disk that can contradict it and is never re-visited.
      ...locate === undefined ? {} : { locate },
    })
    const changed = outcome.mapped
    return {
      status: 'ok',
      itemsProcessed: outcome.scanned,
      itemsChanged: changed,
      tokensUsed: 0,
      summary: outcome.reason === undefined
        ? `mapped ${String(outcome.mapped)} (${String(outcome.independent)} file-independent), `
          + `${String(outcome.files)} file references, of ${String(outcome.pool)} in the project`
          // The queue depth travels with the result: without it "of 913" reads as a
          // finished project whether this run mapped 200 rows or all of them, and the
          // 400-row window that used to sit here hid 513 rows behind exactly that
          // ambiguity.
          + (outcome.remaining === undefined ? '' : `, ${String(outcome.remaining)} still unmapped`)
          + (outcome.truncated === true ? ' (pool truncated)' : '')
        : `nothing mapped: ${outcome.reason}`,
    }
  }
}

/**
 * Memories per model call — upstream's `COMPRESS_CUES_CHUNK_SIZE`
 * (`mural/compress-cues.ts:67`).
 *
 * Was 10. Upstream's own arithmetic is why it is 40: "First run on a 470-memory pool is
 * ~12 chunks". At 10 the same pool is 47 calls, and each call pays the same fixed cost —
 * system prompt, output format, JSON skeleton — so a quarter-size chunk buys nothing but
 * four times the per-cue overhead. Measured 2026-12-01 on this adapter before the change:
 * 30 cues per night at 10 per chunk versus the ~480 upstream drains in one run.
 */
const COMPRESS_CUES_CHUNK_SIZE = 20

/**
 * How many model calls one `compress-cues` tick may make.
 *
 * Upstream has no such ceiling: it bounds the run by `timeout_minutes` alone and walks
 * every chunk (12 for a 470-memory pool). This ceiling exists only so a stalled model
 * cannot hold the dream lease forever, so it is sized to the budget below rather than to
 * a hunch: 32 chunks × 40 = 1 280 memories, comfortably past this corpus.
 */
const CHUNK_CEILING = 32

/**
 * Wall-clock ceiling for one tick's chunk drain.
 *
 * Upstream's `CHUNK_TIMEOUT_FLOOR_MS = 240_000` is a PER-CHUNK floor, not a run budget —
 * the run is bounded by `timeout_minutes` (schema floor 5, `config/schema/magic-context.ts:282`).
 * This constant used to be 240 000 and was read as the whole tick's budget, which is what
 * cut a run to three chunks. It is now a run budget at the same scale as upstream's
 * timeout: ten minutes, still under the fifteen-minute dream lease (900 s) so the
 * scheduler always gets the lease released rather than expired.
 */
const CHUNK_BUDGET_MS = 600_000

/** `compress-cues`: one mnemonic anchor per memory, for the mural block. */
export function buildCompressCuesHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const seam = deps.housekeeping
    if (seam === undefined || seam.memoryWriter === undefined) {
      return { status: 'skipped', summary: 'no memory corpus in this build' }
    }
    const route = seam.route?.()
    if (route === undefined) return { status: 'skipped', summary: 'no llm route is known yet' }
    if (seam.llm === undefined) return { status: 'skipped', summary: 'no llm in this build' }
    // Cue what recall renders, in recall's own order.
    //
    // Recall orders by `compareMemoryPriority` (permanent → utilityTier → seenCount →
    // content length → id, `memory-budget.ts:51`), NOT by `scoreMemory`: `scoreOf` in
    // `memory-bridge.ts` is consulted only for the archive threshold, never for ordering.
    // An earlier version of this wiring used the score and converged only halfway
    // (measured 2026-12-01: `muralCandidates` 8 → 11 in one run instead of the ~19 the
    // batch should have contributed).
    //
    // The rank is precomputed once and handed over as a number, so `compress-cues` needs
    // no knowledge of the comparator — only "lower rank first".
    // `MemoryRecord.retrievalCount` is `number | null` while `RankableMemory` wants
    // `number | undefined`; build the rankable projection instead of spreading the row,
    // so the comparator sees exactly the five fields it documents.
    // Cue every identity recall can render, not just this project.
    //
    // `memory-bridge`'s `peersFor` puts the DOMAIN's member projects into the same pool
    // (`memory-bridge.ts:691`), so the block draws rows from sibling projects too.
    // Measured 2026-12-02 01:00: the recalled 40 spanned `dir:af36666a8eb6`,
    // `dir:4b05fa030495` and `dir:ad68640d0cd5` (`members: 12`), and the two siblings had
    // **zero** cued rows — 245 and 100 active memories, none cued. So the block could only
    // ever show cues for this project's share, which is why 44% corpus coverage produced a
    // 14-cue block. Coverage was never the whole story; scope was.
    const writer = seam.memoryWriter
    const resolveDomains = makeDomainResolver(seam.stores)
    const peers = resolveDomains(context.projectPath) ?? []
    const peerIdentities = [...new Set(
      peers.flatMap((domain: { identity: string; members?: readonly string[] }) =>
        domain.members === undefined ? [domain.identity] : domain.members),
    )].filter(identity => identity !== context.projectPath)
    // Serve the biggest backlog first, then let each identity use what it needs.
    //
    // An even split looked fair and was useless: with 13 identities a slice is ~45 s while
    // one chunk takes ~60 s, so every peer started a chunk and timed out without writing
    // anything (measured 2026-12-02: peers stayed at 0 cued while the own project — already
    // 58% cued — took the first slices). Ordering by uncued rows puts a project that has
    // never been cued ahead of one that is nearly done.
    // Avoid O(N^2) fan-out: each scheduled project already runs `compress-cues`
    // on its own cron slot. Expanding every run to all 15+ domain peers made
    // 15 projects × 16 identities × 24h = ~5,760 full-corpus scans/day.
    // Only include domain peers that have NO schedule row of their own (e.g.
    // unscheduled passive identities).
    const scheduledProjects = new Set(seam.stores?.listDreamProjects?.() ?? [])
    const unscheduledPeers = peerIdentities.filter(peer => !scheduledProjects.has(peer))
    const cueIdentities = [context.projectPath, ...unscheduledPeers]
    // The scope is the whole question here: recall renders domain peers, and two rounds
    // were spent on ordering while the lane was cueing one project out of three. Print the
    // resolved scope every run so the next investigation starts from it.
    const recallOrder = cueIdentities
      .flatMap(identity => writer.listMemories(identity, { now: context.now }))
      .map(row => ({
        row,
        rankable: {
          id: row.id,
          content: row.content,
          ...row.retrievalCount === null ? {} : { retrievalCount: row.retrievalCount },
          // `MemoryRecord` carries permanence as a status, not a boolean.
          ...row.status === 'permanent' ? { permanent: true } : {},
          ...row.seenCount === null || row.seenCount === undefined ? {} : { seenCount: row.seenCount },
          // `compareMemoryPriority` ranks primarily on `importance` DESC and
          // `max(lastSeenAt, verifiedAt)` DESC — omitting these degraded the
          // queue back to `id ASC`.
          ...row.importance === null || row.importance === undefined ? {} : { importance: row.importance },
          ...row.lastSeenAt === null || row.lastSeenAt === undefined ? {} : { lastSeenAt: row.lastSeenAt },
          ...row.verifiedAt === null || row.verifiedAt === undefined ? {} : { verifiedAt: row.verifiedAt },
        },
      }))
      .sort((left, right) => compareMemoryPriority(left.rankable, right.rankable))
      .map(entry => entry.row)
    const rowsById = new Map(recallOrder.map(row => [row.id, row] as const))
    const rankOf = new Map(recallOrder.map((row, index) => [row.id, index] as const))
    // Recall also DROPS rows it scores below `archiveThreshold` before ordering
    // (`memory-bridge.ts:1238` adds them to `retiredIds`, and `pick()` filters them out).
    // A cue queue that ranks purely by the comparator spends its batches on rows the
    // block will never render — measured 2026-12-01: coverage rose 20% → 36% while
    // `muralCandidates` stayed at 13, because the new cues landed on retired rows.
    const scoring = seam.memoryScoring?.(context.projectPath)
    const retired = (row: { readonly id: number }): boolean => {
      if (scoring === undefined || !scoring.config.enabled) return false
      const stat = scoring.statsById.get(row.id)
      if (stat?.localArchived === true) return true
      const memory = rowsById.get(row.id)
      if (memory === undefined) return false
      const score = scoreMemory(
        {
          importance: memory.importance,
          category: memory.category,
          hits: stat?.hits ?? 0,
          ...stat?.lastHitAt === undefined ? {} : { lastHitAt: stat.lastHitAt },
        },
        scoring.config as never,
        context.now,
      )
      return score < scoring.config.archiveThreshold
    }
    const priority = (row: { readonly id: number }): number =>
      retired(row) ? Number.MIN_SAFE_INTEGER : -(rankOf.get(row.id) ?? Number.MAX_SAFE_INTEGER)
    // One drain per identity, sharing ONE wall-clock budget.
    //
    // Each identity is a separate corpus namespace (the writer takes an identity), so the
    // write has to run per identity even though the ranking is global. The budget is
    // divided up front so the first identity cannot eat the whole tick — the sibling that
    // made this necessary (`dir:ad68640d0cd5`, 245 memories, 0 cued) would otherwise never
    // be reached.
    const startedAt = Date.now()
    // Backlog order, computed from the cue state rather than the pool size: the own project
    // is the largest pool here AND the only one partly cued, so size would rank it first.
    const backlog = cueIdentities.map(identity => {
      const rows = writer.listMemories(identity, { now: context.now })
      const state = writer.muralCueState(identity, rows.map(row => row.id))
      const uncued = rows.filter(row => {
        const entry = state.get(row.id)
        return entry === undefined || entry.cue === null
      }).length
      return { identity, uncued }
    }).sort((left, right) => right.uncued - left.uncued)
    cueIdentities.length = 0
    cueIdentities.push(...backlog.map(entry => entry.identity))
    const totalUncued = backlog.reduce((sum, entry) => sum + entry.uncued, 0)
    if (totalUncued === 0) {
      return {
        status: 'ok',
        itemsProcessed: 0,
        itemsChanged: 0,
        tokensUsed: 0,
        summary: 'every cue is current',
      }
    }
    seam.journal?.info(
      'dream-compress-cues',
      `compress-cues scope: ${String(cueIdentities.length)} identit(ies) by backlog — ${backlog.map(entry => `${entry.identity}(${String(entry.uncued)})`).join(', ')}`,
      {
        projectPath: context.projectPath,
        domainAnswers: peers.length,
        peerIdentities: unscheduledPeers,
        hasStores: seam.stores !== undefined,
      },
    )

    let written = 0
    let rejected = 0
    let scanned = 0
    let pool = 0
    let lastReason: string | undefined
    // ROUND-ROBIN, one chunk per identity per pass.
    //
    // Draining one identity to exhaustion was worse than it looked: the biggest backlog
    // (`dir:addef9f024b0`, 727 uncued) absorbed an entire 600 s run, so the second project
    // never got a turn and the mural — which renders rows from EVERY domain member — kept
    // showing nothing from it. Measured 2026-12-02 08:04: two runs, both spent entirely on
    // that one project, while 12 recalled rows in another project still had no cue.
    //
    // A pass over all identities gives every source a piece of each run, which is what the
    // block actually needs.
    const handled: number[] = []
    let round = 0
    let progressed = true
    while (progressed && round < CHUNK_CEILING) {
      progressed = false
      for (const identity of cueIdentities) {
        if (Date.now() - startedAt > CHUNK_BUDGET_MS) break
        round += 1
        if (round > CHUNK_CEILING) break
        // Adapt the batch to this model's own failure streak instead of to a constant.
      //
      // Measured on `deepseek-v4.1-flash`: 40 per call aborts, 30 exhausts the output
      // budget on reasoning alone, 20 completes. Every one of those numbers was found by
      // hand; the streak is what lets the lane find it itself, and forget it on success.
      const streak = seam.stores?.modelFailureStreak(context.projectPath, 'compress-cues')
      const chunkSize = batchSizeForStreak(COMPRESS_CUES_CHUNK_SIZE, streak)
      const current = await runCompressCuesTick({
        writer,
        identity,
        priority,
        batchSize: chunkSize,
        llm: seam.llm as unknown as CompressCuesLlm,
        route,
        ...seam.journal === undefined ? {} : { journal: seam.journal },
        excludeIds: handled,
        now: () => context.now,
      })
          written += current.written
          rejected += current.rejected
          scanned += current.scanned
          pool = current.pool
          if (current.reason !== undefined) lastReason = current.reason
          if (current.failureClass === undefined) {
            seam.stores?.clearModelFailure(context.projectPath, 'compress-cues')
          } else {
            const record = seam.stores?.recordModelFailure(
              context.projectPath, 'compress-cues', current.failureClass, context.now,
            )
            seam.journal?.info(
              'dream-compress-cues',
              `compress-cues: ${current.failureClass} streak ${String(record?.count ?? 1)}; next chunk uses ${String(batchSizeForStreak(COMPRESS_CUES_CHUNK_SIZE, record))}`,
              { failureClass: current.failureClass, streak: record?.count, batch: chunkSize },
            )
          }
          const ids = current.handledIds ?? []
          if (ids.length > 0) {
            handled.push(...ids)
            progressed = true
            seam.journal?.info(
              'dream-compress-cues',
              `compress-cues queued for ${identity}: ${ids.join(', ')}`,
              {
                identity,
                queuedIds: ids,
                // The rank the queue assigned, so "picked the wrong rows" can be told apart
                // from "ranked right but the row was excluded before the queue".
                ranks: ids.map(id => ({ id, rank: rankOf.get(id) ?? null })),
              },
            )
          }
      }
    }

    const failed = lastReason === 'llm-failed' || lastReason === 'parse-failed'
    return {
      status: failed ? 'failed' : 'ok',
      itemsProcessed: scanned,
      itemsChanged: written,
      tokensUsed: 0,
      summary: lastReason === undefined
        ? `${String(written)} cues written, ${String(rejected)} over budget, `
          + `${String(scanned)} of ${String(pool)} examined`
          + `${cueIdentities.length > 1 ? ` across ${String(cueIdentities.length)} identit(ies)` : ''}`
        : written > 0
          ? `${String(written)} cues written before: ${lastReason}`
          : `nothing written: ${lastReason}`,
      ...failed ? { error: lastReason } : {},
    }
  }
}

/** `refresh-primers`: re-investigate the answers to standing questions. */
export function buildRefreshPrimersHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const seam = deps.housekeeping
    if (seam === undefined || seam.memoryWriter === undefined) {
      return { status: 'skipped', summary: 'no memory corpus in this build' }
    }
    const route = seam.route?.()
    if (route === undefined) return { status: 'skipped', summary: 'no llm route is known yet' }
    if (seam.llm === undefined) return { status: 'skipped', summary: 'no llm in this build' }

    const store = seam.primerStore?.()
    if (store === undefined) return { status: 'skipped', summary: 'no primer store in this build' }
    const primers = store.activePrimers(context.projectPath)
    const outcome = await runRefreshPrimersTick({
      primers,
      // Orientation comes from the session search: a candidate's message id is a
      // surface UUID here, and the host reads history by seq, so there is no
      // id-to-event lookup (see the module header).
      ...store.orientationOf === undefined ? {} : { orientation: { orientation: store.orientationOf } },
      llm: seam.llm as unknown as RefreshPrimersLlm,
      route,
      // Same read-only set as `verify`: a standing question is usually about the code,
      // and upstream declares this lane `requiresTools: true` for that reason.
      ...deps.verify?.tools === undefined ? {} : (() => {
        const tools = deps.verify?.tools?.()
        return tools === undefined ? {} : { tools }
      })(),
      ...seam.journal === undefined ? {} : { journal: seam.journal },
      now: context.now,
      onRefreshed: (primerId, answer) => store.updateAnswer(primerId, answer, context.now),
    })
    return {
      status: outcome.failed > 0 && outcome.refreshed === 0 ? 'failed' : 'ok',
      itemsProcessed: outcome.due,
      itemsChanged: outcome.refreshed,
      tokensUsed: 0,
      summary: outcome.reason === undefined
        ? `${String(outcome.refreshed)} refreshed, ${String(outcome.failed)} failed, ${String(outcome.due)} due`
        : `nothing refreshed: ${outcome.reason}`,
      ...outcome.failed > 0 && outcome.refreshed === 0 ? { error: 'every investigation failed' } : {},
    }
  }
}

/** `maintain-docs`: propose corrections to the project docs; never edit them. */
export function buildMaintainDocsHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const seam = deps.housekeeping
    const route = seam?.route?.()
    if (route === undefined) return { status: 'skipped', summary: 'no llm route is known yet' }
    if (seam?.llm === undefined) return { status: 'skipped', summary: 'no llm in this build' }
    // The project root is the only place the docs can be: a task that guesses
    // would propose changes to a tree nobody is working in.
    const root = seam.projectRootOf?.(context.projectPath)
    if (root === undefined) {
      return { status: 'skipped', summary: 'no project root is known for this project yet' }
    }
    const outcome = await runMaintainDocsTick({
      projectRoot: root,
      ...seam.docFiles === undefined ? {} : { docs: seam.docFiles },
      llm: seam.llm as unknown as MaintainDocsLlm,
      route,
      // The same read-only set `verify` uses: upstream declares this lane
      // `requiresTools: true` so the model can check a doc's claim against the code.
      // The read-only set lives on the verify seam (as it does for `map-memories`' locate).
      ...deps.verify?.tools === undefined ? {} : (() => {
        const tools = deps.verify?.tools?.()
        return tools === undefined ? {} : { tools }
      })(),
      ...seam.journal === undefined ? {} : { journal: seam.journal },
      now: context.now,
      ...seam.changedSince === undefined ? {} : { changeSummary: seam.changedSince },
    })
    return {
      status: 'ok',
      itemsProcessed: outcome.docs,
      itemsChanged: outcome.proposed,
      tokensUsed: 0,
      summary: outcome.reason === undefined
        ? `proposal written covering ${String(outcome.docs)} doc(s)`
        : `no proposal: ${outcome.reason}`,
    }
  }
}

/** `backfill-vectors`: fill the semantic index for memories that have no vector yet. */
export function buildBackfillVectorsHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const seam = deps.housekeeping
    if (seam === undefined || seam.vectorBackfill === undefined || seam.journal === undefined) {
      return { status: 'skipped', summary: 'the vector lane is not wired in this build' }
    }
    if (seam.vectorBackfillEnabled !== undefined && !seam.vectorBackfillEnabled()) {
      return { status: 'skipped', summary: 'vector backfill is switched off' }
    }
    // The RSS series lives here because this is the closest survivor of the old
    // 30-minute sweep: one sample per run keeps the trend across days readable.
    // Sampled only when the lane actually runs, so a switched-off profile does
    // not accrue rows that look like activity. Upstream MC 0.49.1 (#681) leaked
    // in exactly this shape — each completed pass keeping the previous one — and
    // a static audit found no such retention here, so the series is what would
    // make a future one visible.
    const sample = memorySample(process.memoryUsage())
    seam.journal.info(
      'memory-sample',
      `rss ${String(sample.rssMb)} MB · heap ${String(sample.heapUsedMb)}/${String(sample.heapTotalMb)} MB`,
      sample,
    )
    const limit = Math.max(1, Math.floor(seam.vectorBackfillLimit?.() ?? 24))
    const outcome = await seam.vectorBackfill(limit, seam.journal)
    if (outcome === undefined) {
      // Not a failure: the lane is unusable (no embedder, closed parity gate),
      // which retrying sooner cannot fix.
      return { status: 'skipped', summary: 'backfill lane unavailable (no embedder or no writable store)' }
    }
    return {
      status: 'ok',
      itemsProcessed: outcome.total,
      itemsChanged: outcome.created,
      tokensUsed: 0,
      summary: `created ${String(outcome.created)}, present ${String(outcome.present)}, `
        + `${String(outcome.skipped)} skipped, ${String(outcome.failed)} failed (of ${String(outcome.total)})`,
    }
  }
}

/**
 * `prune-journal`: delete journal rows past the retention window.
 *
 * Why this is a task and not part of opening the journal: retention used to run
 * inside `openJournal`'s constructor (and again only when the configured value
 * changed, see `live-journal.ts`). A long-lived process opens the journal once,
 * so "prune at open" quietly becomes "prune never" — measured 2026-11-17, the
 * journal was 4.46 MB of row data plus 1.75 MB of indexes, 17,507 rows over ten
 * days, 47% of the whole database. A daily task is the scheduling primitive this
 * adapter already has; adding a second timer for it is the exact pattern the
 * maintenance sweep was deleted for.
 *
 * Kept AFTER the overnight batch (05:07) rather than at midnight: pruning first
 * would delete the rows the night's tasks are about to write.
 */
export function buildPruneJournalHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const seam = deps.housekeeping
    if (seam === undefined || seam.pruneJournal === undefined) {
      return { status: 'skipped', summary: 'journal pruning is not wired in this build' }
    }
    // Floored at one day, the same floor `live-journal.ts` applies to a manual
    // configuration: a stray zero must not be able to empty the table.
    const days = Math.max(1, Math.floor(seam.journalRetentionDays?.() ?? 30))
    const cutoff = context.now - days * 24 * 60 * 60_000
    let removed: number
    try {
      removed = seam.pruneJournal(cutoff)
    } catch (error) {
      // A failed prune is worth reporting but not worth retrying sooner: the
      // rows will still be there tomorrow, and the failure is probably SQLite
      // contention rather than anything the schedule can fix.
      return {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        summary: `journal prune failed: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    // The drop queue rides the same retention window, because it is the same kind
    // of table: rows keyed by session that nothing reads once the session is
    // over. Measured 2026-12-11 it held 3,345 rows, oldest 2026-11-09, against
    // ~84 tags that had ever landed — the append-only `landed_event_seq` scheme
    // left every consumed row behind. A failure here must not fail the journal
    // prune (the two tables are independent), so it is caught on its own.
    let dropsRemoved = 0
    if (seam.prunePendingDrops !== undefined) {
      try {
        dropsRemoved = seam.prunePendingDrops(cutoff)
      } catch {
        dropsRemoved = 0
      }
    }
    // Then the sessions that no longer exist at all. This is upstream's trigger
    // (`delete_session` cascades over every table with a session_id), and it is the
    // only one of the two that can attribute a row to a session rather than a date:
    // a dormant session keeps its queue for as long as upstream keeps it, and a
    // deleted one loses it now instead of thirty days from now.
    let orphanDrops = 0
    if (seam.sweepOrphanedDrops !== undefined) {
      try {
        orphanDrops = seam.sweepOrphanedDrops()
      } catch {
        orphanDrops = 0
      }
    }
    const dropRows = dropsRemoved + orphanDrops
    const total = removed + dropRows
    // "older than Nd" would be a lie for the orphan half: those rows are removed
    // because their session is gone, whatever their age. Name the reason instead.
    const parts: string[] = []
    if (removed > 0) parts.push(`journal ${String(removed)}`)
    if (dropsRemoved > 0) parts.push(`drop queue past ${String(days)}d ${String(dropsRemoved)}`)
    if (orphanDrops > 0) parts.push(`drops of deleted sessions ${String(orphanDrops)}`)
    return {
      status: 'ok',
      itemsProcessed: total,
      itemsChanged: total,
      tokensUsed: 0,
      summary: total === 0
        ? `nothing past ${String(days)}d retention`
        : `pruned ${String(total)} row(s) (${parts.join(', ')})`,
    }
  }
}
/** `index-commits`: read this project's git history into the search index. */
export function buildIndexCommitsHandler(deps: DreamHandlerDeps): DreamTaskHandler {
  return async (context): Promise<DreamTaskResult> => {
    const seam = deps.housekeeping
    if (seam === undefined || seam.indexCommits === undefined) {
      return { status: 'skipped', summary: 'commit indexing is not wired in this build' }
    }
    if (seam.indexCommitsEnabled !== undefined && !seam.indexCommitsEnabled()) {
      return { status: 'skipped', summary: 'commit indexing is switched off' }
    }
    const projectRoot = seam.projectRootOf?.(context.projectPath)
    if (projectRoot === undefined) {
      return { status: 'skipped', summary: 'no project root for this identity', retryInMs: PRECONDITION_RETRY_MS }
    }
    // A `git log` on a huge or network-mounted repo can stall for minutes, and a
    // stalled task holds the lease. A lagging commit index is harmless; a wedged
    // scheduler is not.
    const outcome = await Promise.race([
      seam.indexCommits({ projectPath: projectRoot, readLimit: 2_000, embedLimit: 64 }),
      new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), seam.indexCommitsTimeoutMs ?? 20_000)),
    ])
    if (outcome === undefined) return { status: 'skipped', summary: 'git read timed out' }
    return {
      status: 'ok',
      itemsProcessed: outcome.read,
      itemsChanged: outcome.inserted + outcome.updated,
      tokensUsed: 0,
      summary: `read ${String(outcome.read)}, +${String(outcome.inserted)} new, `
        + `${String(outcome.updated)} amended, ${String(outcome.embedded)} embedded`
        + (outcome.failure === undefined ? '' : ` (${outcome.failure})`),
    }
  }
}

export function buildDreamHandlers(deps: DreamHandlerDeps): Record<string, DreamTaskHandler> {
  return {
    'promote-primers': buildPromotePrimersHandler(deps),
    'map-memories': buildMapMemoriesHandler(deps),
    'classify-memories': buildClassifyHandler(deps),
    verify: buildVerifyHandler(deps),
    'verify-broad': buildVerifyHandler(deps),
    'compress-cues': buildCompressCuesHandler(deps),
    'refresh-primers': buildRefreshPrimersHandler(deps),
    'maintain-docs': buildMaintainDocsHandler(deps),
    curate: buildCurateHandler(deps),
    retrospective: buildRetrospectiveHandler(deps),
    'evaluate-smart-notes': buildEvaluateSmartNotesHandler(deps),
    'review-user-memories': buildReviewUserMemoriesHandler(deps),
    'backfill-vectors': buildBackfillVectorsHandler(deps),
    'index-commits': buildIndexCommitsHandler(deps),
    'prune-journal': buildPruneJournalHandler(deps),
  }
}
