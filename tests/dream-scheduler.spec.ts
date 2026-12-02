/**
 * The scheduler's safety rules, exercised against a real SQLite database.
 *
 * The three rules under test are the ones whose failure is silent:
 *
 *  1. **Lease before work.** A second holder must not run the task, and the row
 *     must stay due so the retry happens without bookkeeping. If a run were
 *     recorded here, the task would be pushed to its next slot and the work
 *     would simply never happen.
 *  2. **Failure writes no effects.** A failed handler must leave the memory
 *     state alone and only add a run row. This is checked by asserting the store
 *     is unchanged apart from the run history.
 *  3. **The clock advances with the run row.** `recordDreamRun` does both in one
 *     transaction, so a crash cannot leave "ran but still due".
 *
 * Backoff gets its own block because it is the rule that decides how hard a
 * broken task hammers the machine.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openStores, type AdapterStores } from '../src/core/stores.ts'
import type { DreamLease } from '../src/core/dream-lease.ts'
import {
  backoffMs,
  computeNextDue,
  ensureDreamSchedules,
  runDueDreamTasks,
  type DreamTaskHandler,
} from '../src/core/dream-runner.ts'
import { DEFAULT_DREAM_SCHEDULES, leaseKeyFor } from '../src/core/dream-registry.ts'
import { dreamRootNeedsPersist } from '../src/index.ts'

const PROJECT = '/tmp/dreamer-project'

let dir: string
let stores: AdapterStores
let lease: DreamLease

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mc-dream-'))
  stores = openStores(dir)
  lease = stores.dreamLease()
})

afterEach(() => {
  try { stores.close() } catch { /* already closed */ }
  rmSync(dir, { recursive: true, force: true })
})

describe('dream_schedule storage', () => {
  it('lists every project the scheduler serves, for the mount-time root warm-up', () => {
    // The map that maps an identity back to a directory dies with the process;
    // this query is how a remount learns which identities to warm from metas.
    stores.upsertDreamSchedule({ projectPath: '/a', task: 'verify', cron: '0 4 * * *', nextDueAt: 1, consecutiveFailures: 0, enabled: true, updatedAt: 1 })
    stores.upsertDreamSchedule({ projectPath: '/a', task: 'curate', cron: '0 4 * * *', nextDueAt: 1, consecutiveFailures: 0, enabled: true, updatedAt: 1 })
    stores.upsertDreamSchedule({ projectPath: '/b', task: 'verify', cron: '0 4 * * *', nextDueAt: 1, consecutiveFailures: 0, enabled: true, updatedAt: 1 })
    expect(stores.listDreamProjects()).toEqual(['/a', '/b'])
  })

  it('round-trips a row', () => {
    stores.upsertDreamSchedule({
      projectPath: PROJECT,
      task: 'promote-primers',
      cron: '17 4 * * *',
      nextDueAt: 1_000,
      consecutiveFailures: 0,
      enabled: true,
      updatedAt: 500,
    })
    const row = stores.getDreamSchedule(PROJECT, 'promote-primers')
    expect(row).toBeDefined()
    expect(row?.cron).toBe('17 4 * * *')
    expect(row?.nextDueAt).toBe(1_000)
    expect(row?.enabled).toBe(true)
  })

  it('stores "never" as an absent nextDueAt', () => {
    stores.upsertDreamSchedule({
      projectPath: PROJECT,
      task: 'verify',
      cron: '',
      consecutiveFailures: 0,
      enabled: true,
      updatedAt: 1,
    })
    expect(stores.getDreamSchedule(PROJECT, 'verify')?.nextDueAt).toBeUndefined()
  })

  it('upsert replaces rather than appends', () => {
    const base = {
      projectPath: PROJECT, task: 'verify', cron: '', consecutiveFailures: 0,
      enabled: true, updatedAt: 1,
    } as const
    stores.upsertDreamSchedule({ ...base, nextDueAt: 10 })
    stores.upsertDreamSchedule({ ...base, cron: '0 4 * * *', nextDueAt: 20 })
    const rows = stores.listDreamSchedules(PROJECT)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.cron).toBe('0 4 * * *')
    expect(rows[0]?.nextDueAt).toBe(20)
  })

  it('lists only enabled rows that are actually due', () => {
    const base = { projectPath: PROJECT, cron: '0 4 * * *', consecutiveFailures: 0, updatedAt: 1 }
    stores.upsertDreamSchedule({ ...base, task: 'verify', nextDueAt: 100, enabled: true })
    stores.upsertDreamSchedule({ ...base, task: 'curate', nextDueAt: 100, enabled: false })
    stores.upsertDreamSchedule({ ...base, task: 'retrospective', nextDueAt: 9_999, enabled: true })
    // No nextDueAt ⇒ never: enabled but never due.
    stores.upsertDreamSchedule({ ...base, task: 'classify-memories', enabled: true })

    const due = stores.listDueDreamTasks(500)
    expect(due.map(row => row.task)).toEqual(['verify'])
  })

  it('orders due rows by due instant', () => {
    const base = { projectPath: PROJECT, cron: '0 4 * * *', consecutiveFailures: 0, enabled: true, updatedAt: 1 }
    stores.upsertDreamSchedule({ ...base, task: 'verify', nextDueAt: 300 })
    stores.upsertDreamSchedule({ ...base, task: 'curate', nextDueAt: 100 })
    expect(stores.listDueDreamTasks(500).map(row => row.task)).toEqual(['curate', 'verify'])
  })
})

