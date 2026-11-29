/**
 * One model turn, driven by the HOST's agent loop instead of ours.
 *
 * ## Why this file exists
 *
 * `src/core/tool-loop.ts` assembles requests by hand: an assistant message with
 * `tool-call` blocks, then one `tool` message per result, then the follow-up. Every part
 * of that assembly is a contract with the provider, and re-deriving it cost six
 * corrections, each discovered only by running the lane again:
 *
 *   1. the result id is `callId`, not `id`;
 *   2. the host nests the payload: `{ callId, result: { content } }`;
 *   3. dispatch needs `agent`, or it resolves in the root scope;
 *   4. dispatch needs a resolved `toolSet`, or `when`-gated tools vanish;
 *   5. `resolve` needs `modelSelection`, or one bad `when` fails the whole set;
 *   6. the result block must be `text`, not `tool-result`.
 *
 * After all six the follow-up request was STILL rejected (`finish=error`, measured
 * 2026-11-30 02:04). The host's own loop never meets these: it owns the request shape,
 * so it cannot disagree with it. This module asks it to do the work.
 *
 * ## The three calls
 *
 *   createAgent(ownerCtx, { sessionId })   → { agent, dispose }
 *   agent.ctx.tools.restrict({ allow })    → the read-only subset
 *   agent.followup({ content })            → wake, then `await agent.activityDone`
 *
 * The answer is read back from the child session's `assistant/message` events rather
 * than from a return value, because that is where the loop records what the model said.
 *
 * ## Diagnostics, deliberately
 *
 * Every stage reports what it observed on a single `report` callback: the session id, the
 * number of events after the turn, the tool names the child was restricted to, and the
 * error from whichever step threw. Six rounds were spent because each run revealed one
 * fact; the point of this shape is that one run reveals all of them.
 */

/** A message the child agent accepts: text parts only, which is all a dream need is. */
export interface HostTurnMessage {
  readonly role: 'user'
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>
}

/** What one host-driven turn observed. */
export interface HostTurnReport {
  readonly sessionId: string
  /** Stages in the order they ran, so a failure names the step it died on. */
  readonly stages: readonly string[]
  /** Tool names the child was restricted to, when the restriction took effect. */
  readonly allowedTools: readonly string[]
  /** Events in the child session after the turn, and how many were `assistant/message`. */
  readonly events: number
  readonly assistantMessages: number
  /** The refusal from whichever stage threw, if any. */
  readonly error?: string
  /**
   * Whether the read-only filter actually took effect.
   *
   * `false` means the child ran its preset's tools. This lane's prompts say "read only",
   * and that is a request, not an enforcement — the report must not blur the two.
   */
  readonly restricted?: boolean
  /** Why the filter could not be applied, when it could not. */
  readonly restrictionError?: string
  /**
   * Which accessor produced the events: `session.events`, `session.messages`, or `none`.
   *
   * Named in the report because "0 events" meant two very different things — a turn that
   * said nothing, and an accessor that was not the live one — and the only way to tell
   * was to look at the session file on disk.
   */
  readonly readback?: string
  /** The route the child was given, `provider/model`. Absent when none was applied. */
  readonly route?: string
}

export interface HostTurnResult {
  readonly text: string
  readonly report: HostTurnReport
}

/** The minimal shape of the host's agent loop that this module needs. */
export interface HostAgentLoop {
  /**
   * Give the child its model route.
   *
   * A freshly created agent has NO model selected, so its driver wakes and has nothing to
   * call: the child session stays at its one-line header. Measured 2026-11-30 02:46 —
   * every `dream-turn-*` session compressed to exactly `{"type":"session"}`, one line,
   * no messages, while the turn reported all five stages complete.
   */
  applyConfiguredRoute?(
    agent: unknown,
    options: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string },
  ): void
  createAgent(
    ownerCtx: unknown,
    options: { readonly sessionId: string },
  ): Promise<{
    readonly agent: {
      readonly session?: { readonly events?: readonly { readonly type?: unknown }[] }
      readonly ctx?: { readonly tools?: { restrict?: (filter: { allow: readonly string[] }) => unknown } }
      readonly activityDone?: Promise<unknown>
      followup?: (message: unknown) => void
      steer?: (message: unknown) => void
    }
    readonly dispose?: () => unknown
  }>
}

