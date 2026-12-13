/**
 * Canonical background-task registry for this adapter.
 *
 * Upstream (`dreamer/task-registry.ts`, 366 lines) declares 12 tasks across three
 * transports and leans on an agent that can call tools between model turns. This
 * adapter has no such agent: `inject` is `['tools', 'llm']`, `agents.get(id)` only
 * retrieves an existing agent, and `HistorianLlm.stream()` is a one-way completion
 * with no tool loop. So the task set and the transports are trimmed to what this
 * host can actually finish.
 *
 * The substitution, where upstream needs a tool loop:
 *
 *   upstream: model calls read tools, decides, then calls ctx_memory
 *   here:     host collects evidence, model judges once, host applies the verdict
 *
 * That is `host-evidence` below. It is not a downgrade for this adapter — the
 * adapter already reads files, git and SQLite in-process (`smart-notes.ts` does
 * exactly this), and doing the retrieval host-side makes every run auditable:
 * the evidence that produced a verdict is a row, not a lost tool transcript.
 *
 * Pure module: no DB imports, so config validation can name tasks without
 * pulling runtime code.
 */

export const CANONICAL_DREAM_TASKS = [
  // `promote-primers` leads: it is the only task with no model dependency, so it
  // is the one that proves the scheduler works before any completion is wired in.
  'promote-primers',
  // Keeps what `promote-primers` created from going stale: a standing answer
  // written months ago is a confident wrong statement recalled without anyone
  // re-checking it.
  'refresh-primers',
  // Proposes doc corrections; never edits. Two fixed filenames by default, which
  // is why it can legitimately report `no-docs` forever in a project that keeps
  // its documentation elsewhere — named, not silent.
  'maintain-docs',
  // `map-memories` leads the memory tasks for the reason upstream states: it
  // records the file mappings `verify` gates on, so a verify run that starts
  // before the mapper finishes works from an empty map and re-reads the pool.
  'map-memories',
  'classify-memories',
  'verify',
  // Paired with `verify`, not a duplicate of it: the incremental lane only asks
  // "did a mapped file move", so a memory mapped to the WRONG file is invisible
  // there forever. This one ignores the mapping and walks the pool.
  'verify-broad',
  // Compresses each memory into a mnemonic anchor for the mural block. Runs after
  // classify (which sets importance, and importance picks the cue budget) and
  // before the weekly broad verify.
  'compress-cues',
  'curate',
  'retrospective',
  // Host-only: a smart note's check is a DECLARATIVE condition evaluated against
  // files/git/http, not an LLM compilation (upstream compiles through a sandbox;
  // this adapter never ported that). Upstream runs it as its own scheduled task
  // (`evaluate-smart-notes`) rather than inside a fixed-interval sweep — a note
  // carries its own `next_check_at`, so the sweep's cadence was an accident of
  // where the code happened to live.
  'evaluate-smart-notes',
  // Upstream's `review-user-memories`: expire stale user-memory candidates,
  // then ask the model which survivors are worth promoting. Its decay lives
  // INSIDE this task upstream, so keeping it here preserves that property —
  // turning the task off bounds the candidate pool by TTL regardless.
  'review-user-memories',
  // The two below have NO upstream task equivalent: upstream runs vector and
  // commit indexing from session hooks (auto-embed). They are tasks here because
  // this adapter has no equivalent hook points, and because the alternative — a
  // fixed-interval sweep — is the design that kept racing the dream tasks for
  // the same rows.
  'backfill-vectors',
  'index-commits',
  //
  // `auto-stage-global` WAS the third. It is gone as of 2026-11-29, and the
  // reason is worth keeping: it scanned `shareable = 0` — the rows the
  // classifier had already judged NOT shareable — and asked an LLM to overrule
  // that judgement. Upstream has no such leg because it needs none: visibility
  // is one SQL predicate (`shareable = 1 AND scope IN (...)` over
  // `workspace_members`), and our own read path has carried the same predicate
  // since the beginning. Measured before removal: 288 ticks/day across 12
  // projects, 2,213 rows examined per day, 0 changed, 12 candidates in three
  // months, and 10 of 12 projects scanning an empty pool because the scan had
  // no project filter. The manual publishing commands (`/ctx-publish`,
  // `ctx_memory action=review_global`) stay: they are tools, not automation.
  // Also no upstream equivalent: upstream logs to a file with a 32 MB cap
  // (`shared/logger.ts`), so it has nothing like the `journal` table to prune.
  // This row exists because `journal` IS a table here and it is 47% of the
  // database (6.2 MB of 13.2 MB, 17,507 rows over 10 days — measured
  // 2026-11-17). Retention used to run only when the journal was OPENED, which
  // for a long-lived process means "almost never".
  'prune-journal',
] as const

