/**
 * Bind `ctx.tools` to the loop's narrow seam.
 *
 * The loop (`core/tool-loop.ts`) knows two things: schemas in, outcomes out. This
 * module is the only place that speaks the host's vocabulary, so a test can drive
 * the loop without a Context and a task can drive it without knowing
 * `ToolBatchInput`.
 *
 * ## Why a whitelist, and why read-only
 *
 * A dream task runs outside any turn, late at night, with nobody watching. It is
 * allowed to LOOK at the repository in order to judge a memory's claim; it is not
 * allowed to edit, delete, run commands, or reach the network. Exposing whatever
 * happens to be registered would give a background tick the same surface as an
 * interactive turn, which is the opposite of the containment this adapter's
 * write paths are built around.
 *
 * The list is therefore names, not capabilities: a tool whose name is absent is
 * invisible to the model (it never appears in `schemas()`) and unreachable even
 * if the model asks for it by name.
 */

import type { ToolCallOutcome, ToolCallRequest, ToolLoopTools } from '../core/tool-loop.ts'

/** Read-only tools a maintenance task may use, by the names DSH registers. */
export const READ_ONLY_TOOL_NAMES = [
  'read',
  'grep',
  'glob',
] as const

export type ReadOnlyToolName = (typeof READ_ONLY_TOOL_NAMES)[number]

/** The host shapes this adapter actually uses, narrowed so a stub stays honest. */
export interface HostToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

/** One result inside a host batch. */
export interface HostToolResult {
  readonly id?: string
  readonly name?: string
  readonly content?: unknown
  readonly text?: string
  readonly isError?: boolean
  readonly error?: unknown
}

export interface HostToolBatchResult {
  readonly results?: readonly HostToolResult[]
  readonly text?: string
}

/** `ctx.tools`, as far as this adapter is concerned. */
export interface HostTools {
  definitions(): readonly HostToolDefinition[]
  /**
   * Optional direct lookup, present on the real `ctx.tools`.
   *
   * `definitions()` and `get()` answer different questions: `definitions()` lists
   * what the GLOBAL view holds, `get(name)` asks whether that name is resolvable at
   * all. When the two disagree the cause is scope, not registration — and scope is
   * exactly what a dream task (which has no agent) gets wrong.
   */
  get?(name: string): unknown
  execute(input: {
    readonly calls: ReadonlyArray<{
      readonly type: 'tool-call'
      readonly id: string
      readonly name: string
      readonly arguments: string
    }>
    readonly signal: AbortSignal
  }): Promise<HostToolBatchResult>
}

/**
 * One outcome's text.
 *
 * Host results have three shapes in the wild — a `text` field, a `content` block
 * array, or an `error` object — and a loop that reads only one of them gives the
 * model an empty string for the other two, which looks like "the file is empty"
 * rather than "this adapter did not understand the result".
 */
function textOf(result: HostToolResult): string {
  if (typeof result.text === 'string') return result.text
  const content = result.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      if (typeof block === 'string') parts.push(block)
      else if (typeof block === 'object' && block !== null) {
        const text = (block as { text?: unknown }).text
        if (typeof text === 'string') parts.push(text)
      }
    }
    if (parts.length > 0) return parts.join('\n')
  }
  if (result.error !== undefined) {
    return typeof result.error === 'string' ? result.error : JSON.stringify(result.error)
  }
  return ''
}

/**
 * Build the loop's tool seam from the host service.
 *
 * `signal` is threaded through rather than created here: the caller owns the
 * deadline, and a loop that invents its own abort controller keeps running after
 * the tick that started it has given up.
 */
export function hostToolsAsLoopTools(
  host: HostTools,
  allowed: readonly string[] = READ_ONLY_TOOL_NAMES,
  /**
   * Observation hook: what the global view held, and what survived the allowlist.
   *
   * Injected rather than logged here so this module stays free of the journal, and
   * so a test can assert the two lists without a logger.
   */
  onSchemas?: (report: {
    readonly available: readonly string[]
    readonly kept: readonly string[]
    /** `name=present` for each probed name, when the host exposes `get`. */
    readonly probe: readonly string[]
  }) => void,
): ToolLoopTools {
  const allow = new Set(allowed)
  // The names worth probing: exactly the ones the allowlist wants, whether or not
  // they showed up in the global view. A name that `get()` resolves but
  // `definitions()` omits is registered under a scope this caller cannot see.
  const probeNames = [...allow]
  return {
    schemas() {
      const all = host.definitions()
      const kept = all
        .filter(definition => allow.has(definition.name))
        .map(definition => ({
          name: definition.name,
          description: definition.description,
          parameters: definition.parameters,
        }))
      // Report the names, not just the count.
      //
      // `ctx.tools.definitions()` takes an OPTIONAL scope: "the viewing scope (the
      // agent); omitted = the global view" (`dsh-tools/lib/index.js:454`). A dream
      // task has no agent, so it asks the global view — and if the filesystem tools
      // are registered under some agent's scope instead of the root, the global
      // view is empty and `schemas()` returns nothing.
      //
      // Measured 2026-11-29: the tool lane produced 92 `text-delta` events and zero
      // `tool-call-delta`, which is exactly what a request sent WITHOUT tools looks
      // like. `tools` is omitted entirely when `schemas.length === 0`, so the model
      // was never offered them and there was nothing to call. Ten runs of shape
      // debugging had assumed the opposite.
      onSchemas?.({
        available: all.map(definition => definition.name),
        kept: kept.map(definition => definition.name),
        // Absent `get` means the probe says nothing at all — reporting every name as
        // "absent" would be a fabricated answer to a question that was never asked.
        probe: host.get === undefined
          ? []
          : probeNames.map(name => `${name}=${host.get?.(name) === undefined ? 'absent' : 'present'}`),
      })
      return kept
    },
    async execute(calls: readonly ToolCallRequest[], signal: AbortSignal): Promise<readonly ToolCallOutcome[]> {
      // A name outside the allowlist is refused HERE, not silently sent: the
      // model may name anything it has seen in a prompt, and a refusal it can
      // read is better than a call that never comes back.
      const permitted = calls.filter(call => allow.has(call.name))
      const refused: ToolCallOutcome[] = calls
        .filter(call => !allow.has(call.name))
        .map(call => ({
          id: call.id,
          name: call.name,
          text: `tool '${call.name}' is not available to maintenance tasks`,
          isError: true,
        }))
      if (permitted.length === 0) return refused

      const batch = await host.execute({
        calls: permitted.map(call => ({
          type: 'tool-call' as const,
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        })),
        signal,
      })
      const byId = new Map<string, HostToolResult>()
      for (const result of batch.results ?? []) {
        if (typeof result.id === 'string') byId.set(result.id, result)
      }
      const answered = permitted.map((call): ToolCallOutcome => {
        const result = byId.get(call.id)
        if (result === undefined) {
          return { id: call.id, name: call.name, text: `tool '${call.name}' returned no result`, isError: true }
        }
        return {
          id: call.id,
          name: call.name,
          text: textOf(result),
          ...result.isError === true || result.error !== undefined ? { isError: true } : {},
        }
      })
      return [...answered, ...refused]
    },
  }
}