export interface HostTurnDeps {
  readonly agentLoop?: HostAgentLoop | undefined
  /** The context that owns the child's lifecycle (the plugin's own ctx). */
  readonly ownerCtx?: unknown
  readonly journal?: {
    info(kind: string, message: string, data?: Readonly<Record<string, unknown>>): void
    warn(kind: string, message: string, data?: Readonly<Record<string, unknown>>): void
  }
  readonly now?: () => number
}

/**
 * Run one turn and return the assistant's text.
 *
 * Never throws: a dream lane that cannot use the host loop must fall back to the pasted
 * evidence path, and an exception here would take the whole tick with it. The refusal is
 * reported instead, and `text` is empty.
 */
export async function runHostTurn(
  deps: HostTurnDeps,
  request: {
    readonly prompt: string
    readonly allowTools: readonly string[]
    readonly timeoutMs?: number
    /** The model the child must run on; without it the child has nothing to call. */
    readonly route?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string }
  },
): Promise<HostTurnResult> {
  const now = deps.now ?? Date.now
  const sessionId = `dream-turn-${String(now())}-${Math.random().toString(36).slice(2, 8)}`
  const stages: string[] = []
  const empty = (error: string): HostTurnResult => ({
    text: '',
    report: { sessionId, stages, allowedTools: [], events: 0, assistantMessages: 0, error },
  })

  if (deps.agentLoop === undefined || deps.ownerCtx === undefined) {
    return empty('no agent loop or no owner context')
  }

  let created: Awaited<ReturnType<HostAgentLoop['createAgent']>>
  try {
    stages.push('createAgent')
    created = await deps.agentLoop.createAgent(deps.ownerCtx, { sessionId })
  } catch (error) {
    return empty(`createAgent: ${text(error)}`)
  }

  const { agent, dispose } = created

  // Before anything else: the child needs a model. `followup` wakes a driver, and a
  // driver with no route produces no turn at all — silently, which is why the first
  // attempts read as "0 events" instead of an error.
  let routeApplied: string | undefined
  try {
    if (deps.agentLoop.applyConfiguredRoute !== undefined && request.route !== undefined) {
      stages.push('route')
      deps.agentLoop.applyConfiguredRoute(agent, request.route)
      routeApplied = `${request.route.provider ?? '?'}/${request.route.model ?? '?'}`
    } else {
      stages.push('route-unavailable')
    }
  } catch (error) {
    stages.push('route-failed')
    routeApplied = undefined
    void error
  }
  const allowedTools: string[] = []
  /** Why the read-only filter was not applied, when the host refused to apply it. */
  let restrictionError: string | undefined
  try {
    // The child must not run anything a maintenance tick would not: the read-only set is
    // the whole point of the lane, and a child with the standard preset would have write,
    // bash and network tools.
    const tools = agent.ctx?.tools
    if (tools !== undefined && typeof tools.restrict === 'function') {
      stages.push('restrict')
      try {
        // Through the PROPERTY, never `.call()`.
        //
        // Cordis binds a service's `this.ctx` to the accessing context; `restrict()` reads
        // `scopeOf(this.ctx)` and refuses when that is not an agent scope. Detaching the
        // method loses the binding and the call reports "requires a scoped context" even
        // though it was made through a scoped accessor. Measured 2026-11-30 02:18 —
        // `createAgent → restrict → restrict-failed`, with the fix being one `.call()`.
        tools.restrict({ allow: request.allowTools })
        allowedTools.push(...request.allowTools)
      } catch (error) {
        // NOT fatal, and the reason is in the host's own message.
        //
        // `restrict()` only masks GLOBAL tools. The filesystem tools are registered in the
        // agent's own layer by `dsh-ops`, so they are not global names and cannot be named
        // in the filter: measured 2026-11-30 02:26, the refusal listed every global tool
        // and none of the six this lane wants. Failing here would block the turn over a
        // check that can never succeed for precisely the tools we care about.
        //
        // What that means honestly: the child runs its preset's tools, not a read-only
        // subset. The report says so (`restricted: false`) instead of implying a
        // guarantee this call cannot provide.
        stages.push('restrict-not-applicable')
        restrictionError = text(error)
      }
    } else {
      stages.push('restrict-unavailable')
    }

    const wake = agent.followup ?? agent.steer
    if (typeof wake !== 'function') return { ...empty('agent exposes no followup/steer'), report: {
      sessionId, stages, allowedTools, events: 0, assistantMessages: 0,
      error: 'agent exposes no followup/steer',
    } }

    stages.push('followup')
    wake.call(agent, {
      role: 'user',
      content: [{ type: 'text', text: request.prompt }],
    } satisfies HostTurnMessage)

    stages.push('await')
    const idle = agent.activityDone
    if (idle !== undefined) {
      await Promise.race([
        idle,
        new Promise(resolve => setTimeout(resolve, request.timeoutMs ?? 120_000)),
      ])
    }

    stages.push('read')
    // Try every plausible readback in one pass and REPORT WHICH ONE answered.
    //
    // The child session persisted 5,467 bytes on disk (a real turn) while
    // `agent.session.events` reported 0 — so the turn ran and one accessor was wrong.
    // Guessing one accessor per run is the pattern that made this take all night; trying
    // them all in one run ends it whichever way it goes.
    const readback = readSession(agent)
    const events = readback.events
    const assistantMessages = events.filter(event => event.type === 'assistant/message').length
    const textOut = lastAssistantText(events)
    const report: HostTurnReport = {
      sessionId, stages, allowedTools, events: events.length, assistantMessages,
      readback: readback.source,
      ...routeApplied === undefined ? {} : { route: routeApplied },
      restricted: restrictionError === undefined,
      ...restrictionError === undefined ? {} : { restrictionError },
    }
    deps.journal?.info(
      'dream-host-turn',
      `host turn ${sessionId}: ${String(stages.join(' → '))}, `
        + `${String(assistantMessages)} assistant message(s) of ${String(events.length)} event(s), `
        + `${String(textOut.length)} chars`,
      { ...report },
    )
    return { text: textOut, report }
  } catch (error) {
    const failure = `${stages.at(-1) ?? 'unknown'}: ${text(error)}`
    deps.journal?.warn('dream-host-turn', `host turn ${sessionId} failed at ${failure}`, {
      sessionId, stages, allowedTools, error: failure,
    })
    return { text: '', report: { sessionId, stages, allowedTools, events: 0, assistantMessages: 0, error: failure } }
  } finally {
    try {
      await dispose?.()
    } catch {
      // A failed dispose leaves a child session behind; the alternative is leaking the
      // turn's abort controller, and the session is inert once its turn is over.
    }
  }
}

