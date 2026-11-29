/**
 * The report that decides whether the tool lane can work at all.
 *
 * Measured 2026-11-29: `verify`'s tool lane produced 92 `text-delta` events and
 * zero `tool-call-delta` across four runs while the paste fallback verified the
 * batch every time. That is exactly what a request sent WITHOUT tools looks like:
 * `runToolLoop` omits `tools` entirely when `schemas().length === 0`, so the model
 * was never offered them and there was nothing to call.
 *
 * `ctx.tools.definitions()` takes an optional scope — "the viewing scope (the
 * agent); omitted = the global view". A dream task has no agent, so it reads the
 * global view. This file pins what that report must say.
 */
import { describe, expect, it } from 'vitest'
import { READ_ONLY_TOOL_NAMES, hostToolsAsLoopTools, type HostToolDefinition } from '../src/dsh/tool-host.ts'

function host(names: readonly string[]): Parameters<typeof hostToolsAsLoopTools>[0] {
  return {
    definitions: () => names.map(name => ({
      name,
      description: `${name} tool`,
      parameters: { type: 'object', properties: {} },
    })) as readonly HostToolDefinition[],
    execute: async () => ({ results: [] }),
  }
}

describe('the schema report', () => {
  it('reports both the global view and what survived the allowlist', () => {
    const reports: Array<{ available: readonly string[]; kept: readonly string[] }> = []
    const tools = hostToolsAsLoopTools(
      host(['read', 'grep', 'glob', 'write', 'bash']),
      undefined,
      undefined,
      report => reports.push({ available: report.available, kept: report.kept }),
    )
    tools.schemas()

    // `available` is the whole global view: it is what tells a reader whether the
    // filesystem tools are registered AT ALL, which is a different question from
    // whether the allowlist admits them.
    expect(reports[0]?.available).toEqual(['read', 'grep', 'glob', 'write', 'bash'])
    // `kept` is the read-only subset the lane may offer.
    expect(reports[0]?.kept).toEqual(['read', 'grep', 'glob'])
  })

  it('reports an empty global view without throwing', () => {
    const reports: Array<{ available: readonly string[]; kept: readonly string[] }> = []
    const tools = hostToolsAsLoopTools(host([]), undefined, undefined, report => reports.push({ available: report.available, kept: report.kept }))
    expect(tools.schemas()).toEqual([])
    // The empty list is the evidence that the scope question is the problem; a
    // silent zero-length return is what made ten runs of debugging guess wrongly.
    expect(reports[0]).toEqual({ available: [], kept: [] })
  })

  it('probes each allowlisted name, so "absent" and "invisible" differ', () => {
    // `definitions()` reports the GLOBAL view; `get(name)` asks whether the name is
    // resolvable at all. A name that resolves but is not listed is registered under
    // a scope this caller cannot see — the difference between "the tool is missing"
    // and "the tool is mounted somewhere I am not looking", which need different
    // fixes.
    const probes: string[][] = []
    const hostWithGet = {
      ...host(['ctx_memory', 'ssh_exec']),
      get: (name: string) => (name === 'read' ? { name: 'read' } : undefined),
    }
    hostToolsAsLoopTools(hostWithGet, undefined, undefined, report => probes.push([...report.probe])).schemas()
    // Six probes now: the OEM three and their `dsh-ops` republished counterparts.
    // A host that republishes `read` as `ops_inspect_local_file` resolves the lane
    // through the second family, and the probe is what tells the two apart.
    expect(probes[0]).toEqual([
      'read=present', 'grep=absent', 'glob=absent',
      'ops_inspect_local_file=absent', 'ops_grep=absent', 'ops_glob=absent',
    ])
  })

  it('omits the probe when the host has no get', () => {
    const probes: string[][] = []
    hostToolsAsLoopTools(host([]), undefined, undefined, report => probes.push([...report.probe])).schemas()
    // An older host without `get` must not be reported as "everything absent".
    expect(probes[0]).toEqual([])
  })

  it('still filters to the read-only names when the host offers everything', () => {
    const tools = hostToolsAsLoopTools(host(['read', 'write', 'edit', 'grep', 'glob', 'ops_bash']))
    expect(tools.schemas().map(schema => schema.name)).toEqual([...READ_ONLY_TOOL_NAMES].filter(name =>
      ['read', 'write', 'edit', 'grep', 'glob', 'ops_bash'].includes(name)))
  })

  it('honours an explicit allowlist over the default', () => {
    const tools = hostToolsAsLoopTools(host(['read', 'grep', 'glob']), ['glob'])
    // A caller that names its own subset is making a narrower grant on purpose.
    expect(tools.schemas().map(schema => schema.name)).toEqual(['glob'])
  })

  it('asks about the resolved scope, not the global view', () => {
    // `dsh-tools` documents the argument as "the viewing scope (the agent), or
    // undefined for the global view". Measured 2026-11-29: the global view held 21
    // plugin tools and NO filesystem tool at all, because `dsh-ops` republishes into
    // "the Agent's own layer" on purpose (`session-shells.js:314`). Passing the agent
    // is the whole fix — no allowlist spelling could have reached those tools.
    const seen: unknown[] = []
    const agent = { id: 'a1' }
    const scopeHost = {
      definitions: (scope?: unknown) => {
        seen.push(scope)
        // Model the real host: the global view has only plugin tools.
        const names = scope === undefined ? ['ctx_memory', 'ssh_exec'] : ['ctx_memory', 'read', 'grep', 'glob']
        return names.map(name => ({ name, description: `${name} tool`, parameters: { type: 'object', properties: {} } }))
      },
      execute: async () => ({ results: [] }),
    }
    const tools = hostToolsAsLoopTools(scopeHost, undefined, () => agent)
    expect(tools.schemas().map(schema => schema.name)).toEqual(['read', 'grep', 'glob'])
    expect(seen).toEqual([agent])
  })

  it('falls back to the global view when no agent is live', () => {
    // A tick that fires before any turn has opened an agent still has to run. It
    // reports what the global view holds rather than pretending it has tools.
    const seen: unknown[] = []
    const scopeHost = {
      definitions: (scope?: unknown) => {
        seen.push(scope)
        return [{ name: 'ctx_memory', description: 'x', parameters: { type: 'object', properties: {} } }]
      },
      execute: async () => ({ results: [] }),
    }
    const tools = hostToolsAsLoopTools(scopeHost, undefined, () => undefined)
    expect(tools.schemas()).toEqual([])
    expect(seen).toEqual([undefined])
  })

  it('re-resolves the scope on every call', () => {
    // The first turn of a process opens the agent after the plugin mounted, so a
    // scope captured once would stay undefined for the life of the install — the
    // same shape as the cold-start bug that once kept the vector lane shut.
    let live: unknown
    const names: string[][] = []
    const scopeHost = {
      definitions: (scope?: unknown) => {
        const list = scope === undefined ? ['ctx_memory'] : ['read', 'grep', 'glob']
        names.push(list)
        return list.map(name => ({ name, description: 'x', parameters: { type: 'object', properties: {} } }))
      },
      execute: async () => ({ results: [] }),
    }
    const tools = hostToolsAsLoopTools(scopeHost, undefined, () => live)
    expect(tools.schemas()).toEqual([])
    live = { id: 'a1' }
    expect(tools.schemas().map(schema => schema.name)).toEqual(['read', 'grep', 'glob'])
    expect(names).toEqual([['ctx_memory'], ['read', 'grep', 'glob']])
  })
})
