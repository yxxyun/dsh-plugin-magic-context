/**
 * `refresh-primers`: the ordering rule is the load-bearing part.
 *
 * A primer whose answer rotted is worse than none — it is a confident wrong
 * statement recalled without anyone re-checking it. So the cases here are about
 * which primers get looked at, and what happens when an investigation comes back
 * unusable.
 */
import { describe, expect, it } from 'vitest'
import {
  REFRESH_PRIMERS_PER_RUN,
  buildRefreshPrompt,
  primersNeedingRefresh,
  runRefreshPrimersTick,
  type RefreshPrimersLlm,
} from '../src/core/refresh-primers.ts'
import type { Primer } from '../src/core/primer-store.ts'

const ROUTE = { provider: 'p', model: 'm' }

function primer(overrides: Partial<Primer> & { id: number }): Primer {
  return {
    id: overrides.id,
    projectPath: 'git:x',
    question: overrides.question ?? 'how do I run the tests?',
    questionEmbedding: null,
    questionEmbeddingModelId: null,
    answer: overrides.answer ?? '',
    status: 'active',
    totalSupport: 2,
    lastObservedAt: overrides.lastObservedAt ?? 1_000,
    answerRefreshedAt: overrides.answerRefreshedAt ?? null,
    sourceCandidateIds: [],
    sourceProvenance: [],
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: 1_000,
  } as Primer
}

const says = (text: string): RefreshPrimersLlm => ({
  stream() {
    return (async function* () {
      yield { type: 'text-delta', index: 0, text }
    })()
  },
})

describe('primersNeedingRefresh', () => {
  it('takes a primer with no answer, one never refreshed, and one re-asked since', () => {
    const due = primersNeedingRefresh([
      primer({ id: 1, answer: '' }), // no answer
      primer({ id: 2, answer: 'something', answerRefreshedAt: null }), // never refreshed
      primer({ id: 3, answer: 'something', answerRefreshedAt: 1_000, lastObservedAt: 2_000 }), // re-asked
      primer({ id: 4, answer: 'something', answerRefreshedAt: 2_000, lastObservedAt: 1_000 }), // fresh
    ])
    expect(due.map(p => p.id).sort()).toEqual([1, 2, 3])
  })

  it('orders by refresh age, NOT by how recently the question was re-asked', () => {
    // Upstream is explicit about this (refresh-primers.ts:68-71): sorting by
    // lastObservedAt would keep a hot question permanently at the top and starve
    // every quiet primer — and the quiet ones are exactly whose answers rot.
    const due = primersNeedingRefresh([
      primer({ id: 1, answer: 'a', answerRefreshedAt: 2_000, lastObservedAt: 9_000 }), // hot, refreshed late
      primer({ id: 2, answer: 'b', answerRefreshedAt: 1_000, lastObservedAt: 1_500 }), // quiet, refreshed early
    ])
    expect(due.map(p => p.id)).toEqual([2, 1])
  })

  it('caps a run so one pass cannot spend the whole budget', () => {
    const many = Array.from({ length: 12 }, (_, index) => primer({ id: index + 1, answer: '' }))
    expect(primersNeedingRefresh(many)).toHaveLength(REFRESH_PRIMERS_PER_RUN)
  })
})

describe('buildRefreshPrompt', () => {
  it('calls the orientation a map, not current truth', () => {
    const prompt = buildRefreshPrompt(primer({ id: 1 }), 'U: how do I run tests?\nTC: read package.json')
    expect(prompt).toContain('a MAP, NOT current truth')
    expect(prompt).toContain('not the current state of the code')
  })

  it('says so plainly when there is no orientation', () => {
    const prompt = buildRefreshPrompt(primer({ id: 1 }), '')
    expect(prompt).toContain('none available')
    // And still forbids guessing: with no map the repository is the only source.
    expect(prompt).toContain('say so rather than guessing')
  })

  it('treats the previous answer as a claim to check, not context to keep', () => {
    const prompt = buildRefreshPrompt(primer({ id: 1, answer: 'npm test' }), '')
    expect(prompt).toContain('CLAIM TO CHECK')
    expect(prompt).toContain('npm test')
  })
})

describe('runRefreshPrimersTick', () => {
  it('reports a refreshed answer through the callback instead of writing', async () => {
    const written: Array<{ id: number; answer: string }> = []
    const out = await runRefreshPrimersTick({
      primers: [primer({ id: 7 })],
      llm: says('  Run `npm test` at the repo root; it gates on vitest.  '),
      route: ROUTE,
      now: 2_000,
      onRefreshed: (id, answer) => written.push({ id, answer }),
    })
    expect(out.refreshed).toBe(1)
    expect(written).toEqual([{ id: 7, answer: 'Run `npm test` at the repo root; it gates on vitest.' }])
  })

  it('keeps the old answer when the investigation comes back too short', async () => {
    const written: number[] = []
    const out = await runRefreshPrimersTick({
      primers: [primer({ id: 8, answer: 'the old, useful answer' })],
      llm: says('unknown'),
      route: ROUTE,
      now: 2_000,
      onRefreshed: id => written.push(id),
    })
    // Storing "unknown" would replace a useful answer with a non-answer AND mark
    // the row fresh, so it would never be retried.
    expect(out.failed).toBe(1)
    expect(written).toEqual([])
  })

  it('treats a model failure as one failed primer, not a failed run', async () => {
    let call = 0
    const llm: RefreshPrimersLlm = {
      stream() {
        call += 1
        const fail = call === 1
        return (async function* () {
          if (fail) throw new Error('provider timeout')
          yield { type: 'text-delta', index: 0, text: 'a properly long answer about the tests' }
        })()
      },
    }
    const out = await runRefreshPrimersTick({
      primers: [primer({ id: 1 }), primer({ id: 2 })],
      llm,
      route: ROUTE,
      now: 2_000,
      onRefreshed: () => undefined,
    })
    expect(out.failed).toBe(1)
    expect(out.refreshed).toBe(1)
  })

  it('answers closed-book when the orientation lookup throws', async () => {
    let sawPrompt = ''
    const llm: RefreshPrimersLlm = {
      stream(options) {
        sawPrompt = options.messages.flatMap(message => message.content.map(block => block.text ?? '')).join('')
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'an answer grounded in the repository itself' }
        })()
      },
    }
    const out = await runRefreshPrimersTick({
      primers: [primer({ id: 3 })],
      llm,
      route: ROUTE,
      now: 2_000,
      orientation: { orientation: async () => { throw new Error('no such session') } },
      onRefreshed: () => undefined,
    })
    // A missing map must not skip the primer: a verified closed-book answer beats
    // leaving a stale one in place.
    expect(out.refreshed).toBe(1)
    expect(sawPrompt).toContain('none available')
  })

  it('says nothing is due rather than making a pointless call', async () => {
    let calls = 0
    const out = await runRefreshPrimersTick({
      primers: [primer({ id: 1, answer: 'fresh', answerRefreshedAt: 9_000, lastObservedAt: 1_000 })],
      llm: { stream() { calls += 1; return (async function* () {})() } },
      route: ROUTE,
      now: 10_000,
    })
    expect(out.reason).toBe('nothing-due')
    expect(calls).toBe(0)
  })

  it('reports an empty pool instead of a silent zero', async () => {
    const out = await runRefreshPrimersTick({ primers: [], route: ROUTE, now: 1 })
    expect(out.reason).toBe('no-primers')
  })
})
