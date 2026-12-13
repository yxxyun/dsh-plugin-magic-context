/**
 * The background-task runner: decide what is due, run it under a lease, record
 * what happened, and advance the clock.
 *
 * This module owns the three rules that make a scheduler safe to leave running:
 *
 * 1. **The lease comes before the work.** Two processes sharing one database
 *    (a remounted plugin, a second window) must not both run `curate` on the
 *    same project. The lease is taken first and released in `finally`, so a
 *    throwing task cannot strand it.
 * 2. **A failed run does not write its effects.** A task reports `failed` and
 *    the runner records the failure; nothing else in the task's name is written.
 *    Backoff then applies so a broken task stops burning a completion every
 *    minute.
 * 3. **The clock advances in the same transaction as the run row.** Otherwise a
 *    crash between the two leaves a task that ran but is still due, which fires
 *    it again on the next tick.
 *
 * The runner deliberately knows nothing about what a task does — handlers are
 * injected. That keeps the scheduling logic testable against fake handlers and
 * lets phase 2..5 add tasks without touching this file.
 */

import type { AdapterStores, DreamRunStatus, DreamScheduleRow } from './stores.ts'
import { DREAM_LEASE_TTL_MS } from './dream-lease.ts'
import type { DreamLease } from './dream-lease.ts'
import {
  CANONICAL_DREAM_TASKS,
  DEFAULT_DREAM_SCHEDULES,
  DREAM_TASK_CAPABILITIES,
  isGlobalDreamTask,
  leaseKeyFor,
  type DreamTaskName,
} from './dream-registry.ts'
import { nextDueAtMs, parseCron } from './cron.ts'

/** What a task is handed when it runs. */
export interface DreamTaskContext {
  readonly projectPath: string
  /**
   * Which task this run is. Two tasks can share a handler and differ only in how
   * they select rows — `verify` and `verify-broad` do exactly that — and without
   * the name the handler cannot tell which selection it was asked for.
   */
  readonly task: string
  /** Epoch ms the run started. Tasks must use this, not `Date.now()`, so a
   *  test can pin the clock and the run row agrees with the work. */
  readonly now: number
  /** Prompt-token ceiling for this run, from the registry. */
  readonly tokenBudget: number
  /** Optional diagnostic sink; routes to the journal in production. */
  readonly log: (message: string) => void
}

/** What a task reports back. */
export interface DreamTaskResult {
  /**
   * `skipped` is not a failure: the task looked and found nothing to do. It
   * resets backoff the same way `ok` does, because the code path worked.
   */
  readonly status: Extract<DreamRunStatus, 'ok' | 'skipped' | 'failed'>
  readonly itemsProcessed?: number
  readonly itemsChanged?: number
  readonly tokensUsed?: number
  /** One line a user can read in the dashboard. */
  readonly summary?: string
  readonly error?: string
  /**
   * A skip whose CAUSE is environmental rather than "nothing to do": the LLM
   * route is not known yet in this process, or the project root has not been
   * registered yet. Both resolve themselves on the next conversation step, so
   * consuming a whole cron period for them is wrong — measured on this machine
   * (2026-11-17): a remount at 12:21 left `verify` and `index-commits` skipped
   * at 12:31 / 12:46 for exactly these reasons, and each skip pushed the task a
   * full day out (`verify` → 11-18, `index-commits` → 11-18) although both would
   * have run fine an hour later. Set this and the next attempt is
   * `min(nextCron, now + retryInMs)`.
   */
  readonly retryInMs?: number
}

export type DreamTaskHandler = (context: DreamTaskContext) => Promise<DreamTaskResult>

export interface DreamRunnerDeps {
  readonly stores: AdapterStores
  readonly lease: DreamLease
  /** Handlers by task. A task with no handler is reported as `skipped`. */
  readonly handlers: Partial<Record<DreamTaskName, DreamTaskHandler>>
  readonly now?: () => number
  readonly log?: (message: string, data?: Record<string, unknown>) => void
  /**
   * How often a running task renews its lease. Defaults to a third of
   * {@link DREAM_LEASE_TTL_MS}; tests shrink it because they cannot wait five
   * minutes to observe a heartbeat.
   */
  readonly leaseHeartbeatMs?: number
}

export interface DreamRunOutcome {
  readonly projectPath: string
  readonly task: DreamTaskName
  readonly status: DreamRunStatus
  /** Why the task did not run, when it did not: `no-handler` | `lease-held`. */
  readonly skippedReason?: 'no-handler' | 'lease-held'
  readonly nextDueAt?: number
  readonly consecutiveFailures: number
  readonly itemsProcessed: number
  readonly itemsChanged: number
  readonly tokensUsed: number
  readonly error?: string
}