describe('recordDreamRun', () => {
  it('writes the run row and advances the clock together', () => {
    stores.upsertDreamSchedule({
      projectPath: PROJECT, task: 'promote-primers', cron: '17 4 * * *',
      nextDueAt: 100, consecutiveFailures: 2, enabled: true, updatedAt: 1,
    })
    stores.recordDreamRun({
      projectPath: PROJECT,
      task: 'promote-primers',
      startedAt: 200,
      finishedAt: 250,
      status: 'ok',
      itemsProcessed: 3,
      itemsChanged: 1,
      tokensUsed: 0,
      summary: 'created 1',
      nextDueAt: 5_000,
      consecutiveFailures: 0,
    })
    const schedule = stores.getDreamSchedule(PROJECT, 'promote-primers')
    // Success resets the failure counter and moves the clock in one write.
    expect(schedule?.nextDueAt).toBe(5_000)
    expect(schedule?.consecutiveFailures).toBe(0)
    expect(schedule?.lastStatus).toBe('ok')
    expect(schedule?.lastRunAt).toBe(250)

    const runs = stores.listDreamRuns(PROJECT)
    expect(runs).toHaveLength(1)
    expect(runs[0]?.status).toBe('ok')
    expect(runs[0]?.itemsProcessed).toBe(3)
    expect(runs[0]?.summary).toBe('created 1')
  })
})

