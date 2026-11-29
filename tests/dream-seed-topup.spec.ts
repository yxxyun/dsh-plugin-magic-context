/**
 * A project seeded under an older task list must pick up the tasks added since.
 *
 * Measured 2026-11-29: the canonical list grew from 11 entries to 15 across three
 * releases. `dir:addef9f024b0` was seeded at 11 on 11-28 and still had exactly 11
 * on 11-29 — no `compress-cues`, `maintain-docs`, `map-memories`,
 * `refresh-primers`, `verify-broad`. The scheduler iterated that project every
 * tick and reported nothing, because a per-process guard believed the project had
 * already been seeded and returned before looking.
 *
 * The consequence was invisible from every angle except the database: the project
 * being actively worked on was the one where the new lanes could never run.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CANONICAL_DREAM_TASKS } from '../src/core/dream-registry.ts'
import { ensureDreamSchedules } from '../src/core/dream-runner.ts'
import { openStores } from '../src/core/stores.ts'

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-seed-'))
  // `openStores` takes a DATA DIRECTORY, not a db path.
  const stores = openStores(dir)
  return { stores, done: () => { try { stores.close() } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }) } }
}

const PROJECT = 'dir:addef9f024b0'

describe('schedule seeding follows the task list', () => {
  it('seeds every canonical task for a fresh project', () => {
    const h = harness()
    try {
      const { seeded } = ensureDreamSchedules(h.stores, PROJECT, 1_000)
      expect(seeded.length).toBe(CANONICAL_DREAM_TASKS.length)
      const rows = h.stores.listDreamSchedules(PROJECT).map(row => row.task)
      expect(new Set(rows)).toEqual(new Set(CANONICAL_DREAM_TASKS))
    } finally { h.done() }
  })

  it('adds the tasks a previously-seeded project is missing', () => {
    const h = harness()
    try {
      // A project seeded when the list was shorter: model the 11-entry era by
      // seeding, then deleting the five later additions.
      ensureDreamSchedules(h.stores, PROJECT, 1_000)
      const added = ['compress-cues', 'maintain-docs', 'map-memories', 'refresh-primers', 'verify-broad']
      for (const task of added) h.stores.deleteDreamSchedule(PROJECT, task as never)
      expect(h.stores.listDreamSchedules(PROJECT).length).toBe(CANONICAL_DREAM_TASKS.length - added.length)

      // The second call is the whole point: it must notice the gap.
      const { seeded, existing } = ensureDreamSchedules(h.stores, PROJECT, 2_000)
      expect(new Set(seeded)).toEqual(new Set(added))
      expect(existing.length).toBe(CANONICAL_DREAM_TASKS.length - added.length)
      expect(new Set(h.stores.listDreamSchedules(PROJECT).map(row => row.task)))
        .toEqual(new Set(CANONICAL_DREAM_TASKS))
    } finally { h.done() }
  })

  it('is idempotent, so running it every pass costs no rows', () => {
    const h = harness()
    try {
      ensureDreamSchedules(h.stores, PROJECT, 1_000)
      const before = h.stores.listDreamSchedules(PROJECT).length
      const { seeded } = ensureDreamSchedules(h.stores, PROJECT, 2_000)
      // The guard that used to prevent this call was there for a reason — but the
      // idempotence already provides it, and unlike a process-local Set the check
      // cannot go stale.
      expect(seeded).toEqual([])
      expect(h.stores.listDreamSchedules(PROJECT).length).toBe(before)
    } finally { h.done() }
  })

  it('does not disturb a project’s run history when topping up', () => {
    const h = harness()
    try {
      ensureDreamSchedules(h.stores, PROJECT, 1_000)
      // A run that happened under the old list: its counters must survive a top-up,
      // or every release would silently reset the failure streak of every project.
      const row = h.stores.getDreamSchedule(PROJECT, 'verify')
      expect(row).toBeDefined()
      h.stores.upsertDreamSchedule({
        projectPath: PROJECT,
        task: 'verify',
        cron: row?.cron ?? '27 */2 * * *',
        nextDueAt: row?.nextDueAt ?? 9_000,
        consecutiveFailures: 3,
        enabled: true,
        updatedAt: 1_500,
      })
      h.stores.deleteDreamSchedule(PROJECT, 'compress-cues' as never)
      ensureDreamSchedules(h.stores, PROJECT, 2_000)
      expect(h.stores.getDreamSchedule(PROJECT, 'verify')?.consecutiveFailures).toBe(3)
    } finally { h.done() }
  })
})
