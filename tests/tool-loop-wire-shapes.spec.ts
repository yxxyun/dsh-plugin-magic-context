/**
 * The wire shape the DSH adapters actually emit for a tool call.
 *
 * This file exists because of a live failure that took six runs to explain:
 * `verify` reported `parse-failed` while the journal showed the model writing
 * `<｜DSML｜ invoke name="glob">` as TEXT. The model was not failing to call tools —
 * the adapter did emit structured calls, but `accumulate` recognised none of the
 * three chunk shapes, so `calls` stayed empty and the leftover text went to the
 * verdict parser. The same model calls tools normally in the main session.
 *
 * Reference: `dsh-llm/lib/types/assembler.js` consumes exactly these chunks.
 */
import { describe, expect, it } from 'vitest'
import { runToolLoop, type ToolLoopLlm, type ToolLoopTools } from '../src/core/tool-loop.ts'

const ROUTE = { provider: 'p', model: 'm' }

/** Emits one scripted step per call; each step is a list of raw chunks. */
function scripted(steps: readonly unknown[][]): { llm: ToolLoopLlm; prompts: string[] } {
  const prompts: string[] = []
  let step = 0
  return {
    prompts,
    llm: {
      stream(options) {
        prompts.push(JSON.stringify(options))
        const chunks = steps[step] ?? []
        step += 1
        return (async function* () {
          for (const chunk of chunks) yield chunk
        })()
      },
    } as unknown as ToolLoopLlm,
  }
}

/** The three-chunk sequence a provider sends for one tool call. */
function toolCallChunks(index: number, id: string, name: string, args: string): unknown[] {
  return [
    { type: 'block-start', index, blockType: 'tool-call' },
    { type: 'tool-call-delta', index, id, name, argumentsDelta: args },
    { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } },
  ]
}

function recordingTools(): { tools: ToolLoopTools; executed: Array<{ name: string; arguments: string }> } {
  const executed: Array<{ name: string; arguments: string }> = []
  return {
    executed,
    tools: {
      schemas: () => [{ name: 'glob', description: 'find files', parameters: { type: 'object' } }],
      async execute(calls) {
        for (const call of calls) executed.push({ name: call.name, arguments: call.arguments })
        return calls.map(call => ({ id: call.id, text: `result for ${call.name}` }))
      },
    } as unknown as ToolLoopTools,
  }
}

