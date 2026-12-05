/**
 * Curate visits ONE category per run, then rotates.
 *
 * Upstream (`buildCuratePrompt`, `task-prompts.ts:115-139`): "This run covers the
 * whole of the `<category>` category (the other categories run in later
 * windows)", with the stopping point kept in the task state
 * (`curate-category-rotation.ts`: `{curate: {cursor, activeCategory}}`).
 *
 * Why it matters: the deterministic floor here is the model call's budget. Five
 * categories of pairs in one prompt either overflows or gets truncated, and a
 * truncated batch drops its tail silently — the pairs nobody sees are pairs whose
 * duplicates stay in the pool. Rotation also makes every run same-category by
 * construction, which is the rule the accept gate would otherwise refuse later.
 */
import { describe, expect, it } from 'vitest'
import { CURATE_CATEGORIES, selectCurateCategoryTurn, type CandidatePair } from '../src/core/curate-memories.ts'

/** A pair shaped well enough for the selector; only `a.category` is read. */
function pair(id: number, category: string): CandidatePair {
  const row = {
    id, category, content: `content ${String(id)}`, importance: 50,
    seenCount: 1, retrievalCount: 0, updatedAt: 0, lastSeenAt: 0,
  }
  return { a: { ...row, id }, b: { ...row, id: id + 1 }, similarity: 0.95 } as unknown as CandidatePair
}

describe('selectCurateCategoryTurn', () => {
  it('takes the category at the cursor and advances past it', () => {
    const pairs = [pair(1, 'ARCHITECTURE'), pair(3, 'NAMING')]
    // cursor 0 = PROJECT_RULES, which has no pairs → ARCHITECTURE (index 1).
    const turn = selectCurateCategoryTurn(pairs, 0)
    expect(turn?.category).toBe('ARCHITECTURE')
    expect(turn?.pairs.map(entry => entry.a.id)).toEqual([1])
    expect(turn?.nextCursor).toBe(2)
  })

  it('resumes where the previous run stopped', () => {
    const pairs = [pair(1, 'ARCHITECTURE'), pair(3, 'NAMING')]
    // After ARCHITECTURE the cursor is 2 (CONSTRAINTS) → NAMING (index 4).
    const turn = selectCurateCategoryTurn(pairs, 2)
    expect(turn?.category).toBe('NAMING')
    expect(turn?.nextCursor).toBe(0) // wraps
  })

  it('visits every category exactly once across a full rotation', () => {
    const pairs = CURATE_CATEGORIES.map((category, index) => pair(index * 2 + 1, category))
    const visited: string[] = []
    let cursor = 0
    for (let step = 0; step < CURATE_CATEGORIES.length; step += 1) {
      const turn = selectCurateCategoryTurn(pairs, cursor)
      expect(turn).toBeDefined()
      visited.push(turn!.category)
      cursor = turn!.nextCursor
    }
    expect(visited).toEqual([...CURATE_CATEGORIES])
  })

  it('skips an empty category instead of burning the window on it', () => {
    // Only NAMING has a pair; starting at PROJECT_RULES must still find it.
    const turn = selectCurateCategoryTurn([pair(9, 'NAMING')], 0)
    expect(turn?.category).toBe('NAMING')
  })

  it('returns nothing when no category has a candidate', () => {
    expect(selectCurateCategoryTurn([], 0)).toBeUndefined()
  })

  it('treats an out-of-range or negative cursor as zero', () => {
    const pairs = [pair(1, 'PROJECT_RULES')]
    expect(selectCurateCategoryTurn(pairs, 99)?.category).toBe('PROJECT_RULES')
    expect(selectCurateCategoryTurn(pairs, -3)?.category).toBe('PROJECT_RULES')
    expect(selectCurateCategoryTurn(pairs, Number.NaN)?.category).toBe('PROJECT_RULES')
  })

  it('never mixes two categories into one batch', () => {
    const pairs = [pair(1, 'ARCHITECTURE'), pair(3, 'ARCHITECTURE'), pair(5, 'NAMING')]
    const turn = selectCurateCategoryTurn(pairs, 1)
    expect(turn?.pairs).toHaveLength(2)
    expect(turn?.pairs.every(entry => entry.a.category === 'ARCHITECTURE')).toBe(true)
  })
})
