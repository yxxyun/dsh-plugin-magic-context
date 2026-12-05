/**
 * Due-task fairness: a task with many due rows must not starve the others.
 *
 * Measured 2026-12-04 00:43–01:49 on the live `dream_schedule`: `curate` sat due
 * for 21 minutes while `compress-cues` took the head of every tick, and
 * `index-commits` had 12 rows due from 00:43 that did not run until 01:47. The
 * old query sorted by `next_due_at` alone, so a short-period task with 12
 * project rows (and a skip path that re-arms it immediately) always came first.
 *
 * Round-robin over tasks bounds the wait at `taskCount - 1` positions regardless
 * of how many rows the neighbours carry, while each task's own rows keep their
 * due order.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStores, type AdapterStores } from '../src/core/stores.ts'

let dir: string
let stores: AdapterStores

const PROJECT = 'dir:fairness'

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mc-fair-'))
  stores = openStores(dir)
})

afterEach(() => {
  stores.close()
  rmSync(dir, { recursive: true, force: true })
})

/** One schedule row; `task` is a canonical name so the runner would accept it. */
function due(task: string, nextDueAt: number, project = PROJECT): void {
  stores.upsertDreamSchedule({
    projectPath: project, task, cron: '0 4 * * *', nextDueAt,
    consecutiveFailures: 0, enabled: true, updatedAt: 1,
  })
}

describe('listDueDreamTasks fairness', () => {
  it('interleaves tasks so a single-row task is not pushed behind a bulk one', () => {
    // `short` is due twelve times (one per project), `verify` exactly once.
    for (let i = 0; i < 12; i += 1) due('compress-cues', 100, `dir:bulk${String(i)}`)
    due('verify', 200)
    const tasks = stores.listDueDreamTasks(500).map(row => row.task)
    // Round one emits one row of each lane, so verify is second — not thirteenth.
    expect(tasks.slice(0, 2)).toEqual(['compress-cues', 'verify'])
    expect(tasks.filter(task => task === 'verify')).toHaveLength(1)
  })

  it("keeps each task's own rows in due order", () => {
    due('curate', 300, 'dir:b')
    due('curate', 100, 'dir:a')
    due('curate', 200, 'dir:c')
    const curateRows = stores.listDueDreamTasks(500).filter(row => row.task === 'curate')
    expect(curateRows.map(row => row.nextDueAt)).toEqual([100, 200, 300])
  })

  it('opens the round with the task that has waited longest', () => {
    due('verify', 900)
    due('curate', 100)
    due('compress-cues', 500)
    expect(stores.listDueDreamTasks(1_000).map(row => row.task)).toEqual(['curate', 'compress-cues', 'verify'])
  })

  it('still honours the row cap, and the cap cuts the TAIL', () => {
    for (let i = 0; i < 5; i += 1) due('compress-cues', 100 + i, `dir:b${String(i)}`)
    due('verify', 200)
    // cap 3 → one compress-cues, verify, then the second compress-cues.
    expect(stores.listDueDreamTasks(500, 3).map(row => row.task)).toEqual(['compress-cues', 'verify', 'compress-cues'])
  })

  it('leaves a task absent when it is not due', () => {
    due('compress-cues', 9_999)
    due('verify', 200)
    expect(stores.listDueDreamTasks(500).map(row => row.task)).toEqual(['verify'])
  })

  it('is deterministic for identical due instants', () => {
    due('verify', 100)
    due('curate', 100)
    const once = stores.listDueDreamTasks(500).map(row => `${row.task}:${row.projectPath}`)
    const twice = stores.listDueDreamTasks(500).map(row => `${row.task}:${row.projectPath}`)
    expect(once).toEqual(twice)
  })
})
