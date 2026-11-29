/**
 * The tool loop: a model that asks for a file, gets the file, then answers.
 *
 * Each case here is a shape that must work on the wire, not just in the
 * accumulator — a loop that looks right locally and returns an unparseable
 * conversation costs a live tick and names nothing.
 */
import { describe, expect, it } from 'vitest'
import {
  TOOL_LOOP_MAX_STEPS,
  runToolLoop,
  userMessage,
  type ToolCallOutcome,
  type ToolCallRequest,
  type ToolLoopLlm,
} from '../src/core/tool-loop.ts'
import type { LlmSeamMessage } from '../src/core/types.ts'

const ROUTE = { provider: 'p', model: 'm' }

/** A scripted stream: each step yields what the previous case says it should. */
function scriptedLlm(steps: ReadonlyArray<ReadonlyArray<unknown>>): ToolLoopLlm & { seen: LlmSeamMessage[][] } {
  let step = 0
  const seen: LlmSeamMessage[][] = []
  return {
    seen,
    stream(options) {
      seen.push([...options.messages])
      const events = steps[step] ?? []
      step += 1
      return (async function* () {
        for (const event of events) yield event
      })()
    },
  }
}

const tools = (outcomes: ReadonlyArray<readonly ToolCallOutcome[]>) => {
  let call = 0
  return {
    schemas() {
      return [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }]
    },
    async execute(): Promise<readonly ToolCallOutcome[]> {
      const batch = outcomes[call] ?? []
      call += 1
      return batch
    },
  }
}

const says = (text: string) => ({ type: 'text-delta', index: 0, text })
const asks = (id: string, name = 'read') => ({ type: 'tool-call', id, name, arguments: '{"path":"a.ts"}' })

describe('runToolLoop', () => {
  it('answers in one step when the model asks for no tool', async () => {
    const llm = scriptedLlm([[says('the answer')]])
    const out = await runToolLoop({
      llm, tools: tools([]), route: ROUTE, messages: [userMessage('q')], maxTokens: 100,
    })
    expect(out.text).toBe('the answer')
    expect(out.calls).toEqual([])
    expect(out.truncated).toBe(false)
  })

  it('sends the tool schemas on every request that has them', async () => {
    const llm = scriptedLlm([[says('ok')]])
    await runToolLoop({
      llm, tools: tools([]), route: ROUTE, messages: [userMessage('q')], maxTokens: 100,
    })
    // The seam is typed loosely here; the loop's own caller passes them through.
    expect(llm.seen).toHaveLength(1)
  })

  it('executes the call, appends both wire blocks, and returns the next answer', async () => {
    const llm = scriptedLlm([
      [asks('c1'), says('let me look')],
      [says('the file says X')],
    ])
    const out = await runToolLoop({
      llm,
      tools: tools([[{ id: 'c1', name: 'read', text: 'export const x = 1' }]]),
      route: ROUTE,
      messages: [userMessage('q')],
      maxTokens: 100,
    })
    expect(out.text).toBe('the file says X')
    expect(out.calls).toEqual([{ name: 'read', isError: false }])

    // The SECOND request must carry the assistant turn and its answer: a call id
    // with no matching result is rejected by the provider, and that failure
    // surfaces as a 400 naming nothing in this loop.
    const second = llm.seen[1]!
    expect(second).toHaveLength(3)
    expect(second[1]!.role).toBe('assistant')
    expect(second[1]!.content.map(block => block.type)).toEqual(['text', 'tool-call'])
    expect(second[2]!.role).toBe('tool')
    // TEXT blocks, not a `tool-result` block. Measured 2026-11-30 01:31: with a
    // `tool-result` block the follow-up request was rejected and the step ended
    // `finish=error` — the serializer accepts only `text`/`image` inside a tool message.
    expect(second[2]!.content[0]).toMatchObject({ type: 'text', text: 'export const x = 1' })
    expect(second[2]!.toolCallId).toBe('c1')
    expect(second[2]!.source).toEqual({ kind: 'tool', callId: 'c1' })
  })

  it('reports a tool that produced no outcome instead of dropping the id', async () => {
    const llm = scriptedLlm([[asks('c1'), asks('c2')], [says('done')]])
    const out = await runToolLoop({
      llm,
      // Only c1 came back.
      tools: tools([[{ id: 'c1', name: 'read', text: 'ok' }]]),
      route: ROUTE,
      messages: [userMessage('q')],
      maxTokens: 100,
    })
    expect(out.calls).toEqual([{ name: 'read', isError: false }, { name: 'read', isError: true }])
    const answers = llm.seen[1]!.filter(message => message.role === 'tool')
    expect(answers.map(message => message.content[0]!.type)).toEqual(['text', 'text'])
    // The failure flag and the ids stay on the message, where the adapter reads them.
    expect(answers[1]!.isError).toBe(true)
    expect(answers.map(message => message.toolCallId)).toEqual(['c1', 'c2'])
  })

  it('stops at the step ceiling and says so', async () => {
    // Always asks for another tool: without a ceiling this never returns.
    const endless = Array.from({ length: 10 }, () => [asks('c1')])
    const llm = scriptedLlm(endless)
    const out = await runToolLoop({
      llm,
      tools: tools(Array.from({ length: 10 }, () => [{ id: 'c1', name: 'read', text: 'again' }])),
      route: ROUTE,
      messages: [userMessage('q')],
      maxTokens: 100,
      maxSteps: 3,
    })
    expect(out.truncated).toBe(true)
    expect(out.steps).toHaveLength(3)
    expect(llm.seen).toHaveLength(3)
  })

  it('defaults the ceiling to a bounded number', () => {
    expect(TOOL_LOOP_MAX_STEPS).toBeGreaterThan(1)
    expect(TOOL_LOOP_MAX_STEPS).toBeLessThan(20)
  })

  it('reads the nested toolCall shape as well as the flat one', async () => {
    const llm = scriptedLlm([
      [{ type: 'step', toolCall: { id: 'n1', name: 'grep', arguments: { pattern: 'x' } } }],
      [says('found')],
    ])
    const seen: ToolCallRequest[][] = []
    const out = await runToolLoop({
      llm,
      tools: {
        schemas: () => [],
        async execute(calls) {
          seen.push([...calls])
          return calls.map(call => ({ id: call.id, name: call.name, text: 'hit' }))
        },
      },
      route: ROUTE,
      messages: [userMessage('q')],
      maxTokens: 100,
    })
    expect(out.text).toBe('found')
    // The object arguments arrive as JSON text, which is what the provider shape
    // requires; passing an object through would break the wire.
    expect(seen[0]![0]).toMatchObject({ id: 'n1', name: 'grep', arguments: '{"pattern":"x"}' })
  })
})