export type DreamTaskName = (typeof CANONICAL_DREAM_TASKS)[number]

/**
 * How a task reaches its result — this is the field that decides whether the
 * scheduler can run it at all.
 *
 * - `host-only`: no model call. Pure database work in this process.
 * - `single-shot`: one no-tool completion whose entire answer is returned text.
 * - `host-evidence`: the host gathers evidence (files, git, SQLite) and hands it
 *   to one no-tool completion that returns a verdict; the host applies it.
 * - `tool-loop`: the model may call read-only tools (`read`/`grep`/`glob` and the
 *   `ops_*` equivalents) before answering, falling back to pasted evidence when the
 *   loop yields no answer. Upstream's transport of the same name.
 *
 * `tool-loop` does NOT mean "tools only": the loop is tried first and the
 * host-evidence path stays as the fallback, because a loop that produces no answer must
 * not leave the lane with nothing.
 *
 * Upstream declares `tool-loop` on SEVEN tasks — `grep -c "requiresTools: true"
 * task-registry.ts` = 7: map-memories, verify, verify-broad, curate, retrospective,
 * maintain-docs, refresh-primers. (An earlier version of this comment said five and
 * listed the wrong five; it omitted map-memories and verify-broad.)
 *
 * Wired here: `verify`, `verify-broad`, `maintain-docs`, and `map-memories` (whose
 * `locate` pass uses the loop for rows that name no path). Still short: `curate`,
 * `retrospective`, `refresh-primers` — ALIGNMENT.md's known-gaps section records each.
 */
export type DreamTaskTransport = 'host-only' | 'single-shot' | 'host-evidence' | 'tool-loop'

export interface DreamTaskCapability {
  transport: DreamTaskTransport
  /**
   * What the model is asked for, as one clause a user can read. Absent on
   * `host-only` tasks, which never call a model.
   */
  modelRole?: string
  /** Whether a run mutates stored memories (drives the lease domain). */
  mutatesMemories: boolean
  /**
   * Prompt-token ceiling for one run. Upstream's tool-loop budgets are in the
   * millions because the prompt is re-sent per tool turn; a single completion
   * needs far less, and an unbounded background completion is how a scheduler
   * becomes a surprise bill.
   */
  tokenBudget: number
}

