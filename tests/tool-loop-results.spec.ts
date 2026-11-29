/**
 * `runToolLoop` reports what the tools returned, per call.
 *
 * The loop exposes two parallel lists on purpose: `calls` says what the model asked
 * for, `results` says what came back. Without the second, the live failure of
 * 2026-11-29 19:05 — two calls, then a bare `finish` with no text at all — reads
 * identically whether the tools returned nothing or returned a thousand characters the
 * model then ignored. Those two need different fixes, so the journal has to say which.
 */
import { describe, expect, it } from 'vitest'
import { runToolLoop, userMessage, type ToolLoopLlm, type ToolLoopTools } from '../src/core/tool-loop.ts'

const ROUTE = { provider: 'p', model: 'm' }

/** A stream double keyed on call number. */
function llmOf(steps: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>): { llm: ToolLoopLlm; calls: () => number } {
  let n = 0
  return {
    llm: {
      stream() {
        const events = steps[n] ?? []
        n += 1
        return (async function* () {
          for (const event of events) yield event
        })()
      },
    } as unknown as ToolLoopLlm,
    calls: () => n,
  }
}

/**
 * The provider's real three-chunk shape, which `accumulate` documents.
 *
 * `block-start` must carry `blockType: 'tool-call'` or the slot is never opened, and
 * `block-end` carries the provider's own parsed `block` — omitting either makes the
 * loop believe the model asked for nothing, which is exactly the bug that took six
 * runs to find.
 */
const askForTool = (id: string, name: string, args = '{"path":"src/a.ts"}') => [
  { type: 'block-start', index: 1, blockType: 'tool-call' },
  { type: 'tool-call-delta', index: 1, id, name, argumentsDelta: args },
  { type: 'block-end', index: 1, block: { type: 'tool-call', id, name, arguments: args } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
]

function toolsReturning(rows: ReadonlyArray<{ text: string; isError?: boolean }>): ToolLoopTools {
  // A counter, not the per-batch index: the loop calls `execute` once per step with one
  // call each, so an index would read `rows[0]` every time and make the per-call
  // assertion pass on identical values.
  let served = 0
  return {
    schemas: () => [{ name: 'read', description: 'read', parameters: { type: 'object' } }],
    async execute(calls) {
      return calls.map(call => {
        const row = rows[served] ?? { text: '' }
        served += 1
        return { id: call.id, name: call.name, text: row.text, isError: row.isError === true }
      })
    },
  }
}

describe('what the tools returned', () => {
  it('records the length of each result alongside the call', async () => {
    const { llm } = llmOf([askForTool('t1', 'read'), askForTool('t2', 'grep'), [{ type: 'text-delta', text: '{"verdicts":[]}' }]])
    const outcome = await runToolLoop({
      llm,
      tools: toolsReturning([{ text: 'x'.repeat(400) }, { text: 'y'.repeat(25) }]),
      route: ROUTE,
      messages: [userMessage('go')],
      maxTokens: 1_000,
    })
    expect(outcome.calls.map(call => call.name)).toEqual(['read', 'grep'])
    // Order matches `calls`, so the two lists read as one table.
    expect(outcome.results.map(result => result.name)).toEqual(['read', 'grep'])
    expect(outcome.results.map(result => result.chars)).toEqual([400, 25])
    expect(outcome.results.every(result => !result.isError)).toBe(true)
  })

  it('marks an empty result as empty rather than as a failure', async () => {
    const { llm } = llmOf([askForTool('t1', 'read'), [{ type: 'text-delta', text: 'done' }]])
    const outcome = await runToolLoop({
      llm,
      tools: toolsReturning([{ text: '' }]),
      route: ROUTE,
      messages: [userMessage('go')],
      maxTokens: 1_000,
    })
    // 0 chars with isError false is a real state: the tool ran and found nothing. It
    // must not be folded into the error count, or a healthy lane looks broken.
    expect(outcome.results[0]).toEqual({ name: 'read', chars: 0, isError: false, head: '' })
  })

  it('carries the host error flag through', async () => {
    const { llm } = llmOf([askForTool('t1', 'read'), [{ type: 'text-delta', text: 'done' }]])
    const outcome = await runToolLoop({
      llm,
      tools: toolsReturning([{ text: 'no such file', isError: true }]),
      route: ROUTE,
      messages: [userMessage('go')],
      maxTokens: 1_000,
    })
    expect(outcome.results[0]).toEqual({ name: 'read', chars: 'no such file'.length, isError: true, head: 'no such file' })
  })

  it('reports a call that produced no outcome at all', async () => {
    const { llm } = llmOf([askForTool('t1', 'read'), [{ type: 'text-delta', text: 'done' }]])
    const outcome = await runToolLoop({
      llm,
      // A host that answers nothing: the id has no result, which the provider would
      // reject, so the loop must both report it and mark it.
      tools: { schemas: () => [{ name: 'read', description: 'read', parameters: { type: 'object' } }], async execute() { return [] } },
      route: ROUTE,
      messages: [userMessage('go')],
      maxTokens: 1_000,
    })
    // No outcome at all: no text, so no head either.
    expect(outcome.results[0]).toEqual({ name: 'read', chars: 0, isError: true, head: '' })
  })

  it('is empty when the model never asked for a tool', async () => {
    const { llm } = llmOf([[{ type: 'text-delta', text: 'no tools needed' }]])
    const outcome = await runToolLoop({
      llm,
      tools: toolsReturning([]),
      route: ROUTE,
      messages: [userMessage('go')],
      maxTokens: 1_000,
    })
    expect(outcome.results).toEqual([])
    expect(outcome.calls).toEqual([])
  })

  it('survives the model answering nothing after reading results', async () => {
    // The exact live shape: a tool call, then a bare finish.
    const { llm, calls } = llmOf([askForTool('t1', 'read'), [{ type: 'finish', reason: { kind: 'stop' } }]])
    const outcome = await runToolLoop({
      llm,
      tools: toolsReturning([{ text: 'export const x = 1' }]),
      route: ROUTE,
      messages: [userMessage('go')],
      maxTokens: 1_000,
    })
    expect(calls()).toBe(2)
    // The loop did its job; the ANSWER is empty, and the evidence it had is on record.
    expect(outcome.text).toBe('')
    expect(outcome.results).toEqual([{ name: 'read', chars: 'export const x = 1'.length, isError: false, head: 'export const x = 1' }])
  })
})