/** First retry delay after a failure. */
const BACKOFF_BASE_MS = 5 * 60 * 1000
/** Ceiling for the retry delay, so backoff never exceeds a few hours. */
const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000
/**
 * How many consecutive failures before the runner stops retrying until the next
 * natural cron slot. Below this the short backoff applies; above it, hammering a
 * broken task adds load without adding information.
 */
const BACKOFF_MAX_ATTEMPTS = 8

/**
 * Delay before the next attempt after `failures` consecutive failures.
 *
 * Exponential from 5 minutes, capped at 6 hours — and after
 * {@link BACKOFF_MAX_ATTEMPTS} the caller falls back to the cron slot instead.
 */
export function backoffMs(failures: number): number {
  if (failures <= 0) return 0
  if (failures >= BACKOFF_MAX_ATTEMPTS) return BACKOFF_MAX_MS
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1))
}

/**
 * Seed any missing schedule rows for one project from the registry defaults.
 *
 * Idempotent, and it never overwrites an existing row: a user who changed a
 * cron must not have it reset on the next boot. A newly added task (phase 2..5)
 * therefore appears on its own the first time this runs.
 */
export function ensureDreamSchedules(
  stores: AdapterStores,
  projectPath: string,
  now: number,
): { seeded: DreamTaskName[]; existing: DreamTaskName[] } {
  // Retire rows naming a task this build no longer runs.
  //
  // The runner already SKIPS them (`runDueDreamTasks`), so they are harmless
  // except for what they cost: measured 2026-11-29, `auto-stage-global` had
  // been deleted from the code but left 12 schedule rows behind across 12
  // projects, and every tick logged `dream: skipping unknown task` — 156 rows
  // before anyone looked. A schedule row is a claim that a task exists; when
  // it does not, the row is the lie to remove, not the symptom to log.
  for (const row of stores.listDreamSchedules(projectPath)) {
    if (!(CANONICAL_DREAM_TASKS as readonly string[]).includes(row.task)) {
      stores.deleteDreamSchedule(projectPath, row.task)
    }
  }
  const seeded: DreamTaskName[] = []
  const existing: DreamTaskName[] = []
  for (const task of CANONICAL_DREAM_TASKS) {
    const stored = stores.getDreamSchedule(projectPath, task)
    if (stored !== undefined) {
      existing.push(task)
      reconcileScheduleCron(stores, projectPath, task, stored, now)
      continue
    }
    const cron = DEFAULT_DREAM_SCHEDULES[task]
    stores.upsertDreamSchedule({
      projectPath,
      task,
      cron,
      // `''` and an impossible expression both yield null here, which the schema
      // documents as "never" — the runner skips those rows entirely.
      ...(nextDueAtMs(cron, now) === null ? {} : { nextDueAt: nextDueAtMs(cron, now) as number }),
      consecutiveFailures: 0,
      enabled: true,
      updatedAt: now,
    })
    seeded.push(task)
  }
  return { seeded, existing }
}

/**
 * Re-arm a row whose stored cron no longer matches the configured one.
 *
 * Ported from upstream `reconcileSchedule` (`dreamer/task-scheduler.ts:178`), which states
 * the rule and the reason:
 *
 *   "Preserve retries when retaining that slot; a schedule edit must not restart retries
 *    or use an old successful run to re-arm an already-consumed occurrence."
 *
 * So a schedule change does not simply overwrite `next_due_at` with the new slot: it takes
 * the EARLIER of the slot already held and the next slot the new cron produces. Shortening
 * a cadence therefore fires sooner; lengthening it never pushes an already-armed run out.
 *
 * This adapter previously ignored the stored `cron` entirely — the runner always read
 * `DEFAULT_DREAM_SCHEDULES` — so a schedule edit never re-armed anything. Measured
 * 2026-12-02: changing `compress-cues` from daily to hourly left every row pointing at the
 * next day's slot until it was patched by hand.
 */