export const DREAM_TASK_CAPABILITIES: Record<DreamTaskName, DreamTaskCapability> = {
  'promote-primers': {
    transport: 'host-only',
    mutatesMemories: true,
    // Cluster promotion walks memory rows pairwise; no model tokens at all.
    tokenBudget: 0,
  },
  'classify-memories': {
    transport: 'single-shot',
    modelRole: 'assign each memory one of the existing categories',
    mutatesMemories: true,
    tokenBudget: 120_000,
  },
  verify: {
    // The one lane that really loops: `dream-handlers.ts:507` hands it the read-only tool
    // set, `collectTextWithTools` runs the loop, and pasted evidence is the fallback when
    // the loop answers nothing.
    transport: 'tool-loop',
    modelRole: 'decide whether each memory still matches the code it names',
    mutatesMemories: true,
    tokenBudget: 200_000,
  },
  'verify-broad': {
    // Same lane, different selection: `verify` picks by "what moved", this picks
    // by "not yet visited this cycle". The prompt and the host-side writes are
    // identical, which is why upstream shares one `runVerify` between them.
    transport: 'tool-loop',
    modelRole: 're-check each memory against the files it cites, ignoring the change gate',
    mutatesMemories: true,
    tokenBudget: 200_000,
  },
  'maintain-docs': {
    // Upstream: `requiresTools: true`, "needs read-only file tools to investigate
    // documentation corrections". Wired 2026-11-30 — the handler now hands the lane the
    // same read-only set `verify` uses, so it can check a doc's claim against the code
    // instead of only reading the preloaded doc bodies.
    transport: 'tool-loop',
    modelRole: 'decide whether the project docs still describe it, and propose corrections',
    // Proposals land in a side directory; no memory row is touched.
    mutatesMemories: false,
    tokenBudget: 40_000,
  },
  'refresh-primers': {
    // Wired 2026-11-30: upstream's `requiresTools` here is "needs read-only investigation
    // tools to answer each standing question". The handler now hands the lane the same set
    // `verify` uses; a tool-less host still gets one completion, as before.
    transport: 'tool-loop',
    modelRole: 're-investigate a standing question and rewrite its answer',
    // Writes only through the handler's own store call, after the pure task
    // reports; the task itself touches nothing.
    mutatesMemories: false,
    tokenBudget: 40_000,
  },
  'compress-cues': {
    transport: 'single-shot',
    modelRole: 'compress each memory into a terse mnemonic anchor',
    // Columns only: the cue cache is a render accelerator, not a fact, so no
    // lease domain is needed for content that nothing else reads as truth.
    mutatesMemories: false,
    tokenBudget: 60_000,
  },
  curate: {
    // Upstream's reason for `requiresTools` here is different in kind from the other six:
    // its `toolLoopPurpose` is "needs the ctx_memory tool to apply its merge and archive
    // decisions" — a tool that MUTATES state, not a read-only file tool.
    //
    // This adapter reaches the same end state without it: the model returns verdicts as
    // JSON and the host applies them (`curate-memories.ts`), and `curateDryRun` defaults
    // to true, so nothing is written until the user opts in. Giving the model a mutating
    // tool would add a write channel that this host has no approval path for, and would
    // not change what the corpus looks like afterwards.
    transport: 'host-evidence',
    modelRole: 'decide which memory clusters to merge, archive or keep',
    mutatesMemories: true,
    tokenBudget: 150_000,
  },
  retrospective: {
    transport: 'host-evidence',
    modelRole: 'summarise friction found in the session archive',
    // A retrospective writes a report; it never edits an existing memory.
    mutatesMemories: false,
    tokenBudget: 80_000,
  },
  'evaluate-smart-notes': {
    transport: 'host-only',
    // A note's condition is a stored declarative predicate, so evaluation is
    // file/git/http work in this process. Waking a note is a status change, not
    // a memory mutation, so it does not need the memory lease.
    mutatesMemories: false,
    tokenBudget: 0,
  },
  'review-user-memories': {
    transport: 'single-shot',
    modelRole: 'decide which parked user-memory candidates are worth promoting',
    // Promotion writes a user memory; the TTL sweep in front of it does not need
    // the model at all.
    mutatesMemories: true,
    tokenBudget: 60_000,
  },
  'map-memories': {
    // Tool loop for the rows the extractor cannot place.
    //
    // The mechanical pass (regex over the memory text, then `resolvePath`) is still
    // first and still free. But a memory like "the incremental gate decides from git
    // head movement" names no path, and recording it `file-independent` is a claim that
    // nothing on disk can ever contradict it — the gate then never looks at it again
    // (measured 2026-11-30: 489 of 636 rows in one project). The `locate` pass asks the
    // model, with the same read-only set and the repository's tracked-file list, which
    // file such a row describes.
    transport: 'tool-loop',
    modelRole: 'locate the code each memory describes, for rows that name no path',
    mutatesMemories: false,
    tokenBudget: 80_000,
  },
  'backfill-vectors': {
    transport: 'host-only',
    // Embedding is the memory lane's own model, not the conversation's: this task
    // makes no chat completion and spends no chat tokens.
    mutatesMemories: false,
    tokenBudget: 0,
  },
  'prune-journal': {
    transport: 'host-only',
    // A DELETE past the retention line. No model, no memory mutation (the
    // journal is the adapter's own log, not the memory corpus), so it needs no
    // lease domain beyond the scheduler's own.
    mutatesMemories: false,
    tokenBudget: 0,
  },
  'index-commits': {
    transport: 'host-only',
    mutatesMemories: false,
    tokenBudget: 0,
  },
}

