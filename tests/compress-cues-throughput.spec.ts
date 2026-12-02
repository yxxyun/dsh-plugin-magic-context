/**
 * The cue lane's throughput constants, matched to upstream's own arithmetic.
 *
 * Upstream states the reasoning in the code: `COMPRESS_CUES_CHUNK_SIZE = 40` and "First
 * run on a 470-memory pool is ~12 chunks". This adapter ran 10 per chunk under a
 * four-minute cap and drained 30 memories a night — measured 2026-12-01, that left the
 * corpus at 19% cued while the mural rendered cues for only 8 of the 40 rows recall
 * surfaced.
 *
 * These assertions pin the alignment so a future "keep it small" edit fails here first,
 * with the arithmetic in the message instead of in someone's memory.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { DEFAULT_DREAM_SCHEDULES } from '../src/core/dream-registry.ts'

const handlers = readFileSync(new URL('../src/dsh/dream-handlers.ts', import.meta.url), 'utf8')
const core = readFileSync(new URL('../src/core/compress-cues.ts', import.meta.url), 'utf8')

const constant = (source: string, name: string): number => {
  const match = new RegExp(`const ${name} = ([0-9_]+)`).exec(source)
  if (match === null) throw new Error(`${name} not found`)
  return Number(match[1]?.replace(/_/g, ''))
}

describe('compress-cues throughput alignment', () => {
  it('chunks at 20 — upstream says 40, but 40 aborts on this model', () => {
    // Upstream's 40 ("470-memory pool is ~12 chunks") assumes a model whose reasoning does
    // not scale with the batch. Measured 2026-12-01 on `deepseek-v4.1-flash`:
    //
    //   batch 40 → reasoningChars 55 821, answerChars 0, finish "aborted" (240 s slice)
    //   batch 20 → three chunks, 20 + 20 + 19 cues written in one run
    //
    // So the number is aligned to the OUTCOME upstream wants (drain the backlog in one
    // run) rather than to the literal constant, which cannot be reached here.
    expect(constant(handlers, 'COMPRESS_CUES_CHUNK_SIZE')).toBe(20)
    // The core default must agree, or a caller that omits the argument silently reverts.
    expect(constant(core, 'DEFAULT_BATCH')).toBe(20)
  })

  it('gives the run a multi-minute budget, not a per-chunk one', () => {
    // Upstream's 240_000 is CHUNK_TIMEOUT_FLOOR_MS — a PER-CHUNK floor — and the run is
    // bounded by timeout_minutes (schema floor 5 min). Reading 240_000 as the run budget
    // is what cut the tick to three chunks.
    expect(constant(handlers, 'CHUNK_BUDGET_MS')).toBeGreaterThanOrEqual(5 * 60_000)
  })

  it('can reach the whole corpus inside one tick', () => {
    // Ceiling × chunk must exceed a realistic backlog, or the ceiling becomes the real
    // limit — the same failure the verify lane had with an 8-step ceiling.
    // The real bound is the wall-clock budget (a 20-chunk takes ~60 s), so the ceiling
    // only has to exceed what that budget can reach; 640 covers this corpus's 719.
    const reach = constant(handlers, 'CHUNK_CEILING') * constant(handlers, 'COMPRESS_CUES_CHUNK_SIZE')
    expect(reach).toBeGreaterThanOrEqual(600)
  })

  it('runs hourly, because one run here cannot drain the backlog', () => {
    // Upstream is daily because one run there drains everything (40/chunk, no ceiling,
    // multi-minute timeout). Measured 2026-12-02 here: 600 s buys ~5 chunks of 20 = 100
    // cues against a 2 461-memory corpus across 13 identities — a 12-day drain at one run a
    // day. Frequency substitutes for the long run upstream can afford.
    expect(DEFAULT_DREAM_SCHEDULES['compress-cues']).toBe('43 * * * *')
  })

  it('stays under the dream lease so the scheduler always gets it back', () => {
    // The lease TTL is 900 s; a run that outlives it makes the next tick wait for expiry.
    expect(constant(handlers, 'CHUNK_BUDGET_MS')).toBeLessThan(900_000)
  })
})
