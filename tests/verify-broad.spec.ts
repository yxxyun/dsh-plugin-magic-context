/**
 * Broad mode: the lane that catches a WRONG mapping.
 *
 * The incremental gate asks "did a mapped file move". A memory mapped to the
 * wrong file is invisible to that question forever — the file it names never
 * changes, so the memory is never looked at again. Broad mode ignores the mapping
 * and walks the pool, which is the only way such a row comes back.
 */
import { describe, expect, it } from 'vitest'
import { gateMemories, type GateMemory } from '../src/core/verify-gate.ts'

const at = (id: number, verifiedAt: number, files: readonly string[] = ['a.ts']): GateMemory => ({ id, verifiedAt, files })

describe('gateMemories broad mode', () => {
  it('takes rows verified before the cycle and leaves the rest', async () => {
    const out = await gateMemories({
      projectDirectory: process.cwd(),
      now: 10_000,
      forceBroad: true,
      cycleStartAt: 5_000,
      memories: [
        at(1, 1_000), // before the cycle → due
        at(2, 9_000), // verified during the cycle → done
        at(3, 0), // never verified → due
      ],
    })
    expect(out.reason).toBe('broad')
    expect(out.inScope.sort()).toEqual([1, 3])
    expect(out.fresh).toEqual([2])
  })

  it('drains oldest-first so the tail is reached across ticks', async () => {
    const memories = [at(1, 900), at(2, 100), at(3, 500), at(4, 300)]
    const out = await gateMemories({
      projectDirectory: process.cwd(),
      now: 10_000,
      forceBroad: true,
      cycleStartAt: 5_000,
      limit: 2,
      memories,
    })
    // 100 and 300 first: a pool that cannot finish in one tick must make progress
    // from the riskiest end, not from whatever order the table returned.
    expect(out.inScope).toEqual([2, 4])
  })

  it('respects the per-run limit and reports the rest as not-yet-done', async () => {
    const out = await gateMemories({
      projectDirectory: process.cwd(),
      now: 10_000,
      forceBroad: true,
      cycleStartAt: 5_000,
      limit: 1,
      memories: [at(1, 100), at(2, 200)],
    })
    expect(out.inScope).toEqual([1])
    expect(out.fresh).toEqual([2])
  })

  it('walks file-independent rows too, unlike the incremental gate', async () => {
    // The incremental gate calls these fresh because nothing on disk can
    // contradict them. Broad mode cannot know that and must not assume it: the
    // whole point is to re-derive what the mapping claimed.
    const out = await gateMemories({
      projectDirectory: process.cwd(),
      now: 10_000,
      forceBroad: true,
      cycleStartAt: 5_000,
      memories: [at(1, 100, []), at(2, 9_000, [])],
    })
    expect(out.inScope).toEqual([1])
  })

  it('works outside a repository, where the incremental gate gives up', async () => {
    const out = await gateMemories({
      projectDirectory: '/definitely/not/a/repo',
      now: 10_000,
      forceBroad: true,
      cycleStartAt: 5_000,
      memories: [at(1, 100)],
    })
    // Broad mode never consults git, so "not a repository" does not force it into
    // full mode — it would be the same answer either way, but the reason matters
    // for the journal.
    expect(out.reason).toBe('broad')
    expect(out.inScope).toEqual([1])
  })
})