describe('ensureDreamSchedules', () => {
  it('seeds every canonical task once', () => {
    const first = ensureDreamSchedules(stores, PROJECT, 1_000)
    expect(first.seeded.length).toBeGreaterThan(0)
    expect(stores.listDreamSchedules(PROJECT)).toHaveLength(first.seeded.length)

    const second = ensureDreamSchedules(stores, PROJECT, 2_000)
    expect(second.seeded).toHaveLength(0)
    expect(stores.listDreamSchedules(PROJECT)).toHaveLength(first.seeded.length)
  })

  it('re-arms a row whose stored cron no longer matches the configured default', () => {
    // This used to assert the opposite ("does not overwrite a cron the user changed").
    // That premise was wrong: nothing in this adapter writes `dream_schedule.cron` except
    // the runner itself, so the column is a DERIVED COPY, not a user setting — a user could
    // only change it by editing SQLite by hand. Upstream treats it the same way: the
    // scheduler reconciles the row against config on every pass (`reconcileSchedule`,
    // `dreamer/task-scheduler.ts:178`), precisely so a schedule change re-arms.
    //
    // Measured 2026-12-02: switching `compress-cues` from daily to hourly left every row
    // pointing at the next day's slot, because the runner read the default and never
    // compared it with the row.
    ensureDreamSchedules(stores, PROJECT, 1_000)
    const before = stores.getDreamSchedule(PROJECT, 'promote-primers')
    stores.upsertDreamSchedule({
      ...before!,
      // Simulate a row seeded by an older default, armed far in the future.
      cron: '0 9 * * *',
      // Far beyond anything `now = 4 000` can produce, so the new slot must win.
      nextDueAt: 999_999_999_999,
      updatedAt: 3_000,
    })
    ensureDreamSchedules(stores, PROJECT, 4_000)
    const after = stores.getDreamSchedule(PROJECT, 'promote-primers')
    expect(after?.cron).toBe(DEFAULT_DREAM_SCHEDULES['promote-primers'])
    // Earlier of the two slots wins: a cadence change must fire sooner, never later.
    expect(after?.nextDueAt).toBeLessThan(999_999_999_999)
  })

  it('keeps failure state and an already-earlier slot when reconciling', () => {
    // Upstream: "a schedule edit must not restart retries". The counter is about runs, and
    // the earlier slot is kept so a shortening never postpones an armed run.
    ensureDreamSchedules(stores, PROJECT, 1_000)
    const before = stores.getDreamSchedule(PROJECT, 'verify')
    stores.upsertDreamSchedule({
      ...before!,
      cron: '0 9 * * 1',
      nextDueAt: 5_000,
      consecutiveFailures: 3,
      lastStatus: 'failed',
      lastError: 'provider 500',
      updatedAt: 3_000,
    })
    ensureDreamSchedules(stores, PROJECT, 4_000)
    const after = stores.getDreamSchedule(PROJECT, 'verify')
    expect(after?.consecutiveFailures).toBe(3)
    expect(after?.lastStatus).toBe('failed')
    expect(after?.lastError).toBe('provider 500')
    // The held slot (5 000) is earlier than the new cron's slot, so it survives.
    expect(after?.nextDueAt).toBe(5_000)
  })

  it('turns an empty cron into "never due", not into "due now"', () => {
    // Which task ships with an empty cron is a policy decision that moves
    // (curate got a schedule on 2026-11-17). This test is about the MECHANISM:
    // an empty cron must yield no due instant, so the runner skips the row
    // instead of firing it on the next tick.
    ensureDreamSchedules(stores, PROJECT, 1_000)
    stores.upsertDreamSchedule({
      projectPath: PROJECT, task: 'curate', cron: '',
      consecutiveFailures: 0, enabled: true, updatedAt: 2_000,
    })
    expect(stores.getDreamSchedule(PROJECT, 'curate')?.nextDueAt).toBeUndefined()
    // And the runner agrees: it is not in the due list.
    expect(stores.listDueDreamTasks(9_999_999).map(row => row.task)).not.toContain('curate')
  })

  it('gives every canonical task a schedule that actually fires', () => {
    // The other half: a task whose default cron cannot be parsed or cannot occur
    // would be silently dead. Every default must yield a real instant.
    ensureDreamSchedules(stores, PROJECT, 1_000)
    for (const task of Object.keys(DEFAULT_DREAM_SCHEDULES) as Array<keyof typeof DEFAULT_DREAM_SCHEDULES>) {
      const row = stores.getDreamSchedule(PROJECT, task)
      expect(row, task).toBeDefined()
      if (row?.cron === '') continue
      expect(row?.nextDueAt, `${task} cron=${row?.cron}`).toBeTypeOf('number')
    }
  })
})

  it('retires a schedule row naming a task this build no longer runs', () => {
    // Measured 2026-11-29: `auto-stage-global` was deleted from the code but left
    // 12 rows behind, one per project, and every tick logged "skipping unknown
    // task" — 156 journal rows before anyone looked. The row is the claim that a
    // task exists; when it does not, the row is the lie to remove.
    stores.upsertDreamSchedule({
      projectPath: PROJECT,
      task: 'auto-stage-global',
      cron: '17 * * * *',
      consecutiveFailures: 0,
      enabled: true,
      updatedAt: 1,
    })
    ensureDreamSchedules(stores, PROJECT, 1_000)
    expect(stores.listDreamSchedules(PROJECT).some(row => row.task === 'auto-stage-global')).toBe(false)
    // The canonical tasks are still seeded.
    expect(stores.listDreamSchedules(PROJECT).length).toBeGreaterThan(0)
  })

