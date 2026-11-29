/**
 * The host adapter: what a maintenance task is allowed to see and call.
 *
 * These cases are about containment, not plumbing. A background tick runs with
 * nobody watching, so the interesting failures are the ones where it reaches
 * something it should not — a write tool, an unlisted tool the model names, or a
 * result this adapter misreads as an empty file.
 */
import { describe, expect, it } from 'vitest'
import {
  READ_ONLY_TOOL_NAMES,
  hostToolsAsLoopTools,
  type HostToolBatchResult,
  type HostToolDefinition,
  type HostTools,
  type HostToolResult,
} from '../src/dsh/tool-host.ts'
import type { ToolCallRequest } from '../src/core/tool-loop.ts'

function host(
  definitions: readonly HostToolDefinition[],
  answers: Record<string, HostToolResult> = {},
  record?: (names: string[]) => void,
): HostTools {
  return {
    definitions: () => definitions,
    async execute(input): Promise<HostToolBatchResult> {
      record?.(input.calls.map(call => call.name))
      return {
        results: input.calls.map(call => answers[call.id] ?? { id: call.id, name: call.name, text: 'ok' }),
      }
    },
  }
}

const def = (name: string): HostToolDefinition => ({
  name, description: `${name} tool`, parameters: { type: 'object' },
})

const call = (id: string, name: string): ToolCallRequest => ({ id, name, arguments: '{}' })
const signal = new AbortController().signal

describe('hostToolsAsLoopTools', () => {
  it('offers only the read-only names, whatever else is registered', () => {
    const loop = hostToolsAsLoopTools(host([
      def('read'), def('grep'), def('glob'), def('write'), def('edit'), def('bash'), def('web_search'),
    ]))
    expect(loop.schemas().map(schema => schema.name)).toEqual([...READ_ONLY_TOOL_NAMES])
  })

  it('refuses an unlisted tool the model named, without calling the host', async () => {
    const called: string[][] = []
    const loop = hostToolsAsLoopTools(host([def('read'), def('write')], {}, names => called.push(names)))
    const outcomes = await loop.execute([call('c1', 'write'), call('c2', 'read')], signal)
    // The host saw only the permitted one: the refusal is this adapter's job, and
    // forwarding the name first would have given an unlisted tool a chance to run.
    expect(called).toEqual([['read']])
    expect(outcomes).toHaveLength(2)
    expect(outcomes.find(o => o.id === 'c1')?.isError).toBe(true)
    expect(outcomes.find(o => o.id === 'c2')?.isError).toBeUndefined()
  })

  it('never reaches the host at all when every call is refused', async () => {
    const called: string[][] = []
    const loop = hostToolsAsLoopTools(host([def('read')], {}, names => called.push(names)))
    const outcomes = await loop.execute([call('c1', 'bash')], signal)
    expect(called).toEqual([])
    expect(outcomes[0]).toMatchObject({ id: 'c1', isError: true })
  })

  it('reads a result from text, from a content block array, and from an error', async () => {
    const loop = hostToolsAsLoopTools(host(
      [def('read')],
      {
        a: { id: 'a', name: 'read', text: 'plain' },
        b: { id: 'b', name: 'read', content: [{ type: 'text', text: 'block one' }, { type: 'text', text: 'block two' }] },
        c: { id: 'c', name: 'read', error: { code: 'ENOENT' } },
      },
    ))
    const outcomes = await loop.execute([call('a', 'read'), call('b', 'read'), call('c', 'read')], signal)
    expect(outcomes.map(o => o.text)).toEqual(['plain', 'block one\nblock two', '{"code":"ENOENT"}'])
    expect(outcomes.map(o => o.isError === true)).toEqual([false, false, true])
  })

  it('turns a missing result into an error rather than an empty string', async () => {
    // The model must see "the tool did not answer", not a blank file: those read
    // the same on the wire and lead to opposite conclusions about the memory.
    const loop = hostToolsAsLoopTools({
      definitions: () => [def('read')],
      execute: async () => ({ results: [] }),
    })
    const outcomes = await loop.execute([call('c1', 'read')], signal)
    expect(outcomes[0]?.isError).toBe(true)
    expect(outcomes[0]?.text).toContain('no result')
  })

  it('keeps the caller\'s abort signal instead of inventing one', async () => {
    let seen: AbortSignal | undefined
    const loop = hostToolsAsLoopTools({
      definitions: () => [def('read')],
      async execute(input) {
        seen = input.signal
        return { results: [{ id: 'c1', name: 'read', text: 'ok' }] }
      },
    })
    await loop.execute([call('c1', 'read')], signal)
    expect(seen).toBe(signal)
  })
})
