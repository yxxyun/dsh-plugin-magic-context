/**
 * `refresh-primers` may investigate before answering.
 *
 * Upstream declares this lane `requiresTools: true` — "needs read-only investigation tools
 * to answer each standing question". A standing question is usually about the code ("why
 * does the scheduler tick twice?"), and answering it from the previous answer plus the
 * model's memory is the guess the lane exists to replace.
 *
 * The two paths must stay distinguishable: a tool-less host still reaches the model exactly
 * once, as it did before the wiring, and a tool answer is not re-asked in single-shot.
 */
import { describe, expect, it } from 'vitest'
import { runRefreshPrimersTick } from '../src/core/refresh-primers.ts'
import type { ToolLoopTools } from '../src/core/tool-loop.ts'

const ROUTE = { provider: 'p', model: 'm' }

// `answerRefreshedAt: null` is what makes it due — `primersNeedingRefresh` uses that
// field (not `refreshedAt`), and a non-null value with no newer observation is filtered
// out before the model is ever called.
const primer = {
  id: 7,
  projectPath: 'dir:x',
  question: 'why does the scheduler run twice',
  answer: 'it does not',
  answerRefreshedAt: null,
  lastObservedAt: 0,
  createdAt: 0,
} as never

function recorder() {
  const entries: Array<{ kind: string; summary: string }> = []
  return {
    entries,
    journal: {
      info: (kind: string, summary: string) => { entries.push({ kind, summary }) },
      warn: (kind: string, summary: string) => { entries.push({ kind, summary }) },
      error: () => {}, debug: () => {},
    } as never,
  }
}

function llm(answer: string, seen: string[]) {
  return {
    stream(options: { messages: ReadonlyArray<{ content: ReadonlyArray<{ text?: string }> }> }) {
      seen.push(options.messages.map(m => m.content.map(p => p.text ?? '').join('')).join('\n'))
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: answer }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  } as never
}

const tools = (counter: { calls: number }): ToolLoopTools => ({
  schemas: () => [{ name: 'read', description: 'read', parameters: { type: 'object' } }],
  async execute(incoming) {
    counter.calls += incoming.length
    return incoming.map(call => ({ id: call.id, name: call.name, text: 'scheduler.ts: 2 timers' }))
  },
})

describe('refresh-primers wiring', () => {
  it('runs the tool loop when tools are offered', async () => {
    const rec = recorder()
    const seen: string[] = []
    const counter = { calls: 0 }
    await runRefreshPrimersTick({
      primers: [primer],
      llm: llm('the answer, investigated', seen),
      route: ROUTE,
      journal: rec.journal,
      now: 1_000,
      tools: tools(counter),
    })
    expect(rec.entries.some(entry => entry.summary.includes('[tool]'))).toBe(true)
    // A tool answer is final: the single-shot fallback must not ask again.
    expect(seen).toHaveLength(1)
  })

  it('still asks the model once on a tool-less host', async () => {
    const rec = recorder()
    const seen: string[] = []
    await runRefreshPrimersTick({
      primers: [primer],
      llm: llm('the answer', seen),
      route: ROUTE,
      journal: rec.journal,
      now: 1_000,
    })
    expect(rec.entries.some(entry => entry.summary.includes('[tool]'))).toBe(false)
    expect(seen).toHaveLength(1)
  })

  it('falls back to a single shot when the loop answers nothing', async () => {
    const rec = recorder()
    const seen: string[] = []
    await runRefreshPrimersTick({
      primers: [primer],
      llm: llm('fallback answer', seen),
      route: ROUTE,
      journal: rec.journal,
      now: 1_000,
      // A loop that yields no text must not leave the primer unanswered.
      tools: {
        schemas: () => [],
        async execute() { return [] },
      } as never,
    })
    expect(seen).toHaveLength(1)
    expect(rec.entries.some(entry => entry.summary.includes('[tool]'))).toBe(true)
  })
})
