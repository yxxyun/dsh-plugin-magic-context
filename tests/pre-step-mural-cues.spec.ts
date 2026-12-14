/**
 * `muralCuesFor` directly, which nothing tested before.
 *
 * The mural chain had tests for the producer (`compress-cues`), the renderer
 * (`renderBaseline`) and an end-to-end replay — but the middle function, the one that
 * decides WHICH cues survive to the renderer, was exercised only through copies of
 * its rule. A copy that drifts is a test that passes on a link nobody ships.
 *
 * Measured 2026-11-29: 30 of 40 recalled rows carried a matching cue and the block
 * rendered. This file pins the five ways a row is refused, because every one of them
 * fails silently — the mural is a block that simply does not appear.
 */
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { muralCuesFor } from '../src/dsh/pre-step.ts'
import { estimateTokens } from '../src/core/token-estimate.ts'

const ID = 'git:mural'
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

/** A writer-shaped double: only `muralCueState` is consulted. */
function writerOf(state: Map<number, { cue: string | null; hash: string | null }>, options: { throws?: boolean } = {}) {
  return {
    muralCueState: (_identity: string, _ids: readonly number[]) => {
      if (options.throws === true) throw new Error('store unavailable')
      return state
    },
  }
}

const rows = (...ids: number[]) => ({ rows: ids.map(id => ({ id, content: `content ${String(id)}` })) })

describe('muralCuesFor', () => {
  it('keeps a cue whose hash matches its row', () => {
    const state = new Map([[1, { cue: 'a→b', hash: sha('content 1') }]])
    expect(muralCuesFor(writerOf(state), ID, rows(1))).toMatchObject({ muralCues: ['a→b'] })
  })

  it('drops a cue whose row changed after it was written', () => {
    // The stale-mnemonic case: short enough to be believed, describing text that no
    // longer exists. This is why the hash is compared here and not just stored.
    const state = new Map([[1, { cue: 'a→b', hash: sha('text that used to be there') }]])
    expect(muralCuesFor(writerOf(state), ID, rows(1))).toEqual({})
  })

  it('drops a row with no cue yet', () => {
    const state = new Map([[1, { cue: null, hash: null }]])
    expect(muralCuesFor(writerOf(state), ID, rows(1))).toEqual({})
  })

  it('drops an empty cue rather than rendering an empty line', () => {
    // A rejected cue is stored as NULL, but whitespace can reach the column through
    // an older writer; an empty line inside `<mural>` costs a token and says nothing.
    const state = new Map([[1, { cue: '   ', hash: sha('content 1') }]])
    expect(muralCuesFor(writerOf(state), ID, rows(1))).toEqual({})
  })

  it('drops a row the store did not report', () => {
    expect(muralCuesFor(writerOf(new Map()), ID, rows(1))).toEqual({})
  })

  it('keeps the order the rows were recalled in', () => {
    const state = new Map([
      [3, { cue: 'third', hash: sha('content 3') }],
      [1, { cue: 'first', hash: sha('content 1') }],
    ])
    // Recall order is relevance order; re-sorting here would scramble the block
    // against the memory list it accompanies.
    expect(muralCuesFor(writerOf(state), ID, rows(3, 1))).toMatchObject({ muralCues: ['third', 'first'] })
  })

  it('returns an empty object, not an empty array, when nothing qualifies', () => {
    // `renderBaseline` treats absent as "skip the block"; an empty array would skip
    // too, but the difference is what tells a reader whether the lane ran.
    const result = muralCuesFor(writerOf(new Map()), ID, rows())
    expect(result).toEqual({})
    expect('muralCues' in result).toBe(false)
  })

  it('survives a store that throws, because a cue is never worth a failed fold', () => {
    expect(muralCuesFor(writerOf(new Map(), { throws: true }), ID, rows(1))).toEqual({})
  })

  it('does nothing when the lane is not wired', () => {
    // Three separate "not available" cases, all of which must look like absence
    // rather than an error.
    expect(muralCuesFor(undefined, ID, rows(1))).toEqual({})
    expect(muralCuesFor(writerOf(new Map()), undefined, rows(1))).toEqual({})
    expect(muralCuesFor(writerOf(new Map()), ID, undefined)).toEqual({})
  })

  it('does not query the store for an empty recall', () => {
    let called = 0
    const writer = { muralCueState: () => { called += 1; return new Map() } }
    expect(muralCuesFor(writer, ID, rows())).toEqual({})
    // A tick with nothing to render must not open a query.
    expect(called).toBe(0)
  })

  it('uses overflowRows instead of duplicating already-injected rows when overflowRows is provided', () => {
    const state = new Map([
      [1, { cue: 'already-in-m0', hash: sha('content 1') }],
      [2, { cue: 'overflow-fact', hash: sha('content 2') }],
    ])
    expect(muralCuesFor(writerOf(state), ID, {
      rows: [{ id: 1, content: 'content 1' }],
      overflowRows: [{ id: 2, content: 'content 2' }],
    })).toMatchObject({ muralCues: ['#2: overflow-fact'] })
    // Empty overflowRows means everything fit in <project-memory> -> no mural.
    expect(muralCuesFor(writerOf(state), ID, {
      rows: [{ id: 1, content: 'content 1' }],
      overflowRows: [],
    })).toEqual({})
  })
})