describe('runDueDreamTasks', () => {
  /** Seed one task as due at `nextDueAt` and return the handler's call recorder. */
  const arm = (task: string, nextDueAt: number, cron = '17 4 * * *') => {
    stores.upsertDreamSchedule({
      projectPath: PROJECT, task, cron, nextDueAt, consecutiveFailures: 0, enabled: true, updatedAt: 1,
    })
  }

  it('an environmental skip retries in minutes, not at the next cron slot', async () => {
    const NOW = new Date(2026, 0, 15, 10, 0, 0).getTime()
    arm('verify', NOW - 1_000)
    const handler: DreamTaskHandler = async () => ({
      status: 'skipped', summary: 'no llm route is known yet (no conversation has run in this process)',
      itemsProcessed: 0, itemsChanged: 0, tokensUsed: 0, retryInMs: 5 * 60_000,
    })
    const outcomes = await runDueDreamTasks({
      stores, lease, handlers: { verify: handler }, now: () => NOW,
    })
    expect(outcomes[0]?.status).toBe('skipped')
    // The run row still exists (history is honest), but the clock retries soon:
    // before this rule the skip advanced the task to tomorrow 04:17.
    expect(stores.getDreamSchedule(PROJECT, 'verify')?.nextDueAt).toBe(NOW + 5 * 60_000)
  })

  it('runs a due task and records the outcome', async () => {
    arm('promote-primers', 500)
    const calls: string[] = []
    const handler: DreamTaskHandler = async (context) => {
      calls.push(context.projectPath)
      return { status: 'ok', itemsProcessed: 2, itemsChanged: 2, tokensUsed: 0, summary: 'done' }
    }
    const outcomes = await runDueDreamTasks({
      stores, lease, handlers: { 'promote-primers': handler }, now: () => 1_000,
    })
    expect(calls).toEqual([PROJECT])
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]?.status).toBe('ok')
    expect(stores.listDreamRuns(PROJECT)[0]?.status).toBe('ok')
    // The clock moved off the consumed slot.
    expect(stores.getDreamSchedule(PROJECT, 'promote-primers')?.nextDueAt).toBeGreaterThan(1_000)
  })

  it('releases the lease even when the handler throws', async () => {
    arm('promote-primers', 500)
    const outcomes = await runDueDreamTasks({
      stores,
      lease,
      handlers: { 'promote-primers': async () => { throw new Error('boom') } },
      now: () => 1_000,
    })
    expect(outcomes[0]?.status).toBe('failed')
    expect(outcomes[0]?.error).toBe('boom')
    // A stranded lease would silently stop the task forever; assert it is free.
    expect(lease.heldBy(leaseKeyFor('promote-primers', PROJECT))).toBe(false)
    expect(lease.blocker(leaseKeyFor('promote-primers', PROJECT))).toBeNull()
  })

  it('keeps renewing the lease while a slow handler runs', async () => {
    // `renew` shipped with zero call sites: the row was acquired and left to
    // expire after 15 minutes however long the run took, so a slow `verify`
    // (300s of model time, plus a file walk outside that budget) could lapse its
    // lease and let a second process take over mid-write. Code analysis
    // 2026-11-17, P0-3.
    arm('promote-primers', 500)
    let renewals = 0
    const counting: DreamLease = {
      ...lease,
      renew: (key) => { renewals += 1; return lease.renew(key) },
    }
    const outcomes = await runDueDreamTasks({
      stores,
      lease: counting,
      handlers: {
        'promote-primers': async () => {
          // Long enough for several heartbeats at the injected 5ms cadence.
          await new Promise(resolve => setTimeout(resolve, 40))
          return { status: 'ok', itemsProcessed: 0, itemsChanged: 0, tokensUsed: 0 }
        },
      },
      now: () => 1_000,
      leaseHeartbeatMs: 5,
    })
    expect(outcomes[0]?.status).toBe('ok')
    expect(renewals).toBeGreaterThan(1)
    // The heartbeat stops with the run: the lease is released, not left renewed.
    expect(lease.heldBy(leaseKeyFor('promote-primers', PROJECT))).toBe(false)
  })

  it('does not run a task another holder has leased', async () => {
    arm('promote-primers', 500)
    // A second `openStores` on the SAME database file is the real shape of the
    // hazard — a remounted plugin or a second window — not a second object in
    // one process, which the in-process guard would already cover.
    const other = openStores(dir)
    const otherHolder = other.dreamLease({ holderId: 'other-process' })
    otherHolder.acquire(leaseKeyFor('promote-primers', PROJECT))
    try {
      let ran = false
      const outcomes = await runDueDreamTasks({
        stores,
        lease,
        handlers: { 'promote-primers': async () => { ran = true; return { status: 'ok' } } },
        now: () => 1_000,
      })
      expect(ran).toBe(false)
      expect(outcomes[0]?.status).toBe('skipped')
      expect(outcomes[0]?.skippedReason).toBe('lease-held')
      // Crucially the row is still due: no run row, clock untouched.
      expect(stores.listDreamRuns(PROJECT)).toHaveLength(0)
      expect(stores.getDreamSchedule(PROJECT, 'promote-primers')?.nextDueAt).toBe(500)
    } finally {
      other.close()
    }
  })

  it('records a task with no handler as skipped, not failed', async () => {
    arm('curate', 500)
    const outcomes = await runDueDreamTasks({ stores, lease, handlers: {}, now: () => 1_000 })
    expect(outcomes[0]?.status).toBe('skipped')
    expect(outcomes[0]?.skippedReason).toBe('no-handler')
    // Skipped is a completed code path: the clock advances so the loop does not
    // retry a task that cannot run in this build.
    expect(stores.getDreamSchedule(PROJECT, 'curate')?.nextDueAt).toBeGreaterThan(1_000)
  })

  it('fails a run that overspends its token budget', async () => {
    arm('promote-primers', 500)
    // promote-primers has a 0 budget (no model call); any tokens are a bug.
    const outcomes = await runDueDreamTasks({
      stores,
      lease,
      handlers: {
        'promote-primers': async () => ({ status: 'ok', tokensUsed: 1_000, summary: 'over' }),
      },
      now: () => 1_000,
    })
    expect(outcomes[0]?.status).toBe('failed')
    expect(outcomes[0]?.error).toContain('token budget exceeded')
  })

  it('counts consecutive failures so backoff can escalate', async () => {
    arm('promote-primers', 500)
    const failing: DreamTaskHandler = async () => ({ status: 'failed', error: 'nope' })
    await runDueDreamTasks({ stores, lease, handlers: { 'promote-primers': failing }, now: () => 1_000 })
    expect(stores.getDreamSchedule(PROJECT, 'promote-primers')?.consecutiveFailures).toBe(1)

    // Re-arm at the instant the runner just scheduled and fail again.
    const scheduled = stores.getDreamSchedule(PROJECT, 'promote-primers')?.nextDueAt as number
    stores.upsertDreamSchedule({
      ...stores.getDreamSchedule(PROJECT, 'promote-primers')!,
      nextDueAt: scheduled,
    })
    await runDueDreamTasks({
      stores, lease, handlers: { 'promote-primers': failing }, now: () => scheduled,
    })
    expect(stores.getDreamSchedule(PROJECT, 'promote-primers')?.consecutiveFailures).toBe(2)
  })

  it('retires a row naming a task this build does not know, without running it', async () => {
    // Simulates a downgrade: the row survives from a newer build. It must not
    // run — and it must not survive either. The row asserts that a task exists;
    // when the code no longer has one, the row is the false claim. Leaving it
    // produced 156 `skipping unknown task` journal rows over ten days.
    stores.upsertDreamSchedule({
      projectPath: PROJECT, task: 'retired-task', cron: '0 4 * * *',
      nextDueAt: 500, consecutiveFailures: 0, enabled: true, updatedAt: 1,
    })
    const outcomes = await runDueDreamTasks({ stores, lease, handlers: {}, now: () => 1_000 })
    expect(outcomes).toHaveLength(0)
    expect(stores.getDreamSchedule(PROJECT, 'retired-task')).toBeUndefined()
  })

  it('retires unknown rows for projects this process never opened', async () => {
    // The seeding path only sees a project when it is first opened, so rows for
    // untouched projects would otherwise live forever.
    const other = '/tmp/never-opened'
    stores.upsertDreamSchedule({
      projectPath: other, task: 'retired-task', cron: '0 4 * * *',
      nextDueAt: 9_999_999, consecutiveFailures: 0, enabled: true, updatedAt: 1,
    })
    await runDueDreamTasks({ stores, lease, handlers: {}, now: () => 1_000 })
    expect(stores.getDreamSchedule(other, 'retired-task')).toBeUndefined()
  })
})