/** Tasks that need a model call, in canonical order. */
export function modelDreamTasks(): DreamTaskName[] {
  return CANONICAL_DREAM_TASKS.filter((task) => DREAM_TASK_CAPABILITIES[task].transport !== 'host-only')
}

/** Tasks that mutate memory state. Only these need the memory lease. */
export function memoryMutatingDreamTasks(): DreamTaskName[] {
  return CANONICAL_DREAM_TASKS.filter((task) => DREAM_TASK_CAPABILITIES[task].mutatesMemories)
}

/**
 * Lease domains. Two tasks in the same domain never run concurrently; tasks in
 * different domains may. Kept as three domains rather than one global lock so a
 * long `verify` does not block a cheap `classify`.
 */
export type DreamLeaseKind = 'memory'

export function leaseKindFor(task: DreamTaskName): DreamLeaseKind {
  // Every task in this adapter that mutates state touches the memory tables, so
  // there is exactly one writing domain today. The function exists so a future
  // docs task can claim a second domain without changing call sites.
  void task
  return 'memory'
}

/**
 * Tasks whose handler operates globally (not scoped to one `projectPath`).
 * Scheduling and leasing them once globally prevents N-project fan-out
 * (e.g. 15× duplicate `backfill-vectors` / `evaluate-smart-notes` /
 * `review-user-memories` / `prune-journal` / `retrospective` runs per trigger).
 */
export const GLOBAL_DREAM_TASKS: ReadonlySet<DreamTaskName> = new Set<DreamTaskName>([
  'backfill-vectors',
  'evaluate-smart-notes',
  'review-user-memories',
  'prune-journal',
  'retrospective',
])

export function isGlobalDreamTask(task: DreamTaskName): boolean {
  return GLOBAL_DREAM_TASKS.has(task)
}

/**
 * Lease key: per project for project-scoped tasks, global for global tasks —
 * one project's verify must not block another project's curate, while two
 * processes must not run a global task concurrently under different project keys.
 */
export function leaseKeyFor(task: DreamTaskName, projectIdentity: string): string {
  if (isGlobalDreamTask(task)) return `dream:global:${task}`
  return `dream:${leaseKindFor(task)}:${projectIdentity}`
}

export function isCanonicalDreamTask(value: string): value is DreamTaskName {
  return (CANONICAL_DREAM_TASKS as readonly string[]).includes(value)
}

/** Canonical order, for stable iteration and deterministic test output. */
export function compareTaskOrder(a: DreamTaskName, b: DreamTaskName): number {
  return CANONICAL_DREAM_TASKS.indexOf(a) - CANONICAL_DREAM_TASKS.indexOf(b)
}

/**
 * Default schedule per task, as 5-field cron in LOCAL time.
 *
 * `''` means "never run automatically" — the task stays available for a manual
 * run but the scheduler skips it. Defaults are deliberately conservative:
 * `verify` and `curate` change stored state, so they start off and the user
 * opts in.
 */