describe('accumulate over the real adapter chunk shapes', () => {
  it('recognises block-start / tool-call-delta / block-end as one call', async () => {
    const host = recordingTools()
    const { llm } = scripted([
      [
        ...toolCallChunks(0, 'call-1', 'glob', '{"pattern":"**/memory-bridge.ts"}'),
        { type: 'text-delta', index: 1, text: 'looking' },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
      [
        { type: 'text-delta', index: 0, text: '{"verdicts":[]}' },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    ])
    const outcome = await runToolLoop({ llm, tools: host.tools, route: ROUTE, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], maxTokens: 100, maxSteps: 3 })

    // Before the fix this was empty and the loop treated the step as the answer.
    expect(host.executed).toHaveLength(1)
    expect(host.executed[0]?.name).toBe('glob')
    expect(host.executed[0]?.arguments).toContain('memory-bridge.ts')
    expect(outcome.text).toBe('{"verdicts":[]}')
  })

  it('handles two calls in one step, each at its own index', async () => {
    const host = recordingTools()
    const { llm } = scripted([
      [
        ...toolCallChunks(0, 'call-a', 'glob', '{"pattern":"a.ts"}'),
        ...toolCallChunks(1, 'call-b', 'grep', '{"pattern":"activePolicy"}'),
      ],
      [{ type: 'text-delta', index: 0, text: 'done' }],
    ])
    await runToolLoop({ llm, tools: host.tools, route: ROUTE, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], maxTokens: 100, maxSteps: 3 })
    expect(host.executed.map(call => call.name)).toEqual(['glob', 'grep'])
  })

  it('prefers block-end arguments, which the provider already parsed', async () => {
    const host = recordingTools()
    const { llm } = scripted([
      [
        // A delta that is NOT the full argument string — assembling from deltas
        // alone would produce a different value than the provider's own parse.
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'glob', argumentsDelta: '{"partial":' },
        { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'glob', arguments: '{"pattern":"x"}' } },
      ],
      [{ type: 'text-delta', index: 0, text: 'done' }],
    ])
    await runToolLoop({ llm, tools: host.tools, route: ROUTE, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], maxTokens: 100, maxSteps: 3 })
    expect(host.executed[0]?.arguments).toBe('{"pattern":"x"}')
  })

  it('ignores a block-end that closes prose rather than a call', async () => {
    const host = recordingTools()
    const { llm } = scripted([
      [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: 'just prose' },
        { type: 'block-end', index: 0, block: { type: 'text', text: 'just prose' } },
      ],
    ])
    const outcome = await runToolLoop({ llm, tools: host.tools, route: ROUTE, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], maxTokens: 100, maxSteps: 3 })
    // A closing text block is the end of an answer, not a request for tools.
    expect(host.executed).toHaveLength(0)
    expect(outcome.text).toBe('just prose')
  })

  it('still accepts the flat and nested shapes an older adapter used', async () => {
    const host = recordingTools()
    const { llm } = scripted([
      [
        { type: 'tool-call', id: 'z-1', name: 'glob', arguments: '{"pattern":"flat"}' },
        { type: 'step', toolCall: { id: 'z-2', name: 'grep', arguments: '{"pattern":"nested"}' } },
      ],
      [{ type: 'text-delta', index: 0, text: 'done' }],
    ])
    await runToolLoop({ llm, tools: host.tools, route: ROUTE, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], maxTokens: 100, maxSteps: 3 })
    // Two accepted shapes is deliberate: the tests that existed before pinned
    // these, and dropping them would break a host whose adapter emits them.
    expect(host.executed.map(call => call.name)).toEqual(['glob', 'grep'])
  })

  it('gives a call an id when the provider omitted one', async () => {
    const host = recordingTools()
    const { llm } = scripted([
      [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, name: 'glob', argumentsDelta: '{"pattern":"x"}' },
        { type: 'block-end', index: 0, block: { type: 'tool-call', name: 'glob', arguments: '{"pattern":"x"}' } },
      ],
      [{ type: 'text-delta', index: 0, text: 'done' }],
    ])
    await runToolLoop({ llm, tools: host.tools, route: ROUTE, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], maxTokens: 100, maxSteps: 3 })
    // The result message has to be pairable with the call, and pairing is by id.
    expect(host.executed).toHaveLength(1)
  })

  it('carries the correlation id on the tool message, where the host reads it', async () => {
    // The host's `createToolResultMessage` puts `toolCallId` on the MESSAGE
    // (`dsh-llm/lib/types/message.js:88`) and the adapter builds `tool_call_id`
    // from it (`dsh-opencode-go/lib/index.js:4076`). An id that lives only inside
    // a content block reaches the provider as `undefined`, and the turn is
    // rejected for answering a tool_use with no result.
    const captured: Array<Record<string, unknown>> = []
    const { llm } = scripted([])
    const llmCapturing: ToolLoopLlm = {
      stream(options) {
        captured.push(...options.messages.map(message => message as unknown as Record<string, unknown>))
        const step = captured.length
        return (async function* () {
          if (step === 1) {
            yield* toolCallChunks(0, 'call-9', 'glob', '{"pattern":"x"}')
            return
          }
          yield { type: 'text-delta', index: 0, text: 'done' }
        })()
      },
    } as unknown as ToolLoopLlm
    void llm
    const host = recordingTools()
    await runToolLoop({ llm: llmCapturing, tools: host.tools, route: ROUTE, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], maxTokens: 100, maxSteps: 3 })

    const resultMessage = captured.find(message => message.role === 'tool')
    expect(resultMessage).toBeDefined()
    expect(resultMessage?.toolCallId).toBe('call-9')
    // And the assistant turn carries the call itself, so the pair is complete.
    const assistantMessage = captured.find(message => message.role === 'assistant') as
      | { content: Array<{ type: string; id?: string }> }
      | undefined
    expect(assistantMessage?.content.some(block => block.type === 'tool-call' && block.id === 'call-9')).toBe(true)
  })

  it("reports each step's event types, including the ones it ignored", async () => {
    // The diagnostic exists because an unrecognised type is exactly what a
    // diagnosis needs, and it cannot be recovered from the accumulator afterwards.
    const host = recordingTools()
    const { llm } = scripted([
      [
        ...toolCallChunks(0, 'call-1', 'glob', '{"pattern":"a.ts"}'),
        { type: 'reasoning-delta', index: 0, text: 'thinking' },
        { type: 'usage', usage: { input: 1, output: 1 } },
      ],
      [{ type: 'text-delta', index: 0, text: 'done' }],
    ])
    const seen: Array<{ index: number; eventTypes: readonly string[]; calls: number }> = []
    await runToolLoop({
      llm, tools: host.tools, route: ROUTE,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      maxTokens: 100, maxSteps: 3,
      onStep: step => seen.push({ index: step.index, eventTypes: step.eventTypes, calls: step.calls }),
    })
    expect(seen).toHaveLength(2)
    // Step 0 emitted a call; step 1 was the answer. The ignored types are listed
    // too — `reasoning-delta` and `usage` are how a reader tells "the adapter sent
    // nothing" from "the adapter sent something we do not handle".
    expect(seen[0]?.eventTypes).toEqual(['block-start', 'tool-call-delta', 'block-end', 'reasoning-delta', 'usage'])
    expect(seen[0]?.calls).toBe(1)
    expect(seen[1]?.eventTypes).toEqual(['text-delta'])
    expect(seen[1]?.calls).toBe(0)
  })
})
