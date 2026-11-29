/**
 * How the maintenance host answers a tool batch.
 *
 * The bug this pins was found by character count, which is a bad way to find a bug.
 * Measured 2026-11-29 20:30, a verify run reported both of its tool calls `isError: true`
 * with exactly 30 and 34 characters of text. Those are the lengths of
 * `tool 'read' returned no result` and `tool 'glob' returned no result` — the tools HAD
 * executed, and this adapter simply could not find their results because the host did not
 * echo the call ids it was sent.
 *
 * The model was told its calls failed, answered nothing, and the lane fell back to pasted
 * evidence. Everything downstream looked like "the model refuses to use tools".
 */
import { describe, expect, it } from 'vitest'
import { hostToolsAsLoopTools, type HostToolDefinition } from '../src/dsh/tool-host.ts'

const DEFINITIONS: readonly HostToolDefinition[] = [
  { name: 'read', description: 'read a file', parameters: { type: 'object' } },
  { name: 'glob', description: 'list files', parameters: { type: 'object' } },
]

/** A host that answers with whatever ids the test asks for. */
function hostAnswering(ids: (sent: readonly string[]) => readonly string[]) {
  return {
    definitions: () => DEFINITIONS,
    get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
    async execute(input: { calls: ReadonlyArray<{ id: string; name: string }> }) {
      const answered = ids(input.calls.map(call => call.id))
      return {
        results: input.calls.map((call, index) => ({
          id: answered[index],
          name: call.name,
          text: `content of ${call.name}`,
        })),
      }
    },
  } as never
}

const calls = [
  { id: 'call-a', name: 'read', arguments: {} },
  { id: 'call-b', name: 'glob', arguments: {} },
]

