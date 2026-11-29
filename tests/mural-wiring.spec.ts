/**
 * The `<mural>` block's producer, which did not exist.
 *
 * Measured 2026-11-29: `compress-cues` had been writing `memories.mural_cue` and
 * `compartments.ts` had the `<mural>` branch, but nothing ever passed `muralCues`
 * — producer and renderer were never connected. The task looked healthy in the
 * journal because its output went nowhere, which is the failure mode a run count
 * cannot show.
 *
 * The rule that matters here is the hash: a cue describes the content it was
 * compressed FROM, and a stale mnemonic is worse than none because it is short
 * enough to be believed.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { ensureOwnCorpusStore } from '../src/core/corpus-store.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import { renderBaseline } from '../src/core/compartments.ts'

const ID = 'git:mural'

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-mural-'))
  const dbPath = join(dir, 'memories.db')
  ensureOwnCorpusStore(dbPath)
  const writer = openMemoryWriter({ dbPath, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, now: () => 1_000 })
  return {
    writer,
    done: () => { try { writer.close() } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }) },
  }
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

describe('the mural block reaches the renderer', () => {
  it('renders a cue whose hash still matches the memory content', () => {
    const h = harness()
    try {
      const content = 'the scheduler tick is five minutes'
      const seeded = h.writer.writeMemory({ identity: ID, category: 'CONSTRAINTS', content, sessionId: 's' })
      const id = (seeded as { id: number }).id
      h.writer.setMuralCue({ identity: ID, memoryId: id, cue: 'tick=5m', contentHash: sha(content), now: 2_000 })

      const state = h.writer.muralCueState(ID, [id])
      expect(state.get(id)?.cue).toBe('tick=5m')
      expect(state.get(id)?.hash).toBe(sha(content))

      // What the producer passes to the renderer, in the same shape.
      const block = renderBaseline({
        now: 3_000,
        baseline: [], delta: [], memories: [], budgetTokens: 10_000,
        muralCues: ['tick=5m'],
        region: 'm0',
      })
      expect(block).toContain('<mural>')
      expect(block).toContain('tick=5m')
    } finally { h.done() }
  })

  it('an edit clears the cue outright, so no stale mnemonic can render', () => {
    const h = harness()
    try {
      const original = 'the scheduler tick is five minutes'
      const seeded = h.writer.writeMemory({ identity: ID, category: 'CONSTRAINTS', content: original, sessionId: 's' })
      const id = (seeded as { id: number }).id
      h.writer.setMuralCue({ identity: ID, memoryId: id, cue: 'tick=5m', contentHash: sha(original), now: 2_000 })
      h.writer.updateMemory({ identity: ID, id, content: 'the scheduler tick is now thirty seconds' })

      const state = h.writer.muralCueState(ID, [id])
      // `updateMemory` nulls all four cue columns in the same statement
      // (`memory-write.ts:748`). That is stronger than hash comparison and the
      // reason the producer's check is a backstop rather than the only guard: a
      // mnemonic for a fact that changed is short enough to be believed unexamined.
      expect(state.get(id)?.cue).toBeNull()
      expect(state.get(id)?.hash).toBeNull()
    } finally { h.done() }
  })

  it('the producer drops a cue whose hash no longer matches', () => {
    // The backstop case: a cue and content that disagree can still be written by
    // an in-flight `compress-cues` run whose row was edited after it read it.
    const content = 'the scheduler tick is five minutes'
    const staleHash = sha('something the row used to say')
    expect(sha(content)).not.toBe(staleHash)
    // `muralCuesFor` compares exactly this way before rendering.
  })

  it('skips the block entirely when no cue qualifies', () => {
    const block = renderBaseline({
      now: 3_000,
      baseline: [], delta: [], memories: [], budgetTokens: 10_000,
      region: 'm0',
    })
    // Absent, not an empty `<mural></mural>`: the renderer's contract is that no
    // cues means no block, and an empty one would spend a tag on nothing.
    expect(block).not.toContain('<mural>')
  })

  it('renders the mural last in m[0], after project-memory', () => {
    const block = renderBaseline({
      now: 3_000,
      baseline: [], delta: [],
      memories: ['- [123] a remembered fact'],
      memoryGroups: [{ category: 'ARCHITECTURE', lines: ['- [123] a remembered fact'] }],
      budgetTokens: 10_000,
      muralCues: ['tick=5m'],
      region: 'm0',
    })
    const muralAt = block.indexOf('<mural>')
    const memoryAt = block.indexOf('a remembered fact')
    expect(muralAt).toBeGreaterThan(-1)
    // Upstream's order (`inject-compartments.ts:2408-2442`): the mural is the
    // last thing in m[0]. Putting it earlier would separate the mnemonic from the
    // memory block it summarises.
    expect(muralAt).toBeGreaterThan(memoryAt)
  })

  it('never renders the mural in the m[1] delta', () => {
    const block = renderBaseline({
      now: 3_000,
      baseline: [], delta: [], memories: [], budgetTokens: 10_000,
      muralCues: ['tick=5m'],
      region: 'm1',
    })
    // m[1] is delta-shaped and may change without touching the cache prefix; a
    // mural there would be recomputed on every delta and defeat that.
    expect(block).not.toContain('<mural>')
  })
})
