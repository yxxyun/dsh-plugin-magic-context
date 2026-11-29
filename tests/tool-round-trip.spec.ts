/**
 * The seam where every tool-mode defect lived, tested as one piece.
 *
 * Five separate breaks were found in this chain, each harmless alone:
 *
 *   1. the read-only tools were not in the global view (registered in the Agent layer);
 *   2. the plugin did not `inject` `agents`, so the scope accessor was `undefined`;
 *   3. the host labels a call `callId`, and the adapter read `id`;
 *   4. the host NESTS the payload: `{ callId, result: { content, isError } }`;
 *   5. the adapter read `content`/`isError` off the top level.
 *
 * Each was invisible from the step above it: the loop saw "2 calls, 0 text", the journal
 * saw `toolResults: [{chars: 30, isError: true}]`, and only the CHARACTER COUNT of
 * `tool 'read' returned no result` pointed at the real cause.
 *
 * This file drives the two modules together with the host's real answer shape, so the
 * seam is asserted as a whole rather than in halves that can disagree.
 */
import { describe, expect, it } from 'vitest'
import { hostToolsAsLoopTools, type HostToolDefinition } from '../src/dsh/tool-host.ts'
import { runToolLoop, userMessage, type ToolLoopLlm } from '../src/core/tool-loop.ts'

const ROUTE = { provider: 'p', model: 'm' }

const DEFINITIONS: readonly HostToolDefinition[] = [
  { name: 'read', description: 'read a file', parameters: { type: 'object' } },
  { name: 'glob', description: 'list files', parameters: { type: 'object' } },
]

/** The provider's three-chunk tool call, exactly as `accumulate` documents it. */
const askFor = (id: string, name: string, args = '{"path":"src/a.ts"}') => [
  { type: 'block-start', index: 1, blockType: 'tool-call' },
  { type: 'tool-call-delta', index: 1, id, name, argumentsDelta: args },
  { type: 'block-end', index: 1, block: { type: 'tool-call', id, name, arguments: args } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
]

function llmOf(steps: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>): ToolLoopLlm {
  let n = 0
  return {
    stream() {
      const events = steps[n] ?? []
      n += 1
      return (async function* () {
        for (const event of events) yield event
      })()
    },
  } as unknown as ToolLoopLlm
}

/** A host that answers in the shape `dsh-tools/lib/pipeline.js:218` produces. */
function hostWith(handler: (name: string, args: unknown) => { text: string; isError?: boolean }) {
  return {
    definitions: () => DEFINITIONS,
    get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
    async execute(input: { calls: ReadonlyArray<{ id: string; name: string; arguments: unknown }> }) {
      return {
        results: input.calls.map(call => {
          const answer = handler(call.name, call.arguments)
          return {
            callId: call.id,
            result: {
              content: [{ type: 'text', text: answer.text }],
              ...answer.isError === true ? { isError: true, error: { message: answer.text } } : {},
            },
          }
        }),
      }
    },
  } as never
}

describe('a dream tool round trip', () => {
  it('turns file content into a verdict', async () => {
    const fileText = 'export const x = 1\n'
    const tools = hostToolsAsLoopTools(
      hostWith((name) => {
        if (name === 'read') return { text: fileText }
        return { text: 'src/a.ts\nsrc/b.ts\n' }
      }),
      ['read', 'glob'],
    )
    const llm = llmOf([
      askFor('t1', 'read'),
      [{ type: 'text-delta', text: '{"verdicts":[{"id":1,"verdict":"verified"}]}' }],
    ])
    const outcome = await runToolLoop({
      llm, tools, route: ROUTE, messages: [userMessage('go')], maxTokens: 2_000,
    })
    // The whole point of the seam: the model can answer BECAUSE it saw the file.
    expect(outcome.text).toBe('{"verdicts":[{"id":1,"verdict":"verified"}]}')
    // Length taken from the literal, never counted by hand — two previous tests in this
    // repo failed on a hand-count that was off by one.
    expect(outcome.results).toEqual([{ name: 'read', chars: fileText.length, isError: false, head: fileText }])
  })

  it('lets the model see a real error and still answer', async () => {
    // A tool that fails with a readable reason is different from one that returns
    // nothing: the model can correct itself on the first, and only stalls on the second.
    const missing = 'no such file: src/a.ts'
    const tools = hostToolsAsLoopTools(
      hostWith(() => ({ text: missing, isError: true })),
      ['read'],
    )
    const llm = llmOf([
      askFor('t1', 'read'),
      [{ type: 'text-delta', text: '{"verdicts":[{"id":1,"verdict":"skipped"}]}' }],
    ])
    const outcome = await runToolLoop({
      llm, tools, route: ROUTE, messages: [userMessage('go')], maxTokens: 2_000,
    })
    expect(outcome.results).toEqual([{ name: 'read', chars: missing.length, isError: true, head: missing }])
    expect(outcome.text).toContain('skipped')
  })

  it('reads two files in two steps', async () => {
    const tools = hostToolsAsLoopTools(
      hostWith(name => ({ text: `${name} output` })),
      ['read', 'glob'],
    )
    const llm = llmOf([
      askFor('t1', 'read'),
      askFor('t2', 'glob'),
      [{ type: 'text-delta', text: '{"verdicts":[]}' }],
    ])
    const outcome = await runToolLoop({
      llm, tools, route: ROUTE, messages: [userMessage('go')], maxTokens: 2_000,
    })
    expect(outcome.results.map(result => result.name)).toEqual(['read', 'glob'])
    expect(outcome.results.every(result => result.chars > 0 && !result.isError)).toBe(true)
    expect(outcome.text).toBe('{"verdicts":[]}')
  })

  it('keeps a refused tool out of the host entirely', async () => {
    let reached = 0
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async execute() {
          reached += 1
          return { results: [] }
        },
      } as never,
      ['read'],
    )
    const llm = llmOf([
      askFor('t1', 'glob'),
      [{ type: 'text-delta', text: '{"verdicts":[]}' }],
    ])
    const outcome = await runToolLoop({
      llm, tools, route: ROUTE, messages: [userMessage('go')], maxTokens: 2_000,
    })
    // The allowlist is enforced here, not by asking the host and hoping.
    expect(reached).toBe(0)
    expect(outcome.results[0]?.isError).toBe(true)
    // And the model still gets an answer to continue from.
    expect(outcome.text).toBe('{"verdicts":[]}')
  })

  it('survives the model answering nothing after reading', async () => {
    // The live 2026-11-29 shape. What matters now is that the journal would say the tool
    // SUCCEEDED, so "no answer" points at the model instead of at the adapter.
    const tools = hostToolsAsLoopTools(hostWith(() => ({ text: 'x'.repeat(512) })), ['read'])
    const llm = llmOf([askFor('t1', 'read'), [{ type: 'finish', reason: { kind: 'stop' } }]])
    const outcome = await runToolLoop({
      llm, tools, route: ROUTE, messages: [userMessage('go')], maxTokens: 2_000,
    })
    expect(outcome.text).toBe('')
    expect(outcome.results).toEqual([{ name: 'read', chars: 512, isError: false, head: 'x'.repeat(120) }])
  })
})