describe('matching results to calls', () => {
  it('uses the echoed id when the host provides one', async () => {
    const tools = hostToolsAsLoopTools(hostAnswering(sent => sent), ['read', 'glob'])
    const outcomes = await tools.execute(calls, new AbortController().signal)
    expect(outcomes.map(outcome => outcome.text)).toEqual(['content of read', 'content of glob'])
    expect(outcomes.every(outcome => !outcome.isError)).toBe(true)
  })

  it('falls back to position when the host echoes nothing', async () => {
    // The live shape: results come back without the ids that were sent.
    const tools = hostToolsAsLoopTools(hostAnswering(() => []), ['read', 'glob'])
    const outcomes = await tools.execute(calls, new AbortController().signal)
    // Before this fallback every one of these read as `tool 'x' returned no result`,
    // and the model answered nothing.
    expect(outcomes.map(outcome => outcome.text)).toEqual(['content of read', 'content of glob'])
    expect(outcomes.every(outcome => !outcome.isError)).toBe(true)
  })

  it('falls back to position when the host invents its own ids', async () => {
    const tools = hostToolsAsLoopTools(hostAnswering(() => ['host-1', 'host-2']), ['read', 'glob'])
    const outcomes = await tools.execute(calls, new AbortController().signal)
    expect(outcomes.map(outcome => outcome.text)).toEqual(['content of read', 'content of glob'])
    expect(outcomes.every(outcome => !outcome.isError)).toBe(true)
  })

  it('does not shift answers onto the wrong call when the counts disagree', async () => {
    // One result for two calls: position is meaningless, so the honest outcome is
    // "no result" rather than silently giving call A the answer meant for call B.
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async execute() {
          return { results: [{ id: 'other', name: 'read', text: 'only one result' }] }
        },
      } as never,
      ['read', 'glob'],
    )
    const outcomes = await tools.execute(calls, new AbortController().signal)
    expect(outcomes.every(outcome => outcome.isError)).toBe(true)
  })

  it('reports the mismatch so the next reader does not count characters', async () => {
    const reports: Array<{ sent: readonly string[]; received: readonly string[]; unmatched: number }> = []
    const tools = hostToolsAsLoopTools(
      hostAnswering(() => []),
      ['read', 'glob'],
      undefined,
      undefined,
      report => { reports.push(report) },
    )
    await tools.execute(calls, new AbortController().signal)
    expect(reports).toHaveLength(1)
    expect(reports[0]?.sent).toEqual(['call-a', 'call-b'])
    expect(reports[0]?.unmatched).toBe(2)
  })

  it('reports every batch, so a healthy one is distinguishable from a silent one', async () => {
    const reports: Array<{ unmatched?: number; visible?: readonly string[]; hasAgent?: boolean }> = []
    const tools = hostToolsAsLoopTools(
      hostAnswering(sent => sent),
      ['read', 'glob'],
      undefined,
      undefined,
      report => { reports.push(report) },
    )
    await tools.execute(calls, new AbortController().signal)
    // This used to be gated on `unmatched > 0`, which hid the two facts that decide what
    // `unknown tool "x"` means: did a scope resolve, and could the host see the
    // definitions. Four reload cycles were spent on that question.
    expect(reports).toHaveLength(1)
    expect(reports[0]?.unmatched).toBe(0)
    expect(reports[0]?.visible).toEqual(['present', 'present'])
    expect(reports[0]?.hasAgent).toBe(false)
  })

  it('refuses a tool outside the allowlist instead of asking the host', async () => {
    const tools = hostToolsAsLoopTools(hostAnswering(sent => sent), ['read'])
    const outcomes = await tools.execute(
      [{ id: 'call-a', name: 'write', arguments: {} }],
      new AbortController().signal,
    )
    expect(outcomes[0]?.isError).toBe(true)
    expect(outcomes[0]?.text).toContain('not available to maintenance tasks')
  })

  it('accepts the host’s own field name for a call id', async () => {
    // `dsh-tools/lib/pipeline.js:36` records the id as `callId`. Reading only `id` made
    // every lookup miss, and each call was reported to the model as
    // `tool 'x' returned no result` — which is what made tool mode look broken.
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async execute(input: { calls: ReadonlyArray<{ id: string; name: string }> }) {
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              name: call.name,
              text: `content of ${call.name}`,
            })),
          }
        },
      } as never,
      ['read', 'glob'],
    )
    const outcomes = await tools.execute(calls, new AbortController().signal)
    expect(outcomes.map(outcome => outcome.text)).toEqual(['content of read', 'content of glob'])
    expect(outcomes.every(outcome => !outcome.isError)).toBe(true)
  })

  it('prefers `id` when the host supplies both', async () => {
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async execute(input: { calls: ReadonlyArray<{ id: string; name: string }> }) {
          return {
            results: input.calls.map(call => ({
              // A host that sets both is telling us they are the same; `id` wins so a
              // stale `callId` cannot hijack a match.
              id: call.id,
              callId: 'stale',
              name: call.name,
              text: `content of ${call.name}`,
            })),
          }
        },
      } as never,
      ['read', 'glob'],
    )
    const outcomes = await tools.execute(calls, new AbortController().signal)
    expect(outcomes.map(outcome => outcome.text)).toEqual(['content of read', 'content of glob'])
    expect(outcomes.every(outcome => !outcome.isError)).toBe(true)
  })

  it('reads the host’s nested envelope, which is what it actually returns', async () => {
    // `dsh-tools/lib/pipeline.js:218`:
    //     this.results.push({ callId: block.id, result })
    // Content is inside `result`, not beside it. Reading the top level found nothing and
    // reported `chars: 0` for a tool that had returned a whole file.
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async execute(input: { calls: ReadonlyArray<{ id: string; name: string }> }) {
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              result: { content: [{ type: 'text', text: `content of ${call.name}` }] },
            })),
          }
        },
      } as never,
      ['read', 'glob'],
    )
    const outcomes = await tools.execute(calls, new AbortController().signal)
    expect(outcomes.map(outcome => outcome.text)).toEqual(['content of read', 'content of glob'])
    expect(outcomes.every(outcome => !outcome.isError)).toBe(true)
  })

  it('finds the error flag inside the envelope', async () => {
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async execute(input: { calls: ReadonlyArray<{ id: string; name: string }> }) {
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              result: {
                content: [{ type: 'text', text: 'no such file: src/a.ts' }],
                isError: true,
                error: { message: 'ENOENT' },
              },
            })),
          }
        },
      } as never,
      ['read', 'glob'],
    )
    const outcomes = await tools.execute(calls, new AbortController().signal)
    // A failed tool with a readable message is NOT the same as a missing result: the
    // model needs the message to correct itself.
    expect(outcomes.every(outcome => outcome.isError)).toBe(true)
    expect(outcomes[0]?.text).toBe('no such file: src/a.ts')
  })

  it('dispatches in the same scope the schemas came from', async () => {
    // `dsh-tools` routes `execute` through `selectExecutor(input.agent)` and falls back to
    // `this.root` without one. The filesystem tools live in the AGENT layer, so a
    // root-scoped dispatch answers `Error: unknown tool "read"` — 26 characters, which is
    // the number the length arithmetic could not explain (2026-11-29 23:25).
    const agent = { id: 'agent-1' }
    const seenAgents: unknown[] = []
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async execute(input: { agent?: unknown; calls: ReadonlyArray<{ id: string; name: string }> }) {
          seenAgents.push(input.agent)
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              result: { content: [{ type: 'text', text: `content of ${call.name}` }] },
            })),
          }
        },
      } as never,
      ['read', 'glob'],
      () => agent,
    )
    await tools.execute(calls, new AbortController().signal)
    // Same object the resolver returned: a copy or an id would not select the executor.
    expect(seenAgents).toEqual([agent])
  })

  it('still dispatches when no agent is available', async () => {
    // A deployment with no live agent has only the global view, and asking for one must
    // not crash the batch — the root scope simply answers with fewer tools.
    const seenAgents: unknown[] = []
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async execute(input: { agent?: unknown; calls: ReadonlyArray<{ id: string; name: string }> }) {
          seenAgents.push(input.agent)
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              result: { content: [{ type: 'text', text: 'ok' }] },
            })),
          }
        },
      } as never,
      ['read', 'glob'],
      () => undefined,
    )
    const outcomes = await tools.execute(calls, new AbortController().signal)
    expect(seenAgents).toEqual([undefined])
    expect(outcomes.every(outcome => !outcome.isError)).toBe(true)
  })

  it('resolves a tool set per batch and disposes it', async () => {
    // `executable(name, scope, toolSet)` DROPS every `when`-gated registration when the
    // set is missing, while `definitions(scope)` ignores `when` and reports the tool. That
    // is why a lane can log "6 usable" and then be answered
    // `Error: unknown tool "ops_glob"` on every call (2026-11-29 23:48).
    const agent = { id: 'agent-1' }
    const order: string[] = []
    let seenToolSet: unknown
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async resolve(input: { agent?: unknown }) {
          order.push('resolve')
          expect(input.agent).toBe(agent)
          return { dispose: () => { order.push('dispose') }, view: () => new Map() }
        },
        async execute(input: { toolSet?: unknown; calls: ReadonlyArray<{ id: string; name: string }> }) {
          order.push('execute')
          seenToolSet = input.toolSet
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              result: { content: [{ type: 'text', text: 'ok' }] },
            })),
          }
        },
      } as never,
      ['read', 'glob'],
      () => agent,
    )
    await tools.execute(calls, new AbortController().signal)
    // Resolve, then dispatch, then release — the host loop's own order.
    expect(order).toEqual(['resolve', 'execute', 'dispose'])
    expect(seenToolSet).toBeDefined()
  })

  it('dispatches without a set when the agent cannot resolve one', async () => {
    // A failed resolve must not lose the batch: the calls fall back to what the root
    // executor can see, and the caller still receives outcomes for every call id.
    let executed = false
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async resolve() { throw new Error('no context') },
        async execute(input: { toolSet?: unknown; calls: ReadonlyArray<{ id: string; name: string }> }) {
          executed = true
          expect(input.toolSet).toBeUndefined()
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              result: { content: [{ type: 'text', text: 'root answer' }] },
            })),
          }
        },
      } as never,
      ['read', 'glob'],
      () => ({ id: 'agent-1' }),
    )
    const outcomes = await tools.execute(calls, new AbortController().signal)
    expect(executed).toBe(true)
    expect(outcomes.map(outcome => outcome.text)).toEqual(['root answer', 'root answer'])
  })

  it('skips resolution entirely when no agent is available', async () => {
    // Without an agent there is no scope to admit tools for, so asking is pointless and
    // a host that requires one would only throw.
    let resolved = false
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async resolve() { resolved = true; return { dispose: () => {}, view: () => new Map() } },
        async execute(input: { calls: ReadonlyArray<{ id: string; name: string }> }) {
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              result: { content: [{ type: 'text', text: 'ok' }] },
            })),
          }
        },
      } as never,
      ['read', 'glob'],
      () => undefined,
    )
    await tools.execute(calls, new AbortController().signal)
    expect(resolved).toBe(false)
  })

  it('dispatches directly when the host sees the tool but refuses to route it', async () => {
    // Measured 2026-11-30 00:49: `get(name, agent)` answered `present` for both calls
    // while `execute` answered `Error: unknown tool "ops_glob"` twice. `ToolsService`
    // delegates to the selected executor, and a PTC-style executor routes lookups through
    // its own source — so a lane with no step set can see a tool and still not dispatch it.
    const agent = { id: 'agent-1' }
    const called: Array<{ name: string; args: unknown; agent: unknown }> = []
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) =>
          DEFINITIONS.find(definition => definition.name === name) === undefined
            ? undefined
            : {
              name,
              execute: async (args: unknown, exec: { agent?: unknown }) => {
                called.push({ name, args, agent: exec.agent })
                return { content: [{ type: 'text', text: `${name} says hi` }] }
              },
            },
        async execute(input: { calls: ReadonlyArray<{ id: string; name: string }> }) {
          // The host acknowledges the calls and reports the tool as unknown.
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              result: { content: [{ type: 'text', text: `Error: unknown tool "${call.name}"` }], isError: true },
            })),
          }
        },
      } as never,
      ['read', 'glob'],
      () => agent,
    )
    const outcomes = await tools.execute(calls, new AbortController().signal)
    expect(outcomes.map(outcome => outcome.text)).toEqual(['read says hi', 'glob says hi'])
    expect(outcomes.every(outcome => !outcome.isError)).toBe(true)
    expect(called.every(entry => entry.agent === agent)).toBe(true)
  })

  it('reports the definition’s own failure instead of hiding it', async () => {
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => ({
          name,
          execute: async () => { throw new Error('ENOENT: src/gone.ts') },
        }),
        async execute(input: { calls: ReadonlyArray<{ id: string; name: string }> }) {
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              result: { content: [{ type: 'text', text: `Error: unknown tool "${call.name}"` }], isError: true },
            })),
          }
        },
      } as never,
      ['read', 'glob'],
      () => ({ id: 'agent-1' }),
    )
    const outcomes = await tools.execute(calls, new AbortController().signal)
    // The message the tool produced, not a generic adapter complaint: the model can act
    // on a missing file and cannot act on "unknown tool".
    expect(outcomes[0]?.text).toBe('ENOENT: src/gone.ts')
    expect(outcomes.every(outcome => outcome.isError)).toBe(true)
  })

  it('tells the host which model the step runs under', async () => {
    // `web_search` registers with `when: ({ modelSelection }) => …searchReady(provider)`.
    // Resolving without a model selection made that condition throw a TypeError, and
    // `ToolsService.resolve` fails the WHOLE set on one bad condition — so a single
    // web-search tool disarmed every tool a maintenance lane had (2026-11-30 00:41).
    const seen: Array<{ provider?: string; model?: string } | undefined> = []
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async resolve(input: { modelSelection?: { provider?: string; model?: string } }) {
          seen.push(input.modelSelection)
          return { dispose: () => {}, view: () => new Map() }
        },
        async execute(input: { calls: ReadonlyArray<{ id: string; name: string }> }) {
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              result: { content: [{ type: 'text', text: 'ok' }] },
            })),
          }
        },
      } as never,
      ['read', 'glob'],
      () => ({ id: 'agent-1' }),
    )
    await tools.execute(calls, new AbortController().signal, { provider: 'workbuddy', model: 'deepseek-v4.1-flash' })
    expect(seen[0]).toEqual({ provider: 'workbuddy', model: 'deepseek-v4.1-flash' })
  })

  it('omits the selection rather than inventing one', async () => {
    // A caller with no route must not fabricate a provider: `searchReady('')` would be a
    // different question from the one the condition asks.
    const seen: unknown[] = []
    const tools = hostToolsAsLoopTools(
      {
        definitions: () => DEFINITIONS,
        get: (name: string) => DEFINITIONS.find(definition => definition.name === name),
        async resolve(input: { modelSelection?: unknown }) {
          seen.push(input.modelSelection)
          return { dispose: () => {}, view: () => new Map() }
        },
        async execute(input: { calls: ReadonlyArray<{ id: string; name: string }> }) {
          return {
            results: input.calls.map(call => ({
              callId: call.id,
              result: { content: [{ type: 'text', text: 'ok' }] },
            })),
          }
        },
      } as never,
      ['read', 'glob'],
      () => ({ id: 'agent-1' }),
    )
    await tools.execute(calls, new AbortController().signal)
    expect(seen[0]).toBeUndefined()
  })
})
