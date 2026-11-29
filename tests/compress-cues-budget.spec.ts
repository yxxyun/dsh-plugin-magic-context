/**
 * The over-budget verdict, which fired for all thirty cues in one run.
 *
 * Measured 2026-11-29: `compress-cues` wrote 30/30 for one project and then rejected
 * 30/30 for another, with the same code, the same prompt and SHORTER memories
 * (average 174 chars vs 195). An offline replay of the same writer and pool with
 * known-good cues wrote 30/30, so the verdict itself is not the defect — the model's
 * answers were.
 *
 * These tests pin the verdict so a future change cannot make it silently stricter:
 * a lane that rejects everything looks identical to a lane that produces nothing.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureOwnCorpusStore } from '../src/core/corpus-store.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import { cueBudgetFor, runCompressCuesTick } from '../src/core/compress-cues.ts'

const ID = 'git:cues'

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-cues-'))
  const dbPath = join(dir, 'memories.db')
  ensureOwnCorpusStore(dbPath)
  const writer = openMemoryWriter({ dbPath, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, now: () => 1_000 })
  return { writer, done: () => { try { writer.close() } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }) } }
}

function seed(writer: ReturnType<typeof harness>['writer'], count: number): { id: number; importance: number }[] {
  const out: { id: number; importance: number }[] = []
  for (let i = 0; i < count; i += 1) {
    // The importance must reach the ROW, because the budget derives from it: a
    // helper computing its own number would test a budget the writer never applied
    // (the first version of this file did exactly that, and three tests failed for
    // the wrong reason).
    const importance = i % 2 === 0 ? 95 : 40
    const written = writer.writeMemory({
      identity: ID, category: 'CONSTRAINTS', importance,
      content: `fact number ${String(i)} about the scheduler`, sessionId: 's',
    })
    out.push({ id: (written as { id: number }).id, importance })
  }
  return out
}

const cueFor = (id: number, body: string) => `<cue id="${String(id)}">${body}</cue>`

describe('the over-budget verdict', () => {
  it('accepts a cue exactly at its budget', async () => {
    const h = harness()
    try {
      const rows = seed(h.writer, 1)
      const id = rows[0]?.id as number
      const budget = cueBudgetFor(95)
      // Exactly at the limit must pass: `> budget` is the rule, not `>=`.
      const body = 'x'.repeat(budget)
      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${cueFor(id, body)}</cues>` } } },
      })
      {
        expect(outcome.written).toBe(1)
        expect(outcome.rejected).toBe(0)
      }
    } finally { h.done() }
  })

  it('rejects one character over, because a cut anchor loses its tail', async () => {
    // Matches upstream's `validateCue` (`cue-validation.ts:48`): over-budget is refused,
    // not trimmed. What upstream adds is the deterministic fallback below, so a refused
    // row is not refused forever.
    const h = harness()
    try {
      const rows = seed(h.writer, 1)
      const id = rows[0]?.id as number
      const budget = cueBudgetFor(95)
      const over = 'x'.repeat(budget + 1)
      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${cueFor(id, over)}</cues>` } } },
      })
      {
        expect(outcome.written).toBe(0)
        expect(outcome.rejected).toBe(1)
        expect(h.writer.muralCueState(ID, [id]).get(id)?.cue ?? null).toBeNull()
      }
    } finally { h.done() }
  })

  it('builds a deterministic cue once the model has failed enough times', async () => {
    // Upstream runs `deterministicFallbackCue` after three failures. Two rejections here
    // used to latch the row permanently: measured 2026-11-29 20:01, 25 of 30 cues were
    // over budget and those 25 rows could never be retried while their text was unchanged.
    const h = harness()
    try {
      const rows = seed(h.writer, 1)
      const id = rows[0]?.id as number
      const budget = cueBudgetFor(95)
      const over = 'x'.repeat(budget + 5)
      // `await`ed inside the try, not returned from it: a returned promise runs `finally`
      // the moment it is created, which closed the writer mid-test and made the second
      // pass read an empty pool.
      {
        const first = await runCompressCuesTick({
          writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
          llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${cueFor(id, over)}</cues>` } } },
        })
        expect(first.rejected).toBe(1)
        expect(first.fallback ?? 0).toBe(0)

        // Second pass: the rejection count is now 1, so this one is refused again.
        const second = await runCompressCuesTick({
          writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 3_000,
          llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${cueFor(id, over)}</cues>` } } },
        })
        expect(second.rejected).toBe(1)
        expect(second.fallback ?? 0).toBe(0)

        // Third pass: two rejections on record, so the fallback takes over and the row
        // finally gets an anchor that fits.
        const third = await runCompressCuesTick({
          writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 4_000,
          llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${cueFor(id, over)}</cues>` } } },
        })
        expect(third.fallback ?? 0).toBe(1)
        const stored = h.writer.muralCueState(ID, [id]).get(id)?.cue ?? ''
        expect(stored.length).toBeGreaterThan(0)
        expect([...stored].length).toBeLessThanOrEqual(budget)
      }
    } finally { h.done() }
  })

  it('falls back to the memory itself when the candidate is only its own id', async () => {
    const h = harness()
    try {
      const rows = seed(h.writer, 1)
      const id = rows[0]?.id as number
      // Two priming rejections, then a candidate that strips to nothing.
      {
        for (const now of [2_000, 3_000]) {
          await runCompressCuesTick({
            writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => now,
            llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${cueFor(id, 'y'.repeat(cueBudgetFor(95) + 1))}</cues>` } } },
          })
        }
        const out = await runCompressCuesTick({
          writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 4_000,
          llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${cueFor(id, `#${String(id)}`)}</cues>` } } },
        })
        // The candidate is empty after stripping, so the fallback slices the memory. An
        // empty anchor is never stored: a blank line in `<mural>` costs tokens and
        // recalls nothing.
        expect(out.fallback ?? 0).toBe(1)
        const stored = h.writer.muralCueState(ID, [id]).get(id)?.cue ?? ''
        expect(stored.length).toBeGreaterThan(0)
        expect(stored).not.toBe(`#${String(id)}`)
      }
    } finally { h.done() }
  })

  it('skips rows the caller already handled in this tick', async () => {
    const h = harness()
    try {
      const rows = seed(h.writer, 4)
      const ids = rows.map(row => row.id)
      const good = ids.map(id => cueFor(id, 'short anchor')).join('')
      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        // The handler drains several chunks per tick and passes back what it touched;
        // asking about the same rows twice would spend the budget on answers held already.
        excludeIds: [ids[0] as number, ids[1] as number],
        llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${good}</cues>` } } },
      })
      expect(outcome.scanned).toBe(2)
      expect(outcome.handledIds).toEqual([ids[2], ids[3]])
      expect(outcome.written).toBe(2)
    } finally { h.done() }
  })

  it('reports the ids it examined so a caller can exclude them next', async () => {
    const h = harness()
    try {
      const rows = seed(h.writer, 2)
      const ids = rows.map(row => row.id)
      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${ids.map(id => cueFor(id, 'a→b')).join('')}</cues>` } } },
      })
      expect(outcome.handledIds).toEqual(ids)
    } finally { h.done() }
  })
})