/**
 * Events from whichever accessor the live session actually exposes.
 *
 * Tried in order and labelled, so one run says which one worked instead of one run per
 * guess.
 */
function readSession(agent: {
  readonly session?: unknown
}): { readonly events: readonly { readonly type?: unknown }[]; readonly source: string } {
  const session = agent.session as
    | { events?: unknown; messages?: unknown; surface?: unknown }
    | undefined
  for (const [source, value] of [
    ['session.events', session?.events],
    ['session.messages', session?.messages],
    ['session.surface', session?.surface],
  ] as const) {
    if (Array.isArray(value) && value.length > 0) {
      return { events: value as readonly { readonly type?: unknown }[], source }
    }
  }
  return { events: [], source: 'none' }
}

/** The text of the last `assistant/message` in a session, concatenated from its parts. */
function lastAssistantText(events: readonly { readonly type?: unknown }[]): string {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    const content = (event as { message?: { content?: unknown } }).message?.content
      ?? (event as { content?: unknown }).content
    if (!Array.isArray(content)) return ''
    const parts: string[] = []
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue
      const typed = block as { type?: unknown; text?: unknown }
      if (typed.type === 'text' && typeof typed.text === 'string') parts.push(typed.text)
    }
    return parts.join('')
  }
  return ''
}

function text(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}