function reconcileScheduleCron(
  stores: AdapterStores,
  projectPath: string,
  task: DreamTaskName,
  stored: DreamScheduleRow,
  now: number,
): void {
  const desired = DEFAULT_DREAM_SCHEDULES[task]
  // `stored.cron` is always a string in this schema (`''` = never), so there is no legacy
  // null case as in upstream; comparing directly covers both the change and the no-op.
  if (stored.cron === desired) return
  const candidate = nextDueAtMs(desired, now)
  const nextDueAt = candidate === null
    ? stored.nextDueAt
    : stored.nextDueAt === undefined
      ? candidate
      : Math.min(stored.nextDueAt, candidate)
  // Everything except the cadence is carried over verbatim: `lastRunAt`, `lastStatus`,
  // `lastError` and `consecutiveFailures` are about RUNS, and upstream is explicit that a
  // schedule edit "must not restart retries or use an old successful run to re-arm an
  // already-consumed occurrence".
  stores.upsertDreamSchedule({
    ...stored,
    cron: desired,
    ...nextDueAt === undefined ? {} : { nextDueAt },
    updatedAt: now,
  })
}

/**
 * Compute the next due instant after a run.
 *
 * Success → the next natural cron slot.
 * Skipped → the next natural cron slot, UNLESS the skip named a cause that
 * resolves itself (no LLM route yet, project root not registered yet). Those
 * carry `retryInMs` and get `min(cron slot, now + retry)`, because burning a
 * whole day on a condition that clears in minutes is how a remount silently
 * lost `verify` and `index-commits` for a day (measured 2026-11-17).
 * Failure → the earlier of (cron slot, exponential backoff), so a transient
 * failure retries soon while a persistent one settles back onto the cron
 * cadence after {@link BACKOFF_MAX_ATTEMPTS}.
 */
export function computeNextDue(input: {
  cron: string
  now: number
  /** The slot that was just satisfied — excluded so a DST repeated minute does not re-fire. */
  consumedScheduledAt?: number
  status: DreamRunStatus
  consecutiveFailures: number
  /** Set by a skip whose cause is environmental; see `DreamTaskResult.retryInMs`. */
  retryInMs?: number
}): number | null {
  const cronNext = nextDueAtMs(input.cron, input.now, input.consumedScheduledAt)
  if (input.status !== 'failed' && input.status !== 'skipped') return cronNext
  // An environmental skip keeps the task warm: `min(cronNext, now + retry)`.
  // It never delays a task past its own cron, so a profile that stays in this
  // state just retries cheaply instead of silently losing a day.
  if (input.status === 'skipped' && input.retryInMs !== undefined) {
    const retryAt = input.now + Math.max(1_000, input.retryInMs)
    return cronNext === null ? retryAt : Math.min(cronNext, retryAt)
  }
  if (input.status !== 'failed') return cronNext
  const retryAt = input.now + backoffMs(input.consecutiveFailures)
  if (cronNext === null) return retryAt
  return Math.min(cronNext, retryAt)
}

/**
 * Run every task that is due, oldest due instant first.
 *
 * Sequential on purpose: tasks share one database and the memory lease serialises
 * the ones that matter, so concurrency would only add write contention to the
 * same rows.
 */