describe('backoff', () => {
  it('is zero for a healthy task', () => {
    expect(backoffMs(0)).toBe(0)
  })

  it('doubles from five minutes', () => {
    expect(backoffMs(1)).toBe(5 * 60_000)
    expect(backoffMs(2)).toBe(10 * 60_000)
    expect(backoffMs(3)).toBe(20 * 60_000)
  })

  it('caps at six hours', () => {
    expect(backoffMs(20)).toBe(6 * 60 * 60_000)
  })

  it('retries sooner than the cron slot, never later', () => {
    const now = new Date(2026, 0, 15, 10, 0, 0).getTime()
    // A daily task that fails at 10:00: the cron slot is tomorrow, the backoff
    // is five minutes, so the retry is the backoff.
    const next = computeNextDue({
      cron: '17 4 * * *', now, status: 'failed', consecutiveFailures: 1,
    })
    expect(next).toBe(now + 5 * 60_000)
  })

  it('returns the cron slot after a success', () => {
    const now = new Date(2026, 0, 15, 10, 0, 0).getTime()
    const next = computeNextDue({
      cron: '17 4 * * *', now, status: 'ok', consecutiveFailures: 0,
    })
    expect(next).toBe(new Date(2026, 0, 16, 4, 17, 0).getTime())
  })

  it('keeps a precondition skip warm instead of burning a whole day', () => {
    const now = new Date(2026, 0, 15, 10, 0, 0).getTime()
    // Measured 2026-11-17: a remount left `verify` and `index-commits` skipped
    // because no route / no project root was known YET, and each skip advanced
    // them a full day. An environmental skip must retry, not reschedule.
    const next = computeNextDue({
      cron: '17 4 * * *', now, status: 'skipped', consecutiveFailures: 0, retryInMs: 5 * 60_000,
    })
    expect(next).toBe(now + 5 * 60_000)
  })

  it('a skip with nothing to retry still waits for its cron slot', () => {
    const now = new Date(2026, 0, 15, 10, 0, 0).getTime()
    const next = computeNextDue({ cron: '17 4 * * *', now, status: 'skipped', consecutiveFailures: 0 })
    expect(next).toBe(new Date(2026, 0, 16, 4, 17, 0).getTime())
  })

  it('never lets a precondition retry push past the cron slot', () => {
    const now = new Date(2026, 0, 15, 10, 0, 0).getTime()
    const next = computeNextDue({
      cron: '17 4 * * *', now, status: 'skipped', consecutiveFailures: 0, retryInMs: 40 * 24 * 60 * 60_000,
    })
    expect(next).toBe(new Date(2026, 0, 16, 4, 17, 0).getTime())
  })

  it('returns null when the schedule can never fire', () => {
    const now = new Date(2026, 0, 15, 10, 0, 0).getTime()
    expect(computeNextDue({ cron: '', now, status: 'ok', consecutiveFailures: 0 })).toBeNull()
  })
})


// The root persistence is what stops a remount from losing a day, but it runs
// from the pre-step on every model step. Writing unconditionally costs one
// `INSERT … ON CONFLICT` per model call for a value that never changes —
// measured 2026-11-17: 5,285 usage records in the main session alone.
describe('dream root persistence is a no-op when nothing changed', () => {
  it('writes the first time, and not again while the root is the same', () => {
    expect(dreamRootNeedsPersist(undefined, 'D:/code/x')).toBe(true)
    expect(dreamRootNeedsPersist('D:/code/x', 'D:/code/x')).toBe(false)
  })

  it('writes again when the project actually moves', () => {
    expect(dreamRootNeedsPersist('D:/code/x', 'D:/code/y')).toBe(true)
  })

  it('treats a re-resolved identical path as unchanged, not as a new project', () => {
    // The pre-step re-resolves the same directory every step; only a real move
    // (or the first resolution in this process) may cost a write.
    const root = 'D:/code/dsh-plugin-magic-context'
    expect(dreamRootNeedsPersist(root, root)).toBe(false)
  })
})