describe('muralCuesFor — the line cap', () => {
  it('stops at the upstream canvas capacity and reports what it dropped', () => {
    // Upstream draws onto a 1092×1092 canvas: 3 columns × 121 rows = 363 lines,
    // and records the rest as `droppedIds`. The overflow set here is the whole
    // corpus past the memory budget — thousands of rows on a long-lived project —
    // so without a cap the text block grows to ~27k tokens (measured 2026-12-13).
    const many = Array.from({ length: 500 }, (_, index) => ({
      id: index + 1,
      content: `content ${String(index + 1)}`,
    }))
    const state = new Map(many.map(row => [row.id, { cue: `cue ${String(row.id)}`, hash: sha(row.content) }]))
    const result = muralCuesFor(writerOf(state), ID, { rows: [], overflowRows: many })
    expect(result.muralCues).toHaveLength(363)
    expect(result.muralDropped).toBe(500 - 363)
  })

  it('reports no drop when the whole set fits', () => {
    const few = Array.from({ length: 10 }, (_, index) => ({ id: index + 1, content: `c${String(index + 1)}` }))
    const state = new Map(few.map(row => [row.id, { cue: `q${String(row.id)}`, hash: sha(row.content) }]))
    const result = muralCuesFor(writerOf(state), ID, { rows: [], overflowRows: few })
    expect(result.muralCues).toHaveLength(10)
    expect(result.muralDropped).toBeUndefined()
  })
})

describe('muralCuesFor — the independent token budget', () => {
  it('stops at the token budget and reports the tokens it spent', () => {
    // Measured 2026-12-15: 363 cues = 24,944 chars ≈ 6,236 tokens, reported by
    // `memory-recall` as estTokens 14,597 against budgetTokens 8,000 because the
    // mural is appended after the project-memory trim. The block now carries its
    // own budget: cues are admitted by priority until the next one would exceed it.
    const many = Array.from({ length: 500 }, (_, index) => ({
      id: index + 1,
      content: `content ${String(index + 1)}`,
    }))
    const state = new Map(many.map(row => [row.id, { cue: `cue ${String(row.id)}`, hash: sha(row.content) }]))
    const result = muralCuesFor(writerOf(state), ID, { rows: [], overflowRows: many }, 363, 100)
    expect(result.muralCues).toBeDefined()
    expect(result.muralTokens).toBeLessThanOrEqual(100)
    const sum = (result.muralCues ?? []).reduce((total, cue) => total + estimateTokens(cue), 0)
    expect(result.muralTokens).toBe(sum)
    expect(result.muralDropped).toBe(500 - (result.muralCues?.length ?? 0))
  })

  it('the line cap and the token budget bind independently', () => {
    const many = Array.from({ length: 500 }, (_, index) => ({
      id: index + 1,
      content: `content ${String(index + 1)}`,
    }))
    const state = new Map(many.map(row => [row.id, { cue: `cue ${String(row.id)}`, hash: sha(row.content) }]))
    // A huge token budget leaves the canvas-shaped line cap binding.
    const lines = muralCuesFor(writerOf(state), ID, { rows: [], overflowRows: many }, 363, 1_000_000)
    expect(lines.muralCues).toHaveLength(363)
    // A tiny line cap leaves the token budget binding.
    const tokens = muralCuesFor(writerOf(state), ID, { rows: [], overflowRows: many }, 363, 5)
    expect(tokens.muralCues!.length).toBeLessThan(10)
    expect(tokens.muralTokens).toBeLessThanOrEqual(5)
  })

  it('defaults to a 6,000-token mural budget (the measured 363-cue cost is 6,236)', () => {
    const many = Array.from({ length: 500 }, (_, index) => ({
      id: index + 1,
      content: `content ${String(index + 1)}`,
    }))
    const state = new Map(many.map(row => [row.id, { cue: `cue ${String(row.id)}`, hash: sha(row.content) }]))
    const result = muralCuesFor(writerOf(state), ID, { rows: [], overflowRows: many })
    expect(result.muralTokens).toBeLessThanOrEqual(6_000)
    expect(result.muralCues!.length).toBeLessThanOrEqual(363)
  })
})