export const DEFAULT_DREAM_SCHEDULES: Record<DreamTaskName, string> = {
  // Cheap, idempotent, and the fastest way to see the scheduler alive.
  'promote-primers': '17 4 * * *',
  'classify-memories': '37 4 * * *',
  // On by default, but its pool is naturally tiny: `verify` only takes rows that
  // are unverified AND cite a file, and the maintenance sweep removes a row from
  // the unverified set as soon as it judges it. A batch of 8 out of that pool is
  // a few memories a night, not a rewrite of the corpus.
  verify: '27 */2 * * *',
  // Sunday 05:17, after the overnight batch and before the weekly retrospective.
  // Weekly, not hourly: a broad pass is the slow lane by design.
  'verify-broad': '17 5 * * 0',
  // HOURLY, not daily — and the reason is measured, not stylistic.
  //
  // Upstream runs this daily ("Daily trickle: chunks are small (~40 memories)") because one
  // run there DRAINS the backlog: 40 per chunk, no chunk ceiling, a multi-minute
  // `timeout_minutes`. This adapter reaches the same outcome by frequency instead, because
  // one run here cannot: measured 2026-12-02, a 600 s run covers 5 chunks of 20 = ~100 cues,
  // while the corpus holds 2 461 active memories across 13 domain identities. At one run a
  // day that is a 12-day drain, and the mural only ever sees a fraction cued.
  //
  // Safe to run this often: when nothing is due `runCompressCuesTick` returns before any
  // model call (`due.length === 0` ⇒ "every cue is current"), so a no-op run costs nothing
  // beyond one SQL read. Once the backlog is gone this behaves like upstream's daily
  // trickle anyway.
  'compress-cues': '43 * * * *',
  // Two hours after promotion (17 4), so a primer created tonight has its first
  // answer before morning rather than waiting a day.
  'refresh-primers': '17 6 * * *',
  // Sunday 06:47, after the weekly batch. Weekly because docs change with the
  // architecture, not with the day.
  'maintain-docs': '47 6 * * 0',
  // Every six hours, at :53. Weekly (`37 3 * * 6`) was the original guess, but the
  // pool grows 150–300 rows a day and curate visits ONE category per run with a
  // capped batch, so a weekly cadence could never even hold the backlog level —
  // measured 2026-12-03: 239 candidate pairs against 6 per run. Six hours puts
  // :53 clear of every other task's slot (:07 :13 :17 :27 :37 :43 :47 :52), so a
  // curate tick never competes with the batch that just ran, and the round-robin
  // in `listDueDreamTasks` keeps it from being pushed behind `compress-cues`.
  curate: '53 */6 * * *',
  retrospective: '52 4 * * 0',
  // Every two hours. A note carries its own `next_check_at`, so this is only
  // the resolution at which the scheduler asks "is anything due" — too fine
  // wastes ticks, too coarse delays a wake the note itself asked for.
  'evaluate-smart-notes': '7 */2 * * *',
  // Daily, after the memory batch and before verify: a promoted user memory
  // is a fact about the person, so it should be in place before the day's
  // verification pass reasons about the corpus.
  'review-user-memories': '47 4 * * *',
  // Every 30 minutes: this is the cadence the old sweep ran at, and the memory
  // sample that hangs off it is meant to be a continuous series.
  // Every two hours, ahead of `verify` (27 */2): the mapper must have run before
  // the verifier looks, or the verifier works from a map that does not exist yet.
  'map-memories': '13 */2 * * *',
  'backfill-vectors': '*/30 * * * *',
  // Every two hours; a commit index that lags by one slot is harmless.
  'index-commits': '43 */2 * * *',
  // Daily at 05:07, after the whole overnight batch: pruning first would drop
  // the rows those tasks just wrote. Half an hour before the next day's work.
  'prune-journal': '7 5 * * *',
}
