/**
 * The promote-primers summary must say WHY nothing was promoted.
 *
 * The live failure this pins (2026-11-29): 92 candidates, 0 vectors, every run
 * reporting `no question recurred often enough`. Both halves were true — no
 * question DID recur, because the clusterer had nothing but exact text equality
 * to compare with. A summary that names the wrong cause sends the reader to look
 * at the questions instead of the vectors.
 */
import { describe, expect, it } from 'vitest'
import { buildPromotePrimersHandler, type DreamHandlerDeps, type PromotePrimers } from '../src/dsh/dream-handlers.ts'

const journal = { info() {}, warn() {}, error() {} } as never

function deps(promotePrimers: PromotePrimers | undefined): DreamHandlerDeps {
  return { promotePrimers, journal } as unknown as DreamHandlerDeps
}

const context = { projectPath: 'git:x', task: 'promote-primers', now: 1_000, tokenBudget: 0, log: () => {} }

describe('the promote-primers summary', () => {
  it('names the vector gap when nothing clustered', async () => {
    const handler = buildPromotePrimersHandler(deps(async () => ({
      created: [], refreshed: [], candidates: 92, withoutVector: 92, embedded: 40,
    })))
    const result = await handler(context as never)
    expect(result.summary).toContain('92 candidates')
    // The number that explains the outcome, not just the outcome.
    expect(result.summary).toContain('92 without a vector')
    expect(result.summary).toContain('40 embedded')
    expect(result.summary).not.toContain('recurred')
  })

  it('reports what it created and how many vectors it filled', async () => {
    const handler = buildPromotePrimersHandler(deps(async () => ({
      created: [7], refreshed: [3], candidates: 5, withoutVector: 0, embedded: 2,
    })))
    const result = await handler(context as never)
    expect(result.summary).toContain('created 1')
    expect(result.summary).toContain('2 embedded')
    expect(result.itemsChanged).toBe(1)
  })

  it('skips cleanly when the lane is unavailable', async () => {
    const handler = buildPromotePrimersHandler(deps(undefined))
    const result = await handler(context as never)
    expect(result.status).toBe('skipped')
  })

  it('skips cleanly when the store cannot be opened', async () => {
    const handler = buildPromotePrimersHandler(deps(async () => undefined))
    const result = await handler(context as never)
    expect(result.status).toBe('skipped')
  })
})
