/**
 * The cue queue has to share recall's ORDER, not just its corpus.
 *
 * `compress-cues` sorted by ascending id, justified in a comment by the claim that
 * `memory-bridge.ts` reads its pool in rowid order. The pool query has no ORDER BY, but
 * `pick()` then orders it by `scoreMemory` descending and keeps a priority prefix — so the
 * cue lane walked from the lowest ids while recall read the highest scores.
 *
 * Measured 2026-12-01 on `dir:af36666a8eb6`: the lowest 40 active ids were 40/40 cued, the
 * 40 rows actually recalled carried 8 cues, and the journal's own `muralCandidates` field
 * had been reporting that mismatch on every pass.
 */
import { describe, expect, it } from 'vitest'
import { runCompressCuesTick } from '../src/core/compress-cues.ts'

const ID = 'git:cues'
const ROUTE = { provider: 'p', model: 'm' }

/** A writer whose pool is the given rows and whose cue state is empty. */
function writer(rows: Array<{ id: number; category: string; importance: number }>) {
  const recorded: number[][] = []
  return {
    recorded,
    writer: {
      status: { readOnly: false, ok: true },
      listMemories: () => rows.map(row => ({
        id: row.id,
        identity: ID,
        category: row.category,
        content: `memory ${String(row.id)}`,
        importance: row.importance,
        status: 'active',
        updatedAt: 1,
      })),
      muralCueState: () => new Map(),
      recordCue: () => 0,
      recordCueRejection: () => undefined,
      listMemoriesByIds: (ids: number[]) => {
        recorded.push(ids)
        return ids.map(id => ({ id, content: `memory ${String(id)}`, category: 'X', importance: 1 }))
      },
    } as never,
  }
}

/** A model that answers one cue per line, in the order it was asked. */
function llm(seen: number[][]) {
  return {
    stream(options: { messages: ReadonlyArray<{ content: ReadonlyArray<{ text?: string }> }> }) {
      const prompt = options.messages.map(m => m.content.map(p => p.text ?? '').join('')).join('\n')
      // The pool line format is `[<id>] <category> importance=…` (renderPoolLine).
      const ids = [...prompt.matchAll(/^\[(\d+)\] /gm)].map(match => Number(match[1]))
      seen.push(ids)
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: ids.map(id => `[${String(id)}] cue`).join('\n') }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  } as never
}

describe('compress-cues queue order', () => {
  const rows = [
    { id: 1, category: 'A', importance: 10 },
    { id: 2, category: 'A', importance: 90 },
    { id: 3, category: 'A', importance: 50 },
  ]

  it('walks ascending id when no priority is supplied', async () => {
    const { writer: w } = writer(rows)
    const seen: number[][] = []
    await runCompressCuesTick({
      writer: w, identity: ID, llm: llm(seen), route: ROUTE, now: () => 1_000, batchSize: 2,
    })
    expect(seen[0]).toEqual([1, 2])
  })

  it('walks the recall priority when one is supplied', async () => {
    // Highest score first — the order `pick()` keeps when it trims to the budget.
    const { writer: w } = writer(rows)
    const seen: number[][] = []
    await runCompressCuesTick({
      writer: w, identity: ID, llm: llm(seen), route: ROUTE, now: () => 1_000, batchSize: 2,
      priority: (row) => ({ 1: 10, 2: 90, 3: 50 } as Record<number, number>)[row.id] ?? 0,
    })
    expect(seen[0]).toEqual([2, 3])
  })

  it('breaks priority ties by id, so a repeated run picks the same batch', async () => {
    const { writer: w } = writer(rows)
    const seen: number[][] = []
    await runCompressCuesTick({
      writer: w, identity: ID, llm: llm(seen), route: ROUTE, now: () => 1_000, batchSize: 2,
      // Every row equal: an unstable sort here would starve the tail across runs.
      priority: () => 0,
    })
    expect(seen[0]).toEqual([1, 2])
  })
})
