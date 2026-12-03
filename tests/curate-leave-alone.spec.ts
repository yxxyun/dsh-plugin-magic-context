/**
 * A curate decision the gate keeps refusing must stop costing a slot.
 *
 * Upstream answers a third refusal with "Memory [ID: N] is left as it is for this run. Do
 * not try it again." (`tools/ctx-memory/tools.ts`, v0.49.93+), because the next pass is
 * exactly where the same undecidable pair comes back. This adapter applies decisions itself
 * rather than handing the model a mutating tool, so the memory of "how often" lives in a
 * table (`curate_refusals`) and the exclusion happens before the pair reaches the model.
 */
import { describe, expect, it } from 'vitest'
import { selectCandidatePairs } from '../src/core/curate-memories.ts'

/** Two vectors that are identical, so every pair scores cosine 1. */
const row = (id: number) => ({
  id,
  category: 'CONSTRAINTS',
  content: `memory ${String(id)}`,
  embedding: [1, 0, 0],
})

describe('selectCandidatePairs leaveAlone', () => {
  it('offers the strongest pair when nothing is left alone', () => {
    const pairs = selectCandidatePairs([row(1), row(2)], 0.5, 10)
    expect(pairs.map(pair => [pair.a.id, pair.b.id])).toEqual([[1, 2]])
  })

  it('skips a pair whose source has been refused too often', () => {
    // Without this the pair is re-offered every pass and the gate refuses it again.
    const pairs = selectCandidatePairs([row(1), row(2)], 0.5, 10, new Set([1]))
    expect(pairs).toEqual([])
  })

  it('skips a pair whose TARGET is left alone', () => {
    // The target is the survivor; refusing it means the fold destination is unusable, so a
    // pair naming it cannot land either.
    const pairs = selectCandidatePairs([row(1), row(2)], 0.5, 10, new Set([2]))
    expect(pairs).toEqual([])
  })

  it('still pairs the rows that are not left alone', () => {
    const pairs = selectCandidatePairs([row(1), row(2), row(3), row(4)], 0.5, 10, new Set([1]))
    const offered = pairs.flatMap(pair => [pair.a.id, pair.b.id])
    expect(offered).not.toContain(1)
    expect(offered.length).toBeGreaterThan(0)
  })
})