export async function runDueDreamTasks(
  deps: DreamRunnerDeps,
  options: {
    limit?: number
    /**
     * Run NOW, ignoring the cron gate — upstream's `runManual(task?)`. A task may
     * be forced by name, or every enabled task of the project by omitting it.
     * `projectPath` is required because a manual run has no "due" row to read it
     * from.
     */
    readonly force?: { readonly projectPath: string; readonly task?: DreamTaskName }
  } = {},
): Promise<DreamRunOutcome[]> {
  const now = deps.now ?? Date.now
  const log = deps.log ?? ((): void => {})
  // Retire rows naming a task this build no longer runs — ACROSS ALL PROJECTS.
  //
  // `ensureDreamSchedules` already does this, but it runs once per project as
  // that project is first opened, so a deleted task's rows belonging to projects
  // nobody touches survive. Measured 2026-11-29: `auto-stage-global` was removed
  // from the code, 11 rows survived, and every tick logged `skipping unknown
  // task` — 156 journal rows. The schedule table is the one place that sees them
  // all, so the sweep belongs here rather than at seeding.
  for (const task of deps.stores.listUnknownDreamTasks?.(CANONICAL_DREAM_TASKS as readonly string[]) ?? []) {
    for (const projectPath of task.projects) deps.stores.deleteDreamSchedule(projectPath, task.task)
    log(`dream: retired ${String(task.projects.length)} schedule row(s) for removed task ${task.task}`)
  }
  // Reconcile stale crons AND seed missing tasks ACROSS ALL PROJECTS, for the same reason
  // the sweep above lives here: `ensureDreamSchedules` only sees a project when that
  // project is first opened, so anything the registry gained reaches a rarely-visited
  // project whenever somebody happens to open it — possibly never.
  //
  // Measured 2026-12-05 after deploying the other agent's work: changing `curate` to
  // `53 */6 * * *` left 11 of 12 rows on the old weekly slot, and five tasks
  // (`compress-cues`, `maintain-docs`, `map-memories`, `refresh-primers`, `verify-broad`)
  // existed for only 2 of 12 projects — the ten others had never been opened since those
  // tasks shipped, so they were not merely stale, they were absent.
  //
  // `ensureDreamSchedules` is idempotent and seeds only missing rows, so this costs a few
  // queries per project per tick and never resets a row that already exists.
  for (const projectPath of deps.stores.listDreamProjects?.() ?? []) {
    ensureDreamSchedules(deps.stores, projectPath, now())
  }
  const due = options.force === undefined
    ? deps.stores.listDueDreamTasks(now(), options.limit)
    : deps.stores
        .listDreamSchedules(options.force.projectPath)
        .filter(schedule => schedule.enabled !== false)
        .filter(schedule => options.force?.task === undefined || schedule.task === options.force.task)
  const outcomes: DreamRunOutcome[] = []
  // Global tasks (`backfill-vectors`, `evaluate-smart-notes`, `review-user-memories`,
  // `prune-journal`, `retrospective`) operate across the whole store rather than
  // per-project. Deduplicate them within a scheduled tick so 15 seeded projects do
  // not fan out into 15 identical runs per cron trigger: the first due row runs,
  // and sibling rows for the same global task advance their `nextDueAt` silently.
  const ranGlobalThisTick = new Set<DreamTaskName>()

  for (const schedule of due) {
    const task = schedule.task as DreamTaskName
    const projectPath = schedule.projectPath
    if (!(CANONICAL_DREAM_TASKS as readonly string[]).includes(task)) {
      // A row naming a task this build no longer knows (downgrade) must not wedge
      // the loop. Leave it alone; the next upsert replaces it if the code returns.
      log(`dream: skipping unknown task ${task}`, { projectPath })
      continue
    }
    if (options.force === undefined && isGlobalDreamTask(task)) {
      if (ranGlobalThisTick.has(task)) {
        const settledAt = now()
        const nextDueAt = computeNextDue({
          cron: schedule.cron,
          now: settledAt,
          ...schedule.nextDueAt === undefined ? {} : { consumedScheduledAt: schedule.nextDueAt },
          status: 'ok',
          consecutiveFailures: 0,
        })
        deps.stores.upsertDreamSchedule({
          ...schedule,
          ...nextDueAt === null ? {} : { nextDueAt },
          updatedAt: settledAt,
        })
        continue
      }
      ranGlobalThisTick.add(task)
    }

    const handler = deps.handlers[task]
    if (handler === undefined) {
      // Recorded rather than silently ignored: a task that exists in the registry
      // but has no implementation yet is a phase-ordering fact the dashboard
      // should show, not a mystery.
      const startedAt = now()
      const consecutive = schedule.consecutiveFailures
      const nextDueAt = computeNextDue({
        cron: schedule.cron,
        now: startedAt,
        ...schedule.nextDueAt === undefined ? {} : { consumedScheduledAt: schedule.nextDueAt },
        status: 'skipped',
        consecutiveFailures: consecutive,
      })
      deps.stores.recordDreamRun({
        projectPath,
        task,
        startedAt,
        finishedAt: startedAt,
        status: 'skipped',
        summary: 'no handler registered for this task in this build',
        nextDueAt,
        consecutiveFailures: consecutive,
      })
      outcomes.push({
        projectPath,
        task,
        status: 'skipped',
        skippedReason: 'no-handler',
        ...nextDueAt === null ? {} : { nextDueAt },
        consecutiveFailures: consecutive,
        itemsProcessed: 0,
        itemsChanged: 0,
        tokensUsed: 0,
      })
      continue
    }

    const capability = DREAM_TASK_CAPABILITIES[task]
    const leaseKey = leaseKeyFor(task, projectPath)
    const acquired = deps.lease.acquire(leaseKey)
    if (acquired === null) {
      // Another process owns this domain. The row stays due, so the next tick
      // retries without any bookkeeping — no counter, no error, no noise.
      const blocker = deps.lease.blocker(leaseKey)
      log(`dream: ${task} for ${projectPath} is leased elsewhere`, {
        ...blocker === null ? {} : { holderId: blocker.holderId, ownerPid: blocker.ownerPid },
      })
      outcomes.push({
        projectPath,
        task,
        status: 'skipped',
        skippedReason: 'lease-held',
        consecutiveFailures: schedule.consecutiveFailures,
        itemsProcessed: 0,
        itemsChanged: 0,
        tokensUsed: 0,
      })
      continue
    }

    const startedAt = now()
    let result: DreamTaskResult
    /**
     * Keep the lease alive while the handler runs.
     *
     * `lease.renew` existed from the start and had ZERO call sites: the row was
     * acquired, then left to expire after {@link DREAM_LEASE_TTL_MS} no matter how
     * long the run took. The lease is what makes two processes serialise, so once
     * it lapsed a second process could legitimately take it over and both would
     * write the same memory rows — the exact accident the lease module documents.
     * It is reachable: `verify` now allows 300s of model time, and its
     * `buildFileIndex` walk is outside that budget (20,001 files on `C:/data/code`
     * here). A third of the TTL leaves two renewal windows of slack.
     */
    const heartbeat = setInterval(() => {
      try {
        if (!deps.lease.renew(leaseKey)) {
          log(`dream[${task}]: lease lost while running; the run continues but its writes are no longer exclusive`, { projectPath })
        }
      } catch (error) {
        log(`dream[${task}]: lease renew failed: ${error instanceof Error ? error.message : String(error)}`, { projectPath })
      }
    }, deps.leaseHeartbeatMs ?? Math.max(1_000, Math.floor(DREAM_LEASE_TTL_MS / 3)))
    // Never hold the event loop open on account of the heartbeat.
    heartbeat.unref?.()
    try {
      result = await handler({
        projectPath,
        task,
        now: startedAt,
        tokenBudget: capability.tokenBudget,
        log: (message: string) => log(`dream[${task}]: ${message}`, { projectPath }),
      })
    } catch (error) {
      // A throwing handler is a failure, not a crash of the scheduler: one broken
      // task must not stop the others or take the host down.
      result = {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      clearInterval(heartbeat)
      deps.lease.release(leaseKey)
    }

    const finishedAt = now()
    // Backoff counts only failures; `skipped` and `ok` both reset it because the
    // code path completed.
    const consecutiveFailures = result.status === 'failed' ? schedule.consecutiveFailures + 1 : 0
    const nextDueAt = computeNextDue({
      cron: schedule.cron,
      now: finishedAt,
      ...schedule.nextDueAt === undefined ? {} : { consumedScheduledAt: schedule.nextDueAt },
      status: result.status,
      consecutiveFailures,
      ...result.retryInMs === undefined ? {} : { retryInMs: result.retryInMs },
    })

    // Token ceiling enforcement. A handler that overspent is recorded as failed
    // *after* the fact: refusing the write mid-run would leave half-applied
    // memory state, which is worse than an over-budget run that is then stopped
    // from happening again by the failure backoff.
    //
    // A budget of 0 is a REAL ceiling, not "unchecked": a host-only task has no
    // completion to pay for, so any reported tokens are a bug in the handler and
    // must not pass silently as a healthy run.
    const tokensUsed = result.tokensUsed ?? 0
    const overBudget = tokensUsed > capability.tokenBudget
    const status: DreamRunStatus = overBudget ? 'failed' : result.status
    const error = overBudget
      ? `token budget exceeded: used ${String(tokensUsed)} of ${String(capability.tokenBudget)}`
      : result.error

    deps.stores.recordDreamRun({
      projectPath,
      task,
      startedAt,
      finishedAt,
      status,
      itemsProcessed: result.itemsProcessed ?? 0,
      itemsChanged: result.itemsChanged ?? 0,
      tokensUsed,
      ...result.summary === undefined ? {} : { summary: result.summary },
      ...error === undefined ? {} : { error },
      nextDueAt,
      consecutiveFailures: overBudget && result.status !== 'failed' ? consecutiveFailures + 1 : consecutiveFailures,
    })

    log(`dream: ${task} for ${projectPath} → ${status}`, {
      itemsProcessed: result.itemsProcessed ?? 0,
      itemsChanged: result.itemsChanged ?? 0,
      tokensUsed,
      ...(nextDueAt === null ? { nextDueAt: null } : { nextDueAt }),
    })

    outcomes.push({
      projectPath,
      task,
      status,
      ...nextDueAt === null ? {} : { nextDueAt },
      consecutiveFailures: overBudget && result.status !== 'failed' ? consecutiveFailures + 1 : consecutiveFailures,
      itemsProcessed: result.itemsProcessed ?? 0,
      itemsChanged: result.itemsChanged ?? 0,
      tokensUsed,
      ...error === undefined ? {} : { error },
    })
  }

  return outcomes
}

/** True when `cron` parses and names at least one reachable instant. */
export function isRunnableSchedule(cron: string): boolean {
  if (cron.trim().length === 0) return false
  if (!parseCron(cron).ok) return false
  return nextDueAtMs(cron, Date.now()) !== null
}
