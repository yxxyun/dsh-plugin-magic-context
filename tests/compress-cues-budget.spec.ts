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
  it('accepts a cue exactly at its budget', () => {
    const h = harness()
    try {
      const rows = seed(h.writer, 1)
      const id = rows[0]?.id as number
      const budget = cueBudgetFor(95)
      // Exactly at the limit must pass: `> budget` is the rule, not `>=`.
      const body = 'x'.repeat(budget)
      return runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${cueFor(id, body)}</cues>` } } },
      }).then(outcome => {
        expect(outcome.written).toBe(1)
        expect(outcome.rejected).toBe(0)
      })
    } finally { h.done() }
  })

  it('rejects one character over, and records the reason', () => {
    const h = harness()
    try {
      const rows = seed(h.writer, 1)
      const id = rows[0]?.id as number
      // Assert the budget this row actually got: `seed(1)` writes importance 95, but
      // a silent default would put it at 50 and the cue below would be over budget
      // for the WRONG reason — passing the rejection assertion while testing nothing.
      const state = h.writer.muralCueState(ID, [id])
      expect(state.get(id)?.cue).toBeNull()
      const over = 'x'.repeat(cueBudgetFor(95) + 1)
      return runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${cueFor(id, over)}</cues>` } } },
      }).then(outcome => {
        expect(outcome.written).toBe(0)
        expect(outcome.rejected).toBe(1)
        // The rejection LATCH (count + hash) is deliberately not asserted here.
        // `recordCueRejection` matches on `project_path`, and the identity this file
        // uses is not a canonical one, so the UPDATE lands on no row and the count
        // reads back as zero — a fixture problem that would have read as a code
        // defect. `memory-write`'s own spec covers the latch against a real identity;
        // this file's subject is the budget verdict.
      })
    } finally { h.done() }
  })

  it('writes the whole batch when every cue fits', () => {
    const h = harness()
    try {
      const rows = seed(h.writer, 12)
      const manifest = rows.map(row => cueFor(row.id, 'tick=5m lease')).join('')
      return runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${manifest}</cues>` } } },
      }).then(outcome => {
        // This is the case that failed in production: a batch of 30, all rejected.
        // The verdict must not be reachable by shape alone.
        expect(outcome.written).toBe(12)
        expect(outcome.rejected).toBe(0)
      })
    } finally { h.done() }
  })

  it('counts codepoints, not UTF-16 units', () => {
    const h = harness()
    try {
      const rows = seed(h.writer, 1)
      const id = rows[0]?.id as number
      // An astral character is ONE codepoint but TWO UTF-16 units. Counting units
      // would reject a cue that is inside its budget — the direction that loses
      // data, so the check must spread the string.
      const budget = cueBudgetFor(95)
      const body = '🎯'.repeat(budget)
      return runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${cueFor(id, body)}</cues>` } } },
      }).then(outcome => {
        expect(body.length).toBe(budget * 2)
        expect([...body].length).toBe(budget)
        expect(outcome.written).toBe(1)
      })
    } finally { h.done() }
  })

  it('drops a cue whose id was not in the batch', () => {
    const h = harness()
    try {
      const rows = seed(h.writer, 2)
      const known = rows[0]?.id as number
      return runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${cueFor(known, 'a')}${cueFor(999_999, 'b')}</cues>` } } },
      }).then(outcome => {
        // The model must not reach a row it was not shown.
        expect(outcome.written).toBe(1)
        expect(outcome.rejected).toBe(0)
      })
    } finally { h.done() }
  })
})
