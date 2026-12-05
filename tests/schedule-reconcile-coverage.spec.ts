// A schedule change must reach every project, not just the one that happens to be open.
//
// `ensureDreamSchedules` reconciles a row's cron when that project is first opened — so a
// cron edited in `DEFAULT_DREAM_SCHEDULES` reaches a rarely-visited project whenever
// somebody opens it, which may be never.
//
// Measured 2026-12-05 after deploying the new curate cadence (`53` past every sixth hour):
// only the open project had switched; 11 of 12 rows still carried the old weekly slot. The
// runner already sweeps unknown tasks across ALL projects for exactly this reason ("the
// schedule table is the one place that sees them all"), so the cron reconcile belongs in
// the same pass.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const runner = readFileSync(new URL('../src/core/dream-runner.ts', import.meta.url), 'utf8')

describe('cron reconcile coverage', () => {
  it('reconciles every project from the tick, not only the opened one', () => {
    // The loop that walks all projects must run the seeding path, which both reconciles a
    // stale cron and seeds a task this build gained. Without it a registry change is a
    // per-project lottery.
    const sweep = /for \(const projectPath of deps\.stores\.listDreamProjects\?\.\(\) \?\? \[\]\) \{[\s\S]{0,320}?ensureDreamSchedules/.exec(runner)
    expect(sweep).not.toBeNull()
  })

  it('keeps the per-project seeding path as well', () => {
    // Both entry points must reconcile: seeding covers the first open, the sweep covers
    // every row after that.
    expect(runner.includes('reconcileScheduleCron(stores, projectPath, task, stored, now)')).toBe(true)
  })
})
